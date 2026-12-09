import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { Activity, CheckCircle2, Clock3, Mail, RefreshCw, ShieldAlert, ShieldCheck } from 'lucide-react';
import { api, date, post } from './api';
import { useStore } from './App';
import './security-center.css';

type Settings = { password_expiry_enabled: boolean; password_max_age_days: number; ids_email_enabled: boolean;
  ids_threshold: number; ids_window_seconds: number; ids_email_cooldown_minutes: number };
type Incident = { id: string; ip: string; status: string; score: number; event_count: number;
  signals: Record<string, number>; rule_ids: number[]; first_seen: string; last_seen: string; window_started: string };
type Dashboard = { settings: Settings; incidents: Incident[]; total: number; page: number; demo: boolean;
  mail_configured: boolean; alerts: { id: string; incident_id: string; status: string; attempts: number; created_at: string; last_error: string | null }[];
  events: { id: string; incident_id: string; source: string; kind: string; route: string; count: number; rule_ids: number[]; created_at: string }[];
  collector: { pending: number; dropped: number; last_flush: string | null; unavailable: boolean; waf_connected: boolean; socket_enabled: boolean } };
const signals: Record<string, string> = { auth_failure: 'Đăng nhập sai', captcha_failure: 'CAPTCHA bị từ chối', permission_denied: 'Truy cập quản trị bị từ chối',
  rate_limit: 'Vượt giới hạn', invalid_input: 'Dữ liệu không hợp lệ', exploit_probe: 'Dò đường dẫn nhạy cảm', waf_match: 'Khớp rule WAF' };
const states: Record<string, string> = { watching: 'Theo dõi', open: 'Cần kiểm tra', reviewed: 'Đã xem',
  pending: 'Chờ gửi', sending: 'Đang gửi', sent: 'Đã gửi', failed: 'Gửi thất bại', cancelled: 'Đã hủy' };

