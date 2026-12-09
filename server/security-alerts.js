const escape = value => String(value ?? '').replace(/[&<>"']/g,
  c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export const signalNames = { auth_failure: 'Đăng nhập sai', captcha_failure: 'CAPTCHA bị từ chối',
  permission_denied: 'Truy cập quản trị bị từ chối', rate_limit: 'Vượt giới hạn thao tác',
  invalid_input: 'Dữ liệu không hợp lệ', exploit_probe: 'Dò đường dẫn nhạy cảm', waf_match: 'Khớp rule WAF' };

export function renderSecurityAlert(event, origin) {
  const url = new URL('/admin?tab=security', origin).href;
  const lines = [`IDS ghi nhận hoạt động nghi vấn từ IP ${event.ip}.`, `Điểm: ${event.score} · Số sự kiện trong cửa sổ: ${event.event_count}`,
    ...Object.entries(event.signals || {}).map(([kind, count]) => `${signalNames[kind] || 'Dấu hiệu khác'}: ${count}`),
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
        if (!job) { nextCheck = monotonicNow() + 60000; break; }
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
      logger.error('IDS email queue unavailable; check migration 061.');
    } finally { running = false; }
  } };
}
