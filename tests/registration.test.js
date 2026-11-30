import test from 'node:test';
import assert from 'node:assert/strict';
import { registerSupabase, createRegistration } from '../server/registration.js';
import { createMemoryNonceStore } from '../server/request-nonces.js';
import { accountLegal } from './helpers/legal.js';

const input = { email: 'member@example.test', name: 'Member', password: 'ExamplePass123', legal: accountLegal };
function fixture(conflicts = {}, creationError = null, deliveryError = null) {
  const calls = [];
  const store = {
    query: async (value) => value,
    profile: async () => ({ id: 'new-user', role: 'customer' }),
    client: {
      rpc: async name => name === 'signup_email_is_disposable' ? false : conflicts,
      auth: { admin: { createUser: async (value) => {
        calls.push(value);
        return { data: { user: creationError ? null : { id: 'new-user' } }, error: creationError };
      } } },
    },
  };
  const auth = { auth: { resend: async value => {
    assert.deepEqual(value, { type: 'signup', email: input.email }); return { error: deliveryError };
  }, signInWithPassword: () => assert.fail('No password session before verification') } };
  return { store, auth, calls };
}
test('registration rejects duplicate email and name before creating an account', async () => {
  for (const field of ['email', 'name']) {
    const f = fixture({ [field]: true });
    await assert.rejects(registerSupabase(f.store, f.auth, input), /đã được sử dụng/);
    assert.equal(f.calls.length, 0);
  }
});
test('registration creates an unconfirmed account, delivers signup confirmation and never logs in', async () => {
  const f = fixture();
  const result = await registerSupabase(f.store, f.auth, input);
  assert.equal(result.pending.id, 'new-user');
  assert.equal(result.sent, true);
  assert.equal(result.session, undefined);
  const { app_metadata, ...credentials } = f.calls[0];
  assert.deepEqual(credentials, {
    email: input.email, password: input.password, email_confirm: false,
    user_metadata: { name: input.name, registration_name: input.name },
  });
  assert.equal(app_metadata.legal_acceptance.version, accountLegal.version);
  assert.equal(app_metadata.legal_acceptance.account_data, true);
  assert.match(app_metadata.legal_acceptance.terms_sha256, /^[a-f0-9]{64}$/);
  assert.ok(Number.isFinite(Date.parse(app_metadata.legal_acceptance.accepted_at)));
});

test('registration never creates an Auth user without explicit current consent', async () => {
  for (const legal of [undefined, {}, { ...accountLegal, terms: false }, { ...accountLegal, account_data: false }, { ...accountLegal, version: 'old' }]) {
    const f = fixture();
    await assert.rejects(registerSupabase(f.store, f.auth, { ...input, legal }), error => [400, 409].includes(error.status));
    assert.equal(f.calls.length, 0);
  }
});
test('duplicate email returned by Auth is not reported as success', async () => {
  const f = fixture({}, { code: 'email_exists' });
  await assert.rejects(registerSupabase(f.store, f.auth, input), /Email đã được sử dụng/);
});
test('name uniqueness race is reported as conflict', async () => {
  const f = fixture({}, { code: 'unexpected_failure' });
  let count = 0;
  f.store.client.rpc = async name => name === 'signup_email_is_disposable' ? false : { name: ++count > 1 };
  await assert.rejects(registerSupabase(f.store, f.auth, input), /Tên đăng ký đã được sử dụng/);
});
test('email delivery failure leaves an unconfirmed, retryable registration without session', async () => {
  const f = fixture({}, null, { message: 'temporary auth failure' });
  const result = await registerSupabase(f.store, f.auth, input);
  assert.equal(result.pending.id, 'new-user');
  assert.equal(result.sent, false);
  assert.equal(result.session, undefined);
});

test('signup proof binds email/user/expiry and cannot become a login for an existing confirmed account', async () => {
  let now = Date.now(), confirmed = false, verifies = 0;
  const f = fixture();
  f.store.client.auth.admin.getUserById = async () => ({ data: { user: { id: 'new-user', email: input.email, email_confirmed_at: confirmed ? new Date(now).toISOString() : null } } });
  f.auth.auth.verifyOtp = async value => {
    verifies++;
    assert.equal(value.type, 'email'); assert.equal(value.email, input.email);
    if (value.token !== '123456') return { error: new Error('wrong'), data: {} };
    confirmed = true;
    return { data: { user: { id: 'new-user', email: input.email, email_confirmed_at: new Date(now).toISOString() }, session: { access_token: 'verified' } } };
  };
  const service = createRegistration({ config: { encryption: 'a'.repeat(64) }, store: f.store, makeAuthClient: () => f.auth, nonceStore: createMemoryNonceStore(), clock: () => now });
  const pending = await service.register(input);
  assert.equal(pending.verification_required, true); assert.equal(pending.user, undefined); assert.equal(pending.session, undefined);
  await assert.rejects(service.verify({ challenge: pending.challenge + 'ab', code: '123456' }));
  assert.equal(verifies, 0);
  now += 11 * 60000;
  await assert.rejects(service.verify({ challenge: pending.challenge, code: '123456' }));
  assert.equal(verifies, 0); now -= 11 * 60000;
  await assert.rejects(service.verify({ challenge: pending.challenge, code: '000000' }));
  const result = await service.verify({ challenge: pending.challenge, code: '123456' });
  assert.equal(result.session.access_token, 'verified');
  await assert.rejects(service.verify({ challenge: pending.challenge, code: '123456' }), error => error.status === 409);
  assert.equal(verifies, 2, 'confirmed accounts never reach email OTP sign-in through this receipt');
});

test('signup verification shares a five-attempt account budget across service instances and resends', async () => {
  let now = Date.now(), checks = 0;
  const f = fixture();
  f.store.client.auth.admin.getUserById = async () => ({ data: { user: { id: 'new-user', email: input.email } } });
  f.auth.auth.verifyOtp = async () => { checks++; return { error: new Error('wrong'), data: {} }; };
  const options = { config: { encryption: 'b'.repeat(64) }, store: f.store, makeAuthClient: () => f.auth,
    nonceStore: createMemoryNonceStore(() => now), clock: () => now };
  const a = createRegistration(options), b = createRegistration(options), pending = await a.register(input);
  for (let i = 0; i < 5; i++) await assert.rejects((i % 2 ? a : b).verify({ challenge: pending.challenge, code: '000000' }), error => error.status === 400);
  await assert.rejects(b.verify({ challenge: pending.challenge, code: '000000' }), error => error.status === 429);
  assert.equal(checks, 5);
  now += 120001;
  await assert.rejects(a.verify({ challenge: pending.challenge, code: '000000' }), error => error.status === 400);
  assert.equal(checks, 6);
});
