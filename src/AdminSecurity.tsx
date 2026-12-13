import { useEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { Link } from 'react-router-dom';
import {
  Activity,
  Ban,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock3,
  Database,
  Info,
  LockKeyhole,
  Mail,
  Radio,
  RefreshCw,
  Save,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  UnlockKeyhole,
} from "lucide-react";
import { api, date, post } from "./api";
import { useStore } from "./App";
import "./security-center.css";
import { IpBanControls } from "./IpBanControls";
import type { IpBan, IpAccessStatus, IpBanAction } from "./IpBanControls";
import { idsKindNames, idsRouteNames, idsSourceNames } from '../shared/ids-policy.js';

type Settings = {
  password_expiry_enabled: boolean;
  password_max_age_days: number;
  ids_email_enabled: boolean;
  ids_threshold: number;
  ids_window_seconds: number;
  ids_email_cooldown_minutes: number;
};
type Incident = {
  ban?: IpBan | null;
  id: string;
  ip: string;
  status: string;
  score: number;
  event_count: number;
  signals: Record<string, number>;
  rule_ids: number[];
  first_seen: string;
  last_seen: string;
  window_started: string;
  window_ends_at?: string;
  sources?: Record<string, number>;
  routes?: Record<string, number>;
};
type Dashboard = {
  ip_access?: IpAccessStatus;
  settings: Settings;
  incidents: Incident[];
  total: number;
  page: number;
  demo: boolean;
  mail_configured: boolean;
  alerts: {
    id: string;
    incident_id: string;
    status: string;
    attempts: number;
    created_at: string;
    last_error: string | null;
    sent_at?: string | null;
  }[];
  events: {
    id: string;
    incident_id: string;
    ip?: string | null;
    source: string;
    kind: string;
    route: string;
    count: number;
    rule_ids: number[];
    created_at: string;
    received_at?: string | null;
  }[];
  collector: {
    pending: number;
    dropped: number;
    last_flush: string | null;
    unavailable: boolean;
    waf_connected: boolean;
    socket_enabled: boolean;
    connected?: boolean;
    heartbeat_at?: string | null;
    sources?: { waf: string; nginx: string } | null;
  };
};
const signals: Record<string, string> = idsKindNames;
const states: Record<string, string> = {
  watching: "Theo dõi",
  open: "Cần kiểm tra",
  reviewed: "Đã xem",
  pending: "Chờ gửi",
  sending: "Đang gửi",
  sent: "Đã gửi",
  failed: "Gửi thất bại",
  cancelled: "Đã hủy",
};
const filters = [
  ["all", "Tất cả"],
  ["open", "Cần kiểm tra"],
  ["watching", "Theo dõi"],
  ["reviewed", "Đã xem"],
];
const weights = [
  ["Đăng nhập sai", 4],
  ["CAPTCHA bị từ chối", 3],
  ["Truy cập không đúng quyền / CSRF", 4],
  ["Vượt rate limit", 1],
  ["Sai định dạng dữ liệu", 1],
  ["Dò đường dẫn nhạy cảm", 8],
  ["WAF xác nhận chặn", 6],
  ["WAF chỉ ghi nhận", 0],
] as const;

function EmptyState({
  icon,
  title,
  children,
}: {
  icon: ReactNode;
  title: string;
  children: ReactNode;
}) {
  return (
    <div className="security-empty">
      <span className="security-empty-icon" aria-hidden="true">
        {icon}
      </span>
      <strong>{title}</strong>
      <p>{children}</p>
    </div>
  );
}
function NumberField({
  label,
  value,
  min,
  max,
  unit,
  hint,
  disabled,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  unit: string;
  hint?: string;
  disabled?: boolean;
  onChange: (value: number) => void;
}) {
  return (
    <label className="security-field">
      <span>{label}</span>
      <span className="security-number">
        <input
          type="number"
          inputMode="numeric"
          min={min}
          max={max}
          required
          disabled={disabled}
          aria-label={label}
          value={Number.isFinite(value) ? value : ""}
          onChange={(e) => onChange(e.target.valueAsNumber)}
        />
        <span aria-hidden="true">{unit}</span>
      </span>
      {hint && <small>{hint}</small>}
    </label>
  );
}

export function AdminSecurity() {
  const [banTarget, setBanTarget] = useState<IpBanAction | null>(null);
  const { notify } = useStore();
  const [data, setData] = useState<Dashboard | null>(null),
    [error, setError] = useState("");
  const [settings, setSettings] = useState<Settings | null>(null),
    [dirty, setDirty] = useState(false);
  const draftDirty = useRef(false);
  const [page, setPage] = useState(1),
    [status, setStatus] = useState("all"),
    [refresh, setRefresh] = useState(0);
  const [view, setView] = useState<"monitor" | "settings">("monitor"),
    [history, setHistory] = useState<"events" | "alerts">("events");
  const [saving, setSaving] = useState(false),
    [reviewing, setReviewing] = useState<string | null>(null),
    [loading, setLoading] = useState(true);
  const [updatedAt, setUpdatedAt] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    let inflight = false;
    const load = async () => {
      if (inflight) return;
      inflight = true;
      setLoading(true);
      try {
        const result = await api<Dashboard>(
          `/admin/security?page=${page}&status=${status}`,
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        setData(result);
        setError("");
        setUpdatedAt(new Date().toISOString());
        if (!draftDirty.current) setSettings(result.settings);
      } catch (error) {
        if (!controller.signal.aborted) setError((error as Error).message);
      } finally {
        inflight = false;
        if (!controller.signal.aborted) setLoading(false);
      }
    };
    void load();
    const timer = window.setInterval(() => {
      if (!document.hidden) void load();
    }, 15000);
    return () => {
      controller.abort();
      window.clearInterval(timer);
    };
  }, [page, status, refresh]);
  const change = (patch: Partial<Settings>) => {
    draftDirty.current = true;
    setDirty(true);
    setSettings((value) => (value ? { ...value, ...patch } : value));
  };
  const discard = () => {
    if (data) setSettings(data.settings);
    draftDirty.current = false;
    setDirty(false);
  };
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!settings || saving || !event.currentTarget.reportValidity()) return;
    setSaving(true);
    try {
      const {
        password_expiry_enabled,
        password_max_age_days,
        ids_email_enabled,
        ids_threshold,
        ids_window_seconds,
        ids_email_cooldown_minutes,
      } = settings;
      await api("/admin/security/settings", {
        method: "PUT",
        body: JSON.stringify({
          password_expiry_enabled,
          password_max_age_days,
          ids_email_enabled,
          ids_threshold,
          ids_window_seconds,
          ids_email_cooldown_minutes,
        }),
      });
      setData((value) =>
        value ? { ...value, settings: { ...settings } } : value,
      );
      draftDirty.current = false;
      setDirty(false);
      setRefresh((value) => value + 1);
      notify("Đã lưu chính sách bảo mật.");
    } catch (error) {
      notify((error as Error).message, true);
    } finally {
      setSaving(false);
    }
  }
  async function review(id: string) {
    if (reviewing) return;
    setReviewing(id);
    try {
      await post(`/admin/security/incidents/${id}/review`);
      setData((value) =>
        value
          ? {
              ...value,
              incidents: value.incidents.map((item) =>
                item.id === id ? { ...item, status: "reviewed" } : item,
              ),
            }
          : value,
      );
      setRefresh((value) => value + 1);
      notify("Đã đánh dấu cảnh báo là đã xem.");
    } catch (error) {
      notify((error as Error).message, true);
    } finally {
      setReviewing(null);
    }
  }
  const pages = Math.max(1, Math.ceil((data?.total || 0) / 25));
  return (
    <div className="security-center">
      <header className="security-heading">
        <div className="security-heading-main">
          <span className="security-heading-icon">
            <ShieldCheck size={25} />
          </span>
          <div>
            <span className="security-eyebrow">BẢO MẬT & IDS</span>
            <h2>Trung tâm bảo mật</h2>
            <p>Theo dõi hoạt động bất thường và quản lý chính sách truy cập.</p>
          </div>
        </div>
        <button
          className="button button-small button-outline security-refresh"
          disabled={loading}
          onClick={() => setRefresh((value) => value + 1)}
        >
          <RefreshCw size={15} className={loading ? "security-spinning" : ""} />
          {loading && data ? "Đang tải…" : "Làm mới"}
        </button>
      </header>
      <div className="security-navigation">
        <Link className="studio-back" to="/admin/studio"><Database size={15} /> Database Studio</Link>
        <nav aria-label="Chức năng bảo mật">
          <button
            type="button"
            aria-pressed={view === "monitor"}
            onClick={() => setView("monitor")}
          >
            <Activity size={16} />
            Giám sát
          </button>
          <button
            type="button"
            aria-pressed={view === "settings"}
            onClick={() => setView("settings")}
          >
            <Settings2 size={16} />
            Chính sách{dirty && <i aria-label="Có thay đổi chưa lưu" />}
          </button>
        </nav>
        <span className="security-auto-update">
          <Radio size={13} />
          Tự cập nhật mỗi 15 giây
        </span>
      </div>
      {error && (
        <div className="security-message is-error" role="alert">
          <ShieldAlert size={19} />
          <div>
            <strong>
              {data
                ? "Dữ liệu chưa được cập nhật"
                : "Chưa tải được dữ liệu bảo mật"}
            </strong>
            <p>{error}</p>
          </div>
          <button
            type="button"
            onClick={() => setRefresh((value) => value + 1)}
            disabled={loading}
          >
            Thử lại
          </button>
        </div>
      )}
      {!data ? (
        !error && (
          <div className="security-loading" role="status">
            <RefreshCw size={22} className="security-spinning" />
            Đang tải dữ liệu bảo mật…
          </div>
        )
      ) : (
        <>
          {view === "monitor" ? (
            <>
              <div className="security-health">
                <article className="security-metric">
                  <div className="security-metric-label">
                    <span>IP được ghi nhận</span>
                    <Activity size={17} />
                  </div>
                  <strong className="security-metric-number">
                    {data.total.toLocaleString("vi-VN")}
                  </strong>
                  <small>
                    {status === "all"
                      ? "Trong tất cả trạng thái"
                      : `Bộ lọc: ${states[status]}`}
                  </small>
                </article>
                <article className="security-metric">
                  <div className="security-metric-label">
                    <span>Bộ thu Nginx / WAF</span>
                    <ShieldCheck size={17} />
                  </div>
                  <strong>
                    {data.collector.connected
                      ? Object.values(data.collector.sources || {}).every(value => value === 'ok') ? "Đang hoạt động" : "Cần kiểm tra nguồn"
                      : "Chưa có tín hiệu mới"}
                  </strong>
                  <small>
                    <i
                      className={`security-dot ${data.collector.connected && Object.values(data.collector.sources || {}).every(value => value === 'ok') ? "is-green" : "is-amber"}`}
                    />
                    {data.collector.heartbeat_at
                      ? `Tín hiệu gần nhất: ${date(data.collector.heartbeat_at)}`
                      : data.collector.socket_enabled ? "Đang chờ heartbeat từ bộ thu VPS" : "Chưa nối bộ thu trên VPS"}
                  </small>
                  {data.collector.connected && data.collector.sources && <small>
                    {Object.entries(data.collector.sources).map(([name,state]) => `${name === 'waf' ? 'WAF' : 'Nginx'}: ${{ok:'bình thường',backlog:'đang đọc bù',error:'lỗi đọc/gửi log'}[state] || 'chưa rõ'}`).join(' · ')}
                  </small>}
                </article>
                <article className="security-metric">
                  <div className="security-metric-label">
                    <span>Email cảnh báo</span>
                    <Mail size={17} />
                  </div>
                  <strong>
                    {data.demo
                      ? "Chế độ mô phỏng"
                      : !data.settings.ids_email_enabled
                        ? "Đang tắt"
                        : data.mail_configured
                          ? "Sẵn sàng gửi"
                          : "Chưa cấu hình"}
                  </strong>
                  <small>
                    <i
                      className={`security-dot ${!data.demo && data.mail_configured && data.settings.ids_email_enabled ? "is-green" : "is-amber"}`}
                    />
                    {data.settings.ids_email_enabled
                      ? "Gửi đến tài khoản admin"
                      : "Bật trong mục Chính sách"}
                  </small>
                </article>
              </div>
              {(data.collector.unavailable || data.collector.dropped > 0) && (
                <div className="security-message is-warning" role="alert">
                  <ShieldAlert size={19} />
                  <div>
                    <strong>
                      {data.collector.unavailable
                        ? "Bộ thu đang chờ lưu dữ liệu"
                        : "Có sự kiện chưa được ghi nhận"}
                    </strong>
                    <p>
                      {data.collector.dropped > 0
                        ? `Đã bỏ ${data.collector.dropped} sự kiện khi quá tải. `
                        : ""}
                      Danh sách trống chưa đủ để xác nhận hệ thống an toàn.
                    </p>
                  </div>
                </div>
              )}
              <IpBanControls
                access={data.ip_access}
                target={banTarget}
                onTargetHandled={() => setBanTarget(null)}
                onChanged={(kind) => {
                  setRefresh((value) => value + 1);
                  notify(kind === "ban" ? "Đã chặn IP." : "Đã bỏ chặn IP.");
                }}
              />
              <section
                className="security-card"
                aria-labelledby="security-incidents-title"
              >
                <div className="security-card-heading">
                  <div>
                    <h3 id="security-incidents-title">
                      <ShieldAlert size={18} />
                      IP và dấu hiệu nghi vấn
                      <span className="security-count">{data.total}</span>
                    </h3>
                    <p>
                      Điểm được tính trong {data.settings.ids_window_seconds / 60} phút gần nhất;
                      đạt {data.settings.ids_threshold} điểm thì cần kiểm tra. Log cũ vẫn nằm trong lịch sử.
                    </p>
                  </div>
                </div>
                <div className="security-filter-bar">
                  <div
                    className="security-filters"
                    role="group"
                    aria-label="Lọc cảnh báo IDS"
                  >
                    {filters.map(([value, label]) => (
                      <button
                        key={value}
                        type="button"
                        aria-pressed={status === value}
                        onClick={() => {
                          setStatus(value);
                          setPage(1);
                        }}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <span className="security-filter-note">{data.total} IP</span>
                </div>
                {data.incidents.some(item => item.score > 0) ? (
                  <>
                    <div className="security-table-wrap">
                      <table className="security-incident-table">
                        <thead>
                          <tr>
                            <th>Địa chỉ IP</th>
                            <th>Điểm IDS</th>
                            <th>Dấu hiệu ghi nhận</th>
                            <th>Gần nhất</th>
                            <th>Thao tác</th>
                          </tr>
                        </thead>
                        <tbody>
                          {data.incidents.filter(item => item.score > 0).map((item) => (
                            <tr
                              key={item.id}
                              className={
                                item.ban
                                  ? "security-incident is-banned"
                                  : "security-incident"
                              }
                            >
                              <td className="security-ip-cell">
                                <code className="security-ip-address">
                                  {item.ip.split(/(:)/).map((part, index) => (
                                    <span key={index}>
                                      {part}
                                      {part === ":" && <wbr />}
                                    </span>
                                  ))}
                                </code>
                                <div className="security-ip-meta">
                                  <span className="security-ip-family">
                                    {item.ip.includes(":") ? "IPv6" : "IPv4"}
                                  </span>
                                  {item.ban ? (
                                    <span className="security-banned-badge">
                                      <Ban size={11} />
                                      Đang chặn
                                    </span>
                                  ) : (
                                    <span
                                      className={`ids-state ${item.status}`}
                                    >
                                      <i />
                                      {states[item.status]}
                                    </span>
                                  )}
                                </div>
                                {item.ban && (
                                  <small className="security-ip-ban-expiry">
                                    <Clock3 size={11} />
                                    {item.ban.expires_at
                                      ? `Đến ${date(item.ban.expires_at)}`
                                      : "Đến khi bỏ chặn"}
                                  </small>
                                )}
                              </td>
                              <td
                                className="security-score-cell"
                                data-label="Điểm IDS"
                              >
                                <div className="security-score-content">
                                  <strong
                                    className={
                                      item.score >= data.settings.ids_threshold
                                        ? "is-high"
                                        : ""
                                    }
                                  >
                                    {item.score}
                                    <span>
                                      {" "}
                                      / {data.settings.ids_threshold}
                                    </span>
                                  </strong>
                                  <div
                                    className={`security-score-track ${item.score >= data.settings.ids_threshold ? "is-high" : ""}`}
                                    aria-hidden="true"
                                  >
                                    <i
                                      style={{
                                        width: `${Math.min(100, (item.score / data.settings.ids_threshold) * 100)}%`,
                                      }}
                                    />
                                  </div>
                                  <small>
                                    {item.event_count.toLocaleString("vi-VN")}{" "}
                                    sự kiện
                                  </small>
                                </div>
                              </td>
                              <td
                                className="security-signals-cell"
                                data-label="Dấu hiệu"
                              >
                                <div className="security-signals">
                                  {Object.entries(item.signals)
                                    .sort((a, b) => b[1] - a[1])
                                    .map(([kind, count]) => (
                                      <span key={kind}>
                                        {signals[kind] || kind}:{" "}
                                        <b>{count.toLocaleString("vi-VN")}</b>
                                      </span>
                                    ))}
                                </div>
                                {!!item.rule_ids.length && (
                                  <small className="security-rule-ids">
                                    Rule: {item.rule_ids.join(", ")}
                                  </small>
                                )}
                                {!!Object.keys(item.sources || {}).length && <small className="security-rule-ids">
                                  Nguồn: {Object.entries(item.sources || {}).map(([name,count]) => `${idsSourceNames[name as keyof typeof idsSourceNames] || 'Khác'} ${count}`).join(' · ')}
                                </small>}
                                {!!Object.keys(item.routes || {}).length && <small className="security-rule-ids">
                                  {Object.entries(item.routes || {}).map(([name,count]) => `${idsRouteNames[name as keyof typeof idsRouteNames] || 'Nhóm API khác'}: ${count}`).join(' · ')}
                                </small>}
                              </td>
                              <td
                                className="security-time-cell"
                                data-label="Gần nhất"
                              >
                                <time dateTime={item.last_seen}>
                                  <Clock3 size={12} />
                                  {date(item.last_seen)}
                                </time>
                                <small title={date(item.window_started)}>
                                  {data.settings.ids_window_seconds / 60} phút gần nhất
                                </small>
                              </td>
                              <td className="security-action-cell">
                                <div className="security-row-actions">
                                  <button
                                    type="button"
                                    className={`security-review ${item.ban ? "security-unban-trigger" : "security-ban-trigger"}`}
                                    disabled={
                                      !data.ip_access?.ready ||
                                      (!item.ban &&
                                        item.ip === data.ip_access?.current_ip)
                                    }
                                    title={
                                      !item.ban &&
                                      item.ip === data.ip_access?.current_ip
                                        ? "Không thể chặn IP đang dùng để quản trị"
                                        : undefined
                                    }
                                    onClick={() =>
                                      setBanTarget(
                                        item.ban
                                          ? { kind: "unban", ban: item.ban }
                                          : { kind: "ban", ip: item.ip },
                                      )
                                    }
                                  >
                                    {item.ban ? (
                                      <UnlockKeyhole size={14} />
                                    ) : (
                                      <Ban size={14} />
                                    )}
                                    {item.ban ? "Bỏ chặn" : "Chặn IP"}
                                  </button>
                                  <button
                                    className="security-review"
                                    disabled={
                                      !!reviewing || item.status === "reviewed"
                                    }
                                    onClick={() => void review(item.id)}
                                  >
                                    <Check size={14} />
                                    {reviewing === item.id
                                      ? "Đang lưu…"
                                      : item.status === "reviewed"
                                        ? "Đã xem"
                                        : "Đã kiểm tra"}
                                  </button>
                                </div>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    <div className="security-pagination">
                      <span>
                        Trang {page} / {pages}
                      </span>
                      <div>
                        <button
                          type="button"
                          aria-label="Trang trước"
                          disabled={page === 1 || loading}
                          onClick={() => setPage((value) => value - 1)}
                        >
                          <ChevronLeft size={16} />
                        </button>
                        <button
                          type="button"
                          aria-label="Trang sau"
                          disabled={page >= pages || loading}
                          onClick={() => setPage((value) => value + 1)}
                        >
                          <ChevronRight size={16} />
                        </button>
                      </div>
                    </div>
                  </>
                ) : (
                  <EmptyState
                    icon={<ShieldCheck size={27} />}
                    title={
                      status === "all"
                        ? "Chưa có IP được ghi nhận"
                        : "Chưa có IP trong trạng thái này"
                    }
                  >
                    {status === "all"
                      ? "Các IP có dấu hiệu bất thường sẽ xuất hiện tại đây khi bộ thu nhận được sự kiện."
                      : "Chọn trạng thái khác để xem các IP đã ghi nhận."}
                  </EmptyState>
                )}
                <div className="security-card-note">
                  <Info size={14} />
                  IDS hỗ trợ phát hiện và cảnh báo. Admin có thể chặn IP thủ
                  công; hệ thống không tự chặn theo điểm.
                </div>
              </section>
              <section
                className="security-card security-history"
                aria-label="Lịch sử bảo mật"
              >
                <div className="security-history-heading">
                  <div
                    className="security-history-tabs"
                    role="group"
                    aria-label="Loại lịch sử"
                  >
                    <button
                      type="button"
                      aria-pressed={history === "events"}
                      onClick={() => setHistory("events")}
                    >
                      <Clock3 size={16} />
                      Sự kiện gần đây<span>{data.events.length}</span>
                    </button>
                    <button
                      type="button"
                      aria-pressed={history === "alerts"}
                      onClick={() => setHistory("alerts")}
                    >
                      <Mail size={16} />
                      Email cảnh báo<span>{data.alerts.length}</span>
                    </button>
                  </div>
                </div>
                {history === "events" ? (
                  data.events.length ? (
                    <ul className="security-activity-list">
                      {data.events.map((item) => (
                        <li key={item.id}>
                          <span
                            className={`security-activity-icon ${item.source === "waf" ? "is-waf" : ""}`}
                            aria-hidden="true"
                          >
                            {item.source === "waf" ? (
                              <ShieldAlert size={17} />
                            ) : (
                              <Activity size={17} />
                            )}
                          </span>
                          <div className="security-activity-copy">
                            <div>
                              <strong>{signals[item.kind] || item.kind}</strong>
                              <span className="security-source">
                                {item.source === "waf"
                                  ? "WAF"
                                  : item.source === "nginx"
                                    ? "Nginx"
                                    : "Ứng dụng"}
                              </span>
                            </div>
                            <p>
                              <code>{idsRouteNames[item.route as keyof typeof idsRouteNames] || 'Nhóm API khác'}</code>
                              {item.ip && <code>{item.ip}</code>}
                              <span>{item.count} lần</span>
                              {!!item.rule_ids.length && (
                                <span>Rule: {item.rule_ids.join(", ")}</span>
                              )}
                            </p>
                          </div>
                          <time dateTime={item.created_at}>
                            {date(item.created_at)}
                            {item.received_at && Date.parse(item.received_at)-Date.parse(item.created_at)>5000 && <small>
                              Nhận sau {Math.round((Date.parse(item.received_at)-Date.parse(item.created_at))/1000)} giây
                            </small>}
                          </time>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <EmptyState
                      icon={<Activity size={25} />}
                      title="Chưa có sự kiện gần đây"
                    >
                      Các dấu hiệu từ ứng dụng, Nginx và WAF sẽ được tổng hợp
                      tại đây.
                    </EmptyState>
                  )
                ) : data.alerts.length ? (
                  <ul className="security-activity-list">
                    {data.alerts.map((item) => (
                      <li key={item.id}>
                        <span
                          className="security-activity-icon"
                          aria-hidden="true"
                        >
                          <Mail size={17} />
                        </span>
                        <div className="security-activity-copy">
                          <div>
                            <strong>Email cảnh báo IDS</strong>
                            <span className={`ids-state ${item.status}`}>
                              {states[item.status] || item.status}
                            </span>
                          </div>
                          <p>
                            <span>{item.attempts} lượt gửi</span>
                            {item.sent_at && <span>Nhà cung cấp nhận: {date(item.sent_at)}</span>}
                            {item.last_error && <code>{item.last_error}</code>}
                          </p>
                        </div>
                        <time dateTime={item.created_at}>
                          {date(item.created_at)}
                        </time>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <EmptyState
                    icon={<Mail size={25} />}
                    title="Chưa có email cảnh báo"
                  >
                    Email sẽ được xếp hàng gửi khi IP đạt ngưỡng và chính sách
                    email đang bật.
                  </EmptyState>
                )}
              </section>
              <div className="security-monitor-footer">
                <span>{data.collector.pending} sự kiện chờ lưu</span>
                <span>
                  {updatedAt
                    ? `Cập nhật lúc ${new Date(updatedAt).toLocaleTimeString("vi-VN")}`
                    : "Chưa cập nhật"}
                </span>
              </div>
            </>
          ) : (
            settings && (
              <form
                className="security-policy"
                onSubmit={save}
                aria-label="Chính sách bảo mật"
              >
                <div className="security-policy-intro">
                  <h3>Chính sách bảo mật</h3>
                  <p>Thiết lập thời hạn mật khẩu và cách nhận cảnh báo IDS.</p>
                </div>
                <fieldset disabled={saving} className="security-policy-grid">
                  <legend className="security-sr-only">
                    Cài đặt chính sách
                  </legend>
                  <section
                    className="security-card security-policy-card"
                    aria-labelledby="security-password-title"
                  >
                    <header>
                      <span className="security-policy-icon">
                        <LockKeyhole size={20} />
                      </span>
                      <div>
                        <h3 id="security-password-title">Thời hạn mật khẩu</h3>
                        <p>Chỉ áp dụng cho đăng nhập email/mật khẩu.</p>
                      </div>
                    </header>
                    <label className="security-toggle">
                      <span>
                        <strong>Đổi mật khẩu định kỳ</strong>
                        <small>Yêu cầu đặt mật khẩu mới khi hết hạn.</small>
                      </span>
                      <input
                        type="checkbox"
                        role="switch"
                        aria-label="Yêu cầu đổi mật khẩu định kỳ"
                        checked={settings.password_expiry_enabled}
                        onChange={(e) =>
                          change({ password_expiry_enabled: e.target.checked })
                        }
                      />
                      <i aria-hidden="true" />
                    </label>
                    <NumberField
                      label="Hạn mật khẩu (ngày)"
                      value={settings.password_max_age_days}
                      min={0}
                      max={365}
                      unit="ngày"
                      disabled={!settings.password_expiry_enabled}
                      hint="0: yêu cầu đổi ngay một lần. 1–365: số ngày mật khẩu có hiệu lực."
                      onChange={(value) =>
                        change({ password_max_age_days: value })
                      }
                    />
                    <div className="security-policy-note">
                      <Info size={16} />
                      <p>
                        {settings.password_max_age_days === 0
                          ? "Khi bật chính sách và lưu 0 ngày, tài khoản dùng mật khẩu cũ phải đổi ngay, kể cả admin. Đổi thành công sẽ được tiếp tục sử dụng. Lưu lại cài đặt IDS không bắt đổi thêm lần nữa."
                          : "Tài khoản hiện có được tính từ lúc bật chính sách. Giảm số ngày có thể yêu cầu đổi mật khẩu ngay nếu đã quá hạn."}
                        {" "}Đăng nhập Google/Discord không áp dụng.
                      </p>
                    </div>
                  </section>
                  <section
                    className="security-card security-policy-card"
                    aria-labelledby="security-ids-title"
                  >
                    <header>
                      <span className="security-policy-icon">
                        <ShieldAlert size={20} />
                      </span>
                      <div>
                        <h3 id="security-ids-title">Phát hiện & cảnh báo</h3>
                        <p>Đặt ngưỡng nghi vấn và tần suất gửi email.</p>
                      </div>
                    </header>
                    <label className="security-toggle">
                      <span>
                        <strong>Email cảnh báo</strong>
                        <small>Gửi đến tài khoản admin đang hoạt động.</small>
                      </span>
                      <input
                        type="checkbox"
                        role="switch"
                        aria-label="Gửi email khi IP đạt ngưỡng nghi vấn"
                        checked={settings.ids_email_enabled}
                        onChange={(e) =>
                          change({ ids_email_enabled: e.target.checked })
                        }
                      />
                      <i aria-hidden="true" />
                    </label>
                    <div className="security-policy-fields">
                      <NumberField
                        label="Ngưỡng điểm IDS"
                        value={settings.ids_threshold}
                        min={5}
                        max={200}
                        unit="điểm"
                        onChange={(value) => change({ ids_threshold: value })}
                      />
                      <NumberField
                        label="Cửa sổ theo dõi (phút)"
                        value={settings.ids_window_seconds / 60}
                        min={1}
                        max={60}
                        unit="phút"
                        onChange={(value) =>
                          change({ ids_window_seconds: value * 60 })
                        }
                      />
                    </div>
                    <NumberField
                      label="Khoảng cách email cùng IP (phút)"
                      value={settings.ids_email_cooldown_minutes}
                      min={15}
                      max={1440}
                      unit="phút"
                      hint="Mỗi admin nhận tối đa một email IDS thành công mỗi 5 phút, ngoài khoảng cách riêng cho cùng IP."
                      onChange={(value) =>
                        change({ ids_email_cooldown_minutes: value })
                      }
                    />
                  </section>
                </fieldset>
                <details className="security-scoring">
                  <summary>
                    <Info size={16} />
                    <span>
                      Cách tính điểm IDS
                      <small>
                        Điểm được cộng theo từng dấu hiệu trong cửa sổ theo dõi.
                      </small>
                    </span>
                    <ChevronRight size={16} />
                  </summary>
                  <div className="security-scoring-grid">
                    {weights.map(([label, weight]) => (
                      <div key={label}>
                        <span>{label}</span>
                        <strong>
                          +{weight}
                          <small>điểm / lần</small>
                        </strong>
                      </div>
                    ))}
                  </div>
                  <p>
                    Mỗi lần bị rate limit ở ứng dụng hoặc Nginx được 1 điểm. Ví
                    dụ: 20 yêu cầu bị chặn trong cửa sổ theo dõi = 20 điểm. Giới
                    hạn chung tính theo IP, nên các tài khoản cùng Wi-Fi có thể
                    cùng bị giới hạn. Request thành công không được cộng điểm.
                    Nginx cần bộ thu log trên VPS để ghi nhận.
                  </p>
                </details>
                <div className="security-save-bar">
                  <span className={dirty ? "is-dirty" : ""}>
                    {dirty ? (
                      <>
                        <i />
                        Có thay đổi chưa lưu
                      </>
                    ) : (
                      <>
                        <CheckCircle2 size={15} />
                        Chính sách đã đồng bộ
                      </>
                    )}
                  </span>
                  <div>
                    {dirty && (
                      <button
                        type="button"
                        className="security-discard"
                        disabled={saving}
                        onClick={discard}
                      >
                        Hoàn tác
                      </button>
                    )}
                    <button
                      className="button button-small"
                      disabled={saving || !dirty}
                    >
                      <Save size={15} />
                      {saving ? "Đang lưu…" : "Lưu chính sách"}
                    </button>
                  </div>
                </div>
              </form>
            )
          )}
        </>
      )}
    </div>
  );
}
