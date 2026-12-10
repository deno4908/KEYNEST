import { canonicalIp } from './security-center.js';
import { AppError } from './security.js';

export const couponIpMessage = 'IP này đã dùng hoặc đang giữ lượt của mã giảm giá này.';
export function couponHostIp(value) {
  const ip = canonicalIp(value);
  if (!ip) throw new AppError('Không xác định được IP để áp dụng mã giảm giá. Vui lòng thử lại.', 503);
  return ip;
}

// Express derives req.ip from the configured trusted proxy hop. Never read an
// IP from the JSON body or directly trust a caller's forwarded/CF headers here.
export function couponRequestIp(req) {
  return couponHostIp(req.ip || req.socket?.remoteAddress);
}

export function assertDemoCouponIp(db, code, address) {
  const ip = couponHostIp(address);
  const active = new Set(db.orders.filter(o => ['pending', 'processing', 'completed', 'refunded'].includes(o.status)).map(o => o.id));
  if ((db.coupon_ips || []).some(claim => claim.code === code && canonicalIp(claim.ip) === ip && active.has(claim.order_id)))
    throw new AppError(couponIpMessage);
  return ip;
}

export async function couponIpQuery(store, name, parameters) {
  const result = await store.client.rpc(name, parameters).abortSignal(AbortSignal.timeout(20000));
  if (result.error && ['PGRST202', 'PGRST205', '42883', '42P01'].includes(result.error.code))
    throw new AppError('Mã giảm giá tạm thời chưa sẵn sàng. Vui lòng thử lại sau.', 503);
  return store.query(Promise.resolve(result));
}
