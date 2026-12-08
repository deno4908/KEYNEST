import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createPublicDataCache, createRedisPublicCache, publicCacheLimits } from '../server/public-cache.js';
import { categoriesRouter } from '../server/categories.js';
import { operationsRouter } from '../server/operations.js';

// Model the shared store for orchestration tests. Separate tests run the real
// Lua implementation against the disposable Redis supplied by CI.
function sharedFixture() {
  let now = 0, generation = 0, reads = 0, writes = 0, offline = false;
  const entries = new Map();
  const store = {
    async read(key) {
      reads++;
      if (offline) throw new Error('offline');
      const value = entries.get(key);
      return { generation, deadline: now + 10000, hit: !!value && now < value.deadline,
        value: value && JSON.parse(value.payload) };
    },
    async write(key, value, snapshot) {
      writes++;
      if (offline) throw new Error('offline');
      if (snapshot.generation !== generation || now >= snapshot.deadline) return false;
      entries.set(key, { payload: JSON.stringify(value), deadline: snapshot.deadline });
      return true;
    },
    async clear() {
      if (offline) throw new Error('offline');
      generation++;
      entries.clear();
    },
  };
  return { store, stats: () => ({ reads, writes }), clock: () => now,
    advance: value => { now = value; }, offline: value => { offline = value; } };
}

test('public payloads are shared across processes; concurrent reads coalesce without extending Redis TTL', async () => {
  const fixture = sharedFixture();
  const a = createPublicDataCache({ shared: fixture.store, now: fixture.clock });
  const b = createPublicDataCache({ shared: fixture.store, now: fixture.clock });
  let loads = 0;
  const load = async () => ({ price: ++loads });
  assert.deepEqual(await Promise.all(Array.from({ length: 20 }, () => a.get('products', load))), Array(20).fill({ price: 1 }));
  assert.equal(loads, 1);
  fixture.advance(9999);
  assert.deepEqual(await b.get('products', load), { price: 1 });
  fixture.advance(10000);
  assert.deepEqual(await b.get('products', load), { price: 2 });
  assert.equal(loads, 2);
  assert.equal(fixture.stats().writes, 2);
});

test('a mutation invalidates every process and rejects an older process publishing an in-flight result', async () => {
  const fixture = sharedFixture();
  const a = createPublicDataCache({ shared: fixture.store });
  const b = createPublicDataCache({ shared: fixture.store });
  let release, loaded;
  const started = new Promise(resolve => { loaded = resolve; });
  const old = a.get('products', () => { loaded(); return new Promise(resolve => { release = resolve; }); });
  await started;
  await b.clear();
  assert.deepEqual(await b.get('products', async () => ({ stock: 0 })), { stock: 0 });
  release({ stock: 9 });
  assert.deepEqual(await old, { stock: 9 });
  assert.deepEqual(await a.get('products', () => assert.fail('new data must remain cached')), { stock: 0 });
});

test('a local clear fences its own old load and waits for Redis invalidation before the next read', async () => {
  const fixture = sharedFixture();
  const cache = createPublicDataCache({ shared: fixture.store });
  let loaded, release;
  const started = new Promise(resolve => { loaded = resolve; });
  const old = cache.get('products', () => { loaded(); return new Promise(resolve => { release = resolve; }); });
  await started;
  const invalidated = cache.clear();
  assert.equal(await cache.get('products', async () => 'fresh'), 'fresh');
  await invalidated;
  release('obsolete');
  assert.equal(await old, 'obsolete');
  assert.equal(await cache.get('products', () => assert.fail('old value was republished')), 'fresh');
});

test('cache errors use the local read budget and failed invalidation bypasses older Redis values on recovery', async () => {
  const fixture = sharedFixture();
  const cache = createPublicDataCache({ shared: fixture.store, now: fixture.clock });
  assert.equal(await cache.get('products', async () => 'old'), 'old');
  fixture.offline(true);
  await cache.clear();
  assert.equal(await cache.get('products', async () => 'new'), 'new');
  fixture.offline(false);
  assert.equal(await cache.get('products', () => assert.fail('local fallback must coalesce')), 'new');
  fixture.advance(11000);
  assert.equal(await cache.get('products', async () => 'current'), 'current');
});

