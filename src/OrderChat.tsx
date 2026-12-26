import { Fragment, useEffect, useId, useRef, useState } from "react";
import type { ComponentProps, CSSProperties } from 'react';
import { createPortal } from "react-dom";
import { api, ApiError, date, money, post, statuses } from "./api";
import { Modal, useStore } from "./App";
import { ArrowDown, ArrowLeft, Check, ChevronDown, Clock3, Copy, FileText, Headphones, ImagePlus, Info, LoaderCircle, MessageCircle, Package, Paperclip, RotateCcw, Search, Send, ShieldCheck, Smile, Sparkles, Wallet, X } from 'lucide-react';
import './order-chat.css';
import { useChatLive } from "./useChatLive";
import { ChatPresenceStatus } from './ChatPresence';
import { ChatAttachment } from './ChatAttachment';
import { Avatar } from './Avatar';
import { ChatTradeWarning } from './ChatTradeWarning';
import './product-messages.css';
import { useOrderChatUnread } from './Notifications';
import { useOrderChatRead } from './useOrderChatRead';
import { sameSupportText } from './support-content';
import { CHAT_FILE_ACCEPT, CHAT_FILE_COUNT, CHAT_FILE_LIMIT, CHAT_FILE_TYPES, chatFileExtension, chatFileSize } from '../shared/chat-attachments.js';
import type { ChatAttachment as Attachment } from '../shared/chat-attachments.js';
import { ThreadOrderList, ThreadEventCard, ThreadRefundForm } from './ThreadOrders';
import type { ThreadItem, ThreadEvent } from './ThreadOrders';

type DraftFile = { id: string; file: File; preview: string; uploaded?: Attachment };
type ChatPerson = { name: string; avatar_url?: string | null };

export type SellerDispute = {
  order_id: string;
  item_id: string;
  reason?: string;
  status: string;
  resolution?: string;
  can_agree?: boolean;
  amount?: number;
  created_at?: string;
  response_due_at?: string;
  needs_admin?: boolean;
  can_resolve?: boolean;
};
type Conversation = {
  items?: ThreadItem[];
  product_slug?: string;
  viewer_role?: string;
  can_message?: boolean;
  name: string;
  seller_name: string;
  order_number: string;
  order_status: string;
  order_total: number;
  refund_amount: number;
  quantity: number;
  variant_name: string;
  can_request: boolean;
  can_seller_refund?: boolean;
  participants?: { customer: ChatPerson; seller: ChatPerson };
  dispute: SellerDispute | null;
  messages: { id: string; body: string; role: string; created_at: string; attachments?: Attachment[]; kind?: string; payload?: ThreadEvent; sender_role?: string }[];
};
const state: Record<string, string> = {
  open: "Đang chờ phản hồi",
  agreed: "Đang xử lý hoàn tiền",
  rejected: "Admin đã từ chối yêu cầu",
  refunded: "Đã hoàn tiền",
};
const chatDay = new Intl.DateTimeFormat('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', day: '2-digit', month: '2-digit', year: 'numeric' });
const chatTime = new Intl.DateTimeFormat('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit' });
const emojis = ['😊', '👍', '🙏', '❤️', '🎉', '👋', '✅', '🤝'];
function dayLabel(value: string) {
  const day = chatDay.format(new Date(value));
  if (day === chatDay.format(new Date())) return 'Hôm nay';
  if (day === chatDay.format(new Date(Date.now() - 86400000))) return 'Hôm qua';
  return day;
}

