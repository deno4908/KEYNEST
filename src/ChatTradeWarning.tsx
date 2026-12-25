import { useEffect, useRef } from 'react';
import { ShieldCheck, X } from 'lucide-react';

export function ChatTradeWarning() {
  const root = useRef<HTMLDetailsElement>(null);
  const close = () => { if (root.current) root.current.open = false; };
  useEffect(() => {
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) close(); };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, []);
  return <details ref={root} className="chat-trade-warning" role="note" onKeyDown={event => {
    if (event.key === 'Escape' && root.current?.open) {
      event.preventDefault(); event.stopPropagation(); close(); root.current?.querySelector('summary')?.focus();
    }
  }}>
    <summary aria-label="Chỉ thanh toán qua KEYNEST" title="Chỉ thanh toán qua KEYNEST"><ShieldCheck size={17} aria-hidden="true" /><span>Chỉ thanh toán qua KEYNEST</span></summary>
    <div className="chat-trade-popover"><strong>Giữ giao dịch trên KEYNEST</strong><p>Giao dịch riêng không được ghi nhận để admin xác minh và hỗ trợ bảo hành.</p><button type="button" aria-label="Đóng lưu ý thanh toán" onClick={() => { close(); root.current?.querySelector('summary')?.focus(); }}><X size={16} /></button></div>
  </details>;
}
