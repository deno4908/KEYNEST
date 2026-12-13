import { idsKindNames, idsSourceNames, idsRouteNames } from '../shared/ids-policy.js';
import { isIdsExempt } from './ids-identity.js';

const escape = value => String(value ?? '').replace(/[&<>"']/g,
  c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export const signalNames = idsKindNames;
const when = value => Number.isFinite(Date.parse(value)) ? new Intl.DateTimeFormat('vi-VN', {
  timeZone:'Asia/Ho_Chi_Minh',dateStyle:'short',timeStyle:'medium',hour12:false }).format(new Date(value))+' (giờ Việt Nam)' : null;
const countLines = (counts,labels) => Object.entries(counts || {}).filter(([key,value]) =>
  Object.hasOwn(labels,key) && Number.isSafeInteger(value) && value>0).map(([key,value]) => `${labels[key]}: ${value}`);

export function renderSecurityAlert(event, origin) {
  const url = new URL('/admin?tab=security', origin).href;
  const lines = [`IDS ghi nhận hoạt động nghi vấn từ IP ${event.ip}.`, `Điểm: ${event.score} · Số sự kiện trong cửa sổ: ${event.event_count}`,
    ...countLines(event.signals,signalNames),
    when(event.detected_at) ? `Phát hiện lúc: ${when(event.detected_at)}` : '',
    when(event.last_seen) ? `Sự kiện gần nhất: ${when(event.last_seen)}` : '',
    when(event.window_started) && when(event.window_ends_at) ? `Cửa sổ ghi nhận: ${when(event.window_started)} → ${when(event.window_ends_at)}` : '',
    ...countLines(event.sources,idsSourceNames).map(line => `Nguồn ${line}`),
    ...countLines(event.routes,idsRouteNames).map(line => `Nhóm API — ${line}`),
    event.snapshot_version === 2 ? 'Điểm và số lượt được giữ nguyên tại lúc phát hiện; bảng IDS hiển thị cửa sổ hiện tại.' : '',
    Object.keys(event.signals || {}).every(kind => ['rate_limit','invalid_input','waf_observation'].includes(kind))
      ? 'Dấu hiệu chủ yếu là giới hạn/định dạng request. Có thể liên quan đến tải dồn, mạng dùng chung hoặc cấu hình; cần đối chiếu log trước khi kết luận.' : '',
    event.rule_ids?.length ? `Rule WAF: ${event.rule_ids.join(', ')}` : '',
    'Đây là cảnh báo để kiểm tra, chưa phải kết luận IP đã xâm nhập. IDS không tự chặn IP.', url].filter(Boolean);
  return { subject: `KEYNEST · Cảnh báo IDS · ${event.ip}`, textContent: lines.join('\n\n'),
    htmlContent: `<html lang="vi"><meta charset="utf-8"><body style="background:#16181c;color:#eee;font:14px/1.8 Arial;padding:24px"><h1 style="font-size:22px;color:#ff9d73">Cảnh báo bảo mật KEYNEST</h1>${lines.slice(0, -1).map(line => `<p>${escape(line)}</p>`).join('')}<a href="${escape(url)}" style="color:#ff9d73">Mở trung tâm bảo mật</a></body></html>` };
}

export function createSecurityEmailWorker({ store, config, fetcher = fetch, logger = console, monotonicNow = () => performance.now() }) {
  let running = false, nextCheck = 0;
  return { async tick() {
    if (running || monotonicNow() < nextCheck || config.mode !== 'supabase' || !config.securityEmails?.enabled) return;
    running = true;
    try {
      for (let n = 0; n < 4; n++) {
        const job = (await store.query(store.client.rpc('claim_security_alert_email')))?.[0];
        if (!job) { nextCheck = monotonicNow() + 5000; break; }
        if (isIdsExempt(job.payload.ip,config.idsExemptIps)) {
          // Cancel pre-existing jobs using the claim fence; never call the provider
          // or report an exempt notification as delivered.
          const cancelled = await store.query(store.client.rpc('finish_security_alert_email', {
            p_id:job.id,p_claim:job.claim_token,p_sent:false,p_error:'ids_exempt_ip',
          }));
          if (!cancelled) throw new Error('IDS cancellation unconfirmed');
          continue;
        }
        let sent = false, error = '';
        try {
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(job.payload.email || '')) throw new Error();
          const response = await fetcher('https://api.brevo.com/v3/smtp/email', {
            method: 'POST', signal: AbortSignal.timeout(15000),
            headers: { 'api-key': config.securityEmails.apiKey, 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ sender: { name: 'KEYNEST Security', email: config.securityEmails.sender },
              to: [{ email: job.payload.email }], headers: { idempotencyKey: job.id }, ...renderSecurityAlert(job.payload, config.origin) }),
          });
          const body = await response.json().catch(() => ({}));
          sent = response.ok || body.code === 'duplicate_parameter';
          if (!sent) error = `provider_http_${response.status}`;
        } catch { error = 'provider_network_or_invalid_recipient'; }
        await store.query(store.client.rpc('finish_security_alert_email', { p_id: job.id, p_claim: job.claim_token, p_sent: sent, p_error: error }));
        if (!sent) logger.error('IDS email delivery deferred:', error);
      }
    } catch {
      nextCheck = monotonicNow() + 60000;
      logger.error('IDS email queue unavailable; delivery will retry.');
    } finally { running = false; }
  } };
}
