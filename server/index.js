import { sessionRefreshHandler } from './session-refresh.js';
import { sessionLogoutHandler } from './session-logout.js';
import { createRefreshCookies } from './refresh-cookies.js';
import { createStudioGate } from './studio-gate.js';
import express from "express";
import { createServer as createHttpServer } from 'node:http';
import { createChatLive } from './chat-live.js';
import { chatInbox, chatRecipients, threadTopicForSource } from './chat-inbox.js';
import { productChatRouter, productConversation, productMessageInput } from './product-chat.js';
import { chatThreadsRouter, threadConversation } from './chat-threads.js';
import { chatAttachmentsRouter, checkChatAttachments } from './chat-attachments.js';
import { sellerConversation, orderChatConversation, conversationInput } from './seller-conversations.js';
import helmet from "helmet";
import cookieParser from "cookie-parser";
import { createApiLimits } from './rate-limits.js';
import { z, ZodError } from "zod";
import { inventoryInput } from './inventory-input.js';
import { inventoryViewRouter } from './inventory-view.js';
import { createSecurityCenter } from './security-center.js';
import { createIpAccess } from './ip-access.js';
import { applyPasswordPolicy, demoPasswordPolicy, passwordUser } from './password-expiry.js';
import { createSecurityEmailWorker } from './security-alerts.js';
import { startIdsIngest } from './ids-ingest.js';
import { existsSync, readFileSync } from "node:fs";
import { socialMetadata, metadataHead, injectMetadata } from './social-preview.js';
import { injectPublicInformation } from './public-information.js';
import { resolve } from "node:path";
import { config } from "./config.js";
import { createOAuthRouter } from "./oauth.js";
import { mfaRouter, needsMfa } from "./mfa.js";
import { createAdminOtp } from "./admin-otp.js";
import { createActionVerification } from './action-verification.js';
import { createReceiptWorker } from './order-receipts.js';
import { createSupportEmailWorker } from './support-emails.js';
import { createPaymentRouting } from './payment-routing.js';
import { sellersRouter, createSellers } from './sellers.js';
import { requireSeller } from './seller-accounting.js';
import { requirePasswordSession } from "./accounts.js";
import { createPasswordRecovery } from "./password-recovery.js";
import { createLoginProtection, recoveryEmailHash } from './login-protection.js';
import { loginRecoveryRouter } from './login-recovery.js';
import { createPasswordTransport } from './password-transport.js';
import { createSupabaseNonceStore, createMemoryNonceStore } from './request-nonces.js';
import { apiAccessGuard } from './api-access.js';
import { createRegistration } from "./registration.js";
import { assertSignupEmailAllowed } from './signup-email-policy.js';
import { createDisposableDomainLookup } from './signup-email-api.js';
import { consentProof, accountConsentRecord } from './legal-consent.js';
import { orderContract } from './order-contract.js';
import { bearerToken, verifyBearer, sendSession, sessionMaxAge } from "./bearer.js";
import { captchaGuard } from './captcha.js';
import { accountRouter, strongPassword } from "./accounts.js";
import { catalogQuery } from "./catalog.js";
import { couponRequestIp } from './coupon-ip.js';
import { createCatalogLive } from "./catalog-live.js";
import { createPublicDataCache } from './public-cache.js';
import { createSteamArt } from './steam-art.js';
import { categoryId, createCategories, categoriesRouter } from './categories.js';
import { deleteAdminRecord } from './admin-deletion.js';
import { createOperations, operationsRouter } from "./operations.js";
import { createBankPayments } from "./bank-payments.js";
import { createPay2SRouter } from "./pay2s.js";
import {
  infrastructureConfig,
  createInfrastructure,
  createPaymentIngress,
} from "./infrastructure.js";
import { productImages } from "../shared/product-images.js";
import { warrantyInfo } from "./warranty.js";
import { isStoreImage, mediaRouter } from "./media.js";
import { DemoStore } from "./demo-store.js";
import { SupabaseStore, makeAuthClient } from "./supabase-store.js";
import {
  AppError,
  digest,
  opaque,
  requireOrigin,
  safeEqual,
  verifyPassword,
} from "./security.js";

export const store =
  config.mode === "demo"
    ? new DemoStore(
        config.encryption,
        process.env.DEMO_DATA_PATH || ".data/demo.json",
      )
    : new SupabaseStore();
if (config.mode === 'supabase') {
  // Do not pass deployment health checks with an incompatible payment schema.
  const { error } = await store.client.from('payment_routes').select('payment_id,qr_kind,poll_failures').limit(0)
    .abortSignal(AbortSignal.timeout(10000));
  if (error) throw new Error('Không truy cập được schema payment_routes. Kiểm tra kết nối Supabase và áp dụng đầy đủ migration đến 056 trước khi triển khai.');
  const names = await store.client.from('seller_name_requests').select('id,requested_name,status').limit(0)
    .abortSignal(AbortSignal.timeout(10000));
  if (names.error) throw new Error('Áp dụng migration 057_seller_name_approval.sql trước khi triển khai phiên bản này.');
  const productChats = await store.client.from('product_chats').select('id').limit(0).abortSignal(AbortSignal.timeout(10000));
  const attachmentParents = await store.client.from('order_chat_attachments').select('product_message_id').limit(0).abortSignal(AbortSignal.timeout(10000));
  if (productChats.error || attachmentParents.error) throw new Error('Áp dụng migration 075_product_chat.sql trước khi triển khai phiên bản này.');
  const protection = await store.client.from('login_attempts').select('email_hash,otp_required,otp_blocked_until').limit(0)
    .abortSignal(AbortSignal.timeout(10000));
  if (protection.error) throw new Error('Áp dụng bước 058_login_protection trong supabase/database.sql trước khi triển khai.');
}
export const bankPayments = createBankPayments({
  config,
  store,
});
const paymentRouting = createPaymentRouting({store,config});
const infraConfig = infrastructureConfig();
export const infrastructure = await createInfrastructure(infraConfig);
const actionNonces = config.mode === 'supabase' ? createSupabaseNonceStore(store) : createMemoryNonceStore();
const studioGate = createStudioGate({ config, store, nonceStore: actionNonces });
const paymentIngress = createPaymentIngress({
  config,
  bankPayments,
  producer: infrastructure.producer,
  topic: infraConfig.topic,
});
export const operations = createOperations(store);
export const ipAccess = createIpAccess({ store });
export const securityCenter = createSecurityCenter({ store, config, ipAccess });
const categoryStore = createCategories(store);
export const app = express();
const publicCache = createPublicDataCache({ shared: infrastructure.publicCache });
const publicRead = (key, load) => config.mode === 'supabase' ? publicCache.get(key, load) : load();
const publicProducts = () => publicRead('products', async () => {
  await store.expire();
  return store.products();
});
const publicProduct = identifier => publicRead(`product:${identifier}`, async () => {
  await store.expire();
  return store.product(identifier);
});
let catalogRevision;
const catalogLive = createCatalogLive(publicProducts, {
  isAllowed: address => !ipAccess.lookup(address),
  version: config.mode === 'supabase' ? async () => {
    const revision = await store.catalogVersion();
    if (revision === null || (catalogRevision !== undefined && revision !== catalogRevision)) await publicCache.clear();
    catalogRevision = revision;
    return revision;
  } : undefined,
});
app.use((req, res, next) => {
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) &&
      /^\/api\/(?:orders|admin|seller|webhooks|demo\/pay)(?:\/|$)/.test(req.path)) {
    res.on('finish', () => {
      if (res.statusCode < 400) void publicCache.clear().then(() => catalogLive.refresh());
    });
  }
  next();
});
app.disable("x-powered-by");
if (config.trustProxy) app.set("trust proxy", config.trustProxy);
app.use(securityCenter.observe);
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", ...(config.captcha.enabled ? ['https://www.google.com/recaptcha/', 'https://www.gstatic.com/recaptcha/'] : [])],
        frameSrc: ["'self'", ...(config.captcha.enabled ? ['https://www.google.com/recaptcha/', 'https://recaptcha.google.com/recaptcha/'] : [])],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: [
          "'self'",
          "data:",
          "blob:",
          "https://shared.fastly.steamstatic.com",
          "https://vietqr.app",
          "https://*.googleusercontent.com",
          "https://cdn.discordapp.com",
          "https://media.discordapp.net",
        ],
        connectSrc: ["'self'", config.origin.replace(/^http/, 'ws'), ...(config.captcha.enabled ? ['https://www.google.com/recaptcha/'] : [])],
        fontSrc: ["'self'"],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        ...(config.production ? {} : { upgradeInsecureRequests: null }),
      },
    },
  }),
);
app.use(ipAccess.middleware);
app.use("/api", (req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});
const apiLimits = createApiLimits({ consume: infrastructure.consumeRateToken });
const { limiter } = apiLimits;
app.use('/api', apiLimits.early);
// This API accepts uncompressed request bodies. Reject compressed input rather
// than allocating a decompression stream for it.
app.use(express.json({ limit: '100kb', inflate: false }));
app.use(cookieParser());
// Studio exchange has its own exact DB-origin CSRF check. Mount only this
// capability router here; all ordinary mutations retain the storefront check.
app.use('/api/studio-gate', studioGate.publicRouter);
app.use("/api", (req, res, next) => {
  try {
    if (
      !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
      !["/webhooks/sepay", "/webhooks/pay2s"].includes(req.path)
    )
      requireOrigin(
        req.headers.origin,
        config.origin,
        req.headers["x-app-request"],
      );
    next();
  } catch (e) {
    next(e);
  }
});
app.use("/api", createPay2SRouter({ config, bankPayments, paymentIngress }));
const cookieOpts = {
  httpOnly: true,
  secure: config.production,
  sameSite: "lax",
  path: "/api",
  maxAge: sessionMaxAge,
};
const refreshCookies = createRefreshCookies(config.encryption);
function setAuth(res, s) {
  sendSession(res, s, cookieOpts, refreshCookies);
}
const verifyCaptcha = captchaGuard(config.captcha);
app.post(['/api/auth/login', '/api/auth/register', '/api/auth/registration/resend', '/api/auth/registration/verify', '/api/auth/forgot'], verifyCaptcha);
const registration = createRegistration({ config, store, makeAuthClient, nonceStore: actionNonces,
  checkDomain: config.mode === 'supabase' && config.signupEmailApi ? createDisposableDomainLookup() : undefined });
