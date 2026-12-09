import { bearerToken } from './bearer.js';
import { sessionIdentity } from './refresh-cookies.js';
import { digest, safeEqual } from './security.js';

export function sessionLogoutHandler({ config, store, makeAuthClient, refreshCookies, clearAuth }) {
  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (config.mode === 'demo') {
      store.db.sessions = store.db.sessions.filter(s => !safeEqual(s.token, digest(req.cookies.kn_session || '')));
      store.save();
    } else {
      // Auth outages must not prevent a trusted, sealed cookie from identifying
      // its session. Expiry restricts refresh, not the ability to revoke it.
      let identity = refreshCookies.read(req.cookies.kn_refresh, { allowExpired: true });
      if (!identity) {
        const token = bearerToken(req);
        if (token) {
          let result;
          try { result = await makeAuthClient({ timeoutMs: 10000 }).auth.getUser(token); }
          catch { return unavailable(res); }
          if (result.error) return unavailable(res);
          identity = sessionIdentity(token);
          if (!identity || identity.uid !== result.data?.user?.id)
            return res.status(401).json({ error: 'Không xác minh được phiên cần đăng xuất.' });
        } else if (req.cookies.kn_refresh) {
          return res.status(401).json({ error: 'Không xác minh được phiên cần đăng xuất. Vui lòng đăng nhập lại.' });
        }
      }
      if (identity) {
        // The service-only RPC atomically revokes the application session AND
        // removes this Auth session and its refresh tokens. No Auth signOut
        // error can be swallowed; other devices remain signed in.
        try {
          const { data, error } = await store.client.rpc('logout_app_session', {
            p_user: identity.uid, p_session: identity.sid,
          }).abortSignal(AbortSignal.timeout(10000));
          if (error || data !== true) return unavailable(res);
        } catch { return unavailable(res); }
      }
    }
    clearAuth(res);
    res.json({ ok: true });
  };
}

function unavailable(res) {
  return res.status(503).json({ error: 'Chưa thể thu hồi phiên đăng nhập. Vui lòng thử đăng xuất lại.', code: 'LOGOUT_UNCONFIRMED' });
}
