import { useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { ArrowRight, Check, Eye, EyeOff, KeyRound, LoaderCircle } from "lucide-react";
import { post } from "./api";
import { SecurityDisclosure } from "./SecurityDisclosure";

function PasswordField({ id, name, label, autoComplete, disabled, minimum, standalone, hint, descriptionId, onValueChange, children }: {
  id: string; name: string; label: string; autoComplete: string; disabled: boolean;
  minimum?: number; standalone: boolean; hint?: string; descriptionId?: string;
  onValueChange?: (value: string) => void; children?: ReactNode;
}) {
  const [visible, setVisible] = useState(false);
  const hintId = hint ? `${id}-hint` : undefined;
  const toggleLabel = name === 'password_confirmation' ? 'mật khẩu nhập lại' : label.toLocaleLowerCase('vi-VN');
  const input = <input id={id} name={name} type={visible ? 'text' : 'password'} autoComplete={autoComplete}
    required minLength={minimum} maxLength={128} disabled={disabled}
    aria-describedby={[descriptionId, hintId].filter(Boolean).join(' ') || undefined}
    onChange={onValueChange ? event => onValueChange(event.currentTarget.value) : undefined}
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
    {children}
    {hint && <p className="member-password-hint" id={hintId}>{hint}</p>}
  </div>;
}

export function ChangePassword({ locked = false, required = false, onChanged }: {
  locked?: boolean; required?: boolean; onChanged?: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const passwordChecks = [
    [newPassword.length >= 10, '10 ký tự trở lên'],
    [/[A-Z]/.test(newPassword) && /[a-z]/.test(newPassword), 'Chữ hoa & thường'],
    [/\d/.test(newPassword), 'Có chữ số'],
  ] as const;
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
        onReset={() => setNewPassword('')}
        aria-label="Đổi mật khẩu"
      >
        <PasswordField id="current-password" name="current_password" label="Mật khẩu hiện tại"
          autoComplete="current-password" disabled={busy} standalone={required} />
        <PasswordField id="new-password" name="password" label="Mật khẩu mới"
          autoComplete="new-password" minimum={10} disabled={busy} standalone={required}
          descriptionId="new-password-rules" onValueChange={setNewPassword}
          hint="Không dùng lại mật khẩu hiện tại hoặc mật khẩu đã dùng trong 30 ngày qua.">
          <div id="new-password-rules" className="password-rules member-password-rules" role="list" aria-label="Yêu cầu mật khẩu mới">
            {passwordChecks.map(([met, label]) => (
              <span key={label} className={met ? 'met' : ''} role="listitem" aria-label={`${met ? 'Đã đạt' : 'Chưa đạt'}: ${label}`}>
                <Check size={12} aria-hidden="true" />{label}
              </span>
            ))}
          </div>
        </PasswordField>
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
