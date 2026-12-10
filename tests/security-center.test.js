import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createSecurityCenter, canonicalIp, idsEventInput, securitySettingsInput } from '../server/security-center.js';
import { demoPasswordPolicy, applyPasswordPolicy } from '../server/password-expiry.js';
import { createSecurityEmailWorker, renderSecurityAlert } from '../server/security-alerts.js';

test('password expiry uses activation grace, days, current password timestamp and verified OAuth exemption', () => {
  const now = Date.now(), ago = new Date(now - 2 * 86400000).toISOString();
  const store = { db: { users: [{ id: 'u', password_changed_at: ago }], security_settings: {
    password_expiry_enabled: true, password_max_age_days: 1, password_activated_at: ago } } };
  const policy = demoPasswordPolicy(store, 'u', now);
  assert.equal(policy.expired, true);
  const req = { user: { id: 'u' }, passwordPolicy: policy, method: 'POST', originalUrl: '/api/orders' };
  assert.throws(() => applyPasswordPolicy(req), error => error.code === 'PASSWORD_EXPIRED' && error.status === 403);
  for (const [method, path] of [['GET', '/api/me'], ['GET', '/api/me/password-policy'], ['POST', '/api/me/password']])
    assert.doesNotThrow(() => applyPasswordPolicy({ ...req, method, originalUrl: path }));
  const oauth = `header.${Buffer.from(JSON.stringify({ amr: [{ method: 'oauth' }] })).toString('base64url')}.signature`;
  const social = { ...req, authToken: oauth };
  applyPasswordPolicy(social); assert.equal(social.user.password_expired, false);
  store.db.security_settings.password_activated_at = new Date(now).toISOString();
  assert.equal(demoPasswordPolicy(store, 'u', now).expired, false);
  store.db.security_settings.password_activated_at = ago;
  store.db.security_settings.password_max_age_days = 3;
  assert.equal(demoPasswordPolicy(store, 'u', now).expired, false);
});

test('zero days expires the old password once, clears its deadline after rotation and preserves OAuth exemption', () => {
  const activated = Date.now(), stamp = new Date(activated).toISOString();
  const store = { db: { users: [{ id: 'u', password_changed_at: stamp }], security_settings: {
    password_expiry_enabled: true, password_max_age_days: 0, password_activated_at: stamp,
    ids_email_enabled: true, ids_threshold: 20, ids_window_seconds: 300, ids_email_cooldown_minutes: 60 } } };
  const { password_activated_at, ...settings } = store.db.security_settings;
  assert.equal(securitySettingsInput.safeParse(settings).success, true);
  for (const days of [-1, 366, 0.5])
    assert.equal(securitySettingsInput.safeParse({ ...settings, password_max_age_days: days }).success, false);
  const immediate = demoPasswordPolicy(store, 'u', activated);
  assert.equal(immediate.expired, true); assert.equal(immediate.expires_at, stamp);
  const oauth = `header.${Buffer.from(JSON.stringify({ amr: [{ method: 'oauth' }] })).toString('base64url')}.signature`;
  const social = { user: { id: 'u' }, authToken: oauth, passwordPolicy: immediate, method: 'GET', originalUrl: '/api/orders' };
  applyPasswordPolicy(social);
  assert.equal(social.user.password_expired, false); assert.equal(social.user.password_expires_at, null);
  store.db.security_settings.password_expiry_enabled = false;
  assert.equal(demoPasswordPolicy(store, 'u', activated).expired, false);
  store.db.security_settings.password_expiry_enabled = true;
  store.db.users[0].password_changed_at = new Date(activated + 1).toISOString();
  const rotated = demoPasswordPolicy(store, 'u', activated + 86400000);
  assert.equal(rotated.expired, false); assert.equal(rotated.expires_at, null);
});

test('IDS aggregates safe metadata, ignores spoofed headers, bounds IP cardinality, and deduplicates retry snapshots', async () => {
  let now = Date.now();
  const store = { db: { users: [] }, save() {}, audit() {} };
  const center = createSecurityCenter({ store, config: {}, clock: () => now });
  const req = { ip: '::ffff:192.0.2.14', originalUrl: '/api/admin/inventory/private-id?token=do-not-store',
    headers: { 'x-forwarded-for': '203.0.113.77', authorization: 'secret' }, body: { password: 'private' } };
  for (let i = 0; i < 6; i++) {
    const res = new EventEmitter(); res.statusCode = 403;
    center.observe(req, res, () => {}); res.emit('finish');
  }
  await center.flush();
  assert.equal(store.db.ids_incidents.length, 1);
  const incident = store.db.ids_incidents[0];
  assert.equal(incident.ip, '192.0.2.14'); assert.equal(incident.score, 24); assert.equal(incident.status, 'open');
  assert.doesNotMatch(JSON.stringify(store.db.ids_events), /do-not-store|private-id|203\.0\.113\.77|password|secret/);
  await center.record([store.db.ids_events[0]].map(({ incident_id, created_at, ...event }) => event));
  assert.equal(incident.score, 24);
  now += 301000;
  center.enqueue(req, 'auth_failure'); await center.flush();
  assert.equal(incident.score, 4); assert.equal(incident.status, 'watching');
  assert.equal(canonicalIp('not-an-ip'), null); assert.equal(canonicalIp('192.0.2.1/24'), null);
  assert.equal(canonicalIp('2001:0db8::0001'), '2001:db8::1');
  assert.equal(idsEventInput.safeParse({ ...store.db.ids_events[0], password: 'no' }).success, false);
});

