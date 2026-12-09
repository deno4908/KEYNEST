import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { ArrowLeftRight, CheckCircle2, Mail, UserPlus } from 'lucide-react';
import { Modal, useStore } from './App';
import { Avatar } from './Avatar';
import { GoogleIcon, DiscordIcon } from './AuthProviders';
import './oauth-welcome.css';

const storageKey = 'kn-oauth-welcome';
type WelcomeProvider = 'google' | 'discord' | 'email' | 'register';
export function showEmailWelcome(registered = false) {
  window.dispatchEvent(new CustomEvent('keynest:auth-welcome', { detail: registered ? 'register' : 'email' }));
}
export function queueEmailWelcome() {
  try { sessionStorage.setItem(storageKey, JSON.stringify({ provider: 'email', expires: Date.now() + 600000 })); }
  catch { /* The event still works for navigation within this tab. */ }
  showEmailWelcome();
}
const fallbackArt = { name: 'ELDEN RING', src: '/images/products/elden-ring-welcome.jpg' };
type GameArt = typeof fallbackArt;
// Cosmetic marker only. The authenticated /me response controls the greeting.
function pendingWelcome(): WelcomeProvider | null {
  const provider = new URLSearchParams(window.location.search).get('welcome');
  try {
    if (window.location.pathname === '/auth/error') {
      sessionStorage.removeItem(storageKey);
      return null;
    }
    if (window.location.pathname === '/account' && (provider === 'google' || provider === 'discord')) {
      sessionStorage.setItem(storageKey, JSON.stringify({ provider, expires: Date.now() + 600000 }));
      return provider;
    }
    const saved = JSON.parse(sessionStorage.getItem(storageKey) || 'null');
    if (saved?.expires > Date.now() && ['google', 'discord', 'email', 'register'].includes(saved.provider)) return saved.provider;
    sessionStorage.removeItem(storageKey);
  } catch { /* Storage may be disabled; the callback URL can still show the greeting. */ }
  return window.location.pathname === '/account' && (provider === 'google' || provider === 'discord') ? provider : null;
}

