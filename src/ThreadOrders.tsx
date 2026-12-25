import { useEffect, useId, useState } from "react";
import { Link } from "react-router-dom";
import {
  ArrowLeft,
  Check,
  Clock3,
  Package,
  RotateCcw,
  ShieldCheck,
  Wallet,
} from "lucide-react";
import { date, money } from "./api";
import "./thread-orders.css";

export type ThreadItem = {
  id: string;
  order_id: string;
  order_number: string;
  name: string;
  variant_name?: string;
  quantity: number;
  amount: number;
  warranty_days: number;
  warranty_expires_at: string | null;
  warranty_status: "active" | "expired" | "none" | "waiting" | "refunded";
  can_request: boolean;
  can_refund: boolean;
  dispute?: { status: string; reason?: string; resolution?: string } | null;
};
export type ThreadEvent = {
  order_id?: string;
  order_number?: string;
  amount?: number;
  reason?: string;
  items?: {
    id: string;
    order_id?: string;
    order_number?: string;
    name: string;
    quantity: number;
    amount: number;
  }[];
};
const labels = {
  active: "Còn bảo hành",
  expired: "Hết bảo hành",
  none: "Không bảo hành",
  waiting: "Bảo hành từ khi giao",
  refunded: "Đã hoàn tiền",
};
export function ThreadOrderList({
  items,
  seller,
  select,
  readOnly = false,
}: {
  items: ThreadItem[];
  seller: boolean;
  select: () => void;
  readOnly?: boolean;
}) {
  const eligible = readOnly
    ? []
    : items.filter((item) => (seller ? item.can_refund : item.can_request));
  return (
    <section className="thread-orders" aria-label="Đơn hàng & bảo hành">
      <div className="thread-orders-heading">
        <div>
          <Package size={18} />
          <strong>Đơn hàng & bảo hành</strong>
          <span>{items.length}</span>
        </div>
        {!!eligible.length && (
          <button
            type="button"
            className="button button-outline button-small"
            onClick={select}
          >
            <RotateCcw size={15} />
            {seller ? "Hoàn tiền" : "Yêu cầu hoàn tiền"}
          </button>
        )}
      </div>
      {!items.length ? (
        <p className="thread-orders-empty">
          Đơn hàng sẽ tự xuất hiện tại đây sau khi thanh toán.
        </p>
      ) : (
        <div className="thread-orders-list">
          {items.map((item) => (
            <article key={item.id}>
              <div>
                <strong>{item.name}</strong>
                <small>
                  {item.order_number} · SL {item.quantity}
                  {item.variant_name && item.variant_name !== item.name
                    ? ` · ${item.variant_name}`
                    : ""}
                </small>
              </div>
              <span className={`thread-warranty is-${item.warranty_status}`}>
                <ShieldCheck size={13} />
                {labels[item.warranty_status]}
              </span>
              {item.warranty_expires_at && (
                <small>Hạn: {date(item.warranty_expires_at)}</small>
              )}
              {item.dispute && (
                <small>
                  {item.dispute.status === "refunded"
                    ? "Đã hoàn tiền"
                    : item.dispute.status === "rejected"
                      ? "Yêu cầu đã xử lý"
                      : "Đang xử lý yêu cầu hoàn tiền"}
                </small>
              )}
            </article>
          ))}
        </div>
      )}
    </section>
  );
}
export function ThreadEventCard({
  kind,
  event,
  body,
  items,
  seller,
  select,
  readOnly = false,
}: {
  kind: string;
  event: ThreadEvent;
  body: string;
  items: ThreadItem[];
  seller: boolean;
  select: (ids: string[]) => void;
  readOnly?: boolean;
}) {
  const rows = event.items || [],
    eligible = readOnly
      ? []
      : rows
          .map((row) => items.find((item) => item.id === row.id))
          .filter(
            (item): item is ThreadItem =>
              !!item && (seller ? item.can_refund : item.can_request),
          );
  return (
    <section
      className={`thread-event is-${kind}`}
      aria-label={
        kind === "purchase"
          ? "Đơn hàng đã mua"
          : kind === "refund"
            ? "Đã hoàn tiền"
            : "Yêu cầu hoàn tiền"
      }
    >
      <div className="thread-event-heading">
        {kind === "refund" ? (
          <Check size={17} />
        ) : kind === "request" ? (
          <RotateCcw size={17} />
        ) : (
          <Package size={17} />
        )}
        <span><strong>{kind === 'purchase' ? 'Đã mua hàng' : body}</strong>{kind === 'purchase' && event.order_number && <small>{event.order_number}</small>}</span>
      </div>
      <div className="thread-event-products">
        {rows.map((row) => {
          const item = items.find((item) => item.id === row.id);
          return (
            <div key={row.id}>
              <span>
                <strong>{row.name}</strong>
                <small>{kind === 'purchase' ? `Số lượng: ${row.quantity}` : `${row.order_number || event.order_number} · SL ${row.quantity}`}</small>
                {item && item.warranty_status !== "none" && (
                  <span className={`thread-event-warranty is-${item.warranty_status}`}><ShieldCheck size={14} /><span>
                    <strong>{labels[item.warranty_status]}</strong>
                    {item.warranty_expires_at && item.warranty_status!=='refunded' && <small>Đến {date(item.warranty_expires_at)}</small>}
                  </span></span>
                )}
              </span>
              <b>{money(row.amount)}</b>
            </div>
          );
        })}
      </div>
      {event.reason && <p className="thread-event-reason">{event.reason}</p>}
      <div className="thread-event-actions">
        {event.order_id && !seller && (
          <Link to={`/orders/${event.order_id}`}>Xem đơn hàng</Link>
        )}
        {!!eligible.length && kind !== "refund" && (
          <button
            type="button"
            onClick={() => select(eligible.map((item) => item.id))}
          >
            {seller ? "Hoàn tiền sản phẩm" : "Yêu cầu hoàn tiền"}
          </button>
        )}
      </div>
    </section>
  );
}
export function ThreadRefundForm({
  items,
  seller,
  initial,
  close,
  submit,
  busy,
  hidden = false,
}: {
  items: ThreadItem[];
  seller: boolean;
  initial: string[];
  close: () => void;
  submit: (ids: string[], reason: string, request: string) => Promise<boolean>;
  busy: boolean;
  hidden?: boolean;
}) {
  const [selected, setSelected] = useState(initial),
    [reason, setReason] = useState(""),
    [request, setRequest] = useState(() => crypto.randomUUID());
  useEffect(() => { setSelected(initial); setRequest(crypto.randomUUID()); }, [initial]);
  const reasonId = useId(),
    eligible = items.filter((item) =>
      seller ? item.can_refund : item.can_request,
    );
  const valid =
    selected.length > 0 &&
    selected.length <= 50 &&
    selected.every((id) => eligible.some((item) => item.id === id));
  const total = items
    .filter((item) => selected.includes(item.id))
    .reduce((sum, item) => sum + item.amount, 0);
  return (
    <form
      className="thread-refund-form"
      hidden={hidden}
      onSubmit={(event) => {
        event.preventDefault();
        if (valid) void submit(selected, reason, request).then(ok=>{if(ok){setSelected([]);setReason('');setRequest(crypto.randomUUID());}});
      }}
    >
      <div className="thread-refund-body">
        <section>
          <span className="order-refund-eyebrow">CHỌN SẢN PHẨM</span>
          <h3>{seller ? "Hoàn tiền cho người mua" : "Sản phẩm cần hỗ trợ"}</h3>
          <p>
            Chỉ chọn sản phẩm còn hạn bảo hành đã lưu trong đơn. Có thể chọn từ
            nhiều đơn của cùng người bán.
          </p>
          <fieldset disabled={busy}>
            <legend className="sr-only">Sản phẩm còn bảo hành</legend>
            {eligible.map((item) => (
              <label
                className={`thread-refund-choice${selected.includes(item.id) ? " is-selected" : ""}`}
                key={item.id}
              >
                <input
                  type="checkbox"
                  checked={selected.includes(item.id)}
                  disabled={
                    !selected.includes(item.id) && selected.length >= 50
                  }
                  onChange={() => {
                    setSelected((ids) =>
                      ids.includes(item.id)
                        ? ids.filter((id) => id !== item.id)
                        : [...ids, item.id],
                    );
                    setRequest(crypto.randomUUID());
                  }}
                />
                <span className="thread-refund-choice-content">
                  <span className="thread-refund-choice-heading"><strong>{item.name}</strong><b>{money(item.amount)}</b></span>
                  <span className="thread-refund-choice-meta"><span>{item.order_number}</span><span>Số lượng: {item.quantity}</span></span>
                  <span className="thread-refund-choice-warranty"><Clock3 size={14} /><span>
                    {item.warranty_expires_at ? `Bảo hành đến ${date(item.warranty_expires_at)}` : "Bảo hành tính từ lúc giao sản phẩm"}
                  </span></span>
                </span>
              </label>
            ))}
          </fieldset>
          {!eligible.length && (
            <p role="status">Không còn sản phẩm đủ điều kiện hoàn tiền.</p>
          )}
          {selected.some((id) => !eligible.some((item) => item.id === id)) && (
            <p className="form-error" role="alert">
              Có sản phẩm vừa hết hạn hoặc đã được xử lý. Hãy chọn lại trước khi
              xác nhận.
              <button type="button" disabled={busy} onClick={()=>{setSelected(ids=>ids.filter(id=>eligible.some(item=>item.id===id)));setRequest(crypto.randomUUID());}}>Bỏ sản phẩm không còn hợp lệ</button>
            </p>
          )}
        </section>
        <section className="thread-refund-note">
          <span className="order-refund-eyebrow">
            {seller ? "XÁC NHẬN HOÀN TIỀN" : "LÝ DO YÊU CẦU"}
          </span>
          <h3>{seller ? "Xác nhận trước khi hoàn" : "Mô tả vấn đề của bạn"}</h3>
          <label htmlFor={reasonId}>
            {seller ? "Lý do hoàn tiền" : "Lý do yêu cầu"}
          </label>
          <textarea
            id={reasonId}
            value={reason}
            disabled={busy}
            required
            minLength={10}
            maxLength={2000}
            rows={6}
            onChange={(event) => {
              setReason(event.target.value);
              setRequest(crypto.randomUUID());
            }}
            placeholder="Mô tả lý do xử lý cho các sản phẩm đã chọn…"
          />
          <small>Tối thiểu 10 ký tự · {reason.length}/2.000</small>
          <div className="thread-refund-total">
            <span>{selected.length} sản phẩm</span>
            <strong>{money(total)}</strong>
          </div>
          <p>
            <Wallet size={16} />
            {seller
              ? "Sau khi xác minh, toàn bộ số tiền thực trả của các sản phẩm đã chọn sẽ được hoàn vào ví người mua."
              : "Người bán nhận yêu cầu và xác nhận trước khi tiền được hoàn vào ví của bạn."}
          </p>
          <p>
            <ShieldCheck size={16} />
            Hệ thống kiểm tra lại bảo hành và xử lý toàn bộ lựa chọn trong cùng
            một giao dịch.
          </p>
        </section>
      </div>
      <div className="thread-refund-footer">
        <button
          type="button"
          className="button button-outline"
          disabled={busy}
          onClick={close}
        >
          <ArrowLeft size={16} />
          Quay lại chat
        </button>
        <button
          className="button"
          disabled={busy || !valid || reason.trim().length < 10}
        >
          {busy ? "Đang xử lý…" : seller ? "Xác nhận hoàn tiền" : "Gửi yêu cầu"}
        </button>
      </div>
    </form>
  );
}
