import { rejectRegion } from './region';
import { publishDataChange } from './dataChanges';
import { requestActionProof } from './action-proof';
import { reportRateLimit } from './rate-limit';
import { receiveIpBlock } from './ip-access';
let accessToken: string | null = null;
let initialized = false;
let refreshing: Promise<boolean> | null = null;
export class ApiError extends Error {
  constructor(message: string, public status: number, public code?: string, public retryAfter?: number) { super(message); }
}

async function readBody(res: Response, path: string) {
  const malformed = Symbol('malformed JSON');
  const body = await res.json().catch(() => malformed);
  if (res.status === 403 && receiveIpBlock(body)) throw new ApiError('Kết nối này đã bị chặn truy cập.', 403, 'IP_BANNED');
  const limit = reportRateLimit(res, body, path);
  if (limit) throw new ApiError(limit.message, res.status, limit.code, limit.retryAfter);
  if (body === malformed) {
    if (res.status === 403) throw new ApiError('Máy chủ đã chặn yêu cầu (HTTP 403). Vui lòng liên hệ hỗ trợ để kiểm tra.', 403, 'PROXY_FORBIDDEN');
    throw new ApiError('Máy chủ chưa phản hồi đúng. Vui lòng thử lại sau.', res.ok ? 502 : res.status);
  }
  return body;
}

function receiveToken(res: Response) {
  const token = res.headers.get('X-Access-Token');
  if (token) accessToken = token;
}

function redirectTo(path: string) {
  if (typeof window !== 'undefined' && window.location.pathname !== path) {
    window.location.assign(path);
  }
}

async function refreshAccess(): Promise<boolean> {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    const res = await fetch('/api/auth/refresh', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'X-App-Request': 'keynest' },
    });
    const body = await readBody(res, '/auth/refresh');
    if (res.status === 403 && body?.code === 'REGION_RESTRICTED') {
      accessToken = null;
      throw rejectRegion();
    }
    if (!res.ok && res.status !== 401) throw new Error('Không thể khôi phục phiên đăng nhập. Vui lòng thử lại.');
    accessToken = null;
    receiveToken(res);
    initialized = true;
    return res.ok;
  })().finally(() => { refreshing = null; });
  return refreshing;
}