const passwordTransport = createPasswordTransport(config.encryption, undefined, {
  ...(config.mode === 'supabase' ? { nonceStore: createSupabaseNonceStore(store), requireEncrypted: true } : {}),
});
app.get('/api/auth/password-key', (req, res) => res.json(passwordTransport.publicKey()));
// Cloudflare Worker answers this at the edge using request.cf.country. The
// origin fallback keeps local development usable; origin access stays restricted
// by the deployment's Cloudflare ingress, not by a client-supplied country header.
app.get('/api/region', (req, res) => res.set('Cache-Control', 'private, no-store').json({ allowed: true }));
app.use("/api/auth/oauth", createOAuthRouter({ config, store, setAuth, clearVerification: res => adminOtp.clear(res) }));
function clearAuth(res) {
  adminOtp.clear(res);
  for (const name of ["kn_session", "kn_access", "kn_refresh"])
    res.clearCookie(name, { ...cookieOpts, maxAge: undefined });
}
function demoSession(res, id) {
  const token = opaque();
  store.db.sessions = store.db.sessions.filter((s) => s.expires > Date.now());
  store.db.sessions.push({
    token: digest(token),
    user_id: id,
    expires: Date.now() + 7 * 86400000,
  });
  store.save();
  res.cookie("kn_session", token, cookieOpts);
}
const adminOtp = createAdminOtp({ config, makeAuthClient });
const loginProtection = createLoginProtection({ config, store });
const passwordRecovery = createPasswordRecovery({ config, makeAuthClient, store, loginProtection });
app.use('/api/auth/login-recovery', loginRecoveryRouter({ config, recovery: passwordRecovery }));
app.post('/api/auth/refresh', sessionRefreshHandler({ config, makeAuthClient, store, operations, adminOtp, setAuth, clearAuth, refreshCookies }));
const authorized = Symbol('authorized-request');
const auth = async (req, res, next) => {
  try {
    ipAccess.requireAllowed(req.ip || req.socket?.remoteAddress);
    if (req[authorized]) return next();
    let verifiedToken = req.cookies.kn_session;
    if (config.mode === "demo") {
      const s = store.db.sessions.find(
        (s) =>
          safeEqual(s.token, digest(req.cookies.kn_session || "")) &&
          s.expires > Date.now(),
      );
      if (!s) throw new AppError("Vui lòng đăng nhập.", 401);
      req.user = store.profile(s.user_id);
    } else {
      const verified = await verifyBearer(req, makeAuthClient());
      verifiedToken = verified.token;
      req.user = await store.profile(verified.user.id);
      req.authUser = verified.user;
      req.authToken = verifiedToken;
    }
    if (!req.user) throw new AppError('Vui lòng đăng nhập lại.', 401);
    await operations.authorize(req, verifiedToken);
    if (
      req.authUser &&
      needsMfa(req.authUser, verifiedToken) &&
      !req.originalUrl.split("?")[0].startsWith("/api/auth/mfa/")
    ) {
      return res
        .status(403)
        .json({ error: "Vui lòng xác minh hai bước.", code: "MFA_REQUIRED" });
    }
    return adminOtp.guard(req, res, error => {
      if (error) return next(error);
      try { applyPasswordPolicy(req); } catch (error) { return next(error); }
      req[authorized] = true;
      next();
    });
  } catch (e) {
    if (e.status === 401) return res.status(401).json({ error: e.message, code: 'AUTH_REQUIRED' });
    next(e);
  }
};
const admin = (req, res, next) =>
  req.user.role === "admin"
    ? next()
    : next(new AppError("Bạn không có quyền quản trị.", 403));
