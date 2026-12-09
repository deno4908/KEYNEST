const escape = value => String(value ?? '').replace(/[&<>"']/g,
  c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

export function renderSupportEmail(ticket, origin) {
  const warranty = ticket.kind === 'warranty';
  const title = warranty ? 'Yêu cầu bảo hành mới' : 'Yêu cầu hỗ trợ mới';
  const href = new URL(ticket.recipient_kind === 'seller' ? '/seller?tab=sales'
    : `/admin?tab=tickets&ticket=${encodeURIComponent(ticket.id)}`, origin).href;
  const order = warranty && ticket.order_number ? `Đơn hàng: ${ticket.order_number}` : '';
  const note = ticket.recipient_kind === 'seller'
    ? 'Mở đơn đã bán và liên hệ khách hàng qua cuộc trò chuyện của đơn hàng để xử lý.'
    : 'Mở trung tâm hỗ trợ quản trị để kiểm tra và phản hồi yêu cầu.';
  return {
    subject: `KEYNEST · ${title}${order ? ` · ${ticket.order_number}` : ''}`,
    textContent: [title, `Tiêu đề: ${ticket.subject}`, `Mã yêu cầu: ${ticket.id}`, order,
      ticket.message, note, href].filter(Boolean).join('\n\n'),
    htmlContent: `<!doctype html><html lang="vi"><meta charset="utf-8"><body style="margin:0;background:#101114;color:#f4f4f5;font:14px/1.7 Arial,sans-serif"><div style="max-width:600px;margin:32px auto;padding:28px;background:#1a1b20;border:1px solid #34363e;border-radius:12px"><b style="color:#f38b58">// KEYNEST</b><h1 style="font-size:23px">${title}</h1><h2 style="font-size:17px">${escape(ticket.subject)}</h2><p style="color:#b9bdc8">Mã yêu cầu: ${escape(ticket.id)}${order ? `<br>${escape(order)}` : ''}</p><div style="padding:16px;background:#101114;white-space:pre-wrap;overflow-wrap:anywhere">${escape(ticket.message)}</div><p>${note}</p><a href="${escape(href)}" style="display:inline-block;padding:12px 22px;border-radius:6px;background:#f38b58;color:#17120f;text-decoration:none;font-weight:bold">${ticket.recipient_kind === 'seller' ? 'Xem đơn đã bán' : 'Xem yêu cầu hỗ trợ'}</a></div></body></html>`,
  };
}

export function createSupportEmailWorker({ store, config, fetcher = fetch, logger = console, monotonicNow = () => performance.now() }) {
  let running = false, nextCheckAt = 0;
  async function tick() {
    if (running || monotonicNow() < nextCheckAt || config.mode !== 'supabase' || !config.supportEmails?.enabled) return;
    running = true;
    try {
      for (let n = 0; n < 10; n++) {
        const job = (await store.query(store.client.rpc('claim_ticket_email')))?.[0];
        if (!job) { nextCheckAt = monotonicNow() + 30000; break; }
        let sent = false, error = '';
        try {
          if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(job.payload.email || '')) throw new Error('Invalid recipient');
          const response = await fetcher('https://api.brevo.com/v3/smtp/email', {
            method: 'POST', signal: AbortSignal.timeout(15000),
            headers: { 'api-key': config.supportEmails.apiKey, 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ sender: { name: 'KEYNEST', email: config.supportEmails.sender },
              to: [{ email: job.payload.email }], headers: { idempotencyKey: job.id },
              ...renderSupportEmail(job.payload, config.origin) }),
          });
          const body = await response.json().catch(() => ({}));
          sent = response.ok || body.code === 'duplicate_parameter';
          if (!sent) error = `provider_http_${response.status}`;
        } catch { error = 'provider_network_or_invalid_recipient'; }
        await store.query(store.client.rpc('finish_ticket_email', {
          p_id: job.id, p_claim: job.claim_token, p_sent: sent, p_error: error,
        }));
        if (!sent) logger.error('Support email delivery deferred:', error);
      }
    } catch {
      nextCheckAt = monotonicNow() + 60000;
      logger.error('Support email queue unavailable; check migration 060 and retry.');
    } finally { running = false; }
  }
  return { tick };
}
