import { useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { createPortal } from "react-dom";
import {
  Ban,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock3,
  ShieldAlert,
  UnlockKeyhole,
  X,
} from "lucide-react";
import { api, date, post } from "./api";

export type IpBan = {
  id: string;
  ip: string;
  reason: string;
  expires_at: string | null;
  created_at: string;
};
export type IpAccessStatus = {
  ready: boolean;
  unavailable: boolean;
  current_ip: string | null;
  active_count: number;
};
type List = IpAccessStatus & { bans: IpBan[]; page: number; total: number };
export type IpBanAction =
  { kind: "ban"; ip: string } | { kind: "unban"; ban: IpBan };

export function IpBanControls({
  access,
  target,
  onTargetHandled,
  onChanged,
}: {
  access?: IpAccessStatus;
  target: IpBanAction | null;
  onTargetHandled: () => void;
  onChanged: (kind: IpBanAction["kind"]) => void;
}) {
  const [expanded, setExpanded] = useState(() => !!access?.active_count),
    [rows, setRows] = useState<List | null>(null);
  const [page, setPage] = useState(1),
    [revision, setRevision] = useState(0),
    [listError, setListError] = useState("");
  const [dialog, setDialog] = useState<IpBanAction | null>(null),
    [ip, setIp] = useState(""),
    [reason, setReason] = useState(""),
    [duration, setDuration] = useState("60");
  const [saving, setSaving] = useState(false),
    [error, setError] = useState("");
  const busy = useRef(false),
    dialogRef = useRef<HTMLDialogElement>(null);
  function open(value: IpBanAction) {
    setIp(value.kind === "ban" ? value.ip : value.ban.ip);
    setReason("");
    setDuration("60");
    setError("");
    setDialog(value);
  }
  useEffect(() => {
    if (target !== null) {
      open(target);
      onTargetHandled();
    }
  }, [target, onTargetHandled]);
  useEffect(() => {
    if (!dialog) return;
    const element = dialogRef.current;
    element?.showModal();
    const before = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      element?.close();
      document.body.style.overflow = before;
    };
  }, [dialog]);
  useEffect(() => {
    if (!expanded || !access?.ready) return;
    const controller = new AbortController();
    let loading = false;
    const load = async () => {
      if (loading || document.visibilityState === "hidden") return;
      loading = true;
      try {
        const result = await api<List>(`/admin/security/ip-bans?page=${page}`, {
          signal: controller.signal,
        });
        if (!controller.signal.aborted) {
          const lastPage = Math.max(1, Math.ceil(result.total / 25));
          if (page > lastPage) {
            setPage(lastPage);
            return;
          }
          setRows(result);
          setListError("");
        }
      } catch (error) {
        if (!controller.signal.aborted) setListError((error as Error).message);
      } finally {
        loading = false;
      }
    };
    void load();
    const interval = setInterval(() => void load(), 15000);
    return () => {
      controller.abort();
      clearInterval(interval);
    };
  }, [expanded, access?.ready, page, revision, access?.active_count]);
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy.current || !dialog) return;
    busy.current = true;
    setSaving(true);
    setError("");
    try {
      if (dialog.kind === "ban")
        await post("/admin/security/ip-bans", {
          ip: ip.trim(),
          reason: reason.trim(),
          duration_minutes: Number(duration) || null,
        });
      else
        await api(`/admin/security/ip-bans/${dialog.ban.id}`, {
          method: "DELETE",
        });
      setDialog(null);
      setExpanded(true);
      setPage(1);
      setRevision((value) => value + 1);
      onChanged(dialog.kind);
    } catch (error) {
      setError((error as Error).message);
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }
  const own = !!ip.trim() && ip.trim() === access?.current_ip;
  return (
    <section
      className="security-card security-bans"
      aria-labelledby="security-bans-title"
    >
      <div className="security-card-heading">
        <div>
          <h3 id="security-bans-title">
            <Ban size={18} />
            Kiểm soát IP
            <span className="security-count">{access?.active_count ?? 0}</span>
          </h3>
          <p>Chặn thủ công kết nối đáng ngờ, độc lập với điểm IDS.</p>
        </div>
        <button
          type="button"
          className="button button-small button-outline"
          disabled={!access?.ready}
          onClick={() => open({ kind: "ban", ip: "" })}
        >
          <Ban size={15} />
          Chặn IP
        </button>
      </div>
      {!access?.ready ? (
        <p className="security-ban-info" role="status">
          Chưa bật quản lý IP. Cần chạy migration 063_ip_access_controls.sql
          trên Supabase.
        </p>
      ) : (
        <>
          {access.unavailable && (
            <p className="security-ban-warning" role="alert">
              Chưa đồng bộ được danh sách mới. Các IP đã chặn vẫn được giữ đến
              hết hạn.
            </p>
          )}
          <div className="security-ban-summary">
            <span>
              IP quản trị hiện tại:{" "}
              <code>{access.current_ip || "Chưa xác định"}</code>
            </span>
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded((value) => !value)}
            >
              {expanded ? "Thu gọn" : "Xem danh sách chặn"}
              <ChevronDown
                size={15}
                className={expanded ? "is-expanded" : ""}
              />
            </button>
          </div>
          {expanded && (
            <div className="security-ban-list">
              {listError && (
                <div className="security-ban-warning" role="alert">
                  {listError}
                  <button
                    type="button"
                    onClick={() => setRevision((value) => value + 1)}
                  >
                    Thử lại
                  </button>
                </div>
              )}
              {!rows && !listError && (
                <p role="status">Đang tải danh sách chặn…</p>
              )}
              {rows?.bans.length === 0 && (
                <div className="security-ban-empty">
                  <Check size={20} />
                  <strong>Chưa có IP nào đang bị chặn</strong>
                  <p>
                    Khi cần, chọn “Chặn IP” hoặc chặn trực tiếp từ danh sách
                    nghi vấn.
                  </p>
                </div>
              )}
              {rows?.bans.map((ban) => (
                <article key={ban.id} className="security-ban-row">
                  <div>
                    <code>{ban.ip}</code>
                    <p>{ban.reason}</p>
                    <small>
                      <Clock3 size={13} />
                      {ban.expires_at
                        ? `Hết hạn: ${date(ban.expires_at)}`
                        : "Không có thời hạn"}
                    </small>
                  </div>
                  <button
                    type="button"
                    className="security-review"
                    onClick={() => open({ kind: "unban", ban })}
                  >
                    <UnlockKeyhole size={14} />
                    Bỏ chặn
                  </button>
                </article>
              ))}
              {rows && rows.total > 25 && (
                <div className="security-pagination">
                  <span>
                    Trang {page} / {Math.max(1, Math.ceil(rows.total / 25))}
                  </span>
                  <div>
                    <button
                      type="button"
                      aria-label="Trang IP chặn trước"
                      disabled={page <= 1}
                      onClick={() => setPage((value) => value - 1)}
                    >
                      <ChevronLeft size={16} />
                    </button>
                    <button
                      type="button"
                      aria-label="Trang IP chặn sau"
                      disabled={page * 25 >= rows.total}
                      onClick={() => setPage((value) => value + 1)}
                    >
                      <ChevronRight size={16} />
                    </button>
                  </div>
                </div>
              )}
            </div>
          )}
        </>
      )}
      {dialog &&
        createPortal(
          <dialog
            ref={dialogRef}
            className="security-ban-dialog"
            aria-labelledby="ip-ban-dialog-title"
            onCancel={(event) => {
              event.preventDefault();
              if (!busy.current) setDialog(null);
            }}
          >
            <form onSubmit={(event) => void submit(event)}>
              <div className="security-ban-dialog-top">
                <span className="security-ban-dialog-icon">
                  {dialog.kind === "ban" ? (
                    <Ban size={24} />
                  ) : (
                    <UnlockKeyhole size={24} />
                  )}
                </span>
                <button
                  type="button"
                  className="icon-button"
                  aria-label="Đóng quản lý IP"
                  disabled={saving}
                  onClick={() => setDialog(null)}
                >
                  <X size={20} />
                </button>
              </div>
              <span className="security-eyebrow">KIỂM SOÁT TRUY CẬP</span>
              <h2 id="ip-ban-dialog-title">
                {dialog.kind === "ban"
                  ? "Chặn địa chỉ IP"
                  : "Cho phép truy cập lại"}
              </h2>
              <p className="security-ban-dialog-intro">
                {dialog.kind === "ban"
                  ? "Người dùng từ IP này sẽ thấy màn hình bị chặn khi truy cập KEYNEST."
                  : "Người dùng từ IP này sẽ có thể tiếp tục truy cập website."}
              </p>
              {dialog.kind === "ban" ? (
                <>
                  <label>
                    Địa chỉ IP
                    <input
                      autoFocus
                      required
                      maxLength={45}
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="Ví dụ: 192.0.2.10 hoặc 2001:db8::1"
                      value={ip}
                      disabled={saving}
                      onChange={(event) => setIp(event.target.value)}
                    />
                  </label>
                  <label>
                    Thời hạn chặn
                    <select
                      value={duration}
                      disabled={saving}
                      onChange={(event) => setDuration(event.target.value)}
                    >
                      <option value="15">15 phút</option>
                      <option value="60">1 giờ</option>
                      <option value="1440">1 ngày</option>
                      <option value="10080">7 ngày</option>
                      <option value="0">Đến khi bỏ chặn thủ công</option>
                    </select>
                  </label>
                  <label>
                    Lý do chặn
                    <textarea
                      required
                      minLength={3}
                      maxLength={300}
                      rows={3}
                      value={reason}
                      disabled={saving}
                      placeholder="Ghi chú cho quản trị viên…"
                      onChange={(event) => setReason(event.target.value)}
                    />
                    <small>
                      {reason.length}/300 · Chỉ quản trị viên xem được
                    </small>
                  </label>
                  <div className="security-ban-dialog-note">
                    <ShieldAlert size={18} />
                    <span>
                      Chặn theo IP sẽ ảnh hưởng mọi tài khoản dùng chung mạng
                      đó. Không thể chặn IP bạn đang dùng để quản trị.
                    </span>
                  </div>
                </>
              ) : (
                <div className="security-ban-confirm">
                  <code>{dialog.ban.ip}</code>
                  <p>{dialog.ban.reason}</p>
                </div>
              )}
              {(error || (own && dialog.kind === "ban")) && (
                <p className="security-ban-error" role="alert">
                  {error ||
                    "Đây là IP bạn đang dùng để quản trị. Không thể chặn."}
                </p>
              )}
              <div className="security-ban-dialog-actions">
                <button
                  type="button"
                  className="button button-outline"
                  disabled={saving}
                  onClick={() => setDialog(null)}
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  className={`button ${dialog.kind === "ban" ? "security-ban-submit" : ""}`}
                  disabled={saving || (dialog.kind === "ban" && own)}
                >
                  {saving
                    ? "Đang lưu…"
                    : dialog.kind === "ban"
                      ? "Xác nhận chặn IP"
                      : "Xác nhận bỏ chặn"}
                </button>
              </div>
            </form>
          </dialog>,
          document.body,
        )}
    </section>
  );
}
