// Public labels and scoring only. Never include request bodies or credentials.
export const idsPoints = { auth_failure: 4, captcha_failure: 3, permission_denied: 4,
  rate_limit: 1, invalid_input: 1, exploit_probe: 8, waf_match: 6, waf_observation: 0 };
export const idsKindNames = { auth_failure: 'Đăng nhập sai', captcha_failure: 'CAPTCHA bị từ chối',
  permission_denied: 'Truy cập không đúng quyền', rate_limit: 'Vượt giới hạn thao tác',
  invalid_input: 'Sai định dạng dữ liệu', exploit_probe: 'Dò đường dẫn nhạy cảm',
  waf_match: 'WAF chặn request', waf_observation: 'WAF ghi nhận, chưa xác nhận chặn' };
export const idsSourceNames = { app: 'Backend', nginx: 'Nginx', waf: 'WAF' };
export const idsRouteNames = { '/api/*': 'API web', '/api/admin/*': 'API quản trị', '/api/auth/*': 'Xác thực',
  '/api/seller/*': 'API người bán', '/api/webhooks/*': 'Webhook', '/probe': 'Dò đường dẫn', '/waf': 'Kiểm tra WAF',
  '/nginx/api': 'Giới hạn API tại Nginx', '/nginx/webhooks': 'Giới hạn webhook tại Nginx',
  '/nginx/connections': 'Giới hạn kết nối', '/nginx/studio-check': 'Xác minh quyền Studio',
  '/api/studio-gate/check': 'Xác minh quyền Studio' };

export function idsWindow(events, now, seconds) {
  const result = { score: 0, event_count: 0, signals: {}, sources: {}, routes: {}, rule_ids: [],
    window_started: new Date(now - seconds * 1000).toISOString(), window_ends_at: new Date(now).toISOString(), last_scored_at: null };
  const ids = new Set();
  for (const event of events) {
    const time = Date.parse(event.observed_at || event.created_at);
    if (!(time > now - seconds * 1000 && time <= now)) continue;
    const weight = idsPoints[event.kind];
    if (weight === undefined) continue;
    result.score = Math.min(100000, result.score + weight * event.count);
    result.event_count += event.count;
    for (const [field, key] of [['signals',event.kind],['sources',event.source],['routes',event.route]])
      result[field][key] = (result[field][key] || 0) + event.count;
    for (const id of event.rule_ids || []) ids.add(id);
    if (weight && (!result.last_scored_at || time > Date.parse(result.last_scored_at))) result.last_scored_at = new Date(time).toISOString();
  }
  result.rule_ids = [...ids].sort((a,b) => a-b).slice(0,100);
  return result;
}

export function idsIncidentState(row, window, threshold) {
  if (window.score >= threshold && (row.status !== 'reviewed' || !row.reviewed_at ||
      Date.parse(window.last_scored_at) > Date.parse(row.reviewed_at))) return 'open';
  return row.status === 'reviewed' ? 'reviewed' : 'watching';
}
