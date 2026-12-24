import { useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useSearchParams } from 'react-router-dom';
import { MessageCircle, ChevronRight, RefreshCw } from 'lucide-react';
import { api, date } from './api';
import { useStore } from './App';
import { Avatar } from './Avatar';
import { OrderChat, OrderChatButton } from './OrderChat';
import { ChatTradeWarning } from './ChatTradeWarning';
import { useDataRefresh } from './useDataRefresh';
import './product-messages.css';

type Chat = { id: string; name: string; product_slug: string; peer_name: string; avatar_url?: string; preview?: string; updated_at: string };
type List = { items: Chat[]; page: number; pages: number; total: number };
export function ProductChatStart({ productId, sellerId }: { productId: string; sellerId: string }) {
  const { user, login, ready } = useStore();
  const [busy, setBusy] = useState(false), [chat, setChat] = useState(''), [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  useLayoutEffect(() => { setChat(''); setError(''); setBusy(false); return () => request.current?.abort(); }, [productId, user?.id]);
  if (sellerId === user?.id) return <Link className="button button-outline button-small" to="/messages">Hộp tin nhắn <MessageCircle size={16} /></Link>;
  return <div className="product-chat-start">
    <button type="button" className="button button-outline" disabled={busy || !ready} onClick={async () => {
      if (!user) { login(); return; }
      const controller = new AbortController(); request.current = controller;
      setBusy(true); setError('');
      try { const result = await api<{ id: string }>('/product-chat', { method: 'POST', body: JSON.stringify({ product_id: productId }), signal: controller.signal }); if (!controller.signal.aborted) setChat(result.id); }
      catch (error) { if (!controller.signal.aborted) setError((error as Error).message); }
      finally { if (!controller.signal.aborted) setBusy(false); }
    }}><MessageCircle size={17} />{busy ? 'Đang mở chat…' : 'Chat trước khi mua'}</button>
    {error && <p className="form-error" role="alert">{error}</p>}
    {chat && createPortal(<OrderChat itemId={chat} kind="product" close={() => setChat('')} />, document.body)}
  </div>;
}
export function ProductMessages({ embedded = false }: { embedded?: boolean }) {
  const { user } = useStore();
  const [params, setParams] = useSearchParams();
  const requested = params.get('chat');
  const [page, setPage] = useState(1), [data, setData] = useState<List | null>(null), [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const request = useRef<AbortController | null>(null);
  const load = async () => {
    request.current?.abort();
    const controller = new AbortController(); request.current = controller;
    setLoading(true);
    try { const result = await api<List>(`/product-chat?page=${page}`, { signal: controller.signal }); if (!controller.signal.aborted) { setData(result); setError(''); } }
    catch (error) { if (!controller.signal.aborted) setError((error as Error).message); }
    finally { if (!controller.signal.aborted) setLoading(false); }
  };
  useLayoutEffect(() => { setData(null); setError(''); void load(); return () => request.current?.abort(); }, [page, user?.id]);
  useDataRefresh(load, ['/product-chat', '/notifications/'], { intervalMs: 10000, enabled: !!user });
  const opened = requested && /^[0-9a-f-]{36}$/i.test(requested) ? requested : null;
  return <section className={embedded ? 'product-messages' : 'container page product-messages'}>
    <header className="product-messages-heading"><div><span className="eyebrow orange">KEYNEST / TIN NHẮN</span><h1>Trao đổi trước khi mua</h1><p>Tư vấn sản phẩm với người bán ngay trên KEYNEST.</p></div>
      <button type="button" className="icon-button" aria-label="Làm mới tin nhắn" disabled={loading} onClick={() => void load()}><RefreshCw size={18} /></button></header>
    <ChatTradeWarning />
    {error && <p className="form-error" role="alert">{error}</p>}
    {!data && loading && <p role="status">Đang tải tin nhắn…</p>}
    {data && !data.items.length && <div className="panel product-messages-empty"><MessageCircle size={32} /><h2>Chưa có cuộc trò chuyện</h2><p>Mở trang sản phẩm và chọn “Chat trước khi mua” để bắt đầu.</p><Link className="button button-outline" to="/catalog">Khám phá sản phẩm <ChevronRight size={16} /></Link></div>}
    <div className="product-messages-list">{data?.items.map(chat => <article className="panel product-message-row" key={chat.id}>
      <Avatar name={chat.peer_name} url={chat.avatar_url} className="product-message-avatar" />
      <div className="product-message-copy"><strong>{chat.peer_name}</strong><Link to={`/products/${encodeURIComponent(chat.product_slug)}`}>{chat.name}</Link><p>{chat.preview || 'Chưa có tin nhắn'}</p><time dateTime={chat.updated_at}>{date(chat.updated_at)}</time></div>
      <OrderChatButton itemId={chat.id} kind="product" label="Chat" />
    </article>)}</div>
    {data && data.pages > 1 && <nav className="product-message-pages" aria-label="Phân trang cuộc trò chuyện"><button className="button button-outline" disabled={page <= 1} onClick={() => setPage(page - 1)}>Trước</button><span>{page}/{data.pages}</span><button className="button button-outline" disabled={page >= data.pages} onClick={() => setPage(page + 1)}>Sau</button></nav>}
    {opened && createPortal(<OrderChat itemId={opened} kind="product" close={() => { const next = new URLSearchParams(params); next.delete('chat'); setParams(next, { replace: true }); }} />, document.body)}
  </section>;
}
