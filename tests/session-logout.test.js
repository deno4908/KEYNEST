import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import cookieParser from 'cookie-parser';
import { createRefreshCookies, sessionMaxAge } from '../server/refresh-cookies.js';
import { sessionLogoutHandler } from '../server/session-logout.js';

const uid = '11111111-1111-4111-8111-111111111111', sid = '22222222-2222-4222-8222-222222222222';
const access = `h.${Buffer.from(JSON.stringify({ sub: uid, session_id: sid })).toString('base64url')}.s`;

async function fixture(t) {
  let now = Date.now();
  const refreshCookies = createRefreshCookies('b'.repeat(64), () => now);
  const cookie = `kn_refresh=${encodeURIComponent(refreshCookies.encode({ access_token: access, refresh_token: 'fixture-refresh' }))}`;
  const calls = [];
  const state = { result: { data: true, error: null }, dbThrow: false, authError: null, authUid: uid };
  const store = { client: { rpc(name, args) {
    calls.push({ name, args });
    return { abortSignal: async signal => {
      assert.ok(signal instanceof AbortSignal);
      if (state.dbThrow) throw new Error('private connection details');
      return state.result;
    } };
  } } };
  const makeAuthClient = () => ({ auth: { getUser: async token => {
    calls.push({ name: 'getUser', token });
    return { data: { user: { id: state.authUid } }, error: state.authError };
  } } });
  const app = express();
  app.use(cookieParser());
  app.post('/logout', sessionLogoutHandler({ config: { mode: 'supabase' }, store, makeAuthClient, refreshCookies,
    clearAuth: res => { for (const name of ['kn_refresh', 'kn_access', 'kn_admin_verified']) res.clearCookie(name, { path: '/api' }); },
  }));
  app.use((err, req, res, next) => res.status(err.status || 500).json({ error: 'Request failed' }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { state, calls, cookie, expire: () => { now += sessionMaxAge + 1; },
    request: headers => fetch(`http://127.0.0.1:${server.address().port}/logout`, { method: 'POST', headers }),
  };
}

test('logout confirms current Auth and refresh-token revocation before clearing cookies, even during an Auth outage', async t => {
  const f = await fixture(t);
  f.state.authError = { status: 503 };
  for (const expired of [false, true]) {
    if (expired) f.expire();
    const response = await f.request({ Cookie: f.cookie });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.ok(response.headers.getSetCookie().some(c => c.startsWith('kn_refresh=;')));
  }
  assert.deepEqual(f.calls, Array.from({ length: 2 }, () => ({ name: 'logout_app_session', args: { p_user: uid, p_session: sid } })));
});

test('database errors, missing migration, false results and connection failures cannot report logout success or destroy retry credentials', async t => {
  const f = await fixture(t);
  for (const mode of ['database', 'missing', 'false', 'throw']) {
    f.state.dbThrow = mode === 'throw';
    f.state.result = mode === 'false' ? { data: false } : { error: { code: mode === 'missing' ? 'PGRST202' : 'XX000', message: 'private details' } };
    const response = await f.request({ Cookie: f.cookie });
    assert.equal(response.status, 503);
    const body = await response.json();
    assert.equal(body.ok, undefined);
    assert.equal(body.code, 'LOGOUT_UNCONFIRMED');
    assert.ok(!JSON.stringify(body).includes('private'));
    assert.deepEqual(response.headers.getSetCookie(), []);
  }
  f.state.dbThrow = false; f.state.result = { data: true, error: null };
  assert.equal((await f.request({ Cookie: f.cookie })).status, 200);
});

test('header-only and legacy-cookie logout require provider verification; forged identities cannot choose a session', async t => {
  const f = await fixture(t);
  const headers = { Authorization: `Bearer ${access}`, Cookie: 'kn_refresh=old-plaintext-token' };
  f.state.authError = { status: 503 };
  const down = await f.request(headers);
  assert.equal(down.status, 503);
  assert.deepEqual(down.headers.getSetCookie(), []);
  assert.deepEqual(f.calls.map(c => c.name), ['getUser']);
  f.state.authError = null;
  assert.equal((await f.request(headers)).status, 200);
  assert.deepEqual(f.calls.at(-1), { name: 'logout_app_session', args: { p_user: uid, p_session: sid } });
  const prior = f.calls.length;
  assert.equal((await f.request({ Cookie: 'kn_refresh=tampered' })).status, 401);
  assert.equal(f.calls.length, prior);
  f.state.authUid = '33333333-3333-4333-8333-333333333333';
  assert.equal((await f.request(headers)).status, 401);
  assert.equal(f.calls.at(-1).name, 'getUser');
  assert.equal(f.calls.length, prior + 1);
  assert.equal((await f.request({})).status, 200);
});
