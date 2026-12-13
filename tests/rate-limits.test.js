import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createApiLimits } from '../server/rate-limits.js';
import { createMemoryTokenBucket } from '../server/token-bucket.js';

async function fixture(t, { clock = () => 0 } = {}) {
  const app = express();
  const limits = createApiLimits({ consume: createMemoryTokenBucket({ clock }) });
  let parsed = 0;
  app.use('/api', limits.early);
  app.use(express.json({ limit: '100kb', inflate: false, verify: () => { parsed++; } }));
  // Test auth maps fixed session credentials to identities. User IDs/XFF in
  // arbitrary headers/bodies must never be used by the limiter as identity.
  app.use((req, res, next) => {
    const id = { 'session-a': 'a', 'session-b': 'b' }[req.headers.authorization];
    if (id) req.user = { id };
    next();
  });
  app.use('/api', limits.authenticated);
  app.use('/api', (req, res) => {
    if (req.path.toLowerCase().startsWith('/webhooks/')) return res.sendStatus(401);
    res.json({ ok: true });
  });
  app.use((err, req, res, next) => res.status(err.status || 500).json({ error: err.type }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  return {
    parsed: () => parsed,
    request: (path, { method = 'POST', user = 'a', body = '{}', headers = {} } = {}) => fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `session-${user}`, ...headers },
      ...(['GET', 'HEAD'].includes(method) ? {} : { body }),
    }),
  };
}

async function limited(response) {
  assert.equal(response.status, 429);
  const body = await response.json();
  assert.equal(body.code, 'RATE_LIMITED');
  assert.ok(body.retry_after > 0);
  assert.equal(Number(response.headers.get('Retry-After')), body.retry_after);
  assert.ok(response.headers.get('RateLimit'));
}

test('login throttle runs before JSON parsing and cannot be reset with XFF or a forged user ID', async t => {
  const { request, parsed } = await fixture(t);
  for (let i = 0; i < 20; i++) {
    assert.equal((await request('/auth/login', { user: `forged-${i}`,
      headers: { 'X-Forwarded-For': `198.51.100.${i + 1}`, 'X-User-ID': `user-${i}` },
    })).status, 200);
  }
  assert.equal(parsed(), 20);
  await limited(await request('/AUTH/LOGIN/', { body: '{malformed', headers: { 'X-User-ID': 'another-user' } }));
  assert.equal(parsed(), 20);
  assert.equal((await request('/auth/logout')).status, 200);
  assert.equal((await request('/auth/refresh')).status, 200);
  assert.equal((await request('/auth/mfa/status', { method: 'GET' })).status, 200);
});

test('registration and forgot-password have separate tighter budgets', async t => {
  const { request } = await fixture(t);
  for (let i = 0; i < 5; i++) assert.equal((await request('/auth/register')).status, 200);
  await limited(await request('/AUTH/REGISTER/'));
  // Registration exhaustion must not lock out password login or recovery.
  assert.equal((await request('/auth/login')).status, 200);
  for (let i = 0; i < 5; i++) assert.equal((await request('/auth/forgot')).status, 200);
  await limited(await request('/AUTH/FORGOT/'));
});

test('recovery verification and reset share a budget that cannot be reset by switching endpoints', async t => {
  const { request } = await fixture(t);
  for (let i = 0; i < 10; i++) {
    assert.equal((await request(i % 2 ? '/auth/reset' : '/auth/reset/verify')).status, 200);
  }
  await limited(await request('/AUTH/RESET/VERIFY/'));
  assert.equal((await request('/auth/login')).status, 200);
});

test('withdrawal budget spans IDs and casing, isolates verified users behind one IP, ignores forged IDs', async t => {
  const { request } = await fixture(t);
  for (let i = 0; i < 5; i++) assert.equal((await request('/seller/withdrawals')).status, 200);
  await limited(await request('/SELLER/WITHDRAWALS/', { headers: { 'X-User-ID': 'b' }, body: '{"user_id":"b"}' }));
  assert.equal((await request('/seller/withdrawals', { user: 'b' })).status, 200);
  assert.equal((await request('/seller/overview', { method: 'GET' })).status, 200);
});

test('financial admin actions share one budget, while profile and general admin writes remain separate', async t => {
  const { request } = await fixture(t);
  for (let i = 0; i < 10; i++) {
    const paths = [`/admin/orders/${i}/refund`, `/admin/reconcile/${i}`, `/admin/sellers/withdrawals/${i}`];
    assert.equal((await request(paths[i % paths.length])).status, 200);
  }
  await limited(await request('/ADMIN/ORDERS/new-id/REFUND/'));
  assert.equal((await request('/admin/products')).status, 200);
  assert.equal((await request('/me', { method: 'PATCH' })).status, 200);
  assert.equal((await request('/admin/orders/new-id/refund', { user: 'b' })).status, 200);
});

test('payment status allows normal QR polling, shares quota across IDs and counts HEAD', async t => {
  let now = 0;
  const { request } = await fixture(t, { clock: () => now });
  for (let i = 0; i < 60; i++) {
    assert.equal((await request(`/payments/${i}`, { method: i % 2 ? 'HEAD' : 'GET' })).status, 200);
  }
  // Refill one general token while the account's 60/minute bucket still has
  // less than one token. This checks the payment policy independently.
  now = 500;
  const blocked = await request('/PAYMENTS/another-id/', { method: 'GET' });
  await limited(blocked);
  assert.ok(blocked.headers.get('RateLimit').includes('"payment-status-user";r=0'));
  now = 1000;
  assert.equal((await request('/payments/another-id', { method: 'GET', user: 'b' })).status, 200);
  assert.equal((await request('/auth/logout')).status, 200);
});

