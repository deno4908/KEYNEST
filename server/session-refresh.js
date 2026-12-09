import { sessionIdentity } from './refresh-cookies.js';

export function sessionRefreshHandler({ config, makeAuthClient, store, operations, adminOtp, setAuth, clearAuth, refreshCookies }) {
  return async (req, res) => {
    if (config.mode === 'demo') return res.json({ ok: true });
    if (!req.cookies.kn_refresh) return res.status(401).json({ error: 'Vui lòng đăng nhập.' });
    const saved = refreshCookies.read(req.cookies.kn_refresh);
    if (!saved) {
      clearAuth(res);
      return res.status(401).json({ error: 'Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại.' });
    }
    const client = makeAuthClient({ timeoutMs: 10000 });
    let result;
    try { result = await client.auth.refreshSession({ refresh_token: saved.token }); }
    catch { return res.status(503).json({ error: 'Chưa thể khôi phục phiên đăng nhập. Vui lòng thử lại.' }); }
    const { data, error } = result;
    if (error && (!error.status || error.status >= 500 || error.status === 429))
      return res.status(503).json({ error: 'Chưa thể khôi phục phiên đăng nhập. Vui lòng thử lại.' });
    if (error || !data.session || !data.user) {
      clearAuth(res);
      return res.status(401).json({ error: 'Phiên đăng nhập đã hết hạn.' });
    }
    const identity = sessionIdentity(data.session.access_token);
    if (!identity || identity.uid !== saved.uid || identity.sid !== saved.sid || data.user.id !== saved.uid) {
      clearAuth(res);
      return res.status(401).json({ error: 'Phiên đăng nhập không hợp lệ. Vui lòng đăng nhập lại.' });
    }
    req.user = await store.profile(data.user.id);
    req.authUser = data.user;
    req.authToken = data.session.access_token;
    try {
      await operations.authorize(req, req.authToken);
    } catch (error) {
      if ([401, 403].includes(error.status)) clearAuth(res);
      if (error.code === 'EMAIL_VERIFICATION_REQUIRED') return res.status(401).json({ error: error.message, code: error.code });
      throw error;
    }
    adminOtp.renew(req, res);
    setAuth(res, data.session);
    res.json({ ok: true });
  };
}
