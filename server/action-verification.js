import { Router } from 'express';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AppError, encrypt, decrypt, digest } from './security.js';
import { requireSeller } from './seller-accounting.js';
import { sellerConversation } from './seller-conversations.js';
import { threadConversation, threadRefundInput } from './chat-threads.js';

const normalPath = path => {
  try { return decodeURIComponent(path).toLowerCase().replace(/\/+$/, ''); }
  catch { throw new AppError('Đường dẫn không hợp lệ.', 400); }
};
const uuid = '[a-f0-9-]{36}';
export function moneyAction(path, body) {
  path = normalPath(path);
  if (path === '/seller/withdrawals') return 'withdraw';
  if (new RegExp(`^/admin/sellers/withdrawals/${uuid}$`).test(path)) return 'payout';
  if (new RegExp(`^/admin/orders/${uuid}/refund$`).test(path)) return 'refund';
  if (new RegExp(`^/thread-chat/${uuid}/refunds$`).test(path) && body?.action === 'refund') return 'thread-refund';
  if (new RegExp(`^/order-chat/${uuid}$`).test(path) && ['agree', 'refund', 'seller_refund'].includes(body?.action))
    return body.action === 'seller_refund' ? 'seller-item-refund' : body.action === 'refund' ? 'item-refund' : 'agree';
  return null;
}
const stable = value => Array.isArray(value) ? `[${value.map(stable).join(',')}]`
  : value && typeof value === 'object' ? `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}`
  : JSON.stringify(value);
const fingerprint = (path, body) => digest(stable({ path: normalPath(path), body }));
const required = () => Object.assign(new AppError('Xác minh lại để xác nhận giao dịch này.', 403), { code: 'ACTION_VERIFICATION_REQUIRED' });
const vnd = amount => `${Number(amount).toLocaleString('vi-VN')} ₫`;