const uuid = z.uuid();
app.use('/api', apiAccessGuard({ auth, admin }));
app.use('/api', apiLimits.authenticated);
app.use('/api/admin', studioGate.privateRouter);
app.use('/api', securityCenter.router);
app.use('/api', ipAccess.router);
const actionVerification = createActionVerification({ config, store, makeAuthClient, nonceStore: actionNonces, limiter });
app.use('/api', actionVerification.guard);
app.use('/api/auth/action-verification', actionVerification.router);
// Reuse the HTTP auth guard for socket delivery and commands, including session
// revocation, account suspension, MFA and the admin email proof. Never retain
// the HTTP request/socket or put a long-lived bearer token in a WebSocket URL.
const chatSellers = createSellers(store);
const supportMessage = z.object({ id: z.uuid(), body: z.string().trim().min(3).max(3000) }).strict();
export const chatLive = createChatLive({
  origin: config.origin,
  checkUpgrade: request => {
    request.app = app;
    ipAccess.requireAllowed(Reflect.get(express.request, 'ip', request));
  },
  authorize: context => new Promise((resolveUser, reject) => {
    const request = { ...context, headers: { ...context.headers }, cookies: { ...context.cookies },
      originalUrl: '/api/chat/live-ticket', get(name) { return this.headers[name.toLowerCase()]; } };
    const response = { statusCode: 200, status(code) { this.statusCode = code; return this; },
      json(body) { reject(new AppError(body.error, this.statusCode)); } };
    void auth(request, response, error => error ? reject(error) : resolveUser(request.user));
  }),
  async presencePeers(topic, user) {
    if (!/^(order|product|thread):/.test(topic)) return null;
    const [customer, seller] = await chatRecipients(store, topic);
    if (!customer || !seller || (user.role !== 'admin' && user.id !== customer && user.id !== seller))
      throw new AppError('Không có quyền xem trạng thái cuộc trò chuyện.', 403);
    return { customer, seller };
  },
  async load(topic, user) {
    if (topic === 'inbox') return chatInbox(store, operations, user.id);
    if (topic.startsWith('thread:')) return threadConversation(store, user.id, topic.slice(7));
    if (topic.startsWith('product:')) return productConversation(store, user.id, topic.slice(8));
    if (topic.startsWith('order:')) return orderChatConversation(store, user.id, topic.slice(6));
    if (topic === 'seller-support') {
      if (user.role !== 'seller') throw new AppError('Cần quyền người bán.', 403);
      requireSeller(user);
      return chatSellers.support(user.id);
    }
    return store.tickets(user.id);
  },
  async command(topic, user, value) {
    if (topic.startsWith('thread:')) {
      const input = productMessageInput.parse(value);
      await checkChatAttachments(store, user.id, topic.slice(7), input.attachment_ids, 'thread');
      const data = await threadConversation(store, user.id, topic.slice(7), input);
      return { data, recipients: await chatRecipients(store, topic) };
    }
    if (topic.startsWith('product:')) {
      const input = productMessageInput.parse(value);
      await checkChatAttachments(store, user.id, topic.slice(8), input.attachment_ids, 'product');
      const data = await productConversation(store, user.id, topic.slice(8), input);
      let recipients = []; try { recipients = await chatRecipients(store, topic); } catch { /* Poll fallback remains available. */ }
      let linked;try{linked=await threadTopicForSource(store,topic);}catch{}
      return { data, recipients, topics:linked?[linked]:[] };
    }
    if (topic.startsWith('order:')) {
      const input = conversationInput.parse(value);
      if (['agree', 'refund', 'seller_refund'].includes(input.action))
        throw new AppError('Xác nhận hoàn tiền qua giao diện giao dịch để xác minh lại danh tính.', 403);
      if (input.action === 'message') await checkChatAttachments(store, user.id, topic.slice(6), input.attachment_ids);
      const data = await orderChatConversation(store, user.id, topic.slice(6), input.action, input.body, input.request_id, input.attachment_ids);
      let recipients = []; try { recipients = await chatRecipients(store, topic); } catch { /* Poll fallback remains available. */ }
      let linked;try{linked=await threadTopicForSource(store,topic);}catch{}
      return { data, recipients, topics:linked?[linked]:[] };
    }
    const input = supportMessage.parse(value);
    if (topic === 'seller-support') {
      if (user.role !== 'seller') throw new AppError('Cần quyền người bán.', 403);
      requireSeller(user);
      await chatSellers.support(user.id, input.id, input.body);
    } else {
      if (!(await store.tickets(user.id, false, input.id)).length) throw new AppError('Không tìm thấy yêu cầu.', 404);
      await store.addTicketMessage(user.id, input.id, input.body);
    }
  },
});
app.post('/api/chat/live-ticket', limiter(30, 60000, 'chat-ticket'), async (req, res) => {
  const { topic } = z.object({ topic: z.string().max(80) }).strict().parse(req.body);
  const context = { ip: req.ip, headers: { authorization: req.headers.authorization, 'user-agent': req.get('user-agent') },
    cookies: { kn_session: req.cookies.kn_session, kn_admin_verified: req.cookies.kn_admin_verified } };
  res.json(await chatLive.issue(topic, req.user, context));
});
app.use('/api', (req, res, next) => {
  if (['POST','PATCH','DELETE'].includes(req.method) &&
    /^\/(?:notifications\/(?:read|unread)|(?:order|product|thread)-chat\/[0-9a-f-]{36}\/read)\/?$/i.test(req.path)) {
    res.on('finish', () => { if (res.statusCode < 400) chatLive.invalidateUser(req.user.id); });
    return next();
  }
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) &&
      /^\/(?:order-chat|tickets|orders|seller|admin)(?:\/|$)/i.test(req.path)) {
    // Uploads are private drafts, not conversation changes. Publish only when
    // a message atomically claims its files, rather than refresh every chat.
    if (/^\/order-chat\/[0-9a-f-]{36}\/attachments\/[0-9a-f-]{36}\/?$/i.test(req.path)) return next();
    if (/^\/order-chat\/[0-9a-f-]{36}\/read\/?$/i.test(req.path)) return next();
    // An audited inventory read does not change any conversation.
    if (/^\/(admin|seller)\/variants\/[0-9a-f-]{36}\/inventory\/(shared|[0-9a-f-]{36})\/reveal\/?$/i.test(req.path)) return next();
    const item = /^\/order-chat\/([0-9a-f-]{36})\/?$/i.exec(req.path)?.[1];
    res.on('finish', () => {
      if (res.statusCode >= 400) return;
      chatLive.invalidate(item ? `order:${item}` : undefined);
      if (item) void chatRecipients(store, `order:${item}`).then(ids => ids.forEach(id => chatLive.invalidateUser(id))).catch(() => {});
      if (item) void threadTopicForSource(store, `order:${item}`).then(topic => {if(topic)chatLive.invalidate(topic);}).catch(() => {});
      if (item) chatLive.invalidate('support');
    });
  }
  next();
});
app.use('/api', passwordTransport.middleware.bind(passwordTransport));
app.use('/api', chatAttachmentsRouter({ store, mode: config.mode, auth, limiter }));
app.use('/api', chatAttachmentsRouter({ store, mode: config.mode, auth, limiter, kind: 'product' }));
app.use('/api', chatAttachmentsRouter({ store, mode: config.mode, auth, limiter, kind: 'thread' }));
app.use('/api', chatThreadsRouter({ store, auth, limiter, operations, changed: id => {
  chatLive.invalidate(`thread:${id}`); chatLive.invalidate('support');
  void chatRecipients(store, `thread:${id}`).then(ids => ids.forEach(uid => chatLive.invalidateUser(uid))).catch(() => {});
} }));
app.use('/api', productChatRouter({ store, auth, limiter, operations }));
app.use('/api', inventoryViewRouter({ store, auth, limiter }));
app.use("/api/auth/mfa", mfaRouter({ config, auth, limiter, setAuth }));
app.use('/api', categoriesRouter({ categories: categoryStore, auth, admin, limiter, store, publicRead }));
app.use("/api/auth/admin-otp", adminOtp.router({ auth, limiter }));
app.use("/api", operationsRouter({ operations, auth, admin, limiter, publicRead }));
app.use(
  "/api",
  mediaRouter({ store, mode: config.mode, auth, admin, limiter }),
);
const money = z.number().int().min(1000).max(100000000);
const email = z
  .email()
  .max(254)
  .transform((v) => v.toLowerCase());
const password = strongPassword;
app.use(
  "/api",
  accountRouter({
    operations,
    config,
    store,
    auth,
    limiter,
    makeAuthClient,
    setAuth,
    demoSession,
  }),
);
const credentials = z
  .object({ email, password: z.string().min(1).max(128) })
  .strict();
const orderSchema = z
  .object({
    legal: z.unknown(),
    items: z
      .array(
        z
          .object({
            variant_id: uuid,
            quantity: z.number().int().min(1).max(10),
          })
          .strict(),
      )
      .min(1)
      .max(20)
      .refine(
        (items) =>
          new Set(items.map((i) => i.variant_id)).size === items.length,
        "Gói sản phẩm bị trùng.",
      ),
    method: z.enum(["wallet", "sepay"]),
    coupon: z
      .string()
      .max(32)
      .transform((v) => v.trim().toUpperCase())
      .default(""),
    customer_note: z.string().max(1000).default(""),
  })
  .strict();