test('IDS failed batch is retried with the same IDs and never blocks the request', async () => {
  let now = Date.now(), calls = 0; const batches = [];
  const center = createSecurityCenter({ config: {}, clock: () => now, logger: { error() {} }, store: { client: { rpc: async (name, input) => {
    if (name === 'prune_ids_events') return { data: null };
    batches.push(input.p_events); return ++calls === 1 ? { error: { code: 'OFFLINE' } } : { data: 1 };
  } } } });
  center.enqueue({ ip: '192.0.2.1', originalUrl: '/api/auth/login' }, 'auth_failure');
  await center.flush(); await center.flush(); assert.equal(calls, 1);
  now += 60001; await center.flush(); assert.equal(calls, 2);
  assert.equal(batches[0][0].id, batches[1][0].id);
});

test('IDS bounds pending groups under many-IP traffic before allocating database work', async () => {
  const store = { db: { users: [] }, save() {}, audit() {} };
  const center = createSecurityCenter({ store, config: {} });
  for (let i = 0; i < 2200; i++) center.enqueue({ ip: `198.51.${Math.floor(i / 256)}.${i % 256}`, originalUrl: '/api/orders' }, 'rate_limit');
  for (let i = 0; i < 23; i++) await center.flush();
  assert.equal(store.db.ids_events.length, 2000);
});

test('security email uses active admin claim payload, stable idempotency and fenced acknowledgements', async () => {
  const payload = { ip: '192.0.2.1', score: 24, event_count: 6, signals: { auth_failure: 6 }, rule_ids: [], email: 'admin@example.test', private: 'must-not-leak' };
  assert.doesNotMatch(JSON.stringify(renderSecurityAlert(payload, 'https://keynest.store')), /must-not-leak/);
  for (const ok of [true, false]) {
    let first = true, ack;
    const config = { mode: 'supabase', origin: 'https://keynest.store', securityEmails: { enabled: true, apiKey: 'fixture', sender: 'store@example.test' } };
    const store = { query: async v => v, client: { rpc: async (name, input) => {
      if (name === 'claim_security_alert_email') { if (!first) return []; first = false; return [{ id: 'job', claim_token: 'lease', payload }]; }
      ack = input; return true;
    } } };
    await createSecurityEmailWorker({ store, config, logger: { error() {} }, fetcher: async (_, options) => {
      const mail = JSON.parse(options.body); assert.equal(mail.to[0].email, payload.email); assert.equal(mail.headers.idempotencyKey, 'job');
      return { ok, status: ok ? 201 : 429, json: async () => ({}) };
    } }).tick();
    assert.equal(ack.p_claim, 'lease'); assert.equal(ack.p_sent, ok);
  }
});

test('IDS mail created after an idle poll is sent on the next five-second poll; outages retain backoff', async () => {
  let now = 0, queued = false, broken = false, claims = 0, sent = 0;
  const worker = createSecurityEmailWorker({
    config: { mode: 'supabase', origin: 'https://keynest.store', securityEmails: { enabled: true, apiKey: 'fixture', sender: 'store@example.test' } },
    monotonicNow: () => now, logger: { error() {} },
    store: { query: async v => v, client: { rpc: async name => {
      if (name !== 'claim_security_alert_email') return true;
      claims++;
      if (broken) throw new Error('unavailable');
      if (!queued) return [];
      queued = false;
      return [{ id: 'job', claim_token: 'lease', payload: { ip: '192.0.2.1', email: 'admin@example.test', signals: {} } }];
    } } },
    fetcher: async () => { sent++; return { ok: true, json: async () => ({}) }; },
  });
  await worker.tick();
  queued = true;
  now = 4999; await worker.tick(); assert.equal(claims, 1); assert.equal(sent, 0);
  now = 5000; await worker.tick(); assert.equal(sent, 1);
  broken = true;
  now = 10000; await worker.tick(); const afterFailure = claims;
  now = 15000; await worker.tick(); assert.equal(claims, afterFailure);
  broken = false; now = 70000; await worker.tick(); assert.equal(claims, afterFailure + 1);
});
