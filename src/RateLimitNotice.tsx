import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { CircleAlert } from 'lucide-react';
import { dismissRateLimit, getRateLimit, subscribeRateLimit } from './rate-limit';
import type { RateLimitInfo } from './rate-limit';
import { Toast } from './Toast';
import './rate-limit.css';

function waitLabel(seconds: number) {
  if (seconds >= 86400) return `${Math.ceil(seconds / 86400)} ngày`;
  if (seconds >= 3600) return `${Math.ceil(seconds / 3600)} giờ`;
  if (seconds >= 60) return `${Math.floor(seconds / 60)} phút ${seconds % 60} giây`;
  return `${seconds} giây`;
}

export function RateLimitNotice() {
  const notice = useSyncExternalStore(subscribeRateLimit, getRateLimit, () => null);
  return notice ? <RateLimitToast key={notice.id} notice={notice} /> : null;
}

function RateLimitToast({ notice }: { notice: RateLimitInfo }) {
  const [now, setNow] = useState(Date.now());
  const duration = useMemo(() => Math.min(2147483647,
    notice.retryAt ? Math.max(0, notice.retryAt - Date.now()) + 4000 : 10000), [notice.retryAt]);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const remaining = notice.retryAt ? Math.max(0, Math.ceil((notice.retryAt - now) / 1000)) : null;
  return <Toast className="toast-error rate-limit-notice" role="complementary" label="Giới hạn thao tác"
    duration={duration} onClose={() => dismissRateLimit(notice.id)}>
    <CircleAlert size={20} aria-hidden="true" />
    <div className="rate-limit-copy">
      <p role="alert">{notice.message}</p>
      {remaining !== null && <div className="rate-limit-countdown" role="timer" aria-live="off">
        {remaining ? `Thử lại sau ${waitLabel(remaining)}` : 'Bạn có thể thử lại.'}
      </div>}
    </div>
  </Toast>;
}