test('write failures never fail a database read; errors and private keys are not cached', async () => {
  const fixture = sharedFixture();
  const cache = createPublicDataCache({ shared: { ...fixture.store, write: async () => { throw new Error('OOM'); } } });
  assert.equal(await cache.get('products', async () => 'valid'), 'valid');
  await assert.rejects(cache.get('products', async () => { throw new Error('database error'); }), /database error/);
  assert.equal(await cache.get('products', async () => 'recovered'), 'recovered');
  for (const key of ['wallet', 'orders', 'inventory-secrets', 'auth', 'me', 'admin:overview']) {
    await assert.rejects(cache.get(key, () => assert.fail('private loader must not run')), /Only public/);
  }
});

test('Redis-disabled public cache keeps bounded local TTL caching and invalidation', async () => {
  let now = 0, loads = 0;
  const cache = createPublicDataCache({ now: () => now });
  const load = async () => ++loads;
  assert.equal(await cache.get('categories', load), 1);
  assert.equal(await cache.get('categories', load), 1);
  now = 10000;
  assert.equal(await cache.get('categories', load), 2);
  await cache.clear();
  assert.equal(await cache.get('categories', load), 3);
});

test('Redis protocol hashes cache keys, reloads missing scripts and skips oversized entries', async () => {
  const commands = [];
  let reply = ['generation', 1000, 0, ''];
  const cache = createRedisPublicCache({ prefix: 'test:public:', sendCommand: async args => {
    commands.push(args);
    if (args[0] === 'EVALSHA') throw new Error('NOSCRIPT missing');
    return reply;
  } });
  const snapshot = await cache.read('products');
  assert.equal(snapshot.deadline, 11000);
  assert.equal(snapshot.hit, false);
  assert.match(commands[0][7], /^[a-f0-9]{64}$/);
  assert.equal(commands[0][3], 'test:public:generation');
  assert.deepEqual(commands.map(c => c[0]), ['EVALSHA', 'EVAL']);
  const count = commands.length;
  assert.equal(await cache.write('products', 'a'.repeat(publicCacheLimits.maxEntryBytes), snapshot), false);
  assert.equal(commands.length, count);
  reply = ['generation', 1000, 1, 'null'];
  assert.equal((await cache.read('products')).value, null);
  reply = ['generation', 1000, 1, '{invalid'];
  await assert.rejects(cache.read('products'));
  await assert.rejects(cache.read('wallet'), /Only public/);
});

test('public category and announcement routes cache display data while admin and session routes read current state', async t => {
  const cache = createPublicDataCache();
  let categoryLoads = 0, publicLoads = 0, adminLoads = 0, sessionLoads = 0;
  const next = (req, res, next) => next();
  const auth = (req, res, next) => { req.user = { id: 'owner' }; next(); };
  const publicRead = (key, load) => cache.get(key, load);
  const app = express();
  app.use(categoriesRouter({
    categories: { list: async () => [{ name: `category-${++categoryLoads}` }] },
    auth, admin: next, limiter: () => next, store: {}, publicRead,
  }));
  app.use(operationsRouter({
    operations: {
      announcements: async admin => [{ title: admin ? `draft-${++adminLoads}` : `published-${++publicLoads}` }],
      sessions: async () => ({ version: ++sessionLoads }),
    }, auth, admin: next, limiter: () => next, publicRead,
  }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise(resolve => server.once('listening', resolve));
  const get = async path => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`);
    assert.equal(response.status, 200);
    return response.json();
  };
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await get('/categories'), [{ name: 'category-1' }]);
    assert.deepEqual(await get('/announcements'), [{ title: 'published-1' }]);
    assert.deepEqual(await get('/admin/announcements'), [{ title: `draft-${i + 1}` }]);
    assert.deepEqual(await get('/me/sessions'), { version: i + 1 });
  }
  await cache.clear();
  assert.deepEqual(await get('/categories'), [{ name: 'category-2' }]);
  assert.deepEqual(await get('/announcements'), [{ title: 'published-2' }]);
});
