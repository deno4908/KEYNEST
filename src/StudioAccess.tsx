import { useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowLeft, ArrowUpRight, Database, LockKeyhole, ShieldCheck } from 'lucide-react';
import { post } from './api';
import './studio-access.css';

export function StudioAccess() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function enter() {
    if (busy) return;
    setBusy(true); setError('');
    try {
      const { url } = await post<{ url: string }>('/admin/studio/access');
      const target = new URL(url);
      if (target.origin !== 'https://db.keynest.store' || target.pathname !== '/_keynest/access') throw new Error('Địa chỉ Studio không hợp lệ.');
      window.location.assign(target.href);
    } catch (e) { setError((e as Error).message); setBusy(false); }
  }
  return <main className="studio-access-page container">
    <Link className="studio-back" to="/admin?tab=security"><ArrowLeft size={16} /> Trung tâm bảo mật</Link>
    <section className="studio-access-card">
      <span className="studio-access-icon"><Database size={28} /></span>
      <span className="studio-access-kicker">KEYNEST / DATABASE</span>
      <h1>Không gian dữ liệu.</h1>
      <p>Truy cập Supabase Studio bằng phiên quản trị KEYNEST của bạn.</p>
      <ol className="studio-access-steps">
        <li><ShieldCheck size={20} /><div><strong>Xác minh quyền quản trị</strong><span>Kiểm tra phiên đăng nhập và các bước bảo mật của tài khoản.</span></div></li>
        <li><LockKeyhole size={20} /><div><strong>Đăng nhập Studio</strong><span>Tiếp tục với tên đăng nhập và mật khẩu Studio.</span></div></li>
      </ol>
      {error && <p role="alert" className="studio-access-error">{error}</p>}
      <button type="button" className="button" disabled={busy} onClick={() => void enter()}>{busy ? 'Đang xác minh…' : 'Xác minh & mở Studio'}<ArrowUpRight size={18} /></button>
      <small>Quyền truy cập có hiệu lực 15 phút. Phiên bị thu hồi sẽ mất quyền vào Studio.</small>
    </section>
  </main>;
}