export function OrderChatButton({
  itemId,
  label = "Chat với người bán",
  kind = 'order',
}: {
  itemId: string;
  label?: string;
  kind?: 'order' | 'product' | 'thread';
}) {
  const [open, setOpen] = useState(false);
  const [thread, setThread] = useState(''), [opening, setOpening] = useState(false), [openError, setOpenError] = useState('');
  const [resolvedKind,setResolvedKind]=useState<'order'|'product'|'thread'>('thread');
  const unread = useOrderChatUnread(itemId, kind), unreadId = useId();
  return (
    <>
      <button
        type="button"
        className={`button order-chat-trigger${unread ? ' is-unread' : ''}`}
        aria-label={label}
        aria-describedby={unread ? unreadId : undefined}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={opening}
        onClick={async () => {
          setOpening(true);setOpenError('');
          try { const result = kind==='thread'?{id:itemId,kind:'thread' as const}:await post<{id:string;kind?:'order'|'product'|'thread'}>('/thread-chat', kind === 'order' ? {item_id:itemId} : {legacy_chat_id:itemId});setResolvedKind(result.kind||'thread');setThread(result.id);setOpen(true); }
          catch(error) { setOpenError((error as Error).message); } finally { setOpening(false); }
        }}
      >
        <MessageCircle size={17} strokeWidth={1.7} aria-hidden="true" />
        <span>{label}</span>
        {unread > 0 && <><span className="order-chat-trigger-badge" aria-hidden="true">{unread > 99 ? '99+' : unread}</span><span id={unreadId} className="order-chat-unread-description">{unread} tin nhắn chưa đọc</span></>}
      </button>
      {open &&
        createPortal(
          <OrderChat itemId={thread} kind={resolvedKind} close={() => setOpen(false)} />,
          document.body,
        )}
      {openError && <p className="form-error" role="alert">{openError}</p>}
    </>
  );
}
function ChatFrame({ inline, ...props }: ComponentProps<typeof Modal> & { inline: boolean }) {
  const titleId = useId();
  if (!inline) return createPortal(<Modal {...props} />, document.body);
  return <section className={`modal order-chat-inline ${props.className}`} role="region" aria-labelledby={titleId}>
    <header className="modal-title"><h2 id={titleId}>{props.title}</h2>{props.actions}<button type="button" className="icon-button" aria-label="Đóng cuộc trò chuyện" onClick={props.close}><X size={20} /></button></header>
    {props.children}
  </section>;
}
export function OrderChat({
  itemId,
  close,
  admin = false,
  kind = 'order',
  inline = false,
}: {
  itemId: string;
  close: () => void;
  admin?: boolean;
  kind?: 'order' | 'product' | 'thread';
  inline?: boolean;
}) {
  const { user } = useStore();
  const [data, setData] = useState<Conversation | null>(null),
    [error, setError] = useState(""),
    [body, setBody] = useState(""),
    [reason, setReason] = useState(""),
    [busy, setBusy] = useState(false),
    [requesting, setRequesting] = useState(false),
    [decision, setDecision] = useState("");
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [refundSelection, setRefundSelection] = useState<string[]>([]);
  const unified = kind === 'thread' && Array.isArray(data?.items);
  const [touchInput] = useState(() => window.matchMedia('(pointer: coarse)').matches);
  const [viewport, setViewport] = useState<{ height: number; top: number; keyboard: boolean } | null>(null);
  useEffect(() => {
    const visual = window.visualViewport;
    let frame = 0;
    const measure = () => {
      frame = 0;
      if (!window.matchMedia('(max-width: 600px), (max-width: 899px) and (max-height: 500px)').matches) { setViewport(null); return; }
      const height = Math.max(160, Math.round(visual?.height || window.innerHeight));
      const top = Math.max(0, Math.round(visual?.offsetTop || 0));
      const keyboard = height < window.innerHeight - 120;
      setViewport(previous => previous?.height === height && previous.top === top && previous.keyboard === keyboard ? previous : { height, top, keyboard });
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(measure); };
    measure();
    window.addEventListener('resize', schedule);
    visual?.addEventListener('resize', schedule);
    visual?.addEventListener('scroll', schedule);
    return () => { cancelAnimationFrame(frame); window.removeEventListener('resize', schedule); visual?.removeEventListener('resize', schedule); visual?.removeEventListener('scroll', schedule); };
  }, []);
  const [files, setFiles] = useState<DraftFile[]>([]), [uploadProgress, setUploadProgress] = useState('');
  const [dragging, setDragging] = useState(false);
  const imageInput = useRef<HTMLInputElement>(null), fileInput = useRef<HTMLInputElement>(null);
  const filesRef = useRef(files);
  const uploadController = useRef<AbortController | null>(null);
  filesRef.current = files;
  useEffect(() => () => { uploadController.current?.abort(); for (const file of filesRef.current) if (file.preview) URL.revokeObjectURL(file.preview); }, []);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [suggestionsOpen, setSuggestionsOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false), [query, setQuery] = useState('');
  const [emojiOpen, setEmojiOpen] = useState(false), [copied, setCopied] = useState(false);
  const [awayFromLatest, setAwayFromLatest] = useState(false), [unreadCount, setUnreadCount] = useState(0);
  const detailsId = useId(), searchId = useId(), emojiId = useId(), composerHintId = useId(), suggestionsId = useId(), refundReasonId = useId(), refundHintId = useId();
  const readOnly = data?.can_message === undefined ? admin || user?.role === 'admin' : !data.can_message;
  const viewerRole = data?.viewer_role || (user?.role === 'seller' ? 'seller' : 'customer');
  const sellerPerson: ChatPerson = data?.participants?.seller || { name: data?.seller_name || 'Người bán' };
  const buyerPerson: ChatPerson = data?.participants?.customer || { name: viewerRole === 'customer' ? user?.name || 'Người mua' : 'Người mua', avatar_url: viewerRole === 'customer' ? user?.avatar_url : null };
  const peer = viewerRole === 'seller' ? buyerPerson : sellerPerson;
  const openRefund = (ids?: string[]) => { if(ids)setRefundSelection(ids);setRequesting(true);setDetailsOpen(false); };
  const submitThreadRefund = async (ids: string[], reason: string, request: string) => {
    if (busy) return false;
    setBusy(true);setError('');
    const controller = new AbortController();uploadController.current=controller;
    try { const next = await api<Conversation>(`/thread-chat/${itemId}/refunds`, {method:'POST',body:JSON.stringify({action:viewerRole === 'seller'?'refund':'request',item_ids:ids,reason,request_id:request}),signal:controller.signal});if(controller.signal.aborted)return false;setData(next);setRequesting(false);return true; }
    catch(error) { if(!controller.signal.aborted)setError((error as Error).message);return false; } finally {if(uploadController.current===controller)uploadController.current=null;setBusy(false);}
  };
  useEffect(()=>{
    const now=Date.now(),next=data?.items?.map(item=>Date.parse(item.warranty_expires_at||'')).filter(at=>Number.isFinite(at)&&at>now).sort((a,b)=>a-b)[0];
    if(!next)return;
    const timer=setTimeout(()=>setData(current=>current?{...current,items:current.items?.map(item=>item.warranty_status==='active'&&Date.parse(item.warranty_expires_at||'')<=Date.now()?{...item,warranty_status:'expired',can_request:false,can_refund:false}:item)}:current),Math.min(2147483647,next-now+20));
    return()=>clearTimeout(timer);
  },[data?.items]);
  const logRef = useRef<HTMLDivElement>(null);
  useOrderChatRead(logRef, itemId, user?.id, !!data && !readOnly && !requesting && !query.trim(), data?.messages.map(message => message.id).join(',') || '', kind);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const followLatest = useRef(true);
  const previousMessage = useRef<string | undefined>(undefined);
  const lastMessage = data?.messages.at(-1)?.id;
  const hasConversation = data !== null;
  useEffect(() => {
    if (viewport?.keyboard) { setDetailsOpen(false); setSuggestionsOpen(false); }
  }, [viewport?.keyboard]);
  useEffect(() => {
    const log = logRef.current;
    if (!log) return;
    const observer = new ResizeObserver(() => { if (followLatest.current) log.scrollTop = log.scrollHeight; });
    observer.observe(log);
    return () => observer.disconnect();
  }, [hasConversation, requesting]);
  const scrollToLatest = () => {
    followLatest.current = true;
    if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
    setAwayFromLatest(false);
    setUnreadCount(0);
  };
  useEffect(() => {
    if (followLatest.current) scrollToLatest();
    else if (lastMessage && previousMessage.current && lastMessage !== previousMessage.current) {
      const previousIndex = data?.messages.findIndex(message => message.id === previousMessage.current) ?? -1;
      setUnreadCount(count => count + (previousIndex >= 0 ? (data?.messages.length ?? 0) - previousIndex - 1 : 1));
    }
    previousMessage.current = lastMessage;
  }, [lastMessage, requesting, files.length]);
  useEffect(() => {
    const textarea = composerRef.current;
    if (textarea) {
      textarea.style.height = 'auto';
      textarea.style.height = `${Math.min(textarea.scrollHeight, 112)}px`;
    }
  }, [body, requesting, detailsOpen, hasConversation]);
  useEffect(() => {
    uploadController.current?.abort(new Error('Cuộc trò chuyện đã thay đổi.'));
    setData(null);
    setBody('');
    for (const file of filesRef.current) if (file.preview) URL.revokeObjectURL(file.preview);
    setFiles([]);
    setQuery('');
    setCopied(false);
    setRequestId(crypto.randomUUID());
    followLatest.current = true;
    previousMessage.current = undefined;
    setAwayFromLatest(false);
    setUnreadCount(0);
  }, [itemId, user?.id]);
  const live = useChatLive<Conversation>(`${kind}:${itemId}`, user?.id, next => {
    setData(next);
    setError('');
  }, setError);
  const send = async (action: string) => {
    if (busy || (action === 'message' && (readOnly || !live.connected || (!body.trim() && !files.length)))) return;
    setBusy(true);
    setError("");
    const controller = new AbortController();
    uploadController.current = controller;
    const uploadTimeout = action === 'message' && files.length ? window.setTimeout(() => controller.abort(new Error('Tải tệp quá lâu. Vui lòng thử lại.')), 120000) : undefined;
    try {
      const attachmentIds: string[] = [];
      if (action === 'message') for (const [index, file] of files.entries()) {
        setUploadProgress(`Đang tải tệp ${index + 1}/${files.length}…`);
        const form = new FormData();
        form.append('file', file.file);
        let uploaded: Attachment;
        try {
          uploaded = file.uploaded || await api<Attachment>(`/${kind}-chat/${itemId}/attachments/${file.id}`, {
            method: 'POST', body: form, signal: controller.signal,
          });
        } catch (error) {
          if (error instanceof ApiError && error.code === 'CHAT_QR_BLOCKED') {
            if (file.preview) URL.revokeObjectURL(file.preview);
            setFiles(current => current.filter(row => row.id !== file.id));
            setRequestId(crypto.randomUUID());
          }
          throw error;
        }
        attachmentIds.push(uploaded.id);
        setFiles(current => current.map(row => row.id === file.id ? { ...row, uploaded } : row));
      }
      setUploadProgress('');
      if (controller.signal.aborted) throw controller.signal.reason;
      const command = {
          action,
          body: action === "message" ? body : reason,
          ...(action === "message" ? { request_id: requestId } : {}),
          ...(attachmentIds.length ? { attachment_ids: attachmentIds } : {}),
        };
      if (['agree', 'refund', 'seller_refund'].includes(action)) setData(await post<Conversation>(`/order-chat/${itemId}`, command));
      else await live.send(command);
      if (action === "message") {
        followLatest.current = true;
        setBody("");
        for (const file of files) if (file.preview) URL.revokeObjectURL(file.preview);
        setFiles([]);
        setRequestId(crypto.randomUUID());
        setEmojiOpen(false);
        setSuggestionsOpen(false);
        setQuery('');
        requestAnimationFrame(() => { scrollToLatest(); composerRef.current?.focus(); });
      } else {
        setRequesting(false);
        setDecision("");
        setReason("");
      }
    } catch (e) {
      setError(controller.signal.aborted ? (controller.signal.reason as Error)?.message || 'Đã hủy tải tệp. Bản nháp vẫn được giữ.' : (e as Error).message);
    } finally {
      window.clearTimeout(uploadTimeout);
      uploadController.current = null;
      setBusy(false);
      setUploadProgress('');
    }
  };
  const pending =
    data?.dispute && ["open", "agreed"].includes(data.dispute.status);
  const refundReason = data?.dispute?.reason?.trim();
  const refundResolution = data?.dispute?.resolution?.trim();
  const visibleMessages = data?.messages.filter(message => [message.body, ...(message.attachments || []).map(file => file.name)].some(text => text.toLocaleLowerCase('vi').includes(query.trim().toLocaleLowerCase('vi')))) ?? [];
  const addFiles = (selected: FileList | File[]) => {
    if (busy || readOnly) return;
    const incoming = Array.from(selected);
    if (files.length + incoming.length > CHAT_FILE_COUNT) { setError('Mỗi tin nhắn đính kèm tối đa 4 tệp.'); return; }
    if (incoming.some(file => !file.size || file.size > CHAT_FILE_LIMIT)) { setError('Mỗi tệp phải có nội dung và không vượt quá 8 MB.'); return; }
    if (incoming.some(file => !CHAT_FILE_TYPES[chatFileExtension(file.name)])) { setError('Chọn ảnh JPG, PNG, WebP hoặc tệp PDF, TXT, CSV, ZIP, DOCX, XLSX.'); return; }
    setError(''); setEmojiOpen(false);
    setFiles([...files, ...incoming.map(file => ({ id: crypto.randomUUID(), file,
      preview: ['image/jpeg', 'image/png', 'image/webp'].includes(file.type) ? URL.createObjectURL(file) : '' }))]);
    setRequestId(crypto.randomUUID());
  };
  const removeFile = (id: string) => {
    const file = files.find(row => row.id === id);
    if (file?.preview) URL.revokeObjectURL(file.preview);
    setFiles(files.filter(row => row.id !== id));
    setRequestId(crypto.randomUUID());
  };
  const suggestions = kind === 'product' ? (viewerRole === 'seller' ? [
    { label: 'Chào khách', body: 'Chào bạn! Bạn cần tư vấn thông tin nào về sản phẩm?' },
    { label: 'Cách mua hàng', body: 'Bạn chọn gói trên trang sản phẩm và thanh toán qua KEYNEST để được ghi nhận đơn hàng nhé.' },
  ] : [
    { label: 'Tư vấn sản phẩm', body: 'Chào shop, mình muốn được tư vấn thêm về sản phẩm này.' },
    { label: 'Cách sử dụng', body: 'Shop cho mình hỏi cách sử dụng và điều kiện bảo hành của sản phẩm nhé.' },
  ]) : viewerRole === 'seller' ? [
    { label: 'Xác nhận đơn', body: 'Chào bạn! Mình đã nhận được đơn hàng và sẽ kiểm tra cho bạn nhé.' },
    { label: 'Hướng dẫn sử dụng', body: 'Bạn cần hỗ trợ ở bước nào khi sử dụng sản phẩm?' },
    { label: 'Cần thêm thông tin', body: 'Bạn mô tả thêm vấn đề đang gặp để mình kiểm tra nhé.' },
  ] : [
    { label: 'Tình trạng đơn', body: 'Chào shop, cho mình hỏi tình trạng đơn hàng hiện tại nhé.' },
    { label: 'Hướng dẫn sử dụng', body: 'Shop hướng dẫn mình cách sử dụng sản phẩm này nhé.' },
    { label: 'Cần hỗ trợ', body: 'Mình đang gặp vấn đề với sản phẩm, shop hỗ trợ mình nhé.' },
  ];
  const insertDraft = (text: string, append = false) => {
    const textarea = composerRef.current;
    const start = append ? body.length : textarea?.selectionStart ?? body.length;
    const end = append ? body.length : textarea?.selectionEnd ?? body.length;
    const insert = append && body && !body.endsWith('\n') ? `\n${text}` : text;
    if (body.length - (end - start) + insert.length > 3000) return;
    setBody(body.slice(0, start) + insert + body.slice(end));
    setRequestId(crypto.randomUUID());
    setEmojiOpen(false);
    setSuggestionsOpen(false);
    requestAnimationFrame(() => { textarea?.focus(); textarea?.setSelectionRange(start + insert.length, start + insert.length); });
  };
  const copyOrderNumber = async () => {
    if (!data) return;
    try { await navigator.clipboard.writeText(data.order_number); setCopied(true); }
    catch { setError('Không thể sao chép. Bạn có thể chọn mã đơn trong phần thông tin.'); }
  };
  return (
    <ChatFrame inline={inline}
      className={`order-chat-modal${requesting ? ' order-chat-refund' : ''}${viewport && viewport.height < 560 ? ' order-chat-compact' : ''}${viewport?.keyboard ? ' order-chat-keyboard-open' : ''}`}
      style={viewport ? { '--order-chat-height': `${viewport.height}px`, '--order-chat-top': `${viewport.top}px` } as CSSProperties : undefined}
      title={<span className="order-chat-heading">
        {requesting ? <span className="order-chat-heading-icon" aria-hidden="true"><RotateCcw size={23} /></span> : <span className="order-chat-peer-avatar"><Avatar name={peer.name} url={peer.avatar_url} className="order-chat-heading-icon order-chat-heading-avatar" />{live.connected && live.presence?.[viewerRole === 'seller' ? 'customer' : 'seller']?.online && <span className="order-chat-peer-online" aria-hidden="true" />}</span>}
        <span className="order-chat-heading-copy"><span>{requesting ? viewerRole === 'seller' ? 'Hoàn tiền cho người mua' : 'Yêu cầu hoàn tiền' : readOnly ? 'Theo dõi cuộc trò chuyện' : peer.name}</span>
          <ChatPresenceStatus connected={live.connected} presence={live.presence} seller={viewerRole !== 'seller'} />
        </span>
      </span>}
      actions={!requesting && <div className="order-chat-toolbar-actions">
        {!live.connected && <button type="button" className="icon-button order-chat-reconnect" aria-label="Kết nối lại chat" title="Kết nối lại chat" onClick={live.reconnect}><RotateCcw size={17} /></button>}
        <button type="button" className={`icon-button${searchOpen ? ' is-active' : ''}`} disabled={!data} aria-label="Tìm tin nhắn" title="Tìm tin nhắn" aria-expanded={searchOpen} aria-controls={searchId} onClick={() => { setSearchOpen(!searchOpen); setQuery(''); }}><Search size={18} /></button>
        {kind !== 'product' && <button type="button" className={`icon-button${detailsOpen ? ' is-active' : ''}`} disabled={!data} aria-label={unified?'Đơn hàng & bảo hành':'Thông tin đơn hàng'} title={unified?'Đơn hàng & bảo hành':'Thông tin đơn hàng'} aria-expanded={detailsOpen} aria-controls={detailsId} onClick={() => setDetailsOpen(!detailsOpen)}><Info size={18} /></button>}
        <ChatTradeWarning />
      </div>}
      close={() => !busy && close()}
    >
      <div className="order-chat-context">
        <div className="order-chat-intro"><Package size={19} /><div><span>{kind === 'product' ? 'TƯ VẤN TRƯỚC KHI MUA' : 'TRAO ĐỔI VỀ ĐƠN HÀNG'}</span><strong>{data ? unified ? 'Tư vấn, đơn hàng & bảo hành' : kind === 'product' ? data.name : `${data.order_number} · ${data.name}` : 'Đang tải cuộc trò chuyện…'}</strong></div></div>
        {unified && !!data?.items?.length && <button type="button" className="text-button" onClick={() => setDetailsOpen(!detailsOpen)}>{data.items.length} sản phẩm</button>}
        {data && kind === 'order' && <span className={`order-chat-order-status${data.order_status === 'completed' ? ' is-completed' : ''}`}>{statuses[data.order_status] || data.order_status}</span>}
      </div>
      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}
      {!data && <div className="order-chat-loading"><LoaderCircle size={28} className="order-chat-spinner" /><strong>Đang tải cuộc trò chuyện</strong><p>Thông tin {kind === 'product' ? 'sản phẩm' : 'đơn'} và lịch sử tin nhắn sẽ xuất hiện tại đây.</p></div>}
      {unified && !readOnly && <ThreadRefundForm key={`${itemId}:${user?.id}`} hidden={!requesting} items={data!.items!} seller={viewerRole==='seller'} initial={refundSelection} busy={busy} close={() => setRequesting(false)} submit={submitThreadRefund} />}
      {unified && detailsOpen && !requesting && <div id={detailsId}><ThreadOrderList items={data!.items!} seller={viewerRole==='seller'} readOnly={readOnly} select={() => openRefund()} /></div>}
      {data && !(unified && requesting) && <div className={`order-chat-workspace${detailsOpen && !unified ? ' has-details' : ''}`}>
        <div className="order-chat-main">
          {!requesting && <>
          {searchOpen && <div className="order-chat-search" id={searchId}>
            <Search size={17} aria-hidden="true" /><input autoFocus aria-label="Tìm trong cuộc trò chuyện" value={query} onChange={event => setQuery(event.target.value)} onKeyDown={event => { if (event.key === 'Escape') { event.stopPropagation(); setSearchOpen(false); setQuery(''); composerRef.current?.focus(); } }} placeholder="Tìm trong cuộc trò chuyện…" maxLength={3000} />
            <span>{query.trim() ? `${visibleMessages.length} kết quả` : `${data.messages.length} tin nhắn`}</span>
            <button type="button" className="icon-button" aria-label="Đóng tìm kiếm" onClick={() => { setSearchOpen(false); setQuery(''); }}><X size={16} /></button>
          </div>}
          <div className="order-chat-thread">
          <div
            className="order-chat-messages"
            ref={logRef}
            onScroll={() => { const el = logRef.current; if (el) { const near = el.scrollHeight - el.scrollTop - el.clientHeight < 60; followLatest.current = near; setAwayFromLatest(!near); if (near) setUnreadCount(0); } }}
            role="log"
            data-chat-topic={`${kind}:${itemId}`}
            aria-label={kind === 'product' ? 'Tin nhắn sản phẩm' : 'Tin nhắn đơn hàng'}
            aria-live="polite"
          >
            {!data.messages.length && <div className="order-chat-empty"><span className="order-chat-empty-icon"><MessageCircle size={35} /><Sparkles size={16} /></span><span className="order-chat-eyebrow">MỌI TRAO ĐỔI, MỘT NƠI</span><strong>Bắt đầu cuộc trò chuyện</strong><p>{kind === 'product' ? 'Trao đổi về thông tin, cách sử dụng và điều kiện bảo hành của sản phẩm trước khi đặt mua.' : `Hỏi về sản phẩm, theo dõi đơn hàng hoặc trao đổi trực tiếp với ${viewerRole === 'seller' ? 'người mua' : 'người bán'}.`}</p><small><ShieldCheck size={14} />KEYNEST có thể xem để hỗ trợ khách hàng.</small></div>}
            {!!data.messages.length && !visibleMessages.length && <div className="order-chat-empty"><Search size={30} /><strong>Không tìm thấy tin nhắn</strong><p>Thử từ khóa khác hoặc xóa nội dung tìm kiếm.</p><button type="button" className="button button-outline button-small" onClick={() => setQuery('')}>Xóa tìm kiếm</button></div>}
            {visibleMessages.map((m, index) => {
              const event = unified && !!m.kind && m.kind !== 'message';
              const displayRole = event ? m.sender_role || (['purchase','request'].includes(m.kind!) ? 'customer' : 'system') : m.role;
              const own = !readOnly && displayRole === viewerRole;
              const previous = visibleMessages[index - 1];
              const newDay = !previous || chatDay.format(new Date(previous.created_at)) !== chatDay.format(new Date(m.created_at));
              const grouped = !event && !newDay && (!previous.kind || previous.kind === 'message') && previous.role === m.role && Date.parse(m.created_at) - Date.parse(previous.created_at) < 300000;
              const author: ChatPerson = displayRole === 'seller' ? sellerPerson : displayRole === 'customer' ? buyerPerson : { name: displayRole === 'admin' ? 'KEYNEST hỗ trợ' : 'Hệ thống' };
              return <Fragment key={m.id}>
                {newDay && <div className="order-chat-day"><span>{dayLabel(m.created_at)}</span></div>}
                <article className={`chat-message${own ? ' chat-message-own' : ''}${grouped ? ' chat-message-grouped' : ''}${event ? ' chat-message-event' : ''}`}
                  data-message-id={m.id} data-chat-incoming={!readOnly && !own}>
                  <Avatar name={author.name} url={author.avatar_url} className="chat-message-avatar" />
                  <div className="chat-message-content">
                    {!grouped && <strong>{author.name}<span>{own ? 'Bạn' : displayRole === 'seller' ? 'Người bán' : displayRole === 'customer' ? 'Người mua' : displayRole === 'admin' ? 'Quản trị viên' : 'Tự động'}</span></strong>}
                    {event ? <ThreadEventCard kind={m.kind!} event={m.payload||{}} body={m.body} items={data.items!} seller={viewerRole==='seller'} readOnly={readOnly} select={openRefund} /> : m.body && <p className="seller-preserve">{m.body}</p>}
                    {!m.body && !m.attachments?.length && <p className="chat-recalled-file">Ảnh hoặc tệp đã được thu hồi.</p>}
                    {!!m.attachments?.length && <div className="chat-message-attachments">{m.attachments.map(file => <ChatAttachment key={file.id} itemId={itemId} kind={kind} file={file} onImageLoad={() => { if (followLatest.current) scrollToLatest(); }} />)}</div>}
                    <small><time dateTime={m.created_at} title={date(m.created_at)}>{chatTime.format(new Date(m.created_at))}</time>{own && <span title="Tin nhắn đã được lưu"><Check size={12} />{event ? 'Đã ghi nhận' : 'Đã gửi'}</span>}</small>
                  </div>
                </article>
              </Fragment>;
            })}
          </div>
          {awayFromLatest && !query.trim() && <button type="button" className="order-chat-jump" onClick={scrollToLatest}><ArrowDown size={15} />{unreadCount ? `${unreadCount} tin nhắn mới` : 'Tin nhắn mới nhất'}</button>}
          </div>
          {readOnly && <p className="order-chat-readonly"><ShieldCheck size={18} /><span>Chế độ xem dành cho quản trị viên. Phản hồi khách hàng qua mục Hỗ trợ.</span></p>}
          {!readOnly && (
            <div className={`order-chat-compose-area${dragging ? ' is-dragging' : ''}`}
              onDragOver={event => { if (!busy && event.dataTransfer.types.includes('Files')) { event.preventDefault(); setDragging(true); } }}
              onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false); }}
              onDrop={event => { event.preventDefault(); setDragging(false); addFiles(event.dataTransfer.files); }}>
              <input type="file" hidden multiple accept=".jpg,.jpeg,.png,.webp" ref={imageInput} aria-label="Chọn ảnh đính kèm" onChange={event => { if (event.target.files) addFiles(event.target.files); event.target.value = ''; }} />
              <input type="file" hidden multiple accept={CHAT_FILE_ACCEPT} ref={fileInput} aria-label="Chọn tệp đính kèm" onChange={event => { if (event.target.files) addFiles(event.target.files); event.target.value = ''; }} />
              {suggestionsOpen && <div className="order-chat-suggestions" id={suggestionsId} aria-label="Gợi ý tin nhắn"><Sparkles size={15} aria-hidden="true" />{suggestions.map(suggestion => <button key={suggestion.label} type="button" disabled={busy} onClick={() => insertDraft(suggestion.body, true)}>{suggestion.label}</button>)}</div>}
              {!!files.length && <div className="order-chat-draft-files" aria-label="Tệp chờ gửi">{files.map(file => <div className="order-chat-draft-file" key={file.id}>
                {file.preview ? <img src={file.preview} alt={`Xem trước ${file.file.name}`} /> : <span className="order-chat-draft-file-icon"><FileText size={20} /></span>}
                <div><strong>{file.file.name}</strong><small>{chatFileSize(file.file.size)}{file.uploaded ? ' · Đã tải lên' : ''}</small></div>
                <button type="button" className="icon-button" aria-label={`Bỏ ${file.file.name}`} disabled={busy} onClick={() => removeFile(file.id)}><X size={14} /></button>
              </div>)}</div>}
              {uploadProgress && <p className="order-chat-upload-progress" aria-live="polite"><LoaderCircle size={14} className="order-chat-spinner" />{uploadProgress}<button type="button" onClick={() => uploadController.current?.abort(new Error('Đã hủy tải tệp. Bản nháp vẫn được giữ để gửi lại.'))}>Hủy tải</button></p>}
            <form
              className="order-chat-composer"
              onSubmit={(e) => {
                e.preventDefault();
                void send("message");
              }}
            >
              <textarea
                ref={composerRef}
                aria-label="Tin nhắn"
                aria-describedby={composerHintId}
                disabled={busy}
                value={body}
                onChange={(e) => {
                  setBody(e.target.value);
                  setRequestId(crypto.randomUUID());
                }}
                required={!files.length}
                enterKeyHint={touchInput ? 'enter' : 'send'}
                onPaste={event => { if (event.clipboardData.files.length) { event.preventDefault(); addFiles(event.clipboardData.files); } }}
                placeholder={viewerRole === 'seller' ? 'Viết tin nhắn cho người mua…' : 'Viết tin nhắn cho người bán…'}
                onKeyDown={e => {
                  if (e.key === 'Enter' && !touchInput && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) { e.preventDefault(); void send('message'); }
                }}
                maxLength={3000}
                rows={1}
              />
              <button className="button" aria-label="Gửi tin nhắn" disabled={busy || !live.connected || (!body.trim() && !files.length)}>
                {busy ? <LoaderCircle size={19} className="order-chat-spinner" /> : <Send size={19} />}
              </button>
            </form>
            <div className="order-chat-composer-footer">
              <div className="order-chat-file-actions">
                <button type="button" className="icon-button" title="Gửi ảnh JPG, PNG, WebP · tối đa 8 MB/ảnh" aria-label="Gửi ảnh" disabled={busy || files.length >= CHAT_FILE_COUNT} onClick={() => imageInput.current?.click()}><ImagePlus size={19} /></button>
                <button type="button" className="icon-button" title="Đính kèm tệp · tối đa 8 MB/tệp, 4 tệp/tin nhắn" aria-label="Đính kèm tệp" disabled={busy || files.length >= CHAT_FILE_COUNT} onClick={() => fileInput.current?.click()}><Paperclip size={18} /></button>
              </div>
              <div className="order-chat-emoji-wrap" onKeyDown={event => { if (event.key === 'Escape' && emojiOpen) { event.stopPropagation(); setEmojiOpen(false); composerRef.current?.focus(); } }}>
                <button type="button" className={`icon-button${emojiOpen ? ' is-active' : ''}`} disabled={busy} aria-label="Chọn biểu cảm" aria-expanded={emojiOpen} aria-controls={emojiId} onClick={() => setEmojiOpen(!emojiOpen)}><Smile size={18} /></button>
                {emojiOpen && <div id={emojiId} className="order-chat-emoji-picker" role="group" aria-label="Biểu cảm">{emojis.map(emoji => <button type="button" key={emoji} disabled={busy} aria-label={`Chèn ${emoji}`} onClick={() => insertDraft(emoji)}>{emoji}</button>)}</div>}
              </div>
              <button type="button" className={`icon-button order-chat-quick-replies${suggestionsOpen ? ' is-active' : ''}`} title="Gợi ý tin nhắn" aria-label="Gợi ý tin nhắn" aria-expanded={suggestionsOpen} aria-controls={suggestionsId} disabled={busy} onClick={() => setSuggestionsOpen(!suggestionsOpen)}><Sparkles size={18} /></button>
              <small id={composerHintId}>{touchInput ? 'Nhấn nút gửi để gửi tin nhắn' : <><kbd>Enter</kbd> gửi · <kbd>Shift + Enter</kbd> xuống dòng</>}</small>
              <span className={body.length >= 2900 ? 'is-near-limit' : ''}>{body.length.toLocaleString('vi-VN')}/3.000</span>
            </div>
            </div>
          )}
          </>}
          <div className={`order-chat-tools${requesting ? ' order-chat-tools-expanded' : ''}`}>
          {data.dispute && (
            <section className={`order-dispute-card is-${data.dispute.status}`} aria-label="Trạng thái hoàn tiền">
              <details key={data.dispute.status} open={!!pending}>
              <summary className="order-dispute-heading">
                <span className="order-dispute-icon" aria-hidden="true">{data.dispute.status === 'refunded' ? <Check size={17} /> : <RotateCcw size={17} />}</span>
                <span className="order-dispute-copy"><strong>{data.dispute.needs_admin ? 'Quá 48 giờ · Chờ admin' : state[data.dispute.status]}</strong><small>{data.name}{data.variant_name && !sameSupportText(data.name, data.variant_name) && ` · ${data.variant_name}`} · SL: {data.quantity}</small></span>
                <span className="order-dispute-amount">{money(data.dispute.amount ?? data.refund_amount)}</span>
                <ChevronDown className="order-dispute-chevron" size={16} aria-hidden="true" />
              </summary>
              <div className="order-dispute-content">
              {refundReason && <div className="order-dispute-note"><strong>Lý do</strong><p>{refundReason}</p></div>}
              {refundResolution && !sameSupportText(refundReason, refundResolution) && <div className="order-dispute-note"><strong>Kết quả xử lý</strong><p>{refundResolution}</p></div>}
              {pending && (
                <p>
                  {viewerRole === 'seller' && data.can_seller_refund ? 'Bạn có thể xác nhận hoàn trực tiếp vào ví người mua cho sản phẩm này.' : 'Chỉ giữ tiền sản phẩm này. Hai bên đồng ý sẽ hoàn vào ví người mua.'}
                  {data.dispute.response_due_at && <> Hạn phản hồi: {date(data.dispute.response_due_at)}.</>}
                  {' '}Admin có thể can thiệp sớm; quá 48 giờ chưa xử lý sẽ chờ admin.
                </p>
              )}
              {pending && viewerRole !== 'seller' &&
                data.dispute.can_agree &&
                data.dispute.status === "open" && (
                  <button
                    className="button button-outline"
                    disabled={busy}
                    onClick={() => void send("agree")}
                  >
                    Đồng ý hoàn {money(data.dispute.amount ?? data.refund_amount)} vào ví
                  </button>
                )}
              </div>
              </details>
            </section>
          )}
          {requesting && !unified && (
            <form
              className="order-refund-form"
              onSubmit={(e) => {
                e.preventDefault();
                void send(viewerRole === 'seller' ? 'seller_refund' : 'request');
              }}
            >
              <div className="order-refund-content">
                <div className="order-refund-overview">
                  <section className="order-refund-summary" aria-label="Sản phẩm yêu cầu hoàn tiền">
                    <span className="order-refund-eyebrow">SẢN PHẨM CẦN HỖ TRỢ</span>
                    <div className="order-refund-product"><span><Package size={22} /></span><div><strong>{data.name}</strong><p>{data.variant_name} · Số lượng: {data.quantity}</p></div></div>
                    <span className="order-refund-order-number">{data.order_number}</span>
                    <div className="order-refund-amount"><span>{viewerRole === 'seller' ? 'Số tiền hoàn cho người mua' : 'Số tiền đề nghị hoàn'}</span><strong>{money(data.refund_amount)}</strong><small>Số tiền thực trả cho sản phẩm, sau giảm giá.</small></div>
                    <div className="order-refund-wallet"><Wallet size={18} /><span>{viewerRole === 'seller' ? 'Hoàn vào ' : 'Nhận tiền vào '}<strong>ví KEYNEST</strong>{viewerRole === 'seller' ? ' của người mua' : ''}</span></div>
                  </section>
                  <section className="order-refund-next" aria-label="Quy trình xử lý">
                    <h3>{viewerRole === 'seller' ? 'Khi xác nhận hoàn tiền' : 'Sau khi gửi yêu cầu'}</h3>
                    {viewerRole === 'seller' ? <>
                      <div><span><ShieldCheck size={16} /></span><p><strong>Xác minh giao dịch</strong>Xác thực bằng Authenticator hoặc mã email của bạn trước khi hoàn tiền.</p></div>
                      <div><span><Wallet size={16} /></span><p><strong>Hoàn ngay vào ví người mua</strong>Hoàn toàn bộ số tiền thực trả của sản phẩm này, không cần người mua duyệt.</p></div>
                    </> : <>
                      <div><span><MessageCircle size={16} /></span><p><strong>Hai bên cùng xem xét</strong>Người bán nhận lý do của bạn. Tiền hoàn vào ví khi bên còn lại đồng ý.</p></div>
                      <div><span><Clock3 size={16} /></span><p><strong>Có admin hỗ trợ</strong>Chưa xử lý sau 48 giờ sẽ chờ admin. Admin có thể can thiệp sớm.</p></div>
                    </>}
                  </section>
                </div>
                <section className="order-refund-reason">
                  <span className="order-refund-eyebrow">{viewerRole === 'seller' ? 'XÁC NHẬN GIAO DỊCH' : 'NỘI DUNG YÊU CẦU'}</span>
                  <h3>{viewerRole === 'seller' ? 'Hoàn tiền cho sản phẩm này?' : 'Vấn đề bạn đang gặp là gì?'}</h3>
                  <p>{viewerRole === 'seller' ? 'Số tiền sẽ được cộng ngay vào ví người mua sau khi xác minh. Thao tác này không thể thu hồi.' : 'Mô tả cụ thể để người bán hiểu và xử lý nhanh hơn.'}</p>
                  <label htmlFor={refundReasonId}>{viewerRole === 'seller' ? 'Lý do hoàn tiền' : 'Lý do yêu cầu'} <span>Bắt buộc</span></label>
                <textarea
                  id={refundReasonId}
                  aria-describedby={refundHintId}
                  disabled={busy}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  minLength={10}
                  maxLength={2000}
                  rows={7}
                  placeholder={viewerRole === 'seller' ? 'Mô tả lý do hoàn tiền để người mua nắm rõ, ví dụ: Sản phẩm gặp lỗi và cửa hàng chưa thể thay thế…' : 'Ví dụ: Mã sản phẩm báo đã được sử dụng. Mình đã thử lại theo hướng dẫn nhưng vẫn chưa kích hoạt được…'}
                  required
                />
                  <div className="order-refund-hint" id={refundHintId}><span>Tối thiểu 10 ký tự</span><span>{reason.length.toLocaleString('vi-VN')}/2.000</span></div>
                  <div className="order-refund-evidence"><ImagePlus size={18} /><p>{viewerRole === 'seller' ? 'Người mua sẽ nhận thông báo khi hoàn tiền thành công. Các sản phẩm khác trong đơn giữ nguyên.' : 'Cần thêm minh chứng? Bạn có thể quay lại chat để gửi ảnh hoặc tệp. Bản nháp yêu cầu này vẫn được giữ.'}</p></div>
                </section>
              </div>
              <div className="order-refund-actions">
                <span><ShieldCheck size={16} />Chỉ áp dụng cho sản phẩm này</span>
                <button type="button" className="button button-outline" disabled={busy} onClick={() => setRequesting(false)}><ArrowLeft size={16} />Quay lại chat</button>
                <button className="button" disabled={busy || !live.connected || reason.trim().length < 10}>{busy ? <LoaderCircle size={16} className="order-chat-spinner" /> : viewerRole === 'seller' ? <RotateCcw size={16} /> : <Send size={16} />}{busy ? 'Đang xử lý…' : viewerRole === 'seller' ? 'Xác nhận hoàn tiền' : 'Gửi yêu cầu'}</button>
              </div>
            </form>
          )}
          {admin && data.dispute?.can_resolve && pending && (
            <form
              className="form panel"
              onSubmit={(e) => {
                e.preventDefault();
                void send(decision);
              }}
            >
              <label>
                Kết quả xử lý
                <select
                  disabled={busy}
                  value={decision}
                  onChange={(e) => setDecision(e.target.value)}
                  required
                >
                  <option value="">Chọn phương án</option>
                  <option value="refund">
                    Hoàn sản phẩm này vào ví người mua
                  </option>
                  <option value="reject">
                    Từ chối hoàn tiền, bỏ đóng băng
                  </option>
                </select>
              </label>
              {decision === "refund" && (
                <p>
                  Hoàn {money(data.dispute?.amount ?? data.refund_amount)} cho sản phẩm {data.name}. Các sản phẩm khác giữ nguyên.
                </p>
              )}
              <label>
                Lý do xử lý
                <textarea
                  disabled={busy}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  minLength={10}
                  maxLength={2000}
                  required
                />
              </label>
              <button className="button" disabled={busy || !decision}>
                Xác nhận xử lý
              </button>
            </form>
          )}
          </div>
          {!requesting && !readOnly && (viewerRole === 'seller' ? data.can_seller_refund : !data.dispute && data.can_request) && <div className="order-chat-help-bar"><span><Headphones size={14} />{viewerRole === 'seller' ? 'Xử lý giao dịch' : 'Có vấn đề với đơn hàng?'}</span><button type="button" onClick={() => { setDetailsOpen(false); setRequesting(true); }}>{viewerRole === 'seller' ? 'Hoàn tiền cho người mua' : 'Yêu cầu hoàn tiền'} <ChevronDown size={14} /></button></div>}
          {unified && !readOnly && data.items!.some(item=>viewerRole==='seller'?item.can_refund:item.can_request) && <div className="order-chat-help-bar"><span><ShieldCheck size={14}/>Sản phẩm còn bảo hành</span><button type="button" onClick={()=>openRefund()}>{viewerRole==='seller'?'Hoàn tiền cho người mua':'Yêu cầu hoàn tiền'}<ChevronDown size={14}/></button></div>}
        </div>
        {detailsOpen && !unified && <aside className="order-chat-details" id={detailsId} aria-label="Chi tiết đơn hàng">
          <div className="order-chat-details-heading"><span>THÔNG TIN ĐƠN HÀNG</span><button type="button" className="icon-button" aria-label="Ẩn thông tin đơn hàng" onClick={() => setDetailsOpen(false)}><X size={16} /></button></div>
          <div className="order-chat-product-card"><span className="order-chat-product-icon"><Package size={29} /></span><strong>{data.name}</strong><p>{data.variant_name}</p><span className={`order-chat-order-status${data.order_status === 'completed' ? ' is-completed' : ''}`}>{statuses[data.order_status] || data.order_status}</span></div>
          <dl className="order-chat-order-facts">
            <div><dt>Mã đơn hàng</dt><dd><span>{data.order_number}</span><button type="button" className="icon-button" aria-label={copied ? 'Đã sao chép mã đơn hàng' : 'Sao chép mã đơn hàng'} title={copied ? 'Đã sao chép' : 'Sao chép mã đơn'} onClick={() => void copyOrderNumber()}>{copied ? <Check size={14} /> : <Copy size={14} />}</button></dd></div>
            <div><dt>Người bán</dt><dd>{data.seller_name || 'Cửa hàng'}</dd></div>
            <div><dt>Số lượng</dt><dd>{data.quantity}</dd></div>
            <div><dt>Giá trị đơn hàng</dt><dd>{money(data.order_total)}</dd></div>
          </dl>
          <div className="order-chat-support-note"><ShieldCheck size={19} /><div><strong>Hỗ trợ cùng KEYNEST</strong><p>KEYNEST có thể xem cuộc trò chuyện để hỗ trợ và giải quyết vấn đề của đơn hàng.</p></div></div>
          <p className="order-chat-safety-note">Không chia sẻ mật khẩu hoặc mã OTP trong cuộc trò chuyện.</p>
        </aside>}
      </div>}
    </ChatFrame>
  );
}