const secretsSchema = inventoryInput;
const productSchema = z
  .object({
    id: uuid.optional(),
    slug: z
      .string()
      .min(2)
      .max(100)
      .regex(/^[a-z0-9-]+$/),
    name: z.string().trim().min(2).max(140),
    category: categoryId,
    platform: z.string().max(60),
    subcategory: z.string().trim().max(60).default(""),
    subtitle: z.string().max(200).default(""),
    description: z.string().max(5000).default(""),
    product_kind: z.enum(["key", "account", "source", "product", "service"]).optional(),
    usage_notes: z.string().trim().max(10000).optional(),
    image: z
      .string()
      .max(600)
      .refine(
        (v) =>
          v === "" ||
          isStoreImage(v) ||
          /^https:\/\/shared\.fastly\.steamstatic\.com\/[a-zA-Z0-9_./-]+$/.test(
            v,
          ),
        "Chọn ảnh đã tải lên, ảnh có sẵn hoặc ảnh Steam CDN.",
      ),
    featured: z.boolean(),
    active: z.boolean(),
  })
  .strict();
const variantSchema = z
  .object({
    id: uuid.optional(),
    name: z.string().trim().min(2).max(140),
    price: money,
    original_price: money,
    delivery: z.enum(["key", "manual"]),
    active: z.boolean().optional(),
    unlimited: z.boolean().optional(),
    shared_key: z.string().trim().max(2000).optional(),
    is_preorder: z.boolean().default(false),
    expected_delivery: z.iso.date().nullable().default(null),
    stock: z.number().int().min(0).max(100000),
    region: z.string().min(1).max(60),
    warranty_days: z.number().int().min(0).max(3650).optional(),
  })
  .strict().refine(v => !v.is_preorder || (v.delivery === 'manual' && !!v.expected_delivery),
    'Đặt trước cần giao thủ công và ngày giao dự kiến.')
  .refine(v => !v.unlimited || (v.delivery === 'key' && !v.is_preorder && (!!v.id || !!v.shared_key)), 'Gói vô hạn cần giao mã và một key dùng chung.');