export function OAuthWelcome() {
  const { user } = useStore();
  const [provider, setProvider] = useState(pendingWelcome);
  const [remaining, setRemaining] = useState(10);
  const [closing, setClosing] = useState(false);
  useEffect(() => {
    const show = (event: Event) => {
      const next = (event as CustomEvent).detail;
      if (next !== 'email' && next !== 'register') return;
      setClosing(false);
      setRemaining(10);
      setProvider(next);
    };
    window.addEventListener('keynest:auth-welcome', show);
    return () => window.removeEventListener('keynest:auth-welcome', show);
  }, []);
  // Pick once; countdown updates must not replace the background mid-animation.
  const [art, setArt] = useState(fallbackArt);
  useEffect(() => {
    if (!provider) return;
    const controller = new AbortController();
    let cancelled = false;
    let preload: HTMLImageElement | undefined;
    void fetch('/api/steam-art', { signal: controller.signal, credentials: 'omit' })
      .then(response => response.ok ? response.json() : null)
      .then(data => {
        const candidates: GameArt[] = Array.isArray(data?.items) ? data.items.filter((item: GameArt) =>
          typeof item?.name === 'string' && typeof item?.src === 'string' &&
          /^https:\/\/shared\.fastly\.steamstatic\.com\/store_item_assets\/steam\/apps\/\d+\/library_hero\.jpg$/.test(item.src)) : [];
        // Some Steam games have no hero art. Try up to three random candidates.
        let attempts = 0;
        const load = () => {
          if (cancelled || !candidates.length || attempts++ >= 3) return;
          const [chosen] = candidates.splice(Math.floor(Math.random() * candidates.length), 1);
          preload = new Image();
          preload.referrerPolicy = 'no-referrer';
          preload.onload = () => { if (!cancelled) setArt(chosen); };
          preload.onerror = load;
          preload.src = chosen.src;
        };
        load();
      }).catch(() => { /* Local art keeps login usable if Steam is unavailable. */ });
    return () => {
      cancelled = true;
      controller.abort();
      if (preload) { preload.onload = null; preload.onerror = null; }
    };
  }, [provider]);
  const location = useLocation();
  const navigate = useNavigate();
  const visible = !!user && !user.password_expired && !!provider && !['/two-factor', '/admin-verification', '/auth/error', '/reset-password'].includes(location.pathname);
  useEffect(() => {
    if (!visible) return;
    try { sessionStorage.removeItem(storageKey); } catch { /* Optional storage. */ }
    // Remove the cosmetic marker so refreshing cannot replay the animation.
    const params = new URLSearchParams(location.search);
    if (params.has('welcome')) {
      params.delete('welcome');
      navigate({ pathname: location.pathname, search: params.toString(), hash: location.hash }, { replace: true });
    }
  }, [visible, location.pathname, location.search, location.hash, navigate]);
  useEffect(() => {
    if (!visible) return;
    const deadline = Date.now() + 10000;
    setRemaining(10);
    const tick = () => {
      const seconds = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      setRemaining(seconds);
      if (!seconds) setClosing(true);
    };
    const timer = window.setInterval(tick, 250);
    document.addEventListener('visibilitychange', tick);
    return () => { window.clearInterval(timer); document.removeEventListener('visibilitychange', tick); };
  }, [visible]);
  useEffect(() => {
    if (!closing) return;
    const timer = window.setTimeout(() => setProvider(null), window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 600);
    return () => window.clearTimeout(timer);
  }, [closing]);
  if (!visible || !user) return null;
  const registered = provider === 'register';
  const successTitle = registered ? 'Đăng ký thành công' : 'Đăng nhập thành công';
  return <Modal title={successTitle} className={`oauth-welcome ${closing ? 'is-leaving' : ''}`} close={() => setClosing(true)}>
    <div className="oauth-welcome-layout">
    <aside className="oauth-welcome-brand">
      <img className="oauth-welcome-game" src={art.src} alt="" aria-hidden="true" referrerPolicy="no-referrer"
        onError={() => { if (art.src !== fallbackArt.src) setArt(fallbackArt); }} />
      <span className="oauth-welcome-wordmark"><b>//</b> KEYNEST</span>
      <div><span className="oauth-welcome-kicker">{registered ? 'CHÀO MỪNG THÀNH VIÊN MỚI' : 'CHÀO MỪNG TRỞ LẠI'}</span>
      <h3>Game mới.<br />Trải nghiệm mới.</h3>
      <p>Khám phá game yêu thích, theo dõi đơn hàng và quản lý ví trong tài khoản của bạn.</p></div>
      <small>{art.name} · PC / STEAM</small>
    </aside>
    <div className="oauth-welcome-body">
    <div className="oauth-welcome-connection" aria-hidden="true">
      <span className={`oauth-welcome-provider ${provider}`}>{provider === 'google' ? <GoogleIcon /> : provider === 'discord' ? <DiscordIcon /> : registered ? <UserPlus /> : <Mail />}</span>
      <ArrowLeftRight className="oauth-welcome-arrows" size={28} />
      <Avatar className="oauth-welcome-avatar" name={user.name} url={user.avatar_url} />
    </div>
    <div className="oauth-welcome-copy" role="status" tabIndex={-1} data-initial-focus>
      <span className="oauth-welcome-confirmed"><CheckCircle2 size={17} /> {successTitle}</span>
      <h2>Xin chào, <strong>{user.name}</strong></h2>
      <p>{registered ? 'Tài khoản của bạn đã sẵn sàng. Cùng khám phá KEYNEST nhé.' : 'Chào mừng bạn đến với KEYNEST.'}</p>
    </div>
    <div className="oauth-welcome-account">
      <span>{registered ? 'Email đăng ký của bạn' : `Đã đăng nhập bằng ${provider === 'google' ? 'Google' : provider === 'discord' ? 'Discord' : 'email'}`}</span>
      <strong>{user.email}</strong>
    </div>
    <button className="button oauth-welcome-continue" disabled={closing} onClick={() => setClosing(true)}>Tiếp tục vào cửa hàng <span className="oauth-welcome-countdown">{remaining}s</span></button>
    <div className="oauth-welcome-progress" aria-hidden="true"><span style={{ transform: `scaleX(${remaining / 10})` }} /></div>
    <small className="oauth-welcome-hint">Bạn có thể tiếp tục ngay hoặc chờ tự động đóng.</small>
    </div>
    </div>
  </Modal>;
}
