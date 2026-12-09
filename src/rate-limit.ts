export type RateLimitInfo = {
  id: number;
  path: string;
  message: string;
  retryAfter?: number;
  retryAt?: number;
};

let latest: RateLimitInfo | null = null;
let sequence = 0;
const listeners = new Set<() => void>();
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
  const message = typeof data.error === 'string' && data.error.trim() && code !== 'RATE_LIMITED'
    ? data.error.trim().slice(0, 300) : 'Bạn thao tác quá nhanh. Vui lòng chờ một chút rồi thử lại.';
  const info: RateLimitInfo = { id: ++sequence, path, message, retryAfter,
    retryAt: retryAfter === undefined ? undefined : now + retryAfter * 1000 };
  // This response opens the dedicated email-recovery flow in AuthModal.
  if (code !== 'PASSWORD_RECOVERY_REQUIRED') {
    latest = info;
    listeners.forEach(listener => listener());
  }
  return { ...info, code };
}
