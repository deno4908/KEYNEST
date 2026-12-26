export type RateLimitInfo = {
  id: number;
  path: string;
  message: string;
  retryAfter?: number;
  retryAt?: number;
};

let latest: RateLimitInfo | null = null;
let sequence = 0;
let reportedAt = 0;
const listeners = new Set<() => void>();
const messages: Record<string, string> = {
  RATE_LIMITED: 'Bạn thao tác quá nhanh. Vui lòng chờ một chút rồi thử lại.',
  RECOVERY_OTP_LOCKED: 'Luồng OTP đang tạm khóa do quá nhiều lần thử. Vui lòng chờ hết thời gian hoặc liên hệ hỗ trợ.',
  RECOVERY_SEND_COOLDOWN: 'Vui lòng chờ 90 giây trước khi yêu cầu email mới.',
  LOGIN_BUSY: 'Một lượt đăng nhập đang được kiểm tra. Vui lòng chờ rồi thử lại.',
  PASSWORD_RECOVERY_REQUIRED: 'Bạn đã nhập sai nhiều lần. Hãy xác minh OTP email và CAPTCHA để đặt mật khẩu mới.',
};
export const getRateLimit = () => latest;
export function subscribeRateLimit(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function dismissRateLimit(id: number) {
  if (latest?.id !== id) return;
  latest = null;
  listeners.forEach(listener => listener());
}

function seconds(value: unknown) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+(?:\.\d+)?$/.test(value.trim()))) return;
  const number = Number(value);
  if (Number.isFinite(number) && number > 0 && number <= 31536000) return Math.ceil(number);
}

// Works for application JSON as well as HTML/plain-text responses from a proxy.
// This reports the wait only; it never retries a request or replays a payment.
export function reportRateLimit(response: Response, body: unknown, path: string) {
  if (response.status !== 429) return null;
  const data = body && typeof body === 'object' && !Array.isArray(body)
    ? body as Record<string, unknown> : {};
  const now = Date.now();
  const header = response.headers.get('Retry-After');
  const headerSeconds = seconds(header) ?? (header ? seconds((Date.parse(header) - now) / 1000) : undefined);
  const waits = [seconds(data.retry_after), headerSeconds].filter((value): value is number => value !== undefined);
  const retryAfter = waits.length ? Math.max(...waits) : undefined;
  const code = typeof data.code === 'string' ? data.code : 'RATE_LIMITED';
  // Older proxies/providers may return unaccented Vietnamese or English.
  // Keep display copy local while preserving the server's code and cooldown.
  const message = Object.hasOwn(messages, code) ? messages[code] : messages.RATE_LIMITED;
  const info: RateLimitInfo = { id: ++sequence, path, message, retryAfter,
    retryAt: retryAfter === undefined ? undefined : now + retryAfter * 1000 };
  // This response opens the dedicated email-recovery flow in AuthModal.
  if (code !== 'PASSWORD_RECOVERY_REQUIRED') {
    const sameNotice = latest?.message === message
      && (latest.path === path || (latest.retryAt !== undefined && info.retryAt !== undefined))
      && now < (latest.retryAt ?? reportedAt + 10000);
    // Concurrent failures update the existing notice. An older
    // response with a shorter wait must not reset the countdown or animation.
    latest = sameNotice ? { ...info, id: latest!.id,
      path: (latest!.retryAt ?? 0) > (info.retryAt ?? 0) ? latest!.path : path,
      retryAt: Math.max(latest!.retryAt ?? 0, info.retryAt ?? 0) || undefined,
      retryAfter: Math.max(latest!.retryAfter ?? 0, info.retryAfter ?? 0) || undefined,
    } : info;
    reportedAt = now;
    listeners.forEach(listener => listener());
  }
  return { ...info, code };
}
