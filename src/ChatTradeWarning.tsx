import { ShieldCheck } from 'lucide-react';

export function ChatTradeWarning() {
  return <div className="chat-trade-warning" role="note">
    <ShieldCheck size={18} aria-hidden="true" />
    <p>Chỉ thanh toán qua KEYNEST. Giao dịch riêng không được ghi nhận để admin xác minh và hỗ trợ bảo hành.</p>
  </div>;
}