export async function api<T>(
  path: string,
  options: RequestInit = {},
  prepareBody?: () => Promise<string>,
  readSuccess?: (response: Response) => Promise<T>,
): Promise<T> {
  // Public storefront requests can start while the session is being restored.
  // Private routes and every mutation still wait for authentication as before.
  const publicRead = (options.method || 'GET').toUpperCase() === 'GET' &&
    ['/config', '/products', '/categories', '/catalog', '/banners', '/promotions', '/announcements'].includes(path.split('?')[0]);
  const recovery = ['/auth/reset/verify', '/auth/reset', '/auth/login-recovery/send', '/auth/login-recovery/verify', '/auth/registration/resend', '/auth/registration/verify'].includes(path);
  if (!initialized && !publicRead && !recovery) await refreshAccess();
  let actionProof: string | null = null;
  const send = async () => {
    const headers = new Headers(options.headers);
    if (!headers.has('Content-Type') && !(options.body instanceof FormData)) headers.set('Content-Type', 'application/json');
    headers.set('X-App-Request', 'keynest');
    if (actionProof) headers.set('X-Action-Proof', actionProof);
    if (accessToken && !recovery) headers.set('Authorization', `Bearer ${accessToken}`);
    return fetch(`/api${path}`, {
    cache: 'no-store',
    ...options,
    ...(prepareBody ? { body: await prepareBody() } : {}),
    credentials: "same-origin",
    headers,
    });
  };
  let res = await send();
  const read = (response: Response) => response.ok && readSuccess ? readSuccess(response) : readBody(response, path);
  let body = await read(res);
  if (body?.code === 'REGION_RESTRICTED') { accessToken = null; throw rejectRegion(); }
  if (!recovery && res.status === 401 && body?.code === 'AUTH_REQUIRED' && await refreshAccess()) {
    res = await send();
    body = await read(res);
    if (body?.code === 'REGION_RESTRICTED') { accessToken = null; throw rejectRegion(); }
  }
  receiveToken(res);
  if (body?.code === 'PASSWORD_EXPIRED' && typeof window !== 'undefined')
    window.dispatchEvent(new Event('keynest:password-expired'));
  if (res.status === 403 && body?.code === 'ACTION_VERIFICATION_REQUIRED' && typeof options.body === 'string') {
    actionProof = await requestActionProof(path, JSON.parse(options.body));
    res = await send(); body = await read(res); receiveToken(res);
  }
  if (path === '/auth/logout' && res.ok) accessToken = null;
  if (path === '/auth/login' && (body?.code === 'ADMIN_OTP_REQUIRED' || body?.admin_otp_required || body?.code === 'MFA_REQUIRED' || body?.mfa_required)) {
    // Cosmetic only: the welcome still requires an authenticated /me response.
    try { sessionStorage.setItem('kn-oauth-welcome', JSON.stringify({ provider: 'email', expires: Date.now() + 600000 })); } catch { /* Optional storage. */ }
  }
  if (body?.code === "ADMIN_OTP_REQUIRED" || body?.admin_otp_required) {
    if (
      typeof window !== 'undefined' &&
      !["/admin-verification", "/two-factor"].includes(window.location.pathname)
    )
      redirectTo("/admin-verification");
    throw new Error("Vui lòng xác minh OTP email dành cho admin.");
  }
  if (body?.code === "MFA_REQUIRED" || body?.mfa_required) {
    redirectTo("/two-factor");
    throw new Error("Vui lòng xác minh hai bước.");
  }
  if (!res.ok) throw new ApiError(body?.error || "Không thể kết nối.", res.status, body?.code, body?.retry_after);
  if (
    !['GET', 'HEAD', 'OPTIONS'].includes((options.method || 'GET').toUpperCase()) &&
    !/^\/(order|product|thread)-chat\/[0-9a-f-]{36}\/attachments\//i.test(path) &&
    !/^\/(admin|seller)\/variants\/[0-9a-f-]{36}\/inventory\/(shared|[0-9a-f-]{36})\/reveal$/i.test(path) &&
    typeof window !== 'undefined' &&
    typeof CustomEvent !== 'undefined'
  ) {
    publishDataChange(path);
  }
  return body;
}
export const apiBlob = (path: string, signal?: AbortSignal) => api<Blob>(path, { signal }, undefined, response => response.blob());
export const post = async <T>(
  path: string,
  body: unknown = {},
  headers: Record<string, string> = {},
) => {
  if (['/auth/login', '/auth/register', '/auth/reset', '/me/password'].includes(path) &&
      body && typeof body === 'object' && 'password' in body) {
    const { protectPasswordRequest } = await import('./password-transport');
    // A retry after session refresh is a new request with a fresh nonce.
    return api<T>(path, { method: 'POST', headers }, async () => JSON.stringify(await protectPasswordRequest(path, body)));
  }
  return api<T>(path, { method: "POST", body: JSON.stringify(body), headers });
};
export const money = (n: number) =>
  new Intl.NumberFormat("vi-VN", {
    style: "currency",
    currency: "VND",
    maximumFractionDigits: 0,
  }).format(n);
export const date = (d: string) =>
  new Date(d).toLocaleString("vi-VN", {
    timeZone: "Asia/Ho_Chi_Minh",
    hour: "2-digit",
    minute: "2-digit",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
  });
export const categories: Record<string, string> = {
  all: "Tất cả",
  game: "Game key",
  gift: "Gift card",
  topup: "Nạp game",
  mmo: "MMO & Proxy",
};
export function updateCategories(rows: { id: string; name: string }[]) {
  for (const key of Object.keys(categories)) delete categories[key];
  categories.all = 'Tất cả';
  for (const row of rows) if (/^[a-z][a-z0-9-]*$/.test(row.id) && !['all','constructor','prototype'].includes(row.id)) categories[row.id] = row.name;
}
export const statuses: Record<string, string> = {
  pending: "Chờ thanh toán",
  paid: "Đã thanh toán",
  processing: "Đang xử lý",
  completed: "Hoàn thành",
  expired: "Hết hạn",
  cancelled: "Đã hủy",
  refunded: "Đã hoàn tiền",
  in_progress: "Đang xử lý",
  open: "Đang chờ",
  closed: "Đã phản hồi",
};
