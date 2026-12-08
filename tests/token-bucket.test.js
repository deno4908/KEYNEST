import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryTokenBucket, createRedisTokenBucket } from '../server/token-bucket.js';

test('burst is bounded, fractional tokens refill and the old window boundary grants no extra burst', () => {
  let time = 0;
  const take = createMemoryTokenBucket({ clock: () => time });
  const policy = { capacity: 5, windowMs: 1000 };
  for (let i = 4; i >= 0; i--) assert.deepEqual(take('client', policy),
    { allowed: true, remaining: i, retryMs: 0, resetMs: (5 - i) * 200 });
  assert.equal(take('client', policy).retryMs, 200);
  time = 199;
  assert.equal(take('client', policy).retryMs, 1);
  time = 200;
  assert.equal(take('client', policy).allowed, true);
  assert.equal(take('client', policy).allowed, false);
  time = 999;
  for (let i = 0; i < 3; i++) assert.equal(take('client', policy).allowed, true);
  assert.equal(take('client', policy).allowed, false);
  time = 1000;
  assert.equal(take('client', policy).allowed, true);
  assert.equal(take('client', policy).allowed, false);
  time = 100000;
  for (let i = 0; i < 5; i++) assert.equal(take('client', policy).allowed, true);
  assert.equal(take('client', policy).allowed, false);
});

test('denied traffic does not delay refill and a backward clock does not grant credit', () => {
  let time = 1000;
  const take = createMemoryTokenBucket({ clock: () => time });
  const policy = { capacity: 1, windowMs: 1000 };
  assert.equal(take('key', policy).allowed, true);
  time = 900;
  assert.equal(take('key', policy).allowed, false);
  time = 1999;
  for (let i = 0; i < 100; i++) assert.equal(take('key', policy).retryMs, 1);
  time = 2000;
  assert.equal(take('key', policy).allowed, true);
});

test('local storage remains bounded without evicting active limits, then reclaims expired keys', () => {
  let time = 0;
  const take = createMemoryTokenBucket({ clock: () => time, maxKeys: 2 });
  const policy = { capacity: 1, windowMs: 1000 };
  take('a', policy); take('b', policy);
  assert.throws(() => take('c', policy), e => e.status === 503);
  assert.equal(take('a', policy).allowed, false);
  time = 1000;
  assert.equal(take('c', policy).allowed, true);
});

test('Redis script reload retries only NOSCRIPT; outages, OOM and invalid replies fail closed', async () => {
  const commands = [];
  const take = createRedisTokenBucket({ sendCommand: async args => {
    commands.push(args[0]);
    if (args[0] === 'EVALSHA') throw new Error('NOSCRIPT No matching script');
    return [1, 0, 0, 1000];
  } });
  assert.equal((await take('client', { capacity: 1, windowMs: 1000 })).allowed, true);
  assert.deepEqual(commands, ['EVALSHA', 'EVAL']);
  for (const result of [new Error('OOM private redis address'), new Error('offline'), [1, -1, 0, 1000], [2, 0, 0, 1000], []]) {
    let calls = 0;
    const broken = createRedisTokenBucket({ sendCommand: async () => {
      calls++;
      if (result instanceof Error) throw result;
      return result;
    } });
    await assert.rejects(broken('key', { capacity: 1, windowMs: 1000 }), error => error.status === 503 && !error.message.includes('private'));
    assert.equal(calls, 1);
  }
});

test('invalid policies are rejected before allocating state or sending a command', async () => {
  const memory = createMemoryTokenBucket();
  const redis = createRedisTokenBucket({ sendCommand: () => assert.fail('must not contact Redis') });
  for (const policy of [{ capacity: 0, windowMs: 1000 }, { capacity: 2.5, windowMs: 1000 },
    { capacity: 1, windowMs: 0 }, { capacity: 1, windowMs: Infinity }]) {
    assert.throws(() => memory('key', policy), TypeError);
    await assert.rejects(redis('key', policy), TypeError);
  }
});
