// Explicit disposable test Redis only. Never load application .env credentials.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createClient } from 'redis';
import { createInfrastructure } from '../server/infrastructure.js';

const socket = process.env.REDIS_TEST_SOCKET;
test('real Redis: atomic limits, continuous refill, expiry, reconnects and script cache loss', { skip: !socket }, async t => {
  const prefix = `keynest-test:${randomUUID()}:`;
  const config = { kafka: false, redis: true, redisSocket: socket, prefix };
  const admin = createClient({ socket: { path: socket }, disableOfflineQueue: true });
  admin.on('error', () => {});
  await admin.connect();
  let first = await createInfrastructure(config);
  const second = await createInfrastructure(config);
  const key = name => prefix + 'tb:v1:' + name;
  t.after(async () => {
    for await (const keys of admin.scanIterator({ MATCH: prefix + '*', COUNT: 100 })) {
      if (keys.length) await admin.del(keys);
    }
    await Promise.allSettled([first.close(), second.close()]);
    admin.destroy();
  });

  await t.test('100 concurrent requests across two clients consume exactly 10 tokens', async () => {
    const policy = { capacity: 10, windowMs: 3600000 };
    const results = await Promise.all(Array.from({ length: 100 }, (_, i) =>
      (i % 2 ? first : second).consumeRateToken('atomic', policy)));
    assert.equal(results.filter(r => r.allowed).length, 10);
    assert.ok(results.filter(r => !r.allowed).every(r => r.retryMs > 0 && r.retryMs <= 360000));
    const ttl = await admin.pTTL(key('atomic'));
    assert.ok(ttl > 3500000 && ttl <= 3600000);
    assert.equal((await second.consumeRateToken('another-scope', policy)).allowed, true);
    await first.close();
    first = await createInfrastructure(config);
    assert.equal((await first.consumeRateToken('atomic', policy)).allowed, false);
  });

  await t.test('one token refills before the full window; denied traffic does not extend TTL', async () => {
    const policy = { capacity: 2, windowMs: 1000 };
    await first.consumeRateToken('refill', policy);
    await first.consumeRateToken('refill', policy);
    assert.equal((await second.consumeRateToken('refill', policy)).allowed, false);
    const before = await admin.pTTL(key('refill'));
    await new Promise(resolve => setTimeout(resolve, 550));
    assert.equal((await second.consumeRateToken('refill', policy)).allowed, true);
    assert.equal((await second.consumeRateToken('refill', policy)).allowed, false);
    assert.ok(before > 0);
    const ttl = await admin.pTTL(key('refill'));
    for (let i = 0; i < 20; i++) assert.equal((await first.consumeRateToken('refill', policy)).allowed, false);
    assert.ok(await admin.pTTL(key('refill')) <= ttl);
    await new Promise(resolve => setTimeout(resolve, 1100));
    assert.equal(await admin.exists(key('refill')), 0);
    assert.equal((await first.consumeRateToken('refill', policy)).remaining, 1);
  });

  await t.test('NOSCRIPT reload keeps the existing bucket budget', async () => {
    const policy = { capacity: 1, windowMs: 60000 };
    assert.equal((await first.consumeRateToken('scripts', policy)).allowed, true);
    await admin.sendCommand(['SCRIPT', 'FLUSH']);
    assert.equal((await second.consumeRateToken('scripts', policy)).allowed, false);
  });

  await t.test('noeviction memory exhaustion rejects the request without local fallback', async () => {
    const original = await admin.configGet('maxmemory');
    try {
      await admin.configSet('maxmemory', '1');
      await assert.rejects(first.consumeRateToken('oom', { capacity: 1, windowMs: 1000 }), e => e.status === 503);
    } finally { await admin.configSet('maxmemory', original.maxmemory); }
    assert.equal((await first.consumeRateToken('oom', { capacity: 1, windowMs: 1000 })).allowed, true);
  });
});