export function AdminSecurity() {
  const { notify } = useStore();
  const [data, setData] = useState<Dashboard | null>(null), [error, setError] = useState('');
  const [settings, setSettings] = useState<Settings | null>(null), [dirty, setDirty] = useState(false);
  const [page, setPage] = useState(1), [status, setStatus] = useState('all'), [busy, setBusy] = useState(false), [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const load = () => api<Dashboard>(`/admin/security?page=${page}&status=${status}`, { signal: controller.signal })
      .then(result => { setData(result); setError(''); if (!dirty) setSettings(result.settings); })
      .catch(error => { if (!controller.signal.aborted) setError(error.message); });
    void load(); const timer = window.setInterval(() => { if (!document.hidden) void load(); }, 15000);
    return () => { controller.abort(); window.clearInterval(timer); };
  }, [page, status, refresh, dirty]);
  const change = (patch: Partial<Settings>) => { setDirty(true); setSettings(value => ({ ...value!, ...patch })); };
  async function save(event: FormEvent) {
    event.preventDefault(); if (!settings || busy) return;
    setBusy(true);
    try {
      const { password_expiry_enabled, password_max_age_days, ids_email_enabled, ids_threshold, ids_window_seconds, ids_email_cooldown_minutes } = settings;
      await api('/admin/security/settings', { method: 'PUT', body: JSON.stringify({ password_expiry_enabled, password_max_age_days,
        ids_email_enabled, ids_threshold, ids_window_seconds, ids_email_cooldown_minutes }) });
      setDirty(false); setRefresh(value => value + 1); notify('Đã lưu chính sách bảo mật.');
    } catch (error) { notify((error as Error).message, true); }
    finally { setBusy(false); }
  }
  async function review(id: string) {
    if (busy) return; setBusy(true);
    try { await post(`/admin/security/incidents/${id}/review`); setRefresh(value => value + 1); notify('Đã đánh dấu cảnh báo để theo dõi.'); }
    catch (error) { notify((error as Error).message, true); }
    finally { setBusy(false); }
  }
  return <div className="security-center">
    <div className="section-title"><div><span className="eyebrow orange">GIÁM SÁT VÀ BẢO VỆ</span><h2><ShieldCheck size={23} /> Trung tâm bảo mật</h2></div>
      <button className="button button-small button-outline" onClick={() => setRefresh(value => value + 1)}><RefreshCw size={15} /> Làm mới</button></div>
    <p className="muted">IDS tổng hợp dấu hiệu bất thường để bạn kiểm tra. Cảnh báo không đồng nghĩa đã bị xâm nhập và không tự khóa IP.</p>
    {error && <p className="form-error" role="alert">{error}</p>}
    {!data ? !error && <p role="status">Đang tải dữ liệu bảo mật…</p> : <>
      <div className="security-health">
        <article><Activity size={20} /><strong>{data.total}</strong><span>IP trong bộ lọc</span></article>
        <article><ShieldAlert size={20} /><strong>{data.collector.waf_connected ? 'Đã nhận WAF' : 'Chưa có sự kiện WAF'}</strong><span>{data.collector.socket_enabled ? 'Bộ nhận nội bộ đã bật' : 'Chưa nối bộ thu WAF trên VPS'}</span></article>
        <article><Mail size={20} /><strong>{data.mail_configured && !data.demo ? 'Email sẵn sàng' : data.demo ? 'Mail mô phỏng' : 'Chưa cấu hình mail'}</strong><span>Gửi tới tài khoản admin đang hoạt động</span></article>
      </div>
      {(data.collector.unavailable || data.collector.dropped > 0) && <p className="form-error" role="alert">Bộ thu đang chờ lưu dữ liệu hoặc đã bỏ {data.collector.dropped} sự kiện khi quá tải. Không thể kết luận hệ thống an toàn từ một danh sách trống.</p>}
      {settings && <form className="panel form security-policy" onSubmit={save} aria-label="Chính sách bảo mật">
        <h3>Chính sách mật khẩu và cảnh báo</h3>
        <div className="security-form-grid">
          <label className="checkbox"><input type="checkbox" checked={settings.password_expiry_enabled} onChange={e => change({ password_expiry_enabled: e.target.checked })} />Yêu cầu đổi mật khẩu định kỳ</label>
          <label>Hạn mật khẩu (ngày)<input type="number" min="1" max="365" required value={settings.password_max_age_days} onChange={e => change({ password_max_age_days: Number(e.target.value) })} /></label>
          <label className="checkbox"><input type="checkbox" checked={settings.ids_email_enabled} onChange={e => change({ ids_email_enabled: e.target.checked })} />Gửi email khi IP đạt ngưỡng nghi vấn</label>
          <label>Ngưỡng điểm IDS<input type="number" min="5" max="200" required value={settings.ids_threshold} onChange={e => change({ ids_threshold: Number(e.target.value) })} /></label>
          <label>Cửa sổ theo dõi (phút)<input type="number" min="1" max="60" required value={settings.ids_window_seconds / 60} onChange={e => change({ ids_window_seconds: Number(e.target.value) * 60 })} /></label>
          <label>Khoảng cách email cùng IP (phút)<input type="number" min="15" max="1440" required value={settings.ids_email_cooldown_minutes} onChange={e => change({ ids_email_cooldown_minutes: Number(e.target.value) })} /></label>
        </div>
        <p className="muted">Chỉ áp dụng hạn mật khẩu cho phiên đăng nhập email/mật khẩu. Tài khoản hiện có được tính từ lúc bật chính sách. Giảm số ngày có thể yêu cầu đổi ngay nếu đã quá hạn.</p>
        <details><summary>Cách tính điểm</summary><p>Đăng nhập sai: 4 · CAPTCHA: 3 · Truy cập quản trị bị từ chối: 4 · Rate limit: 1 · Dữ liệu lỗi: 1 · Dò đường dẫn: 8 · Mỗi request khớp WAF: 6. Điểm được tính trong cửa sổ đã chọn; IP dùng chung có thể cần kiểm tra thêm. Mỗi admin nhận tối đa một email IDS thành công mỗi 5 phút, ngoài khoảng cách riêng cho cùng IP.</p></details>
        <div><button className="button button-small" disabled={busy || !dirty}><CheckCircle2 size={16} />{busy ? 'Đang lưu…' : 'Lưu chính sách'}</button></div>
      </form>}
      <div className="section-title"><h3>IP và dấu hiệu nghi vấn</h3><label>Trạng thái<select aria-label="Lọc cảnh báo IDS" value={status} onChange={e => { setStatus(e.target.value); setPage(1); }}>
        <option value="all">Tất cả</option><option value="open">Cần kiểm tra</option><option value="watching">Theo dõi</option><option value="reviewed">Đã xem</option></select></label></div>
      <div className="table-scroll panel"><table><thead><tr><th>IP / trạng thái</th><th>Điểm / sự kiện</th><th>Lý do nghi vấn</th><th>Ghi nhận gần nhất</th><th /></tr></thead><tbody>
        {data.incidents.map(item => <tr key={item.id}><td><code>{item.ip}</code><small className={`ids-state ${item.status}`}>{states[item.status]}</small></td>
          <td><strong>{item.score}</strong><small>{item.event_count} sự kiện · từ {date(item.window_started)}</small></td>
          <td>{Object.entries(item.signals).map(([kind, count]) => <small key={kind}>{signals[kind] || kind}: {count}</small>)}{!!item.rule_ids.length && <small>Rule: {item.rule_ids.join(', ')}</small>}</td>
          <td>{date(item.last_seen)}</td><td><button className="text-button" disabled={busy || item.status === 'reviewed'} onClick={() => void review(item.id)}>Đã kiểm tra</button></td></tr>)}
        {!data.incidents.length && <tr><td colSpan={5}>Chưa có IP trong bộ lọc này.</td></tr>}
      </tbody></table></div>
      <div className="button-row"><button className="button button-small button-outline" disabled={page === 1} onClick={() => setPage(value => value - 1)}>Trước</button><span>Trang {page} / {Math.max(1, Math.ceil(data.total / 25))}</span><button className="button button-small button-outline" disabled={page * 25 >= data.total} onClick={() => setPage(value => value + 1)}>Sau</button></div>
      <h3><Clock3 size={18} /> Sự kiện gần đây</h3>
      <div className="table-scroll panel"><table><thead><tr><th>Thời gian</th><th>Nguồn</th><th>Dấu hiệu</th><th>Nhóm đường dẫn</th><th>Số lần</th></tr></thead><tbody>
        {data.events.map(item => <tr key={item.id}><td>{date(item.created_at)}</td><td>{item.source === 'waf' ? 'WAF' : 'Ứng dụng'}</td><td>{signals[item.kind] || item.kind}</td><td><code>{item.route}</code></td><td>{item.count}</td></tr>)}
        {!data.events.length && <tr><td colSpan={5}>Chưa ghi nhận sự kiện.</td></tr>}
      </tbody></table></div>
      <h3><Mail size={18} /> Email cảnh báo gần đây</h3>
      <div className="table-scroll panel"><table><thead><tr><th>Thời gian</th><th>Trạng thái</th><th>Lượt gửi</th><th>Mã lỗi</th></tr></thead><tbody>
        {data.alerts.map(item => <tr key={item.id}><td>{date(item.created_at)}</td><td>{states[item.status] || item.status}</td><td>{item.attempts}</td><td>{item.last_error || '—'}</td></tr>)}
        {!data.alerts.length && <tr><td colSpan={4}>Chưa có email cảnh báo trong hàng đợi.</td></tr>}
      </tbody></table></div>
    </>}
  </div>;
}
