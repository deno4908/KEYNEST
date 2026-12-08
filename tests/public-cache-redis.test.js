// Explicit disposable test Redis only. Never load application .env credentials.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createClient } from 'redis';
import { createInfrastructure } from '../server/infrastructure.js';
import { createPublicDataCache, createRedisPublicCache } from '../server/public-cache.js';

const socket = process.env.REDIS_TEST_SOCKET;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
test('real Redis: shared public cache, bounded payloads, invalidation and rate-limit isolation', { skip: !socket }, async t => {
  const prefix = `keynest-cache-test:${randomUUID()}:`;
  const config = { kafka: false, redis: true, redisSocket: socket, prefix, cacheNamespace: 'catalog' };
  const admin = createClient({ socket: { path: socket }, disableOfflineQueue: true });
  admin.on('error', () => {});
  await admin.connect();
  const first = await createInfrastructure(config);
  const second = await createInfrastructure(config);
  const a = createPublicDataCache({ shared: first.publicCache });
  const b = createPublicDataCache({ shared: second.publicCache });
  const sharedPrefix = `${prefix}public:v1:catalog:`;
  t.after(async () => {
    for await (const keys of admin.scanIterator({ MATCH: prefix + '*', COUNT: 100 })) {
      if (keys.length) await admin.del(keys);
    }
    await Promise.allSettled([first.close(), second.close()]);
    admin.destroy();
  });
  const cacheWith = (name, limits) => createRedisPublicCache({
    prefix: prefix + name + ':', limits, sendCommand: args => admin.sendCommand(args),
  });

  await t.test('two clients share JSON payloads, including a cached missing product', async () => {
    let loads = 0;
    const load = async () => ({ price: ++loads, title: 'Sản phẩm' });
    assert.deepEqual(await a.get('products', load), { price: 1, title: 'Sản phẩm' });
    assert.deepEqual(await b.get('products', load), { price: 1, title: 'Sản phẩm' });
    assert.equal(loads, 1);
    assert.equal(await a.get('product:missing', async () => null), null);
    assert.equal(await b.get('product:missing', () => assert.fail('null was not cached')), null);
  });

  await t.test('another client invalidates and fences an older in-flight database load', async () => {
    await a.clear();
    let loaded, release;
    const started = new Promise(resolve => { loaded = resolve; });
    const old = a.get('products', () => { loaded(); return new Promise(resolve => { release = resolve; }); });
    await started;
    await b.clear();
    assert.equal(await b.get('products', async () => 'current'), 'current');
    release('obsolete');
    await old;
    assert.equal(await a.get('products', () => assert.fail('old value replaced current payload')), 'current');
  });

  await t.test('loss of Redis cache keys creates a new generation and rejects old writers', async () => {
    const old = await first.publicCache.read('banners');
    await admin.del(['generation', 'pages', 'expiry', 'bytes'].map(name => sharedPrefix + name));
    const current = await second.publicCache.read('banners');
    assert.notEqual(current.generation, old.generation);
    assert.equal(await second.publicCache.write('banners', 'current', current), true);
    assert.equal(await first.publicCache.write('banners', 'obsolete', old), false);
    assert.equal((await first.publicCache.read('banners')).value, 'current');
  });

  await t.test('clearing the cache preserves other namespaces and rate-limit budgets', async () => {
    const other = cacheWith('another-database');
    const snapshot = await other.read('products');
    await other.write('products', 'another database', snapshot);
    const policy = { capacity: 1, windowMs: 3600000 };
    assert.equal((await first.consumeRateToken('cache-isolation', policy)).allowed, true);
    await a.clear();
    assert.equal((await second.consumeRateToken('cache-isolation', policy)).allowed, false);
    assert.equal((await other.read('products')).value, 'another database');
    assert.equal((await first.publicCache.read('banners')).hit, false);
  });

  await t.test('entry count, UTF-8 bytes and replacements stay within the payload budget', async () => {
    const limits = { ttlMs: 5000, maxEntries: 2, maxBytes: 90, maxEntryBytes: 75 };
    const cache = cacheWith('bounds', limits);
    const put = async (key, value, offset = 0) => {
      const snapshot = await cache.read(key);
      return cache.write(key, value, { ...snapshot, deadline: snapshot.deadline + offset });
    };
    await put('products', 'a'.repeat(10), -2000);
    await put('categories', 'b'.repeat(10), -1000);
    await put('banners', 'c'.repeat(10));
    assert.equal((await cache.read('products')).hit, false, 'earliest expiry is evicted at the entry cap');
    assert.equal(await admin.hLen(prefix + 'bounds:pages'), 2);
    await put('banners', 'đ'.repeat(30));
    assert.equal(Number(await admin.get(prefix + 'bounds:bytes')), 74, 'replacement subtracts the old UTF-8 payload');
    await put('promotions', 'd'.repeat(50));
    const payloads = Object.values(await admin.hGetAll(prefix + 'bounds:pages'));
    const bytes = payloads.reduce((sum, value) => sum + Buffer.byteLength(value), 0);
    assert.ok(payloads.length <= limits.maxEntries && bytes <= limits.maxBytes);
    assert.equal(Number(await admin.get(prefix + 'bounds:bytes')), bytes);
    assert.equal((await cache.read('promotions')).hit, true);
    assert.equal(await put('announcements', 'x'.repeat(75)), false, 'JSON entry above the individual cap is skipped');
    assert.equal((await cache.read('announcements')).hit, false);
  });

  await t.test('reads do not extend TTL; expired or slow loads cannot repopulate old data', async () => {
    const limits = { ttlMs: 300, maxEntries: 2, maxBytes: 200, maxEntryBytes: 100 };
    const cache = cacheWith('expiry', limits);
    const snapshot = await cache.read('products');
    assert.equal(await cache.write('products', 'cached', snapshot), true);
    const ttl = await admin.pTTL(prefix + 'expiry:pages');
    assert.equal((await cache.read('products')).value, 'cached');
    assert.ok(await admin.pTTL(prefix + 'expiry:pages') <= ttl);
    await sleep(350);
    assert.equal((await cache.read('products')).hit, false);
    assert.equal(await admin.exists(prefix + 'expiry:pages'), 0);
    assert.equal(await admin.exists(prefix + 'expiry:bytes'), 0);
    assert.equal(await cache.write('products', 'slow obsolete result', snapshot), false);
    const current = await cache.read('products');
    await cache.write('products', 'new', current);
    assert.equal((await cache.read('products')).value, 'new');
  });

  await t.test('NOSCRIPT reloads cache scripts while preserving values and rate tokens', async () => {
    assert.equal(await a.get('categories', async () => 'retained'), 'retained');
    await admin.sendCommand(['SCRIPT', 'FLUSH']);
    assert.equal(await b.get('categories', () => assert.fail('payload lost with script cache')), 'retained');
    assert.equal((await second.consumeRateToken('cache-isolation', { capacity: 1, windowMs: 3600000 })).allowed, false);
  });

  await t.test('optional cache falls back on OOM while the rate limiter still fails closed', async () => {
    const original = await admin.configGet('maxmemory');
    try {
      await admin.configSet('maxmemory', '1');
      const fallback = createPublicDataCache({ shared: first.publicCache });
      let loads = 0;
      assert.equal(await fallback.get('products', async () => ++loads), 1);
      assert.equal(await fallback.get('products', async () => ++loads), 1);
      await assert.rejects(first.consumeRateToken('cache-oom', { capacity: 1, windowMs: 60000 }), error => error.status === 503);
    } finally { await admin.configSet('maxmemory', original.maxmemory); }
    assert.equal((await first.consumeRateToken('cache-oom', { capacity: 1, windowMs: 60000 })).allowed, true);
  });
});
