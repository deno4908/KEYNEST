import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { X } from 'lucide-react';

export function Toast({ children, className = '', duration = 4500, onClose, label, role = 'status' }: {
  children: ReactNode; className?: string; duration?: number; onClose: () => void;
  label?: string; role?: 'status' | 'complementary';
}) {
  const [closing, setClosing] = useState(false);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const timer = window.setTimeout(() => setClosing(true), duration);
    return () => window.clearTimeout(timer);
  }, [duration]);
  useEffect(() => {
    if (!closing) return;
    const delay = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 200;
    const timer = window.setTimeout(() => close.current(), delay);
    return () => window.clearTimeout(timer);
  }, [closing]);
  return <div className={`toast ${className}${closing ? ' is-leaving' : ''}`} role={role} aria-label={label}>
    {children}
    <button type="button" className="icon-button toast-close" aria-label={label ? `Đóng thông báo ${label.toLowerCase()}` : 'Đóng thông báo'}
      disabled={closing} onClick={() => setClosing(true)}><X size={16} /></button>
  </div>;
}