test('early IP budget bounds auth work even when the attacker rotates valid accounts', async t => {
  const { request, parsed } = await fixture(t);
  for (let i = 0; i < 30; i++) {
    // General middleware has not authenticated the caller yet.
    await request('/seller/withdrawals', { user: i % 2 ? 'a' : 'b' });
  }
  assert.equal(parsed(), 30);
  await limited(await request('/seller/withdrawals', { user: 'b', body: '{invalid' }));
  assert.equal(parsed(), 30);
});

test('general exhaustion leaves session control and authenticated webhooks in independent buckets', async t => {
  const { request, parsed } = await fixture(t);
  for (let i = 0; i < 60; i++) assert.equal((await request('/unknown', { body: '{invalid' })).status, 400);
  assert.equal(parsed(), 60);
  await limited(await request('/unknown', { body: '{invalid' }));
  assert.equal(parsed(), 60);
  for (const path of ['/auth/logout', '/auth/refresh', '/auth/mfa/verify', '/auth/admin-otp/verify']) {
    assert.equal((await request(path)).status, 200);
  }
  assert.equal((await request('/auth/admin-otp/status', { method: 'GET' })).status, 200);
  // Rate-limit separation must not turn webhook credentials into optional input.
  assert.equal((await request('/webhooks/pay2s')).status, 401);
  assert.equal((await request('/WEBHOOKS/SEPAY/')).status, 401);
  await limited(await request('/webhooks/pay2s', { method: 'GET' }));
});

test('general bucket permits a 60-request burst, refills every 500ms and caps saved credit at 60', async t => {
  let now = 0;
  const { request } = await fixture(t, { clock: () => now });
  for (let i = 0; i < 60; i++) {
    const response = await request('/products', { method: 'GET' });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('RateLimit-Policy'), '"general";q=60;w=30');
  }
  await limited(await request('/products', { method: 'GET' }));
  now = 499;
  await limited(await request('/products', { method: 'GET' }));
  now = 500;
  assert.equal((await request('/products', { method: 'GET' })).status, 200);
  await limited(await request('/products', { method: 'GET' }));
  now = 1000;
  assert.equal((await request('/products', { method: 'GET' })).status, 200);
  await limited(await request('/products', { method: 'GET' }));
  now = 60000;
  for (let i = 0; i < 60; i++) assert.equal((await request('/products', { method: 'GET' })).status, 200);
  await limited(await request('/products', { method: 'GET' }));
});

test('Studio checks have 600 independent IP tokens and still reject excess despite forged forwarding headers', async t => {
  const { request } = await fixture(t);
  for (let i = 0; i < 60; i++) assert.equal((await request('/products', { method: 'GET' })).status, 200);
  await limited(await request('/products', { method: 'GET' }));
  for (let i = 0; i < 600; i++) {
    const response = await request('/studio-gate/check', { method: i % 2 ? 'HEAD' : 'GET' });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('RateLimit-Policy'), /"studio-gate";q=600;w=60/);
  }
  await limited(await request('/studio-gate/check', { method: 'GET', headers: { 'X-Forwarded-For': '192.0.2.88' } }));
  await limited(await request('/studio-gate/check', { method: 'POST' }));
});

test('tokens refill gradually and storage errors fail closed before business work', async t => {
  const app = express();
  let now = 0;
  const { limiter } = createApiLimits({ consume: createMemoryTokenBucket({ clock: () => now }) });
  app.get('/short', limiter(2, 1000, 'short-window'), (req, res) => res.sendStatus(200));
  let business = 0;
  const unavailable = createApiLimits({ consume: async () => { throw new Error('storage unavailable'); } });
  app.use('/api', unavailable.early, (req, res) => { business++; res.sendStatus(200); });
  app.use((err, req, res, next) => res.sendStatus(503));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(base + '/short')).status, 200);
  assert.equal((await fetch(base + '/short')).status, 200);
  assert.equal((await fetch(base + '/short')).status, 429);
  now = 499;
  await limited(await fetch(base + '/short'));
  now = 500;
  assert.equal((await fetch(base + '/short')).status, 200);
  assert.equal((await fetch(base + '/short')).status, 429);
  assert.equal((await fetch(base + '/api/orders')).status, 503);
  assert.equal(business, 0);
});

test('middleware hashes identities, uses the IPv6 subnet and namespaces policy changes', async t => {
  const keys = [];
  const { limiter } = createApiLimits({ consume: async (key, policy) => {
    keys.push(key);
    return { allowed: true, remaining: policy.capacity - 1, retryMs: 0, resetMs: 1 };
  } });
  const run = async (ip, capacity) => {
    let error;
    await limiter(capacity, 1000, 'identity')({ ip }, { append() {} }, e => { error = e; });
    assert.equal(error, undefined);
  };
  await run('2001:db8:abcd:1234::1', 5);
  await run('2001:db8:abcd:1234::2', 5);
  await run('2001:db8:abcd:1234::2', 6);
  assert.equal(keys[0], keys[1]);
  assert.notEqual(keys[1], keys[2]);
  assert.match(keys[0], /^identity:5:1000:[a-f0-9]{64}$/);
});
