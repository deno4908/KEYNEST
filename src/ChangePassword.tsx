import { useRef, useState } from "react";
import type { FormEvent } from "react";
import { ArrowRight, Check, Eye, EyeOff, KeyRound, LoaderCircle } from "lucide-react";
import { post } from "./api";
import { SecurityDisclosure } from "./SecurityDisclosure";

function PasswordField({ id, name, label, autoComplete, disabled, minimum, standalone, hint }: {
  id: string; name: string; label: string; autoComplete: string; disabled: boolean;
  minimum?: number; standalone: boolean; hint?: string;
}) {
  const [visible, setVisible] = useState(false);
  const hintId = hint ? `${id}-hint` : undefined;
  const toggleLabel = name === 'password_confirmation' ? 'mật khẩu nhập lại' : label.toLocaleLowerCase('vi-VN');
  const input = <input id={id} name={name} type={visible ? 'text' : 'password'} autoComplete={autoComplete}
    required minLength={minimum} maxLength={128} disabled={disabled} aria-describedby={hintId}
    placeholder={standalone ? (name === 'password_confirmation' ? 'Nhập lại mật khẩu mới'
      : minimum ? 'Nhập mật khẩu mới' : 'Nhập mật khẩu hiện tại') : undefined} />;
  return <div>
    <label htmlFor={id}>{label}</label>
    {standalone ? <div className="password-expired-input">
      {input}
      <button type="button" disabled={disabled} onClick={() => setVisible(value => !value)}
        aria-label={`${visible ? 'Ẩn' : 'Hiện'} ${toggleLabel}`}
        aria-controls={id} aria-pressed={visible}>
        {visible ? <EyeOff size={18} aria-hidden="true" /> : <Eye size={18} aria-hidden="true" />}
      </button>
    </div> : input}
    {hint && <p className="password-expired-field-hint" id={hintId}>{hint}</p>}
  </div>;
}

export function ChangePassword({ locked = false, required = false, onChanged }: {
  locked?: boolean; required?: boolean; onChanged?: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const formRef = useRef<HTMLFormElement>(null);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked || busy) return;
    const form = event.currentTarget;
    const values = Object.fromEntries(new FormData(form));
    setError("");
    setMessage("");
    if (values.password !== values.password_confirmation) {
      setError("Mật khẩu nhập lại chưa khớp.");
      return;
    }
    setBusy(true);
    try {
      const result = await post<{ message: string }>("/me/password", values);
      form.reset();
      setMessage(result.message);
      await onChanged?.();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  if (locked)
    return (
      <div className="member-security-row">
        <span className="member-security-icon">
          <KeyRound size={22} />
        </span>
        <div>
          <h3>Đổi mật khẩu</h3>
          <p>
            Không khả dụng với phiên đăng nhập Google hoặc Discord. Quản lý mật
            khẩu trong phần bảo mật của tài khoản Google/Discord.
          </p>
        </div>
      </div>
    );
  const form = (
      <form
        ref={formRef}
        className="member-form member-password-form"
        onSubmit={submit}
        aria-label="Đổi mật khẩu"
      >
        {!required && <><p>Dùng ít nhất 10 ký tự, có chữ hoa, chữ thường và số.</p><p>
          Không dùng lại mật khẩu hiện tại hoặc mật khẩu đã dùng trong 30 ngày
          qua.
        </p></>}
        <PasswordField id="current-password" name="current_password" label="Mật khẩu hiện tại"
          autoComplete="current-password" disabled={busy} standalone={required} />
        <PasswordField id="new-password" name="password" label="Mật khẩu mới"
          autoComplete="new-password" minimum={10} disabled={busy} standalone={required}
          hint={required ? 'Ít nhất 10 ký tự, gồm chữ hoa, chữ thường và số. Không dùng lại mật khẩu đã dùng trong 30 ngày qua.' : undefined} />
        <PasswordField id="confirm-new-password" name="password_confirmation" label="Nhập lại mật khẩu mới"
          autoComplete="new-password" minimum={10} disabled={busy} standalone={required} />
        {error && (
          <p className="form-error" role="alert">
            {error}
          </p>
        )}
        {message && (
          <p className="member-success" role="status">
            {message}
          </p>
        )}
        <div className="member-form-actions">
          <button type="submit" className="button" disabled={busy}>
            {busy ? "Đang cập nhật…" : "Cập nhật mật khẩu"}
            {required ? (busy ? <LoaderCircle size={17} className="password-expired-spinner" aria-hidden="true" />
              : <ArrowRight size={17} aria-hidden="true" />) : <Check size={16} aria-hidden="true" />}
          </button>
        </div>
      </form>
  );
  return required ? form : <SecurityDisclosure title="Đổi mật khẩu" description="Cập nhật mật khẩu để bảo vệ tài khoản"
    icon={<KeyRound size={21} />} disabled={busy} onClose={() => {
      formRef.current?.reset(); setError(''); setMessage('');
    }}>{form}</SecurityDisclosure>;
}
