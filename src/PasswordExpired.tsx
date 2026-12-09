import { KeyRound } from 'lucide-react';
import { ChangePassword } from './ChangePassword';
import { api } from './api';
import { useStore } from './App';
import type { User } from './types';
import './security-center.css';

export function PasswordExpired({ logout }: { logout: () => Promise<void> }) {
  const { setUser, notify } = useStore();
  return <section className="container password-expired-page" aria-labelledby="password-expired-title">
    <KeyRound size={32} /><span className="eyebrow orange">BẢO MẬT TÀI KHOẢN</span>
    <h1 id="password-expired-title">Đã đến lúc đổi mật khẩu</h1>
    <p>Mật khẩu đã hết hạn theo chính sách của cửa hàng. Hãy đặt mật khẩu mới để tiếp tục sử dụng tài khoản.</p>
    <ChangePassword required onChanged={async () => {
      const user = await api<User>('/me'); setUser(user); notify('Đã đổi mật khẩu. Bạn có thể tiếp tục sử dụng tài khoản.');
    }} />
    <p className="muted">Nếu quên mật khẩu hiện tại, đăng xuất rồi chọn “Quên mật khẩu?” ở màn hình đăng nhập để xác minh qua email.</p>
    <button className="button button-outline" onClick={() => void logout()}>Đăng xuất</button>
  </section>;
}
