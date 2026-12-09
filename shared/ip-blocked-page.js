// Shared by the origin HTML response and the SPA. Only a parsed date is rendered;
// private admin reasons, IPs and account details never enter the public page.
export function ipBlockedPage(expiresAt, document = false) {
  const timestamp = expiresAt ? Date.parse(expiresAt) : NaN;
  const until = Number.isFinite(timestamp)
    ? new Intl.DateTimeFormat("vi-VN", {
        timeZone: "Asia/Ho_Chi_Minh",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      }).format(timestamp)
    : null;
  const style = `<style>
    .ip-blocked{min-height:100svh;box-sizing:border-box;background:#111214;color:#f4f3f0;font-family:system-ui,-apple-system,'Segoe UI',sans-serif;display:flex;flex-direction:column;padding:28px clamp(20px,6vw,88px);line-height:1.6}
    .ip-blocked *{box-sizing:border-box}.ip-blocked a{color:inherit;text-decoration:none}.ip-blocked-brand{font-size:18px;font-weight:800;letter-spacing:-.5px;display:flex;align-items:center;gap:12px}.ip-blocked-brand b{color:#ff794f;font-size:32px;line-height:1}
    .ip-blocked main{flex:1;display:grid;place-items:center;padding:56px 0}.ip-blocked-card{width:100%;max-width:570px;text-align:center;animation:ip-blocked-enter .4s ease both}
    .ip-blocked-symbol{height:100px;width:100px;border:1px solid #fd8b6238;border-radius:30px;background:linear-gradient(145deg,#ff80531c,#ff805304);color:#ff966f;display:grid;place-items:center;margin:0 auto 32px;box-shadow:0 0 80px #f8794610}
    .ip-blocked-label{text-transform:uppercase;letter-spacing:2.5px;font-size:11px;font-weight:700;color:#d39b86}.ip-blocked h1{font-size:clamp(28px,4.5vw,40px);letter-spacing:-1.4px;line-height:1.25;margin:14px 0 18px;font-weight:750}.ip-blocked-intro{font-size:15px;color:#a9abb2;margin:0 auto;max-width:440px}
    .ip-blocked-details{border:1px solid #ffffff12;border-radius:16px;padding:20px 24px;text-align:left;background:#1a1b1e;margin:30px 0}.ip-blocked-details strong{font-size:14px;color:#e8e4df;display:block}.ip-blocked-details p{font-size:13px;color:#a1a3ab;margin:6px 0 0;overflow-wrap:anywhere}
    .ip-blocked-actions{display:flex;justify-content:center;gap:12px;flex-wrap:wrap}.ip-blocked-actions a{display:inline-flex;align-items:center;justify-content:center;min-height:46px;padding:10px 22px;border-radius:10px;font-size:14px;font-weight:650;background:#ff794f;color:#171311;border:1px solid transparent}.ip-blocked-actions .ip-blocked-support{background:transparent;color:#c8c7c4;border-color:#ffffff20}.ip-blocked a:focus-visible{outline:3px solid #ffba99;outline-offset:4px}.ip-blocked-note{font-size:12px;color:#777b84;margin-top:24px}.ip-blocked footer{border-top:1px solid #ffffff0d;padding-top:18px;font-size:12px;color:#747780;display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap}
    @keyframes ip-blocked-enter{from{opacity:0;transform:translateY(14px)}to{opacity:1;transform:translateY(0)}}@media(prefers-reduced-motion:reduce){.ip-blocked-card{animation:none}}@media(max-width:400px){.ip-blocked{padding:24px 20px}.ip-blocked main{padding:36px 0}.ip-blocked-details{padding:18px}.ip-blocked-actions a{flex:1 1 100%}}
  </style>`;
  const markup = `${style}<div class="ip-blocked">
    <header><a class="ip-blocked-brand" href="/"><b aria-hidden="true">//</b>KEYNEST</a></header>
    <main><section class="ip-blocked-card" aria-labelledby="ip-blocked-title">
      <div class="ip-blocked-symbol" aria-hidden="true"><svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 3.5 6.5V12c0 4.5 3.5 7.5 8.5 9 5-1.5 8.5-4.5 8.5-9V6.5L12 3Z"/><path d="m9 10 6 6m0-6-6 6"/></svg></div>
      <span class="ip-blocked-label">Bảo vệ truy cập</span>
      <h1 id="ip-blocked-title">Kết nối này đã bị chặn</h1>
      <p class="ip-blocked-intro">Địa chỉ IP hiện tại đang nằm trong danh sách chặn của KEYNEST. Bạn chưa thể sử dụng website từ kết nối này.</p>
      <div class="ip-blocked-details"><strong>${until ? "Thời điểm có thể truy cập lại" : "Cần quản trị viên xem xét"}</strong><p>${until ? `${until} · Giờ Việt Nam` : "Quyền truy cập sẽ được khôi phục khi quản trị viên bỏ chặn IP."}</p></div>
      <div class="ip-blocked-actions"><a href="/">Thử truy cập lại</a><a class="ip-blocked-support" href="https://discord.gg/4mejnftPBY" target="_blank" rel="noopener noreferrer">Liên hệ hỗ trợ ↗</a></div>
      <p class="ip-blocked-note">Nếu bạn cho rằng đây là nhầm lẫn, hãy liên hệ hỗ trợ để được kiểm tra.</p>
    </section></main><footer><span>KEYNEST · Bảo mật kết nối</span><span>Mã thông báo: IP_BANNED</span></footer>
  </div>`;
  return document
    ? `<!doctype html><html lang="vi"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Kết nối đã bị chặn · KEYNEST</title><style>html,body{margin:0;padding:0}</style></head><body>${markup}</body></html>`
    : markup;
}
