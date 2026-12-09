import { useEffect, useId, useRef, useState } from "react";
import { ArrowRight, TriangleAlert, X } from "lucide-react";
import "./academic-notice.css";
import { currentIpBlock } from './ip-access';

const storageKey = "kn-academic-notice-dismissed-v1";

export function AcademicNotice() {
  const [visible, setVisible] = useState(() => {
    try {
      return localStorage.getItem(storageKey) !== "1";
    } catch {
      return true;
    }
  });
  const [storageError, setStorageError] = useState(false);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const continueRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  useEffect(() => {
    const blocked = () => setVisible(false);
    if (currentIpBlock()) blocked();
    window.addEventListener('keynest:ip-blocked', blocked);
    return () => window.removeEventListener('keynest:ip-blocked', blocked);
  }, []);

  useEffect(() => {
    if (!visible) return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    dialog.showModal();
    continueRef.current?.focus();
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      dialog.close();
      document.body.style.overflow = previousOverflow;
    };
  }, [visible]);

  function dismiss(remember = false) {
    if (remember) {
      try {
        localStorage.setItem(storageKey, "1");
      } catch {
        setStorageError(true);
        return;
      }
    }
    setVisible(false);
  }

  if (!visible) return null;

  return (
    <dialog
      ref={dialogRef}
      className="academic-notice"
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
      onCancel={(event) => {
        event.preventDefault();
        dismiss();
      }}
      onKeyDown={(event) => {
        if (event.key !== "Tab") return;
        const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>(
          "button:not(:disabled)",
        );
        const first = buttons[0];
        const last = buttons[buttons.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last?.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first?.focus();
        }
      }}
    >
      <div className="academic-notice-top">
        <span className="academic-notice-brand">
          <b aria-hidden="true">//</b> KEYNEST
        </span>
        <button
          type="button"
          className="icon-button academic-notice-close"
          aria-label="Đóng thông báo đồ án"
          onClick={() => dismiss()}
        >
          <X size={20} aria-hidden="true" />
        </button>
      </div>

      <div className="academic-notice-content">
        <span className="academic-notice-label">ĐỒ ÁN MÔN HỌC</span>
        <h2 id={titleId}>
          Website đồ án.
          <span>Không giao dịch thật.</span>
        </h2>
        <p id={descriptionId}>
          KEYNEST được xây dựng cho <strong>đồ án môn học</strong>. Đây không
          phải website thương mại điện tử đang hoạt động kinh doanh thực tế.
        </p>

        <div className="academic-notice-warning">
          <TriangleAlert size={22} strokeWidth={1.8} aria-hidden="true" />
          <div>
            <strong>KHÔNG nạp tiền hoặc thanh toán thật</strong>
            <p>
              Vui lòng không chuyển khoản, thanh toán qua mã QR hoặc mua hàng
              bằng tiền thật trên website.
            </p>
          </div>
        </div>
      </div>

      <div className="academic-notice-footer">
        <div className="academic-notice-actions">
          <button
            type="button"
            className="button button-outline"
            onClick={() => dismiss(true)}
          >
            Không hiển thị lại
          </button>
          <button
            ref={continueRef}
            type="button"
            className="button"
            onClick={() => dismiss()}
          >
            Tôi đã hiểu <ArrowRight size={16} aria-hidden="true" />
          </button>
        </div>
        {storageError ? (
          <p className="academic-notice-storage-error" role="alert">
            Trình duyệt không cho phép lưu lựa chọn. Bạn vẫn có thể chọn “Tôi đã
            hiểu” để tiếp tục.
          </p>
        ) : (
          <p>Lựa chọn ẩn thông báo chỉ áp dụng trên trình duyệt này.</p>
        )}
      </div>
    </dialog>
  );
}