export function createActionVerification({ config, store, makeAuthClient, nonceStore, limiter, fetcher = fetch, clock = Date.now }) {
  const key = purpose => createHash('sha256').update(config.encryption).update(`action-verification-v1:${purpose}`).digest('hex');
  function identity(req) {
    const claims = JSON.parse(Buffer.from(req.authToken.split('.')[1], 'base64url'));
    if (!z.uuid().safeParse(claims.session_id).success || claims.sub !== req.user.id || !req.authUser.email_confirmed_at)
      throw new AppError('Phiên hoặc email chưa được xác minh.', 403);
    return { uid: req.user.id, sid: claims.session_id, email: req.authUser.email };
  }
  function open(req, token, purpose) {
    try {
      if (typeof token !== 'string' || token.length > 8192) throw new Error();
      const value = JSON.parse(decrypt(token, key(purpose))), own = identity(req);
      if (value.uid !== own.uid || value.sid !== own.sid || value.email !== own.email ||
          value.expires <= clock() || value.expires > clock() + 10 * 60000 || !value.jti) throw new Error();
      return value;
    } catch { throw required(); }
  }
  async function describe(req, path, body) {
    const kind = moneyAction(path, body), id = normalPath(path).split('/').filter(Boolean).at(['refund','thread-refund'].includes(kind) ? -2 : -1);
    if (!kind) throw new AppError('Thao tác không hỗ trợ xác minh giao dịch.', 400);
    if (['payout','refund','item-refund'].includes(kind) && req.user.role !== 'admin') throw new AppError('Cần quyền quản trị.', 403);
    if (kind !== 'withdraw') z.uuid().parse(id);
    if (kind === 'thread-refund') {
      if(req.user.role!=='seller')throw new AppError('Cần quyền người bán.',403);
      const input = threadRefundInput.parse(body), conversation = await threadConversation(store, req.user.id, id);
      const items = input.item_ids.map(id => conversation.items.find(item => item.id === id));
      if (req.user.role !== 'seller' || conversation.viewer_role !== 'seller' || items.some(item => !item?.can_refund)) throw new AppError('Có sản phẩm không thể hoàn tiền.',409);
      return { title:'Xác nhận hoàn tiền cho người mua', details:[...items.map(item => `${item.order_number} · ${item.name} · ${vnd(item.amount)}`),'Hoàn ngay vào ví người mua'],
        state:{thread:id,items:items.map(item => ({id:item.id,amount:item.amount,warranty_expires_at:item.warranty_expires_at,dispute:item.dispute}))} };
    }
    if (kind === 'withdraw') {
      requireSeller(req.user);
      const input = z.object({ amount: z.number().int().min(50000).max(100000000), bank: z.string().trim().min(2).max(100),
        account_number: z.string().regex(/^\d{5,30}$/), account_name: z.string().trim().min(2).max(100), idempotency: z.uuid() }).strict().parse(body);
      return { title: 'Xác nhận yêu cầu rút tiền', details: [vnd(input.amount), `${input.bank} · ${input.account_number}`, input.account_name], state: input };
    }
    if (kind === 'payout') {
      z.object({ status: z.enum(['paid','rejected']), reference: z.string().trim().max(200).default(''), reason: z.string().trim().min(3).max(1000) }).strict()
        .refine(v => v.status !== 'paid' || v.reference.length >= 3, 'Nhập mã giao dịch chuyển khoản.').parse(body);
      const row = await store.query(store.client.from('seller_withdrawals').select('id,amount,bank,account_number,account_name,status,user_id').eq('id', id).maybeSingle());
      if (!row || row.status !== 'pending') throw new AppError('Yêu cầu không còn chờ xử lý.', 409);
      return { title: body.status === 'paid' ? 'Xác nhận đã chuyển tiền' : 'Xác nhận từ chối rút tiền', details: [vnd(row.amount), `${row.bank} · ${row.account_number}`, row.account_name], state: row };
    }
    if (kind === 'refund') {
      z.object({ ticket_id: z.uuid(), method: z.enum(['wallet','external']), reason: z.string().trim().min(10).max(2000), reference: z.string().trim().max(200).default('') }).strict()
        .refine(v => v.method !== 'external' || v.reference.length >= 3, 'Nhập mã giao dịch đã hoàn bên ngoài.').parse(body);
      const row = await store.query(store.client.from('orders').select('id,number,total,status,user_id,items:order_items(refund_amount)').eq('id', id).maybeSingle());
      if (!row || !['completed','processing'].includes(row.status)) throw new AppError('Đơn hàng không thể hoàn tiền.', 409);
      const remaining = row.total - row.items.reduce((sum, item) => sum + Number(item.refund_amount || 0), 0);
      return { title: 'Xác nhận hoàn tiền đơn hàng', details: [row.number, vnd(remaining), body.method === 'wallet' ? 'Hoàn vào ví người mua' : 'Ghi nhận hoàn tiền bên ngoài'],
        state: { id: row.id, user_id: row.user_id, remaining, method: body.method, status: row.status } };
    }
    z.object({ action: z.enum(['agree','refund','seller_refund']), body: z.string().max(3000).optional(), request_id: z.uuid().optional() }).strict().parse(body);
    if (['item-refund','seller-item-refund'].includes(kind)) z.string().trim().min(10).max(2000).parse(body.body);
    const conversation = await sellerConversation(store, req.user.id, id);
    if (kind === 'seller-item-refund') {
      if (req.user.role !== 'seller' || conversation.viewer_role !== 'seller' || conversation.can_seller_refund !== true)
        throw new AppError('Không có quyền hoàn tiền sản phẩm.', 403);
      return { title: 'Xác nhận hoàn tiền cho người mua', details: [conversation.order_number, conversation.name, vnd(conversation.refund_amount), 'Hoàn ngay vào ví người mua'],
        state: { item: id, amount: conversation.refund_amount, order: conversation.order_number,
          hold_until: conversation.seller_hold_until, settled_at: conversation.seller_settled_at,
          dispute: conversation.dispute ? { requested_by: conversation.dispute.requested_by, created_at: conversation.dispute.created_at, status: conversation.dispute.status } : null } };
    }
    if (!['open','agreed'].includes(conversation.dispute?.status) ||
        !(kind === 'agree' ? conversation.dispute?.can_agree : conversation.dispute?.can_resolve))
      throw new AppError('Bạn không thể duyệt yêu cầu này.', 403);
    return { title: 'Xác nhận hoàn tiền sản phẩm', details: [conversation.order_number, conversation.name, vnd(conversation.refund_amount)],
      state: { item: id, amount: conversation.refund_amount, order: conversation.dispute.order_id,
        requested_by: conversation.dispute.requested_by, created_at: conversation.dispute.created_at, status: conversation.dispute.status } };
  }
  const contextHash = description => digest(stable(description.state));
  const verifiedFactors = req => (req.authUser.factors || []).filter(f => f.status === 'verified' && f.factor_type === 'totp');
  async function totp(req, code, factorId) {
    const factor = factorId ? verifiedFactors(req).find(f => f.id === factorId) : verifiedFactors(req)[0];
    if (!factor) throw new AppError('Thiết bị xác thực không thuộc tài khoản của bạn.', 403);
    async function call(path, body) {
      const response = await fetcher(new URL(`/auth/v1/factors/${factor.id}/${path}`, config.url), {
        method: 'POST', headers: { apikey: config.anon, Authorization: `Bearer ${req.authToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw new AppError('Mã Authenticator không đúng hoặc đã dùng. Hãy chờ mã mới.', 400);
      return response.json();
    }
    const challenge = await call('challenge', {});
    const result = await call('verify', { challenge_id: challenge.id, code });
    if (!result.access_token) throw new AppError('Chưa hoàn tất xác minh Authenticator.', 502);
  }
  const input = z.object({ path: z.string().min(1).max(200), body: z.json() }).strict();
  const router = Router();
  router.use((req, res, next) => {
    if (config.mode !== 'supabase') return next(new AppError('Xác minh giao dịch cần Supabase Auth.', 400));
    res.set('Cache-Control', 'no-store'); next();
  });
  router.post('/start', limiter(5, 15 * 60000, 'action-verification-send'), async (req, res) => {
    const value = input.parse(req.body), own = identity(req);
    const description = await describe(req, value.path, value.body);
    const method = verifiedFactors(req).length ? 'totp' : 'email';
    if (method === 'email') {
      if (!await nonceStore.consume(digest(`action-email-send:${own.uid}:${Math.floor(clock() / 60000)}`), clock() + 120000))
        throw new AppError('Vui lòng chờ một phút trước khi gửi lại mã.', 429);
      const { error } = await makeAuthClient().auth.signInWithOtp({ email: own.email, options: { shouldCreateUser: false } });
      if (error) throw new AppError('Chưa gửi được mã email. Vui lòng thử lại sau.', 503);
    }
    const challenge = encrypt(JSON.stringify({ ...own, jti: randomUUID(), fingerprint: fingerprint(value.path, value.body),
      context: contextHash(description), method, expires: clock() + 10 * 60000 }), key('challenge'));
    res.json({ challenge, method, title: description.title, details: description.details, email: own.email,
      factors: verifiedFactors(req).map(f => ({ id: f.id, name: f.friendly_name || 'Authenticator' })), retry_after: method === 'email' ? 60 : 0 });
  });
  router.post('/verify', limiter(5, 10 * 60000, 'action-verification-check'), async (req, res) => {
    const value = input.extend({ challenge: z.string().min(32).max(8192), code: z.string().regex(/^\d{6,10}$/), factor_id: z.uuid().optional() }).parse(req.body);
    const challenge = open(req, value.challenge, 'challenge');
    const description = await describe(req, value.path, value.body);
    if (challenge.fingerprint !== fingerprint(value.path, value.body) || challenge.context !== contextHash(description)) throw required();
    if (challenge.method === 'totp') {
      if (!verifiedFactors(req).length) throw required();
      await totp(req, value.code, value.factor_id);
    } else {
      // Enabling MFA after the send must not permit an email downgrade.
      if (verifiedFactors(req).length) throw required();
      const client = makeAuthClient();
      const { data, error } = await client.auth.verifyOtp({ email: challenge.email, token: value.code, type: 'email' });
      if (error || data?.user?.id !== req.user.id || !data?.session) throw new AppError('Mã email không đúng, đã dùng hoặc hết hạn.', 400);
      const revoked = await client.auth.signOut({ scope: 'local' });
      if (revoked.error) throw new AppError('Chưa hoàn tất xác minh. Vui lòng thử lại.', 503);
    }
    const expires = clock() + 120000;
    if (!await nonceStore.consume(digest(`action-verified-challenge:${challenge.jti}`), expires)) throw required();
    res.json({ proof: encrypt(JSON.stringify({ ...challenge, jti: randomUUID(), expires }), key('proof')), expires_in: 120 });
  });
  async function guard(req, res, next) {
    try {
      if (config.mode !== 'supabase' || req.method !== 'POST' || !moneyAction(req.path, req.body)) return next();
      const proof = open(req, req.headers['x-action-proof'], 'proof');
      if (proof.fingerprint !== fingerprint(req.path, req.body)) throw required();
      if (proof.context !== contextHash(await describe(req, req.path, req.body))) throw required();
      // Shared DB uniqueness makes concurrent replays across replicas fail closed.
      // Two minutes stays within the existing atomic nonce RPC's 125s bound.
      if (!await nonceStore.consume(digest(`action-proof:${proof.jti}`), proof.expires)) throw required();
      next();
    } catch (error) { next(error); }
  }
  return { router, guard };
}
