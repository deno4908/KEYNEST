import { KeyRound, LockKeyhole, LogOut, Mail, ShieldCheck } from 'lucide-react';
import { ChangePassword } from './ChangePassword';
import { api } from './api';
import { useStore } from './App';
import type { User } from './types';
import './password-expired.css';

export function PasswordExpired({ logout }: { logout: () => Promise<void> }) {
  const { user, setUser, notify } = useStore();
  return (
    <section className="container password-expired-page" aria-labelledby="password-expired-title">
      <div className="password-expired-intro">
        <span className="password-expired-symbol" aria-hidden="true"><KeyRound size={28} strokeWidth={1.6} /></span>
        <span className="password-expired-eyebrow">BẢO MẬT TÀI KHOẢN</span>
        <h1 id="password-expired-title">Đã đến lúc <span>đổi mật khẩu</span></h1>
        <p className="password-expired-description">
          Mật khẩu đã hết hạn theo chính sách của cửa hàng.
          Cập nhật mật khẩu mới để tiếp tục sử dụng KEYNEST.
        </p>
        {user?.email && (
          <div className="password-expired-account">
            <Mail size={18} aria-hidden="true" />
            <div><span>Tài khoản của bạn</span><strong>{user.email}</strong></div>
          </div>
        )}
        <div className="password-expired-assurance">
          <ShieldCheck size={19} aria-hidden="true" />
          <p>Sau khi đổi mật khẩu, các phiên đăng nhập cũ sẽ được thu hồi để bảo vệ tài khoản.</p>
        </div>
      </div>
      <div className="password-expired-card">
        <header className="password-expired-card-heading">
          <span aria-hidden="true"><LockKeyhole size={21} strokeWidth={1.7} /></span>
          <div><h2>Tạo mật khẩu mới</h2><p>Chọn một mật khẩu riêng cho KEYNEST.</p></div>
        </header>
        <ChangePassword required onChanged={async () => {
          const updated = await api<User>('/me');
          setUser(updated);
          notify('Đã đổi mật khẩu. Bạn có thể tiếp tục sử dụng tài khoản.');
        }} />
        <div className="password-expired-recovery">
          <div><strong>Quên mật khẩu hiện tại?</strong><p>Đăng xuất rồi chọn “Quên mật khẩu?” để khôi phục qua email.</p></div>
          <button type="button" onClick={() => void logout()}><LogOut size={15} aria-hidden="true" />Đăng xuất</button>
        </div>
      </div>
    </section>
  );
}
