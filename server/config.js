import "dotenv/config";
import { randomBytes } from "node:crypto";
import { captchaConfig } from './captcha.js';
import { tingeeReady } from './tingee.js';
import { parseIdsExemptIps } from './ids-identity.js';
export const config = {
  studio: { enabled: process.env.STUDIO_GATE_ENABLED === 'true', origin: 'https://db.keynest.store' },
  receipts: {
    enabled: process.env.ORDER_RECEIPTS_ENABLED === 'true',
    apiKey: process.env.BREVO_API_KEY || '',
    sender: process.env.ORDER_RECEIPTS_FROM || '',
  },
  supportEmails: {
    enabled: process.env.SUPPORT_EMAILS_ENABLED === 'true' ||
      (process.env.SUPPORT_EMAILS_ENABLED !== 'false' && process.env.ORDER_RECEIPTS_ENABLED === 'true'),
    apiKey: process.env.BREVO_API_KEY || '',
    sender: process.env.ORDER_RECEIPTS_FROM || '',
  },
  captcha: captchaConfig(),
  securityEmails: {
    enabled: process.env.SECURITY_EMAILS_ENABLED === 'true' || (process.env.SECURITY_EMAILS_ENABLED !== 'false'
      && !!process.env.BREVO_API_KEY && !!process.env.ORDER_RECEIPTS_FROM),
    apiKey: process.env.BREVO_API_KEY || '', sender: process.env.ORDER_RECEIPTS_FROM || '',
  },
  idsSocket: process.env.IDS_SOCKET || '',
  idsExemptIps: parseIdsExemptIps(process.env.IDS_EXEMPT_IPS || ''),
  signupEmailApi: process.env.SIGNUP_EMAIL_API_ENABLED !== 'false',
  mode: process.env.APP_MODE || "demo",
  production: process.env.NODE_ENV === "production",
  port: Number(process.env.PORT || 3001),
  host: process.env.BIND_HOST || '127.0.0.1',
  origin: process.env.APP_ORIGIN || "http://127.0.0.1:5173",
  url: process.env.SUPABASE_URL,
  anon: process.env.SUPABASE_ANON_KEY,
  service: process.env.SUPABASE_SERVICE_ROLE_KEY,
  encryption: process.env.INVENTORY_ENCRYPTION_KEY,
  webhook: process.env.SEPAY_WEBHOOK_KEY,
  paymentProvider: process.env.BANK_PAYMENT_PROVIDER || "tingee",
  tingee: {
    qrMode: process.env.TINGEE_QR_MODE || 'dynamic',
    clientId: process.env.TINGEE_CLIENT_ID || '', secret: process.env.TINGEE_SECRET_TOKEN || '',
    baseUrl: process.env.TINGEE_BASE_URL || 'https://open-api.tingee.vn',
    bankBin: process.env.TINGEE_BANK_BIN || '970422',
    vaAccount: process.env.TINGEE_VA_ACCOUNT || '',
    accountName: process.env.TINGEE_ACCOUNT_NAME || '', merchantId: Number(process.env.TINGEE_MERCHANT_ID || 0),
  },
  pay2sWebhook: process.env.PAY2S_WEBHOOK_TOKEN || "",
  bank:
    process.env.BANK_CODE ||
    process.env.SEPAY_BANK ||
    (process.env.BANK_PAYMENT_PROVIDER === "sepay" ? "VCB" : "MB"),
  account:
    process.env.BANK_ACCOUNT_NUMBER || process.env.SEPAY_ACCOUNT_NUMBER || "",
  accountName:
    process.env.BANK_ACCOUNT_NAME || process.env.SEPAY_ACCOUNT_NAME || "",
  trustProxy: Number(process.env.TRUST_PROXY || 0),
  oauthProviders: {
    google: process.env.AUTH_GOOGLE_ENABLED === "true",
    discord: process.env.AUTH_DISCORD_ENABLED === "true",
  },
};
if (!["sepay", "pay2s", "tingee"].includes(config.paymentProvider))
  throw new Error("BANK_PAYMENT_PROVIDER phải là tingee, pay2s hoặc sepay.");
if (!['https://open-api.tingee.vn','https://uat-open-api.tingee.vn'].includes(config.tingee.baseUrl) ||
  !['static','dynamic'].includes(config.tingee.qrMode) ||
  !Number.isSafeInteger(config.tingee.merchantId) || config.tingee.merchantId < 0)
  throw new Error('Cấu hình endpoint / merchant Tingee không hợp lệ.');
if (config.receipts.enabled && (!config.receipts.apiKey || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(config.receipts.sender)))
  throw new Error('Email biên nhận cần BREVO_API_KEY và ORDER_RECEIPTS_FROM hợp lệ.');
if (process.env.SUPPORT_EMAILS_ENABLED && !['true', 'false'].includes(process.env.SUPPORT_EMAILS_ENABLED))
  throw new Error('SUPPORT_EMAILS_ENABLED phải là true hoặc false.');
if (config.supportEmails.enabled && (!config.supportEmails.apiKey || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(config.supportEmails.sender)))
  throw new Error('Email hỗ trợ cần BREVO_API_KEY và ORDER_RECEIPTS_FROM hợp lệ.');
if (!["demo", "supabase"].includes(config.mode))
  throw new Error("APP_MODE phải là demo hoặc supabase.");
if (process.env.SECURITY_EMAILS_ENABLED && !['true', 'false'].includes(process.env.SECURITY_EMAILS_ENABLED))
  throw new Error('SECURITY_EMAILS_ENABLED phải là true hoặc false.');
if (config.securityEmails.enabled && (!config.securityEmails.apiKey || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(config.securityEmails.sender)))
  throw new Error('Email IDS cần BREVO_API_KEY và ORDER_RECEIPTS_FROM hợp lệ.');
if (config.production && config.mode === "demo")
  throw new Error("Không được chạy demo trong production.");
if (
  config.mode === "supabase" &&
  (!config.url ||
    !config.anon ||
    !config.service ||
    !/^[a-f0-9]{64}$/i.test(config.encryption || ""))
)
  throw new Error("Thiếu cấu hình Supabase / khóa mã hóa 32 byte.");
if (
  config.production &&
  (!config.origin.startsWith("https://") ||
    (config.paymentProvider === 'tingee' && !tingeeReady(config.tingee)) ||
    (config.paymentProvider === "pay2s" &&
      (!config.pay2sWebhook || !config.account || !config.accountName)) ||
    (config.paymentProvider === "sepay" &&
      (!config.webhook ||
        config.webhook.length < 32 ||
        !config.account ||
        !config.accountName)))
)
  throw new Error(
    "Production yêu cầu HTTPS và cấu hình xác thực của nhà cung cấp thanh toán đã chọn.",
  );
// Demo key persisted by DemoStore. Never replace the production key after importing stock.
if (config.mode === "demo")
  config.encryption ||= randomBytes(32).toString("hex");
