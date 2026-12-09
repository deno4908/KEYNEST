import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import cookieParser from 'cookie-parser';
import { createHash } from 'node:crypto';
import { createAdminOtp } from '../server/admin-otp.js';
import { sessionRefreshHandler } from '../server/session-refresh.js';
import { sendSession, sessionMaxAge } from '../server/bearer.js';
import { encrypt, AppError } from '../server/security.js';
import { createRefreshCookies } from '../server/refresh-cookies.js';

test('real refresh response keeps admin verification only after provider and authorization accept the same session', async t => {
  const uid = '11111111-1111-4111-8111-111111111111';
  const config = { mode: 'supabase', production: false, encryption: 'b'.repeat(64) };
  const now = Date.now();
  const original = '22222222-2222-4222-8222-222222222222';
  let sid = original, revoked = false, refreshFailed = false, email = 'admin@example.test', authorized = 0;
  const token = () => `h.${Buffer.from(JSON.stringify({ sub: uid, session_id: sid, iat: now })).toString('base64url')}.s`;
  const refreshCookies = createRefreshCookies(config.encryption, () => now);
  const saved = encodeURIComponent(refreshCookies.encode({ access_token: token(), refresh_token: 'valid-refresh' }));
  const adminOtp = createAdminOtp({ config, clock: () => now, makeAuthClient: () => {} });
  const key = createHash('sha256').update(config.encryption).update('admin-email-otp-v2:').update('kn_admin_verified').digest('hex');
  const proof = encrypt(JSON.stringify({ uid, sid, email, expires: now + 60000 }), key);
  const app = express();
  app.use(cookieParser());
  app.post('/refresh', sessionRefreshHandler({ config, adminOtp, refreshCookies,
    makeAuthClient: () => ({ auth: { refreshSession: async ({ refresh_token }) => {
      assert.equal(refresh_token, 'valid-refresh');
      return refreshFailed ? { error: { status: 400 }, data: {} } : { error: null, data: {
        user: { id: uid, email }, session: { access_token: token(), refresh_token: 'rotated-refresh' },
      } };
    } } }),
    store: { profile: async id => ({ id, role: 'admin' }) },
    operations: { authorize: async (req, jwt) => {
      authorized++; assert.equal(req.user.id, uid); assert.equal(jwt, token());
      if (revoked) throw new AppError('revoked', 403);
    } },
    setAuth: (res, session) => sendSession(res, session, { httpOnly: true, path: '/api', maxAge: sessionMaxAge }, refreshCookies),
    clearAuth: res => { adminOtp.clear(res); res.clearCookie('kn_refresh', { path: '/api' }); },
  }));
  app.use((err, req, res, next) => res.status(err.status || 500).json({ error: err.message }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const request = (cookie = `kn_refresh=${saved}; kn_admin_verified=${encodeURIComponent(proof)}`) => fetch(`http://127.0.0.1:${server.address().port}/refresh`, { method: 'POST', headers: { Cookie: cookie } });
  const same = await request();
  assert.equal(same.status, 200);
  assert.ok(same.headers.getSetCookie().some(c => c.startsWith('kn_admin_verified=') && c.includes('Max-Age=604800')));
  assert.equal(same.headers.get('X-Access-Token'), token());
  const rotated = same.headers.getSetCookie().find(c => c.startsWith('kn_refresh='));
  assert.equal(refreshCookies.read(decodeURIComponent(rotated.split(';')[0].slice('kn_refresh='.length))).token, 'rotated-refresh');
  assert.equal(authorized, 1);
  for (const change of ['missing', 'email']) {
    sid = original;
    email = change === 'email' ? 'changed@example.test' : 'admin@example.test';
    const response = await request(change === 'missing' ? `kn_refresh=${saved}` : undefined);
    assert.equal(response.status, 200);
    assert.ok(!response.headers.getSetCookie().some(c => c.startsWith('kn_admin_verified=')));
  }
  revoked = true;
  const denied = await request();
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.get('X-Access-Token'), null);
  assert.ok(denied.headers.getSetCookie().some(c => c.startsWith('kn_admin_verified=;')));
  refreshFailed = true;
  const expired = await request();
  assert.equal(expired.status, 401);
  assert.equal(expired.headers.get('X-Access-Token'), null);
  assert.equal((await request('')).status, 401);
});

test('refresh rejects unsealed cookies and changed identities, and preserves retry cookies during provider outages', async () => {
  const uid = '11111111-1111-4111-8111-111111111111', sid = '22222222-2222-4222-8222-222222222222';
  const token = session_id => `h.${Buffer.from(JSON.stringify({ sub: uid, session_id })).toString('base64url')}.s`;
  const refreshCookies = createRefreshCookies('b'.repeat(64));
  const sealed = refreshCookies.encode({ access_token: token(sid), refresh_token: 'refresh-fixture' });
  let calls = 0, cleared = 0, mode = 'down';
  const handler = sessionRefreshHandler({ config: { mode: 'supabase' }, refreshCookies,
    clearAuth: () => { cleared++; },
    makeAuthClient: () => ({ auth: { refreshSession: async ({ refresh_token }) => {
      calls++; assert.equal(refresh_token, 'refresh-fixture');
      if (mode === 'throw') throw new Error('private network detail');
      return mode === 'down' ? { error: { status: 503, message: 'private provider detail' } } : { data: {
        session: { access_token: token('33333333-3333-4333-8333-333333333333'), refresh_token: 'rotated' }, user: { id: uid },
      } };
    } } }),
  });
  const response = () => ({ statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });
  for (const value of ['old-plaintext', sealed + 'tamper']) {
    const res = response(); await handler({ cookies: { kn_refresh: value } }, res);
    assert.equal(res.statusCode, 401);
  }
  assert.equal(calls, 0); assert.equal(cleared, 2);
  for (mode of ['down', 'throw']) {
    const res = response(); await handler({ cookies: { kn_refresh: sealed } }, res);
    assert.equal(res.statusCode, 503);
    assert.ok(!JSON.stringify(res.body).includes('private'));
  }
  assert.equal(cleared, 2);
  mode = 'different-session';
  const res = response(); await handler({ cookies: { kn_refresh: sealed } }, res);
  assert.equal(res.statusCode, 401); assert.equal(cleared, 3);
});
