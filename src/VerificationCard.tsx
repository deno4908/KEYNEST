import { useId } from 'react';
import type { InputHTMLAttributes, ReactNode, Ref } from 'react';
import { Check, KeyRound, LoaderCircle, Mail, ShieldCheck, Smartphone } from 'lucide-react';
import './verification.css';

export type VerificationStage = 'loading' | 'ready' | 'sending' | 'sent' | 'verifying' | 'success';

export function VerificationCard({ title, description, kind, stage, children, footer, aside = false, compact = false, className = '', purpose = 'account' }: {
  title: string; description: ReactNode; kind: 'email' | 'authenticator'; stage: VerificationStage;
  children: ReactNode; footer?: ReactNode; aside?: boolean; compact?: boolean; className?: string;
  purpose?: 'account' | 'registration' | 'transaction';
}) {
  const id = useId();
  const pending = stage === 'verifying' || stage === 'loading';
  const Icon = pending ? LoaderCircle : stage === 'success' ? Check : kind === 'email' ? Mail : Smartphone;
  return <div className={`verification-layout ${aside ? 'has-aside' : ''} ${compact ? 'verification-compact' : ''} ${className}`} data-stage={stage}>
    {aside && <aside className="verification-aside">
      <span className="verification-game auth-art-background auth-art-background-login" aria-hidden="true" />
      <span className="verification-wordmark"><b>//</b> KEYNEST</span>
      <div className="verification-aside-copy"><span className="verification-kicker">AN TÂM KHI ĐĂNG NHẬP</span><h2>Một bước nhỏ.<br />Thêm một lớp bảo vệ.</h2><p>Xác minh danh tính để giữ tài khoản và giao dịch của bạn an toàn.</p></div>
      <span className="verification-aside-note"><ShieldCheck size={14} />Bảo vệ xuyên suốt phiên đăng nhập</span>
    </aside>}
    <section className="mfa-login-card verification-card" aria-labelledby={`${id}-title`} aria-describedby={`${id}-description`}>
      <div className="verification-top"><span className="verification-wordmark"><b>//</b> KEYNEST</span><span className="verification-kicker">{purpose === 'transaction' ? 'XÁC NHẬN GIAO DỊCH' : purpose === 'registration' ? 'XÁC MINH EMAIL' : compact ? 'BƯỚC 2 / 2' : 'XÁC MINH TÀI KHOẢN'}</span></div>
      <div className="verification-progress" aria-label="Tiến trình xác minh"><span><Check size={12} />{purpose === 'registration' ? 'Thông tin đăng ký' : purpose === 'transaction' ? 'Thông tin giao dịch' : 'Đăng nhập'}</span><i /><span aria-current="step">{stage === 'success' ? <Check size={12} /> : <span className="verification-step-number">2</span>}Xác minh</span></div>
      <div className="verification-emblem" aria-hidden="true">
        <div className="verification-emblem-icon"><Icon key={stage} size={26} strokeWidth={1.7} className={pending ? 'verification-spinner' : undefined} /></div>
      </div>
      <div className="verification-copy"><h1 id={`${id}-title`}>{title}</h1><p id={`${id}-description`} className="mfa-login-description">{description}</p></div>
      <div className="verification-content" aria-live="polite">{children}</div>
      {footer && <div className="mfa-login-footer verification-footer">{footer}</div>}
    </section>
  </div>;
}

export function VerificationCodeInput({ ref, ...props }: InputHTMLAttributes<HTMLInputElement> & { ref?: Ref<HTMLInputElement> }) {
  return <div className="verification-code-field" data-invalid={props['aria-invalid'] === true}>
    <KeyRound className="verification-code-icon" size={18} strokeWidth={1.7} aria-hidden="true" />
    <input {...props} ref={ref} className="mfa-login-code" spellCheck={false} />
  </div>;
}
