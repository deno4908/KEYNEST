import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
process.env.NODE_ENV = 'test'; process.env.APP_MODE = 'demo'; process.env.TRUST_PROXY = '0';
const dir = mkdtempSync(join(tmpdir(), 'keynest-security-center-'));
process.env.DEMO_DATA_PATH = join(dir, 'store.json');
const { app, store, securityCenter } = await import('../server/index.js');

test('security admin authorization, policy edits, expired API gate, password change and old-session revocation', async t => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  t.after(async () => {
    await new Promise(r => server.close(r));
    assert.ok(resolve(dir).startsWith(resolve(tmpdir()) + sep + 'keynest-security-center-'));
    rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  async function request(path, method = 'GET', body, cookie = '') {
    const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json',
      Origin: 'http://127.0.0.1:5173', 'X-App-Request': 'keynest', Cookie: cookie }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json(), cookie: response.headers.getSetCookie().map(v => v.split(';')[0]).join('; ') };
  }
  const admin = await request('/auth/login', 'POST', { email: 'admin@keynest.local', password: 'Admin123!' });
  const customer = await request('/auth/login', 'POST', { email: 'student@keynest.local', password: 'Student123!' });
  assert.equal((await request('/admin/security')).status, 401);
  assert.equal((await request('/admin/security', 'GET', null, customer.cookie)).status, 403);
  const dashboard = await request('/admin/security', 'GET', null, admin.cookie);
  assert.equal(dashboard.status, 200); assert.equal(dashboard.body.settings.password_max_age_days, 1);
  const policy = { ...dashboard.body.settings }; delete policy.password_activated_at; delete policy.updated_at;
  assert.equal((await request('/admin/security/settings', 'PUT', { ...policy, password_max_age_days: -1 }, admin.cookie)).status, 400);
  assert.equal((await request('/admin/security/settings', 'PUT', policy, customer.cookie)).status, 403);
  assert.equal((await request('/admin/security/settings', 'PUT', { ...policy, password_max_age_days: 2 }, admin.cookie)).status, 200);
  const user = store.db.users.find(row => row.role === 'customer');
  store.db.security_settings.password_activated_at = new Date(Date.now() - 3 * 86400000).toISOString();
  user.password_changed_at = store.db.security_settings.password_activated_at;
  const me = await request('/me', 'GET', null, customer.cookie);
  assert.equal(me.status, 200); assert.equal(me.body.password_expired, true);
  assert.equal((await request('/me/password-policy', 'GET', null, customer.cookie)).body.expired, true);
  for (const path of ['/wallet', '/orders', '/cart', '/tickets']) {
    const result = await request(path, 'GET', null, customer.cookie);
    assert.equal(result.status, 403, path); assert.equal(result.body.code, 'PASSWORD_EXPIRED');
  }
  assert.equal((await request('/me', 'PATCH', { name: 'Forbidden Change' }, customer.cookie)).body.code, 'PASSWORD_EXPIRED');
  const changed = await request('/me/password', 'POST', { current_password: 'Student123!', password: 'ReplacementPassword123!', password_confirmation: 'ReplacementPassword123!' }, customer.cookie);
  assert.equal(changed.status, 200);
  assert.equal((await request('/me', 'GET', null, changed.cookie)).body.password_expired, false);
  assert.equal((await request('/me', 'GET', null, customer.cookie)).status, 401);
  assert.equal((await request('/orders', 'GET', null, changed.cookie)).status, 200);
  // Zero is an immediate, one-time rotation, including the admin who enables it.
  const immediate = { ...policy, password_max_age_days: 0 };
  assert.equal((await request('/admin/security/settings', 'PUT', immediate, admin.cookie)).status, 200);
  assert.equal((await request('/me', 'GET', null, changed.cookie)).body.password_expired, true);
  assert.equal((await request('/orders', 'GET', null, changed.cookie)).body.code, 'PASSWORD_EXPIRED');
  assert.equal((await request('/admin/security', 'GET', null, admin.cookie)).body.code, 'PASSWORD_EXPIRED');
  const updatedAdmin = await request('/me/password', 'POST', { current_password: 'Admin123!', password: 'AdminImmediatePassword123!', password_confirmation: 'AdminImmediatePassword123!' }, admin.cookie);
  assert.equal(updatedAdmin.status, 200);
  const freshAdmin = (await request('/me', 'GET', null, updatedAdmin.cookie)).body;
  assert.equal(freshAdmin.password_expired, false); assert.equal(freshAdmin.password_expires_at, null);
  assert.equal((await request('/admin/security', 'GET', null, updatedAdmin.cookie)).status, 200);
  const activatedAt = store.db.security_settings.password_activated_at;
  assert.equal((await request('/admin/security/settings', 'PUT', { ...immediate, ids_threshold: 21 }, updatedAdmin.cookie)).status, 200);
  assert.equal(store.db.security_settings.password_activated_at, activatedAt);
  assert.equal((await request('/me', 'GET', null, updatedAdmin.cookie)).body.password_expired, false);
  const rotated = await request('/me/password', 'POST', { current_password: 'ReplacementPassword123!', password: 'NextReplacementPassword123!', password_confirmation: 'NextReplacementPassword123!' }, changed.cookie);
  assert.equal(rotated.status, 200);
  const freshCustomer = (await request('/me', 'GET', null, rotated.cookie)).body;
  assert.equal(freshCustomer.password_expired, false); assert.equal(freshCustomer.password_expires_at, null);
  assert.equal((await request('/orders', 'GET', null, rotated.cookie)).status, 200);
  await securityCenter.flush();
  assert.ok(store.db.ids_incidents.length > 0);
  assert.equal((await request('/internal/ids/events', 'POST', [])).status, 401);
});
