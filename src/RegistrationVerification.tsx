import { useEffect, useState } from 'react';
import { ArrowLeft, ArrowRight, LoaderCircle, Mail } from 'lucide-react';
import { post } from './api';
import { useStore } from './App';
import type { User } from './types';
import { Recaptcha } from './Recaptcha';
import { VerificationCard, VerificationCodeInput } from './VerificationCard';
import { showEmailWelcome } from './OAuthWelcome';

export type PendingRegistration = { email: string; challenge?: string; sent?: boolean; message?: string };
export function RegistrationVerification({ pending, captcha, back, close }: {
  pending: PendingRegistration; captcha: { enabled: boolean; site_key: string | null } | null; back: () => void; close: () => void;
}) {
  const { setUser } = useStore();
  const [challenge, setChallenge] = useState(pending.challenge || ''), [code, setCode] = useState('');
  const [busy, setBusy] = useState(''), [error, setError] = useState(pending.sent === false ? pending.message || 'Chưa gửi được mã. Vui lòng gửi lại.' : ''), [success, setSuccess] = useState(false);
  const [token, setToken] = useState(''), [captchaVersion, setCaptchaVersion] = useState(0);
  const [until, setUntil] = useState(pending.challenge ? Date.now() + 60000 : 0), [now, setNow] = useState(Date.now());
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(timer); }, []);
  const remaining = Math.max(0, Math.ceil((until - now) / 1000));
  const blocked = !!busy || !captcha || (captcha.enabled && !token);
  async function submit(resend = false) {
    if (blocked) return;
    setBusy(resend ? 'sending' : 'verifying'); setError('');
    try {
      const headers: Record<string, string> = token ? { 'X-Captcha-Token': token } : {};
      if (resend) {
        const result = await post<PendingRegistration & { retry_after: number }>('/auth/registration/resend', { email: pending.email }, headers);
        const now = Date.now();
        setChallenge(result.challenge || ''); setCode(''); setNow(now); setUntil(now + result.retry_after * 1000);
        if (!result.sent) setError(result.message || 'Chưa gửi được email. Vui lòng thử lại.');
      } else {
        const result = await post<{ user: User }>('/auth/registration/verify', { challenge, code }, headers);
        setSuccess(true);
        await new Promise(resolve => window.setTimeout(resolve, 900));
        setUser(result.user); close(); showEmailWelcome(true);
      }
    } catch (error) { setError((error as Error).message); }
    finally { setBusy(''); setToken(''); setCaptchaVersion(n => n + 1); }
  }
  return <VerificationCard className="registration-verification" purpose="registration" kind="email" title={success ? 'Email đã được xác minh' : 'Xác minh email'}
    description={success ? 'Tài khoản của bạn đã sẵn sàng.' : <>{challenge ? 'Nhập mã xác nhận đã gửi đến' : 'Gửi mã xác nhận đến'}<strong className="registration-email"><Mail size={16} aria-hidden="true" /><span title={pending.email}>{pending.email}</span></strong></>}
    stage={success ? 'success' : busy === 'verifying' ? 'verifying' : busy === 'sending' ? 'sending' : challenge ? 'sent' : 'ready'}
    footer={<button type="button" disabled={!!busy || success} onClick={back}><ArrowLeft size={14} aria-hidden="true" />Quay lại đăng nhập</button>}>
    {!success && <>
      <form className="mfa-login-form" onSubmit={e => { e.preventDefault(); void submit(); }}>
        {challenge && <><label htmlFor="registration-code">Mã xác nhận trong email</label>
          <VerificationCodeInput id="registration-code" autoFocus={window.matchMedia('(min-width: 761px)').matches} autoComplete="one-time-code" inputMode="numeric" pattern="[0-9]{6,10}" minLength={6} maxLength={10} placeholder="Nhập mã xác nhận" required disabled={!!busy} aria-invalid={!!error} aria-describedby={`registration-code-help${error ? ' registration-code-error' : ''}`} value={code} onChange={e => { setCode(e.target.value.replace(/\D/g, '')); setError(''); }} />
          <p id="registration-code-help" className="mfa-login-hint">Mã chỉ dùng một lần. Kiểm tra cả hộp thư rác.</p></>}
        {error && <p id="registration-code-error" className="form-error" role="alert">{error}</p>}
        {captcha?.enabled && captcha.site_key && <div className="registration-captcha"><Recaptcha key={captchaVersion} siteKey={captcha.site_key} onToken={setToken} /></div>}
        {challenge && <button className="button" disabled={blocked || code.length < 6}>{busy === 'verifying' ? <><LoaderCircle className="verification-spinner" size={16} />Đang xác minh…</> : <>Xác minh và tiếp tục<ArrowRight size={16} /></>}</button>}
        {challenge ? <div className="registration-resend"><span>Chưa nhận được mã?</span>
          <button type="button" disabled={blocked || remaining > 0} onClick={() => void submit(true)}>
            {busy === 'sending' ? 'Đang gửi mã…' : remaining ? `Gửi lại sau ${remaining}s` : 'Gửi lại mã'}
          </button>
        </div> : <button type="button" className="button" disabled={blocked} onClick={() => void submit(true)}>
          {busy === 'sending' ? <><LoaderCircle className="verification-spinner" size={16} />Đang gửi mã…</> : <>Gửi mã xác nhận<ArrowRight size={16} /></>}
        </button>}
      </form>
    </>}
  </VerificationCard>;
}
