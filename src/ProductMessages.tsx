import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useSearchParams } from 'react-router-dom';
import { MessageCircle, ChevronRight, RefreshCw, Inbox, ArrowUpRight } from 'lucide-react';
import { api, date } from './api';
import { useStore } from './App';
import { Avatar } from './Avatar';
import { OrderChat } from './OrderChat';
import { ChatTradeWarning } from './ChatTradeWarning';
import { useDataRefresh } from './useDataRefresh';
import { useChatAlerts, useOrderChatUnread } from './Notifications';
import './product-messages.css';

type Chat = { id: string; name: string; product_slug: string; peer_name: string; avatar_url?: string; preview?: string; updated_at: string };
type List = { items: Chat[]; page: number; pages: number; total: number; kind?:'thread'|'product' };
function MessageRow({ chat, selected, open,kind='thread' }: { chat: Chat; selected: boolean; open: () => void;kind?:'thread'|'product' }) {
  const unread = useOrderChatUnread(chat.id, kind);
  const stamp = new Date(chat.updated_at);
  const today = stamp.toDateString() === new Date().toDateString();
  const time = new Intl.DateTimeFormat('vi-VN', today ? { hour: '2-digit', minute: '2-digit' } : { day: '2-digit', month: '2-digit' }).format(stamp);
  return <button type="button" className={`product-message-row${selected ? ' is-selected' : ''}${unread ? ' is-unread' : ''}`} aria-label={`Mở chat với ${chat.peer_name} về ${chat.name}`} aria-current={selected ? 'true' : undefined} onClick={open}>
    <Avatar name={chat.peer_name} url={chat.avatar_url} className="product-message-avatar" />
    <span className="product-message-copy"><span className="product-message-peer"><strong>{chat.peer_name}</strong><time dateTime={chat.updated_at} title={date(chat.updated_at)}>{time}</time></span><span className="product-message-product">{chat.name}</span><span className="product-message-preview">{chat.preview === '' ? 'Ảnh hoặc tệp đính kèm' : chat.preview || 'Bắt đầu cuộc trò chuyện'}</span></span>
    {unread > 0 && <span className="product-message-badge" aria-label={`${unread} tin nhắn chưa đọc`}>{unread > 99 ? '99+' : unread}</span>}
    <ChevronRight className="product-message-arrow" size={16} aria-hidden="true" />
  </button>;
}
export function ProductChatStart({ productId, sellerId }: { productId: string; sellerId: string }) {
  const { user, login, ready } = useStore();
  const [busy, setBusy] = useState(false), [chat, setChat] = useState(''), [error, setError] = useState('');
  const [kind,setKind]=useState<'thread'|'product'>('thread');
  const request = useRef<AbortController | null>(null);
  useLayoutEffect(() => { setChat(''); setError(''); setBusy(false); return () => request.current?.abort(); }, [productId, user?.id]);
  if (sellerId === user?.id) return <Link className="button button-outline button-small" to="/messages">Hộp tin nhắn <MessageCircle size={16} /></Link>;
  return <div className="product-chat-start">
    <button type="button" className="button button-outline" disabled={busy || !ready} onClick={async () => {
      if (!user) { login(); return; }
      const controller = new AbortController(); request.current = controller;
      setBusy(true); setError('');
      try { const result = await api<{ id: string;kind?:'thread'|'product' }>('/thread-chat', { method: 'POST', body: JSON.stringify({ product_id: productId }), signal: controller.signal }); if (!controller.signal.aborted) {setKind(result.kind||'thread');setChat(result.id);} }
      catch (error) { if (!controller.signal.aborted) setError((error as Error).message); }
      finally { if (!controller.signal.aborted) setBusy(false); }
    }}><MessageCircle size={17} />{busy ? 'Đang mở chat…' : 'Chat trước khi mua'}</button>
    {error && <p className="form-error" role="alert">{error}</p>}
    {chat && createPortal(<OrderChat itemId={chat} kind={kind} close={() => setChat('')} />, document.body)}
  </div>;
}
export function ProductMessages({ embedded = false }: { embedded?: boolean }) {
  const { user } = useStore();
  const [params, setParams] = useSearchParams();
  const requested = params.get('thread') || params.get('chat');
  const [resolvedLegacy, setResolvedLegacy] = useState<string | null>(null);
  const [legacyKind,setLegacyKind]=useState<'thread'|'product'>('thread');
  useEffect(() => {
    setResolvedLegacy(null);
    if (params.has('thread') || !params.get('chat')) return;
    const controller = new AbortController();
    void api<{id:string;kind?:'thread'|'product'}>('/thread-chat', {method:'POST',body:JSON.stringify({legacy_chat_id:params.get('chat')}),signal:controller.signal})
      .then(result => {if(!controller.signal.aborted){setLegacyKind(result.kind||'thread');setResolvedLegacy(result.id);}}).catch(() => {});
    return () => controller.abort();
  }, [requested]);
  const [page, setPage] = useState(1), [data, setData] = useState<List | null>(null), [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [wide, setWide] = useState(() => window.matchMedia('(min-width:1000px)').matches);
  const alerts = useChatAlerts();
  const alertVersion = alerts?.filter(alert => alert.kind === 'thread').map(alert => alert.id).join(',');
  const request = useRef<AbortController | null>(null);
  const load = async () => {
    request.current?.abort();
    const controller = new AbortController(); request.current = controller;
    setLoading(true);
    try { const result = await api<List>(`/thread-chat?page=${page}`, { signal: controller.signal }); if (!controller.signal.aborted) { setData(result); setError(''); } }
    catch (error) { if (!controller.signal.aborted) setError((error as Error).message); }
    finally { if (!controller.signal.aborted) setLoading(false); }
  };
  useLayoutEffect(() => { setData(null); setError(''); void load(); return () => request.current?.abort(); }, [page, user?.id]);
  useEffect(() => { if (alertVersion !== undefined) void load(); }, [alertVersion]);
  useEffect(() => {
    const media = window.matchMedia('(min-width:1000px)');
    const resize = () => setWide(media.matches);
    media.addEventListener('change', resize);
    return () => media.removeEventListener('change', resize);
  }, []);
  useDataRefresh(load, ['/thread-chat', '/notifications/', '/orders'], { intervalMs: 10000, enabled: !!user });
  const opened = params.has('thread') && requested && /^[0-9a-f-]{36}$/i.test(requested) ? requested : resolvedLegacy;
  return <section className={embedded ? 'product-messages' : 'container page product-messages'}>
    <header className="product-messages-heading"><div><span className="eyebrow orange">KẾT NỐI TRÊN KEYNEST</span><h1>Tin nhắn<span>.</span></h1><p>Tư vấn, đơn hàng và bảo hành trong cùng một cuộc trò chuyện.</p></div><Link className="product-messages-browse" to="/catalog">Khám phá sản phẩm<ArrowUpRight size={16} /></Link></header>
    {!(wide && opened) && <ChatTradeWarning />}
    {error && <p className="form-error" role="alert">{error}</p>}
    <div className="product-messages-workspace">
      <div className="product-messages-sidebar"><div className="product-messages-list-heading"><h2><Inbox size={18} />Cuộc trò chuyện{data && <span>{data.total}</span>}</h2><button type="button" className="icon-button" aria-label="Làm mới tin nhắn" disabled={loading} onClick={() => void load()}><RefreshCw size={16} className={loading ? 'order-chat-spinner' : ''} /></button></div>
        {!data && loading && <p role="status" className="product-messages-loading">Đang tải tin nhắn…</p>}
        {data && !data.items.length && <div className="product-messages-empty"><MessageCircle size={28} /><h2>Chưa có cuộc trò chuyện</h2><p>Chọn “Chat trước khi mua” ở trang sản phẩm để bắt đầu.</p><Link to="/catalog">Tìm sản phẩm<ChevronRight size={15} /></Link></div>}
        <div className="product-messages-list">{data?.items.map(chat => <MessageRow key={chat.id} chat={chat} kind={data.kind} selected={opened === chat.id} open={() => { const next = new URLSearchParams(params); next.delete('chat'); next.set('thread', chat.id); setParams(next, { replace: true }); }} />)}</div>
        {data && data.pages > 1 && <nav className="product-message-pages" aria-label="Phân trang cuộc trò chuyện"><button disabled={page <= 1} onClick={() => setPage(page - 1)}>Trước</button><span>{page}/{data.pages}</span><button disabled={page >= data.pages} onClick={() => setPage(page + 1)}>Sau</button></nav>}
      </div>
      <div className="product-messages-detail">{opened ? <OrderChat key={opened} itemId={opened} kind={params.has('thread')?data?.kind||'thread':legacyKind} inline={wide} close={() => { const next = new URLSearchParams(params); next.delete('chat'); next.delete('thread'); setParams(next, { replace: true }); }} /> : <div className="product-messages-welcome"><span><MessageCircle size={35} strokeWidth={1.4} /></span><small>HỘP THƯ CỦA BẠN</small><h2>Cuộc trò chuyện bắt đầu từ đây.</h2><p>Chọn một cuộc trò chuyện để xem tin nhắn<br />và trao đổi trực tiếp về sản phẩm.</p><span className="product-messages-welcome-note">Mọi trao đổi được lưu ngay trên KEYNEST</span></div>}</div>
    </div>
  </section>;
}
