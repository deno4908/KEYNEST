import { useEffect, useState, useSyncExternalStore } from 'react';
import { Clock3, ShieldAlert, X } from 'lucide-react';
import { dismissRateLimit, getRateLimit, subscribeRateLimit } from './rate-limit';
import './rate-limit.css';

function waitLabel(seconds: number) {
  if (seconds >= 86400) return `${Math.ceil(seconds / 86400)} ngày`;
  if (seconds >= 3600) return `${Math.ceil(seconds / 3600)} giờ`;
  if (seconds >= 60) return `${Math.floor(seconds / 60)} phút ${seconds % 60} giây`;
  return `${seconds} giây`;
}

export function RateLimitNotice() {
  const notice = useSyncExternalStore(subscribeRateLimit, getRateLimit, () => null);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!notice) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    const close = window.setTimeout(() => dismissRateLimit(notice.id),
      Math.min(2147483647, notice.retryAt ? Math.max(0, notice.retryAt - Date.now()) + 4000 : 10000));
    return () => { window.clearInterval(timer); window.clearTimeout(close); };
  }, [notice]);
  if (!notice) return null;
  const remaining = notice.retryAt ? Math.max(0, Math.ceil((notice.retryAt - now) / 1000)) : null;
  return <aside className="rate-limit-notice" aria-label="Giới hạn thao tác">
    <span className="rate-limit-icon" aria-hidden="true"><ShieldAlert size={21} /></span>
    <div className="rate-limit-copy">
      <div role="alert"><strong>Thao tác tạm thời bị giới hạn</strong><p>{notice.message}</p></div>
      {remaining !== null && <div className="rate-limit-countdown" role="timer" aria-live="off">
        <Clock3 size={13} aria-hidden="true" />{remaining ? `Thử lại sau ${waitLabel(remaining)}` : 'Bạn có thể thử lại thao tác vừa rồi.'}
      </div>}
    </div>
    <button type="button" className="rate-limit-close" aria-label="Đóng thông báo giới hạn" onClick={() => dismissRateLimit(notice.id)}><X size={17} /></button>
  </aside>;
}
