import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

process.env.NODE_ENV = 'test'; process.env.APP_MODE = 'demo';
process.env.APP_ORIGIN = 'http://127.0.0.1:5173';
process.env.RECAPTCHA_ENABLED = 'true'; process.env.RECAPTCHA_SITE_KEY = 'fixture-site';
process.env.RECAPTCHA_SECRET_KEY = 'fixture-secret';
const dir = mkdtempSync(join(tmpdir(), 'keynest-support-captcha-'));
process.env.DEMO_DATA_PATH = join(dir, 'store.json');
const realFetch = globalThis.fetch, consumed = new Set();
globalThis.fetch = async (url, options) => {
  if (url !== 'https://www.google.com/recaptcha/api/siteverify') return realFetch(url, options);
  const token = options.body.get('response');
  const success = token?.startsWith('valid-') && !consumed.has(token);
  consumed.add(token);
  return { ok: true, json: async () => ({ success, hostname: '127.0.0.1' }) };
};
const { app, store } = await import('../server/index.js');

test('support and warranty API require a fresh CAPTCHA before creating any request', async t => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => { globalThis.fetch = realFetch; await new Promise(resolve => server.close(resolve)); rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const request = async (path, body, cookie = '', token) => {
    const response = await fetch(base + path, { method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: process.env.APP_ORIGIN,
        'X-App-Request': 'keynest', Cookie: cookie, ...(token ? { 'X-Captcha-Token': token } : {}) }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json(),
      cookie: response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ') };
  };
  const user = await request('/auth/login', { email: 'student@keynest.local', password: 'Student123!' }, '', 'valid-login');
  assert.equal(user.status, 200);
  const support = { subject: 'CAPTCHA support', message: 'Please help with this order.' };
  const before = store.db.tickets.length;
  assert.equal((await request('/tickets', support)).status, 401);
  assert.equal((await request('/tickets', support, user.cookie)).status, 400);
  assert.equal((await request('/tickets', support, user.cookie, 'invalid')).status, 400);
  assert.equal(store.db.tickets.length, before);
  assert.equal((await request('/tickets', support, user.cookie, 'valid-support')).status, 201);
  assert.equal((await request('/tickets', support, user.cookie, 'valid-support')).status, 400);
  assert.equal(store.db.tickets.length, before + 1);
  let writes = 0;
  t.mock.method(store, 'createWarranty', async () => { writes++; return { id: randomUUID(), kind: 'warranty' }; });
  const warranty = { key_ids: [randomUUID()], message: 'Please check this product.' };
  const path = `/orders/${randomUUID()}/warranty`;
  assert.equal((await request(path, warranty, user.cookie)).status, 400);
  assert.equal((await request(path, warranty, user.cookie, 'invalid')).status, 400);
  assert.equal(writes, 0);
  assert.equal((await request(path, warranty, user.cookie, 'valid-warranty')).status, 201);
  assert.equal((await request(path, warranty, user.cookie, 'valid-warranty')).status, 400);
  assert.equal(writes, 1);
});
