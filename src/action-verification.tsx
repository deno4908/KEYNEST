import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { post } from './api';
import { VerificationCard, VerificationCodeInput } from './VerificationCard';
import { registerActionProofDialog } from './action-proof';
import type { ActionProofRequest as Request } from './action-proof';
import './action-verification.css';

type Challenge = { challenge: string; method: 'totp' | 'email'; title: string; details: string[]; email: string; retry_after: number; factors?: { id: string; name: string }[] };

export function ActionVerificationDialog() {
  const [request, setRequest] = useState<Request | null>(null), [challenge, setChallenge] = useState<Challenge | null>(null);
  const [code, setCode] = useState(''), [error, setError] = useState(''), [busy, setBusy] = useState('');
  const [factorId, setFactorId] = useState('');
  const [until, setUntil] = useState(0), [now, setNow] = useState(Date.now());
  const dialog = useRef<HTMLDialogElement>(null), current = useRef<Request | null>(null);
  useEffect(() => {
    const dispose = registerActionProofDialog(value => { current.current = value; setRequest(value); });
    return () => { dispose(); current.current?.reject(new Error('Đã đóng xác minh giao dịch.')); };
  }, []);
  const cancel = () => { current.current?.reject(new Error('Đã hủy xác minh giao dịch.')); current.current = null; setRequest(null); };
  async function start(value: Request) {
    setBusy('sending'); setError(''); setCode('');
    try {
      const data = await post<Challenge>('/auth/action-verification/start', { path: value.path, body: value.body });
      if (current.current === value) { const received = Date.now(); setChallenge(data); setFactorId(data.factors?.[0]?.id || ''); setNow(received); setUntil(received + data.retry_after * 1000); }
    } catch (error) { if (current.current === value) setError((error as Error).message); }
    finally { if (current.current === value) setBusy(''); }
  }
  useEffect(() => {
    if (!request) { dialog.current?.close(); return; }
    setChallenge(null); setError('');
    dialog.current?.showModal();
    void start(request);
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    const expiry = window.setTimeout(cancel, 10 * 60000);
    return () => { clearInterval(timer); clearTimeout(expiry); };
  }, [request]);
  async function verify() {
    if (!request || !challenge || busy) return;
    const value = request;
    setBusy('verifying'); setError('');
    try {
      const data = await post<{ proof: string }>('/auth/action-verification/verify', { path: value.path, body: value.body, challenge: challenge.challenge, code,
        ...(challenge.method === 'totp' && factorId ? { factor_id: factorId } : {}) });
      if (current.current !== value) return;
      value.resolve(data.proof); current.current = null; setRequest(null);
    } catch (error) { if (current.current === value) setError((error as Error).message); }
    finally { if (current.current === value) setBusy(''); }
  }
  const remaining = Math.max(0, Math.ceil((until - now) / 1000));
  return createPortal(<dialog ref={dialog} className="action-verification-dialog" aria-label="Xác minh giao dịch"
    onCancel={e => { e.preventDefault(); cancel(); }}
    onKeyDownCapture={e => { if (['Tab','Escape'].includes(e.key)) e.stopPropagation(); }}>
    <button type="button" className="icon-button action-verification-close" aria-label="Đóng xác minh" onClick={cancel}><X size={20} /></button>
    {request && <VerificationCard purpose="transaction" kind={challenge?.method === 'totp' ? 'authenticator' : 'email'}
      title={challenge?.title || 'Xác minh giao dịch'}
      description={challenge ? challenge.method === 'totp' ? 'Nhập mã mới từ ứng dụng Authenticator để xác nhận.' : <>Nhập mã vừa gửi tới <strong>{challenge.email}</strong>.</> : 'Đang kiểm tra thông tin giao dịch…'}
      stage={busy === 'verifying' ? 'verifying' : busy === 'sending' ? 'sending' : challenge ? 'sent' : 'ready'}
      footer={<button type="button" onClick={cancel}>Hủy giao dịch</button>}>
      {challenge && <div className="action-verification-summary">{challenge.details.map((line, i) => <p key={i}>{line}</p>)}</div>}
      {error && <p className="form-error" role="alert">{error}</p>}
      {challenge && <form className="mfa-login-form" onSubmit={e => { e.preventDefault(); void verify(); }}>
        {challenge.method === 'totp' && (challenge.factors?.length || 0) > 1 && <label>Thiết bị xác thực<select value={factorId} disabled={!!busy} onChange={e => setFactorId(e.target.value)}>{challenge.factors?.map(f => <option key={f.id} value={f.id}>{f.name}</option>)}</select></label>}
        <label htmlFor="action-verification-code">{challenge.method === 'totp' ? 'Mã Authenticator' : 'Mã OTP trong email'}</label>
        <VerificationCodeInput id="action-verification-code" autoFocus required autoComplete="one-time-code" inputMode="numeric" pattern="[0-9]{6,10}" minLength={6} maxLength={challenge.method === 'totp' ? 6 : 10} placeholder="000000" value={code} disabled={!!busy} onChange={e => setCode(e.target.value.replace(/\D/g,''))} />
        <p className="mfa-login-hint">Mã xác minh chỉ xác nhận giao dịch và thông tin đang hiển thị.</p>
        <button className="button" disabled={!!busy || code.length < 6}>{busy === 'verifying' ? 'Đang xác minh…' : 'Xác minh và thực hiện'}</button>
      </form>}
      <button type="button" className="text-button" disabled={!!busy || remaining > 0} onClick={() => void start(request)}>
        {remaining ? `Gửi lại sau ${remaining}s` : challenge?.method === 'email' ? 'Gửi lại mã email' : 'Thử lại yêu cầu'}
      </button>
    </VerificationCard>}
  </dialog>, document.body);
}