app.use('/api', sellersRouter({ store, auth, admin, limiter, operations, categoryStore, productSchema, variantSchema, secretsSchema }));
async function paymentInfo(p) {
  if (!p) return null;
  const route = await paymentRouting.prepare(p);
  const unmonitorableStaticTingee = route?.provider === 'tingee' &&
    route.qr_kind === 'static' &&
    (!route.va_account || !route.account || route.account !== route.va_account);
  const bank=route?.bank || config.bank, account=route?.account || config.account,
    accountName=route?.account_name || config.accountName;
  const query = new URLSearchParams({
    acc: account,
    bank,
    amount: String(p.amount),
    des: p.code,
    template: "compact",
    holder: accountName,
  });
  return {
    id:p.id,user_id:p.user_id,order_id:p.order_id,amount:p.amount,code:p.code,status:p.status,
    created_at:p.created_at,expires_at:route?.qr_expires_at || p.expires_at,
    provider:route?.provider || (route ? null : 'legacy'),
    qr_state:unmonitorableStaticTingee ? 'failed' : route?.state || 'ready',
    qr_kind:route?.qr_kind || null,
    bill_id:route?.bill_id || null,
    qr_url:
      route && (route.state!=='ready' || unmonitorableStaticTingee) ? null : route?.provider==='tingee' ? route.qr_image : config.mode === "supabase" && account
        ? `https://vietqr.app/img?${query}`
        : null,
    bank,
    account:route && (route.state!=='ready' || unmonitorableStaticTingee) ? '' : account,
    account_name:accountName,
    demo: config.mode === "demo",
  };
}
async function orderInfo(o) {
  const { fingerprint, idempotency, ...result } = o;
  return {
    ...result,
    payment: await paymentInfo(o.payment),
    items: o.items.map((i) => ({
      ...i,
      product_image: i.product_image || productImages[i.product_slug] || "",
      warranty_days: i.warranty_days ?? null,
      delivered_at: i.delivered_at ?? null,
      ...warrantyInfo(i, o.status),
    })),
  };
}
app.use('/api', (req, res, next) => { res.setHeader('X-Robots-Tag', 'noindex'); next(); });
app.get("/api/health", (req, res) => res.json({ ok: true, mode: config.mode }));
const steamArt = createSteamArt();
app.get('/api/steam-art', async (req, res) => res.json({ items: await steamArt() }));
app.get("/api/config", (req, res) =>
  res.json({
    mode: config.mode,
    captcha: { enabled: config.captcha.enabled, site_key: config.captcha.enabled ? config.captcha.siteKey : null },
    payments_ready: config.mode === "demo" || bankPayments.status().ready,
    demo_accounts:
      config.mode === "demo"
        ? { customer: "student@keynest.local", admin: "admin@keynest.local" }
        : null,
  }),
);
app.get("/api/products", async (req, res) => {
  if (req.query.live === '1') return catalogLive.subscribe(req, res);
  res.setHeader('Cache-Control', 'no-store');
  if (req.query.fresh === '1') {
    await store.expire({ force: true });
    return res.json(await store.products());
  }
  res.json(await publicProducts());
});
app.get("/api/catalog", async (req, res) => {
  const filters = catalogQuery.parse(req.query);
  res.json(await publicRead(`catalog:${JSON.stringify(filters)}`, async () => {
    await store.expire();
    return store.catalog(filters);
  }));
});
app.get("/api/products/:identifier", async (req, res) => {
  const identifier = z
    .string()
    .min(1)
    .max(120)
    .regex(/^[a-z0-9-]+$/)
    .parse(req.params.identifier);
  const product = await publicProduct(identifier);
  if (!product) throw new AppError("Không tìm thấy sản phẩm.", 404);
  res.json(product);
});
app.get("/api/promotions", async (req, res) =>
  res.json(
    (await publicRead('promotions', () => store.promotions())).sort(
      (a, b) =>
        Number(!!b.pinned) - Number(!!a.pinned) || a.code.localeCompare(b.code),
    ),
  ),
);
app.get("/api/banners", async (req, res) => res.json(await publicRead('banners', () => store.banners())));
app.get("/api/products/:id/reviews", async (req, res) =>
  res.json(
    await store.reviews(
      uuid.parse(req.params.id),
      z.coerce
        .number()
        .int()
        .min(1)
        .max(10000)
        .default(1)
        .parse(req.query.page),
    ),
  ),
);
app.get("/api/products/:id/comments", async (req, res) =>
  res.json(
    await store.comments(
      uuid.parse(req.params.id),
      z.coerce
        .number()
        .int()
        .min(1)
        .max(10000)
        .default(1)
        .parse(req.query.page),
    ),
  ),
);
app.post("/api/auth/login", async (req, res) => {
  const input = credentials.parse(req.body);
  let user;
  if (config.mode === "demo") {
    const u = await loginProtection.authenticate(input.email, async () => {
      const candidate = store.db.users.find(u => u.email === input.email);
      if (!candidate || !verifyPassword(input.password, candidate.password_hash)) throw new AppError('Email hoặc mật khẩu không đúng.', 401);
      return candidate;
    });
    await operations.checkAccess(u.id);
    adminOtp.clear(res);
    demoSession(res, u.id);
    user = store.profile(u.id);
    req.passwordPolicy = demoPasswordPolicy(store, u.id);
  } else {
    const { data } = await loginProtection.authenticate(input.email, async () => {
      const client = makeAuthClient();
      const result = await client.auth.signInWithPassword(input);
      if (result.error) {
        if (result.error.code === 'email_not_confirmed')
          throw Object.assign(new AppError('Email chưa được xác minh. Hãy nhập mã xác nhận để hoàn tất đăng ký.', 403), { code: 'EMAIL_VERIFICATION_REQUIRED' });
        if (result.error.code === 'invalid_credentials') throw new AppError('Email hoặc mật khẩu không đúng.', 401);
        throw new AppError('Chưa thể đăng nhập. Kiểm tra xác minh email hoặc thử lại sau.', result.error.status >= 500 ? 503 : 400);
      }
      return { data: result.data, client };
    });
    await operations.checkAccess(data.user.id);
    adminOtp.clear(res);
    setAuth(res, data.session);
    user = await store.profile(data.user.id);
    req.user = user; req.authUser = data.user; req.authToken = data.session.access_token;
    await operations.authorize(req, req.authToken);
    if (needsMfa(data.user, data.session.access_token))
      return res.json({ mfa_required: true });
    if (user.role === "admin")
      return res.json({ admin_otp_required: true });
  }
  req.user = user;
  res.json(passwordUser(req));
});
app.post("/api/auth/register", async (req, res) => {
  const input = z
    .object({ email, password, name: z.string().trim().min(2).max(80), legal: z.unknown() })
    .strict()
    .parse(req.body);
  if (config.mode === "demo") {
    const consent = accountConsentRecord(input.legal, 'email-registration');
    await assertSignupEmailAllowed(store, input.email);
    const u = store.register(input.email, input.password, input.name, consent);
    demoSession(res, u.id);
    return res.json({ user: u });
  }
  res.json(await registration.register(input));
});
app.post('/api/auth/registration/resend', async (req, res) => {
  if (config.mode !== 'supabase') throw new AppError('Xác minh email cần Supabase Auth.', 400);
  const input = z.object({ email }).strict().parse(req.body);
  res.json(await registration.resend(input.email));
});
app.post('/api/auth/registration/verify', async (req, res) => {
  if (config.mode !== 'supabase') throw new AppError('Xác minh email cần Supabase Auth.', 400);
  const input = z.object({ challenge: z.string().min(32).max(4096), code: z.string().regex(/^\d{6,10}$/) }).strict().parse(req.body);
  const result = await registration.verify(input);
  adminOtp.clear(res);
  setAuth(res, result.session);
  res.json({ user: result.user });
});
app.post(
  "/api/auth/forgot",
  (req, res, next) => {
    if (
      config.mode === "supabase" &&
      (req.headers.authorization || req.cookies.kn_refresh)
    )
      return auth(req, res, next);
    next();
  },
  requirePasswordSession,
  async (req, res) => {
    const input = z.object({ email }).strict().parse(req.body);
    if (config.mode === "demo")
      throw new AppError(
        "Demo không gửi email. Hãy dùng tài khoản mẫu hoặc đăng ký mới.",
      );
    await passwordRecovery.request(input.email);
    res.json({
      message: "Nếu email tồn tại, hướng dẫn đặt lại mật khẩu sẽ được gửi.",
    });
  },
);
app.post("/api/auth/reset/verify", async (req, res) => {
  if (config.mode === "demo")
    throw new AppError("Chức năng này cần Supabase Auth.");
  const input = z
    .object({
      token_hash: z.string().min(20).max(1024),
      type: z.literal("recovery"),
      recovery_id: z.string().uuid(),
    })
    .strict()
    .parse(req.body);
  res.json(await passwordRecovery.redeem(input));
});
app.post("/api/auth/reset", async (req, res) => {
  if (config.mode === "demo")
    throw new AppError("Chức năng này cần Supabase Auth.");
  const input = z
    .object({
      ticket: z.string().min(32).max(256),
      password,
    })
    .strict()
    .parse(req.body);
  const session = await passwordRecovery.complete(input);
  adminOtp.clear(res);
  setAuth(res, session);
  res.json({ message: "Mật khẩu đã được cập nhật." });
});
app.get("/api/me", auth, async (req, res) => res.json(req.user));
app.post('/api/admin/customers/:id/login-unlock', auth, admin, limiter(10, 15 * 60000, 'login-unlock'), async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  const profile = await store.profile(id);
  if (!profile?.email) throw new AppError('Không tìm thấy tài khoản.', 404);
  const hash = recoveryEmailHash(profile.email, config.encryption);
  if (config.mode === 'demo') {
    if (store.db.login_attempts) delete store.db.login_attempts[hash];
    store.db.audit.push({ id: opaque(), user_id: req.user.id, action: 'login_protection_unlocked', target: id, created_at: new Date().toISOString() });
    store.save();
  } else {
    const { error } = await store.client.rpc('unlock_login_protection', { p_actor: req.user.id, p_user: id, p_email_hash: hash });
    if (error) throw new AppError('Chưa thể mở khóa xác minh.', 503);
  }
  res.json({ message: 'Đã mở khóa bảo mật đăng nhập. Khách có thể thử đăng nhập lại.' });
});
app.get('/api/cart', auth, async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  res.json({ user_id: req.user.id, items: await store.cart(req.user.id) });
});
app.put('/api/cart', auth, limiter(120), async (req, res) => {
  const input = z.object({
    user_id: uuid,
    items: z.array(z.object({ variant_id: uuid, quantity: z.number().int().min(1).max(10) }).strict()).max(20)
      .refine(items => new Set(items.map(i => i.variant_id)).size === items.length),
  }).strict().parse(req.body);
  // A queued browser write must never cross an account switch.
  if (input.user_id !== req.user.id) throw new AppError('Tài khoản đã thay đổi. Vui lòng tải lại giỏ hàng.', 409);
  const current = new Map((await store.cart(req.user.id)).map(item => [item.variant_id, item.quantity]));
  const added = input.items.filter(item => item.quantity > (current.get(item.variant_id) || 0));
  if (added.length) {
    await store.expire({ force: true });
    const available = new Map((await store.products()).flatMap(product => product.variants.map(variant => [variant.id, variant])));
    if (added.some(item => !available.has(item.variant_id) || available.get(item.variant_id).stock < item.quantity))
      throw new AppError('Sản phẩm đã hết hoặc không còn đủ số lượng. Vui lòng cập nhật giỏ hàng.', 409);
  }
  res.setHeader('Cache-Control', 'private, no-store');
  res.json({ user_id: req.user.id, items: await store.saveCart(req.user.id, input.items) });
});
app.patch("/api/me", auth, async (req, res) =>
  res.json(
    await store.updateProfile(
      req.user.id,
      z
        .object({ name: z.string().trim().min(2).max(80) })
        .strict()
        .parse(req.body),
    ),
  ),
);
app.post('/api/auth/logout', sessionLogoutHandler({ config, store, makeAuthClient, refreshCookies, clearAuth }));
app.get("/api/orders", auth, async (req, res) =>
  res.json(await Promise.all((await store.orders(req.user.id)).map(orderInfo))),
);
app.get('/api/payments/:id', auth, async (req, res) => {
  const details = req.query.details === '1';
  const payment = await store.paymentStatus(req.user.id, uuid.parse(req.params.id), details);
  if (!payment) throw new AppError('Không tìm thấy giao dịch.', 404);
  res.setHeader('Cache-Control', 'private, no-store');
  // Expiration is safe to display immediately. Settlement still checks database
  // time transactionally; a browser can never promote a payment to paid.
  const status = payment.status === 'pending' && Date.parse(payment.expires_at) <= Date.now()
    ? 'expired' : payment.status;
  if (details) return res.json(await paymentInfo({ ...payment, status }));
  res.json({ id: payment.id, status });
});
app.post("/api/coupons/preview", auth, async (req, res) => {
  const input = z
    .object({
      code: z
        .string()
        .trim()
        .min(3)
        .max(32)
        .transform((v) => v.toUpperCase()),
      items: orderSchema.shape.items,
    })
    .strict()
    .parse(req.body);
  res.json(await store.quoteCoupon(req.user.id, input.code, input.items, couponRequestIp(req)));
});
app.get("/api/orders/:id", auth, async (req, res) => {
  const id = uuid.parse(req.params.id);
  const order = (await store.orders(req.user.id, false, id))[0];
  if (!order) throw new AppError("Không tìm thấy đơn hàng.", 404);
  res.json({
    ...await orderInfo(order),
    warranty_requests: (await store.tickets(req.user.id)).filter(
      (t) => t.kind === "warranty" && t.order_id === id,
    ),
  });
});
app.post(
  "/api/orders/:id/warranty",
  auth,
  limiter(8, 15 * 60000),
  verifyCaptcha,
  async (req, res) => {
    const payload = z
      .object({
        key_ids: z
          .array(uuid)
          .min(1)
          .max(200)
          .refine((ids) => new Set(ids).size === ids.length),
        message: z.string().trim().min(10).max(3000),
      })
      .strict()
      .parse(req.body);
    res
      .status(201)
      .json(
        await store.createWarranty(
          req.user.id,
          uuid.parse(req.params.id),
          payload,
        ),
      );
  },
);
app.post("/api/orders", auth, async (req, res) => {
  const payload = orderSchema.parse(req.body);
  payload.legal = consentProof(payload.legal, 'order');
  const idempotency = uuid.parse(req.headers["idempotency-key"]);
  if (payload.method === "sepay") bankPayments.assertReady();
  const o = await store.createOrder(req.user.id, payload, idempotency, payload.coupon ? couponRequestIp(req) : undefined);
  const result = (await store.orders(req.user.id, false, o.id))[0];
  res.status(201).json(await orderInfo(result));
});
app.get('/api/orders/:id/contract', auth, limiter(10, 60000, 'order-contract'), async (req, res) => {
  const order = (await store.orders(req.user.id, false, uuid.parse(req.params.id)))[0];
  if (!order) throw new AppError('Không tìm thấy đơn hàng.', 404);
  res.set('Cache-Control', 'private, no-store').json(orderContract(order, req.user));
});
app.post("/api/orders/:id/cancel", auth, async (req, res) => {
  await store.cancel(req.user.id, uuid.parse(req.params.id));
  res.json({ ok: true });
});
app.get("/api/wallet", auth, async (req, res) => {
  const [profile, ledger, payments] = await Promise.all([
    store.profile(req.user.id), store.ledger(req.user.id), store.payments(req.user.id),
  ]);
  res.json({
    balance: profile.balance,
    ledger,
    payments: await Promise.all(payments
      .filter((p) => !p.order_id)
      .map(paymentInfo)),
  });
});
app.post("/api/wallet/topup", auth, async (req, res) => {
  const { amount } = z
    .object({ amount: z.number().int().min(10000).max(50000000).multipleOf(1000) })
    .strict()
    .parse(req.body);
  bankPayments.assertReady();
  res
    .status(201)
    .json(await paymentInfo(await store.createTopup(req.user.id, amount)));
});
app.post("/api/demo/pay/:id", auth, async (req, res) => {
  if (config.mode !== "demo") throw new AppError("Không tìm thấy.", 404);
  const p = store.db.payments.find(
    (p) => p.id === uuid.parse(req.params.id) && p.user_id === req.user.id,
  );
  if (!p) throw new AppError("Không tìm thấy giao dịch.", 404);
  res.json(await store.settle(`demo-${p.id}`, p.code, p.amount));
});
app.post("/api/webhooks/sepay", async (req, res) => {
  if (
    config.mode !== "supabase" ||
    config.paymentProvider !== "sepay" ||
    !config.webhook
  )
    throw new AppError("Webhook chưa cấu hình.", 503);
  if (!safeEqual(req.headers.authorization, `Apikey ${config.webhook}`))
    throw new AppError("Webhook không hợp lệ.", 401);
  const payload = z
    .object({
      id: z.number().int().positive(),
      accountNumber: z.string(),
      transferType: z.enum(["in", "out"]),
      transferAmount: z.number().int().positive().max(1000000000000),
      code: z.string().nullable().optional(),
      content: z.string().max(5000),
    })
    .passthrough()
    .parse(req.body);
  const result = await paymentIngress.accept("sepay", {
    id: String(payload.id),
    account: payload.accountNumber,
    direction: payload.transferType,
    currency: "VND",
    amount: payload.transferAmount,
    content: payload.content,
    code: payload.code,
  });
  res.json({ success: true, ...result });
});
app.get("/api/tickets", auth, async (req, res) =>
  res.json(await store.tickets(req.user.id)),
);
app.get("/api/tickets/:id", auth, async (req, res) => {
  const ticket = (
    await store.tickets(req.user.id, false, uuid.parse(req.params.id))
  )[0];
  if (!ticket) throw new AppError("Không tìm thấy yêu cầu hỗ trợ.", 404);
  res.json(ticket);
});
app.post(
  "/api/tickets/:id/messages",
  auth,
  limiter(15, 15 * 60000),
  async (req, res) => {
    const { body } = z
      .object({ body: z.string().trim().min(3).max(3000) })
      .strict()
      .parse(req.body);
    const id = uuid.parse(req.params.id);
    if (!(await store.tickets(req.user.id, false, id)).length) throw new AppError('Không tìm thấy yêu cầu.', 404);
    await store.addTicketMessage(req.user.id, id, body);
    res.status(201).json({ ok: true });
  },
);
app.post("/api/tickets", auth, limiter(5), verifyCaptcha, async (req, res) =>
  res.status(201).json(
    await store.createTicket(
      req.user.id,
      z
        .object({
          subject: z.string().trim().min(3).max(120),
          message: z.string().trim().min(10).max(3000),
        })
        .strict()
        .parse(req.body),
    ),
  ),
);
app.post("/api/comments", auth, limiter(12, 15 * 60000), async (req, res) =>
  res.status(201).json(
    await store.createComment(
      req.user.id,
      z
        .object({
          product_id: uuid,
          body: z.string().trim().min(3).max(1000),
        })
        .strict()
        .parse(req.body),
    ),
  ),
);
app.post("/api/comments/:id/delete", auth, async (req, res) =>
  res.json(
    await store.deleteComment(
      req.user.id,
      req.user.role === "admin",
      uuid.parse(req.params.id),
    ),
  ),
);
app.post("/api/reviews", auth, limiter(12, 15 * 60000), async (req, res) =>
  res.status(201).json(
    await store.createReview(
      req.user.id,
      z
        .object({
          product_id: uuid,
          rating: z.number().int().min(1).max(5),
          comment: z.string().trim().min(3).max(1000),
        })
        .strict()
        .parse(req.body),
    ),
  ),
);
app.use("/api/admin", auth, admin);
for (const [path, kind, schema] of [
  ['categories', 'category', categoryId],
  ['coupons', 'coupon', z.string().min(3).max(32).regex(/^[A-Z0-9_-]+$/)],
  ['banners', 'banner', uuid],
]) {
  app.delete(`/api/admin/${path}/:id`, limiter(30, 60000, `delete-${kind}`), async (req, res) => {
    await deleteAdminRecord(store, req.user.id, kind, schema.parse(req.params.id));
    res.json({ ok: true });
  });
}
app.get("/api/admin/bank-payments/status", (req, res) =>
  res.json({
    ...bankPayments.status(),
    infrastructure: infrastructure.status(),
  }),
);
app.get("/api/admin/orders/:id", async (req, res) => {
  const id = uuid.parse(req.params.id);
  const order = (await store.orders(req.user.id, true, id))[0];
  if (!order) throw new AppError("Không tìm thấy đơn hàng.", 404);
  const [customer, tickets] = await Promise.all([
    store.profile(order.user_id),
    store.tickets(order.user_id),
  ]);
  res.json({
    ...await orderInfo(order),
    customer,
    warranty_requests: tickets.filter(
      (t) => t.kind === "warranty" && t.order_id === id,
    ),
  });
});
app.get("/api/admin/tickets/:id", async (req, res) => {
  const ticket = (
    await store.tickets(req.user.id, true, uuid.parse(req.params.id))
  )[0];
  if (!ticket) throw new AppError("Không tìm thấy yêu cầu hỗ trợ.", 404);
  res.json({ ...ticket, customer: await store.profile(ticket.user_id) });
});
app.get("/api/admin/inventory/:id", async (req, res) => {
  const filters = z
    .object({
      state: z.enum(["all", "available", "assigned"]).default("all"),
      page: z.coerce.number().int().min(1).max(10000).default(1),
      page_size: z.coerce.number().int().min(1).max(100).default(25),
    })
    .strict()
    .parse(req.query);
  res.json(await store.inventory(uuid.parse(req.params.id), filters));
});
app.get("/api/admin/overview", async (req, res) => {
  const data = await store.overview();
  res.json({
    ...data,
    orders: await Promise.all(data.orders.map(orderInfo)),
    products: await store.products(true),
  });
});
app.post("/api/admin/reconcile/:transaction", async (req, res) => {
  const transaction = z.string().min(1).max(100).parse(req.params.transaction);
  const input = z
    .object({ user_id: uuid, reason: z.string().trim().min(10).max(1000) })
    .strict()
    .parse(req.body);
  await store.reconcile(transaction, input.user_id, input.reason, req.user.id);
  res.json({ ok: true });
});
app.post("/api/admin/coupons", async (req, res) => {
  const input = z
    .object({
      code: z
        .string()
        .trim()
        .min(3)
        .max(32)
        .regex(/^[A-Z0-9_-]+$/),
      percent: z.number().int().min(1).max(90),
      max_discount: money,
      active: z.boolean(),
      expires_at: z.iso.datetime().nullable(),
      discount_type: z.enum(["percent", "fixed"]).default("percent"),
      fixed_amount: z.number().int().min(0).max(100000000).default(0),
      min_subtotal: z.number().int().min(0).max(100000000).default(0),
      total_limit: z
        .number()
        .int()
        .min(1)
        .max(1000000)
        .nullable()
        .default(null),
      per_user_limit: z
        .number()
        .int()
        .min(1)
        .max(1000000)
        .nullable()
        .default(null),
      starts_at: z.iso.datetime().nullable().default(null),
      category: categoryId.default("all"),
      product_ids: z.array(uuid).max(100).default([]),
      first_order_only: z.boolean().default(false),
    })
    .strict()
    .refine(
      (c) => c.discount_type !== "fixed" || c.fixed_amount >= 1000,
      "Số tiền giảm cố định tối thiểu 1.000đ.",
    )
    .refine(
      (c) =>
        !c.starts_at ||
        !c.expires_at ||
        Date.parse(c.starts_at) < Date.parse(c.expires_at),
      "Ngày kết thúc phải sau ngày bắt đầu.",
    )
    .parse(req.body);
  if (input.category !== 'all') await categoryStore.require(input.category);
  const result = await store.saveCoupon(input);
  await store.audit(req.user.id, "save_coupon", input.code);
  res.json(result);
});
app.post('/api/admin/products/:id/review', async (req, res) => {
  const id = uuid.parse(req.params.id);
  const { version, approve, reason } = z.object({ version: z.number().int().positive(), approve: z.boolean(), reason: z.string().trim().max(2000).default('') }).strict().parse(req.body);
  if (!approve && reason.length < 10) throw new AppError('Nhập lý do từ chối ít nhất 10 ký tự.');
  if (store.db) {
    const p = store.db.products.find(p => p.id === id && p.seller_id);
    if (!p || (p.review_version || 1) !== version) throw new AppError('Sản phẩm đã thay đổi. Tải lại để kiểm tra.', 409);
    if (approve && !p.variants.some(v => v.active !== false)) throw new AppError('Cần ít nhất một gói đang hoạt động.');
    const reviewStatus = approve ? 'approved' : 'rejected';
    if (p.review_status !== reviewStatus || p.review_reason !== reason) {
      store.db.notifications ||= [];
      store.db.notifications.push({
        id: `seller-review:${id}:${version + 1}`, user_id: p.seller_id,
        title: `${approve ? 'Sản phẩm đã được duyệt' : 'Sản phẩm bị từ chối'} · ${p.name}`,
        body: approve ? 'Admin đã duyệt sản phẩm của bạn và mở bán trên cửa hàng.' : `Lý do: ${reason}\nChỉnh sửa sản phẩm để admin kiểm tra lại.`,
        href: '/seller?tab=products', created_at: new Date().toISOString(), read_at: null,
      });
    }
    Object.assign(p, { review_status: reviewStatus, review_reason: reason, active: approve, review_version: version + 1 });
    store.save();
    await store.audit(req.user.id, approve ? 'seller_product_approved' : 'seller_product_rejected', id);
  } else await store.query(store.client.rpc('review_seller_product', { p_actor: req.user.id, p_product: id, p_version: version, p_approve: approve, p_reason: reason }));
  res.json({ ok: true });
});
app.post("/api/admin/products", async (req, res) => {
  const input = productSchema.parse(req.body);
  await categoryStore.require(input.category);
  const result = await store.saveProduct(input);
  await store.audit(req.user.id, "save_product", result.id);
  res.json(result);
});
app.delete("/api/admin/products/:id", async (req, res) => {
  const id = uuid.parse(req.params.id);
  await store.deleteProduct(id, req.user.id);
  res.json({ ok: true });
});
app.get("/api/admin/banners", async (req, res) =>
  res.json(await store.banners(true)),
);
app.post("/api/admin/banners", async (req, res) => {
  const input = z
    .object({
      id: uuid.optional(),
      title: z.string().trim().min(2).max(100),
      eyebrow: z.string().trim().max(60),
      description: z.string().trim().max(240),
      image: z
        .string()
        .max(600)
        .refine(isStoreImage, "Chọn ảnh đã tải lên hoặc ảnh Steam CDN hợp lệ."),
      href: z
        .string()
        .max(300)
        .refine(
          (v) =>
            /^\/(?:products\/[a-z0-9-]+|catalog(?:\?[^\s\\#]*)?|promotions|guide|wallet|support)$/.test(
              v,
            ) && !/[<>]/.test(v),
          "Liên kết phải trỏ tới một trang trong cửa hàng.",
        ),
      cta: z.string().trim().min(2).max(40),
      active: z.boolean(),
      sort_order: z.number().int().min(0).max(999),
    })
    .strict()
    .parse(req.body);
  const result = await store.saveBanner(input);
  await store.audit(req.user.id, "save_banner", result.id);
  res.json(result);
});
app.post("/api/admin/products/:id/variants", async (req, res) => {
  const id = uuid.parse(req.params.id);
  const result = await store.saveVariant(id, variantSchema.parse(req.body));
  await store.audit(req.user.id, "save_variant", id);
  res.json(result);
});
app.delete("/api/admin/variants/:id", async (req, res) => {
  const id = uuid.parse(req.params.id);
  await store.deleteVariant(id, req.user.id);
  res.json({ ok: true });
});
app.post("/api/admin/inventory/:id", async (req, res) => {
  const id = uuid.parse(req.params.id);
  const result = await store.importKeys(
    id,
    secretsSchema.parse(req.body).secrets,
  );
  await store.audit(req.user.id, "import_inventory", id);
  res.json(result);
});
app.post("/api/admin/orders/:id/fulfill", async (req, res) => {
  const id = uuid.parse(req.params.id);
  await store.fulfill(id, secretsSchema.parse(req.body).secrets);
  await store.audit(req.user.id, "fulfill_order", id);
  res.json({ ok: true });
});
app.post("/api/admin/orders/:id/refund", async (req, res) => {
  const id = uuid.parse(req.params.id);
  const input = z
    .object({
      ticket_id: uuid,
      method: z.enum(["wallet", "external"]),
      reason: z.string().trim().min(10).max(2000),
      reference: z.string().trim().max(200).default(""),
    })
    .strict()
    .refine(
      (v) => v.method !== "external" || v.reference.length >= 3,
      "Nhập mã giao dịch đã hoàn bên ngoài.",
    )
    .parse(req.body);
  await store.refund(id, { ...input, actor: req.user.id });
  res.json({ ok: true });
});
app.post("/api/admin/coupons/:code/pin", async (req, res) => {
  const code = z.string().min(3).max(32).parse(req.params.code);
  const { pinned } = z.object({ pinned: z.boolean() }).strict().parse(req.body);
  if (config.mode === "demo") {
    const coupon = store.db.coupons.find((c) => c.code === code);
    if (!coupon) throw new AppError("Không tìm thấy mã giảm giá.", 404);
    coupon.pinned = pinned;
    store.save();
  } else {
    const rows = await store.query(
      store.client
        .from("coupons")
        .update({ pinned })
        .eq("code", code)
        .select("code"),
    );
    if (!rows.length) throw new AppError("Không tìm thấy mã giảm giá.", 404);
  }
  await store.audit(req.user.id, pinned ? "pin_coupon" : "unpin_coupon", code);
  res.json({ pinned });
});
app.post("/api/admin/tickets/:id/reply", async (req, res) => {
  const id = uuid.parse(req.params.id);
  if (!(await store.tickets(req.user.id, true, id)).length) throw new AppError('Không tìm thấy yêu cầu.', 404);
  const { reply, status, priority } = z
    .object({
      reply: z.string().trim().min(3).max(3000),
      status: z.enum(["open", "in_progress", "closed"]).default("closed"),
      priority: z.enum(["low", "normal", "high"]).default("normal"),
    })
    .strict()
    .parse(req.body);
  await store.replyTicket(id, reply, req.user.id, status, priority);
  await store.audit(req.user.id, "reply_ticket", id);
  res.json({ ok: true });
});
app.delete('/api/admin/tickets/:id', async (req, res) => {
  const id = uuid.parse(req.params.id);
  if (!(await store.tickets(req.user.id, true, id)).length) throw new AppError('Không tìm thấy yêu cầu.', 404);
  await store.deleteTicket(id);
  await store.audit(req.user.id, 'delete_ticket', id);
  res.json({ ok: true });
});
app.use("/api", (req, res) =>
  res.status(404).json({ error: "Không tìm thấy API." }),
);
if (existsSync(resolve("dist/index.html"))) {
  const pageTemplate = readFileSync(resolve('dist/index.html'), 'utf8');
  app.get('/robots.txt', (req, res) => res.type('text').send(
    'User-agent: *\nAllow: /\nDisallow: /admin\nDisallow: /account\nDisallow: /orders\nDisallow: /wallet\nDisallow: /seller\nDisallow: /checkout\nDisallow: /share-preview\nSitemap: ' + new URL('/sitemap.xml', config.origin).href + '\n',
  ));
  app.get('/sitemap.xml', async (req, res) => {
    const products = await publicProducts();
    const paths = ['/', '/catalog', '/privacy', '/terms', '/guide', ...products.filter(p => p.active !== false).map(p => '/products/' + encodeURIComponent(p.slug))];
    const xml = value => value.replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
    res.type('application/xml').send('<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">' + paths.map(path => '<url><loc>' + xml(new URL(path, config.origin).href) + '</loc></url>').join('') + '</urlset>');
  });
  app.get(['/share-preview', '/share-preview/products/:slug'], async (req, res) => {
    const path = req.params.slug ? `/products/${req.params.slug}` : '/';
    if (req.params.slug && !/^[a-z0-9-]{1,120}$/.test(req.params.slug)) return res.sendStatus(404);
    const meta = await socialMetadata(path, config.origin, { product: publicProduct });
    if (!meta) return res.sendStatus(404);
    res.type('html').send(`<!doctype html><html lang="vi"><head><meta charset="utf-8">${metadataHead(meta)}</head><body></body></html>`);
  });
  app.use(express.static(resolve("dist"), { index: false, setHeaders(res, path) {
    // Vite fingerprints every asset in this directory. HTML and private API
    // responses retain their separate cache policies.
    if (/[\\/]dist[\\/]assets[\\/]/.test(path)) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    if (/[\\/]images[\\/](share|products)[\\/]/.test(path)) res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  } }));
  app.get("/{*path}", async (req, res) => {
    const meta = await socialMetadata(req.path, config.origin, { product: publicProduct });
    if (!meta) return res.status(404).type('html').send(pageTemplate);
    res.type('html').send(injectPublicInformation(injectMetadata(pageTemplate, meta), req.path));
  });
}
app.use((err, req, res, next) => {
  if (err.code === 'CAPTCHA_REQUIRED' || err.code === 'CAPTCHA_INVALID') req.idsSignal = 'captcha_failure';
  if (err.code === 'CSRF_REJECTED') req.idsSignal = 'permission_denied';
  if (err instanceof ZodError || ['entity.parse.failed','entity.too.large','encoding.unsupported'].includes(err.type)) req.idsSignal = 'invalid_input';
  if (res.headersSent) return next(err);
  if (err.type === "entity.too.large")
    return res
      .status(413)
      .json({ error: "Tập tin quá lớn. Ảnh tải lên tối đa 8 MB." });
  if (err instanceof ZodError)
    return res
      .status(400)
      .json({ error: err.issues.map((i) => i.message).join(" ") });
  if (err.type === 'encoding.unsupported')
    return res.status(415).json({ error: 'Không hỗ trợ request body nén.', code: 'UNSUPPORTED_ENCODING' });
  if (err.type === "entity.parse.failed")
    return res.status(400).json({ error: "JSON không hợp lệ." });
  if (err.type === "entity.too.large")
    return res.status(413).json({ error: "Dữ liệu quá lớn." });
  if (!(err instanceof AppError))
    console.error("Unexpected error:", err.message);
  if (err instanceof AppError && err.retry_after) res.setHeader('Retry-After', String(err.retry_after));
  res.status(err.status || 500).json({
    ...(err instanceof AppError && err.code ? { code: err.code } : {}),
    ...(err instanceof AppError && err.retry_after ? { retry_after: err.retry_after } : {}),
    error:
      err instanceof AppError
        ? err.message
        : "Có lỗi hệ thống. Vui lòng thử lại.",
  });
});
export function createServer() {
  const server = createHttpServer(app);
  chatLive.attach(server);
  return server;
}
if (process.env.NODE_ENV !== "test") {
  await ipAccess.refresh();
  const idsIngest = await startIdsIngest({ path: config.idsSocket, record: securityCenter.record, heartbeat: securityCenter.heartbeat });
  const server = createServer().listen(
    config.port,
    config.host,
    () =>
      console.log(
        `KEYNEST API http://127.0.0.1:${config.port} [${config.mode}]`,
      ),
  );
  const idsTimer = setInterval(() => void securityCenter.flush(), 5000);
  idsTimer.unref();
  const ipBanTimer = setInterval(() => void ipAccess.refresh(), 5000);
  ipBanTimer.unref();
  const securityEmailWorker = createSecurityEmailWorker({ store, config });
  const securityEmailTimer = setInterval(() => void securityEmailWorker.tick(), 5000);
  securityEmailTimer.unref();
  void securityEmailWorker.tick();
  const timer = setInterval(
    () =>
      Promise.resolve(store.expire()).catch((e) =>
        console.error("Expiry failed:", e.message),
      ),
    60000,
  );
  timer.unref();
  const receiptWorker = createReceiptWorker({ store, config });
  const receiptTimer = setInterval(() => void receiptWorker.tick(), 5000);
  receiptTimer.unref();
  void receiptWorker.tick();
  const supportEmailWorker = createSupportEmailWorker({ store, config });
  const supportEmailTimer = setInterval(() => void supportEmailWorker.tick(), 15000);
  supportEmailTimer.unref();
  void supportEmailWorker.tick();
  const tingeeTimer=setInterval(()=>void paymentRouting.tick(),5000);
  tingeeTimer.unref();
  void paymentRouting.tick();
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    const force = setTimeout(() => process.exit(1), 30000);
    force.unref();
    clearInterval(timer);
    clearInterval(receiptTimer);
    clearInterval(supportEmailTimer);
    clearInterval(idsTimer); clearInterval(securityEmailTimer); clearInterval(ipBanTimer);
    await idsIngest?.close();
    await securityCenter.flush();
    clearInterval(tingeeTimer);
    catalogLive.close();
    chatLive.close();
    await new Promise((done) => server.close(done));
    await infrastructure.close();
    clearTimeout(force);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}
