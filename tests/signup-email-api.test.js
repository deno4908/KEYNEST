import test from 'node:test';
import assert from 'node:assert/strict';
import { createDisposableDomainLookup } from '../server/signup-email-api.js';
import { assertSignupEmailAllowed } from '../server/signup-email-policy.js';
import { registerSupabase, createRegistration } from '../server/registration.js';
import { createMemoryNonceStore } from '../server/request-nonces.js';
import { accountLegal } from './helpers/legal.js';

test('the free lookup sends only a canonical domain to the fixed endpoint and parses documented verdicts', async () => {
  let now = 0, calls = 0;
  const values = ['true', 'false', true, false];
  const check = createDisposableDomainLookup({ clock: () => now, fetcher: async (url, options) => {
    assert.equal(url.origin, 'https://disposable.debounce.io');
    assert.equal(url.pathname, '/');
    assert.deepEqual([...url.searchParams], [['email', `provider-${calls}.example`]]);
    assert.equal(options.method, 'GET'); assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit'); assert.deepEqual(options.headers, { Accept: 'application/json' });
    assert.ok(options.signal instanceof AbortSignal);
    return Response.json({ disposable: values[calls++] });
  } });
  for (const invalid of [null, '', 'user@example.com', 'DOMAIN.com', 'example.com/path', 'example.com?email=user@other.com', 'localhost'])
    assert.equal(await check(invalid), null);
  assert.equal(calls, 0);
  for (let i = 0; i < 4; i++) {
    now += 1001;
    assert.equal(await check(`provider-${i}.example`), i % 2 === 0);
  }
  assert.equal(calls, 4);
});

test('parallel requests share one lookup and cached blocked/safe verdicts expire independently', async () => {
  let now = 0, calls = 0, release;
  const check = createDisposableDomainLookup({ clock: () => now, fetcher: async () => {
    calls++;
    await new Promise(resolve => { release = resolve; });
    return Response.json({ disposable: calls === 1 });
  } });
  const a = check('temporary.example'), b = check('temporary.example');
  await Promise.resolve(); assert.equal(calls, 1); release();
  assert.deepEqual(await Promise.all([a, b]), [true, true]);
  now += 3600001;
  assert.equal(await check('temporary.example'), true); assert.equal(calls, 1);
  const safe = check('safe.example'); await Promise.resolve(); release();
  assert.equal(await safe, false);
  now += 3599999;
  assert.equal(await check('safe.example'), false); assert.equal(calls, 2);
  now += 2;
  const expiredSafe = check('safe.example'); await Promise.resolve(); release(); await expiredSafe;
  assert.equal(calls, 3);
  now += 6 * 3600000;
  const expiredBlocked = check('temporary.example'); await Promise.resolve(); release(); await expiredBlocked;
  assert.equal(calls, 4);
});

test('invalid responses, HTTP failures, redirects and transport errors fall back without caching a safe verdict', async () => {
  const failures = [
    () => new Response('{}', { status: 429 }),
    () => new Response('{}', { status: 503 }),
    () => new Response('{}', { status: 302, headers: { Location: 'https://untrusted.example' } }),
    () => new Response('not-json'),
    () => Response.json({ disposable: 'unknown' }),
    () => Response.json({ disposable: 0 }),
    () => new Response('x'.repeat(1025)),
    () => { throw new Error('raw provider details must stay private'); },
  ];
  for (const failure of failures) {
    let now = 0, calls = 0;
    const check = createDisposableDomainLookup({ clock: () => now, fetcher: () => {
      calls++; return calls === 1 ? failure() : Response.json({ disposable: true });
    } });
    assert.equal(await check('retry.example'), null);
    assert.equal(await check('retry.example'), null); assert.equal(calls, 1);
    now = 20000;
    assert.equal(await check('different.example'), null); assert.equal(calls, 1);
    now = 60001;
    assert.equal(await check('retry.example'), true); assert.equal(calls, 2);
  }
});

