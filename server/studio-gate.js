import { Router } from 'express';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { AppError, decrypt, encrypt, digest, opaque } from './security.js';
import { sessionIdentity } from './refresh-cookies.js';
import { isSocialSession } from './accounts.js';

const lifetime = 15 * 60000;
const shape = z.object({ uid: z.uuid(), sid: z.uuid(), app: z.uuid(), oauth: z.boolean(),
  ua: z.string().regex(/^[a-f0-9]{64}$/), expires: z.number().int(), nonce: z.string().regex(/^[a-f0-9]{64}$/) }).strict();

// A Studio cookie contains a short-lived, sealed identity, never an Auth access
// token, refresh token, service key, or Studio username/password.
export function createStudioGate({ config, store, nonceStore, clock = Date.now }) {
  const enabled = () => config.mode === 'supabase' && config.studio?.enabled === true;
  const origin = config.studio?.origin || 'https://db.keynest.store';
  const cookieName = config.production ? '__Host-kn_studio' : 'kn_studio_dev';
  const options = { httpOnly: true, secure: config.production, sameSite: 'strict', path: '/', maxAge: lifetime };
  const key = purpose => createHash('sha256').update(Buffer.from(config.encryption, 'hex'))
    .update(`keynest/studio/${purpose}/v1`).digest('hex');
  const seal = (value, purpose) => encrypt(JSON.stringify(value), key(purpose));
  function open(value, purpose, age, req) {
    try {
      if (typeof value !== 'string' || value.length > 2400) return null;
      const data = shape.parse(JSON.parse(decrypt(value, key(purpose))));
      if (data.expires <= clock() || data.expires > clock() + age || data.ua !== digest(req.get('user-agent') || '')) return null;
      return data;
    } catch { return null; }
  }
  // Bound database reads during a Studio asset burst. Revocation is rechecked
  // at most one second later; the cookie's own expiry is checked on every read.
  const cache = new Map();
  async function allowed(identity) {
    const id = digest(`${identity.uid}:${identity.sid}:${identity.app}:${identity.oauth}`);
    for (const [k, entry] of cache) if (entry.expires <= clock()) cache.delete(k);
    if (cache.has(id)) return cache.get(id).task;
    if (cache.size >= 256) throw new AppError('Chưa thể xác minh quyền Studio.', 503);
    const task = (async () => {
      const { data, error } = await store.client.rpc('studio_session_allowed', {
        p_user: identity.uid, p_session: identity.sid, p_app: identity.app, p_oauth: identity.oauth,
      }).abortSignal(AbortSignal.timeout(5000));
      if (error || typeof data !== 'boolean') throw new AppError('Chưa thể xác minh quyền Studio.', 503);
      return data;
    })();
    cache.set(id, { expires: clock() + 1000, task });
    return task;
  }
  const privateRouter = Router();
  privateRouter.get('/studio', (req, res) => res.json({ enabled: enabled() }));
  privateRouter.post('/studio/access', async (req, res) => {
    // The parent API guard verifies Auth, session, admin role, MFA, admin email
    // proof and password policy before this route can issue a capability.
    if (!enabled()) throw new AppError('Cửa vào Studio chưa được cấu hình.', 503);
    if (req.user?.role !== 'admin') throw new AppError('Cần quyền quản trị.', 403);
    const identity = sessionIdentity(req.authToken || '');
    if (!identity || identity.uid !== req.user.id || !z.uuid().safeParse(req.sessionId).success)
      throw new AppError('Vui lòng xác minh lại phiên quản trị.', 403);
    const grant = { ...identity, app: req.sessionId, oauth: isSocialSession(req.authToken),
      ua: digest(req.get('user-agent') || ''), expires: clock() + 60000, nonce: opaque() };
    if (!await allowed(grant)) throw new AppError('Phiên quản trị không còn hiệu lực.', 403);
    res.setHeader('Cache-Control', 'no-store');
    res.json({ url: `${origin}/_keynest/access#grant=${encodeURIComponent(seal(grant, 'grant'))}` });
  });
  const publicRouter = Router();
  publicRouter.use((req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Keynest-Studio-Gate', '1');
    if (!enabled()) return res.sendStatus(404);
    next();
  });
  publicRouter.post('/exchange', async (req, res) => {
    // This endpoint is proxied from the DB host. Accept that exact browser
    // origin only, rather than exempting the rest of the API from CSRF checks.
    if (req.get('origin') !== origin || req.get('x-app-request') !== 'keynest-studio')
      throw new AppError('Yêu cầu Studio không hợp lệ.', 403);
    const input = z.object({ grant: z.string().min(50).max(2400) }).strict().parse(req.body);
    const grant = open(input.grant, 'grant', 60000, req);
    if (!grant || !await allowed(grant)) throw new AppError('Quyền vào Studio đã hết hạn. Vui lòng xác minh lại.', 403);
    if (!await nonceStore.consume(digest(`studio:${grant.nonce}`), grant.expires))
      throw new AppError('Quyền vào Studio đã được sử dụng. Vui lòng xác minh lại.', 403);
    res.cookie(cookieName, seal({ ...grant, expires: clock() + lifetime }, 'session'), options);
    res.json({ ok: true });
  });
  publicRouter.get('/check', async (req, res) => {
    const identity = open(req.cookies?.[cookieName], 'session', lifetime, req);
    if (!identity || !await allowed(identity)) return res.sendStatus(403);
    res.sendStatus(204);
  });
  return { privateRouter, publicRouter };
}