test('timeouts abort the provider and the cache, call rate and in-flight work stay bounded', async () => {
  let now = 0, calls = 0, aborted = false;
  const timeout = createDisposableDomainLookup({ clock: () => now, timeoutMs: 25, fetcher: (url, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => { aborted = true; reject(signal.reason); }, { once: true });
  }) });
  assert.equal(await timeout('slow.example'), null); assert.equal(aborted, true);
  const releases = [];
  const busy = createDisposableDomainLookup({ clock: () => now, fetcher: async () => {
    calls++; await new Promise(resolve => releases.push(resolve)); return Response.json({ disposable: false });
  } });
  const pending = [];
  for (let i = 0; i < 4; i++) {
    pending.push(busy(`busy-${i}.example`)); await Promise.resolve();
    assert.equal(await busy(`too-soon-${i}.example`), null);
    now += 1001;
  }
  assert.equal(await busy('capacity.example'), null); assert.equal(calls, 4);
  releases.forEach(release => release()); await Promise.all(pending);
  let cacheCalls = 0;
  const bounded = createDisposableDomainLookup({ clock: () => now, fetcher: async () => { cacheCalls++; return Response.json({ disposable: false }); } });
  for (let i = 0; i < 1025; i++) { now += 1001; await bounded(`cache-${i}.example`); }
  now += 1001;
  await bounded('cache-0.example'); assert.equal(cacheCalls, 1026, 'oldest entry was evicted');
});

function policyStore({ blocked = false, rules = [] } = {}) {
  return { query: async value => value, client: {
    rpc: async name => { if (name === 'registration_conflicts') return {}; assert.equal(name, 'signup_email_is_disposable'); return blocked; },
    from: table => {
      assert.equal(table, 'signup_email_domains');
      return { select: fields => {
        assert.equal(fields, 'domain,blocked');
        return { in: async (field, domains) => { assert.equal(field, 'domain'); assert.ok(domains.includes('new-provider.example')); return rules; } };
      } };
    },
  } };
}

test('database blocks remain authoritative and remote detections honor explicit allow rules', async () => {
  const email = 'person@new-provider.example';
  let calls = 0;
  const remote = async domain => { assert.equal(domain, 'new-provider.example'); calls++; return true; };
  await assert.rejects(assertSignupEmailAllowed(policyStore({ blocked: true }), email, remote), error => error.code === 'DISPOSABLE_EMAIL');
  assert.equal(calls, 0);
  await assert.rejects(assertSignupEmailAllowed(policyStore(), email, remote), error => error.code === 'DISPOSABLE_EMAIL');
  await assertSignupEmailAllowed(policyStore(), email, async () => null);
  await assertSignupEmailAllowed(policyStore(), email, async () => false);
  await assertSignupEmailAllowed(policyStore({ rules: [{ domain: 'new-provider.example', blocked: false }] }), email, remote);
  await assert.rejects(assertSignupEmailAllowed(policyStore({ rules: [{ domain: 'unexpected.example', blocked: false }] }), email, remote), error => error.status === 503);
  await assert.rejects(assertSignupEmailAllowed(policyStore({ blocked: null }), email, remote), error => error.status === 503);
});

test('a remote disposable verdict stops account creation and email delivery, including pending resend and OTP verification', async () => {
  const email = 'person@new-provider.example';
  const store = policyStore();
  store.client.auth = { admin: {
    createUser: async () => ({ data: { user: { id: 'pending-user', email } } }),
    getUserById: async () => ({ data: { user: { id: 'pending-user', email } } }),
  } };
  const auth = { auth: {
    resend: async () => ({}),
    verifyOtp: () => assert.fail('Remote-blocked signup reached OTP verification'),
  } };
  let remoteBlocked = false;
  const checkDomain = async () => remoteBlocked;
  const registration = createRegistration({ config: { encryption: 'b'.repeat(64) }, store, makeAuthClient: () => auth,
    nonceStore: createMemoryNonceStore(), checkDomain });
  const pending = await registration.register({ email, name: 'Pending', password: 'ExamplePass123!', legal: accountLegal });
  remoteBlocked = true;
  store.client.auth.admin.createUser = () => assert.fail('Remote-blocked signup created an account');
  auth.auth.resend = () => assert.fail('Remote-blocked signup sent an email');
  for (const operation of [
    () => registerSupabase(store, auth, { email, name: 'Pending', password: 'ExamplePass123!', legal: accountLegal }, checkDomain),
    () => registration.resend(email),
    () => registration.verify({ challenge: pending.challenge, code: '123456' }),
  ]) await assert.rejects(operation(), error => error.code === 'DISPOSABLE_EMAIL');
});
