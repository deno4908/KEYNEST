import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError } from './api';
import { publishDataChange } from './dataChanges';

type Pending = { resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> };
export type ChatPeerPresence = { online: boolean; last_seen_at: string | null };
export type ChatPresence = { customer?: ChatPeerPresence; seller?: ChatPeerPresence; observed_at: string; receivedAt: number };

// Ticket issuance supplies authenticated history before the socket connects.
// Socket snapshots catch up after Upgrade/reconnection and subsequent changes.
// Timers reconnect/ping the transport, never poll chat APIs.
export function useChatLive<T>(topic: string | null, owner: string | undefined,
  receive: (data: T) => void, report: (message: string) => void) {
  const [connected, setConnected] = useState(false);
  const [presence, setPresence] = useState<{ topic: string; owner: string; value: ChatPresence } | null>(null);
  const latest = useRef({ receive, report });
  latest.current = { receive, report };
  const transport = useRef<{ ws: WebSocket; pending: Map<string, Pending> } | null>(null);
  const retryNow = useRef<() => void>(() => {});
  useEffect(() => {
    setConnected(false);
    setPresence(null);
    if (!topic || !owner) return;
    let stopped = false, attempt = 0, lastPacket = 0, retryAt = 0, presenceEnabled = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let handshake: ReturnType<typeof setTimeout> | undefined;
    let controller: AbortController | undefined;
    let requestTimeout: ReturnType<typeof setTimeout> | undefined;
    const failPending = (message: string) => {
      for (const request of transport.current?.pending.values() || []) {
        clearTimeout(request.timer);
        request.reject(new Error(message));
      }
      transport.current?.pending.clear();
    };
    const schedule = (immediate = false) => {
      clearTimeout(retry);
      if (stopped) return;
      const delay = immediate ? 100 : Math.min(8000, 500 * 2 ** Math.min(attempt++, 4)) + Math.random() * 250;
      retry = setTimeout(() => void open(), Math.max(delay, retryAt - Date.now()));
    };
    const open = async () => {
      if (stopped || controller || transport.current) return;
      if (navigator.onLine === false) { schedule(); return; }
      const active = new AbortController(); controller = active;
      requestTimeout = setTimeout(() => active.abort(), 10000);
      try {
        const response = await Promise.race([
          api<{ ticket: string; initial?: T }>('/chat/live-ticket', {
            method: 'POST', body: JSON.stringify({ topic }), signal: active.signal,
          }),
          // The shared session refresh may itself be slow. Bound this attempt
          // too, rather than waiting indefinitely before fetch sees the signal.
          new Promise<never>((_, reject) => active.signal.addEventListener('abort', () => reject(new DOMException('Chat connection aborted', 'AbortError')), { once: true })),
        ]);
        if (stopped || active.signal.aborted || controller !== active) return;
        clearTimeout(requestTimeout);
        if (Object.hasOwn(response, 'initial')) latest.current.receive(response.initial as T);
        const { ticket } = response;
        const url = new URL('/api/chat/live', window.location.href);
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        const ws = new WebSocket(url, ['keynest-chat', `ticket.${ticket}`]);
        presenceEnabled = false;
        const activity = () => {
          if (presenceEnabled && !stopped && transport.current?.ws === ws && ws.readyState === WebSocket.OPEN) {
            try { ws.send(JSON.stringify({ type: 'presence', active: !document.hidden })); } catch { /* Closing sockets reconnect below. */ }
          }
        };
        const pending = new Map<string, Pending>();
        transport.current = { ws, pending };
        ws.onopen = activity;
        lastPacket = Date.now();
        handshake = setTimeout(() => { if (transport.current?.ws === ws) disconnect(); }, 8000);
        ws.onmessage = event => {
          if (stopped || transport.current?.ws !== ws) return;
          lastPacket = Date.now();
          try {
            const message = JSON.parse(event.data);
            if (message.type === 'ready' && message.presence === true) { presenceEnabled = true; activity(); }
            if (message.type === 'ready' && Object.hasOwn(response, 'initial')) {
              clearTimeout(handshake); attempt = 0; setConnected(true);
            } else if (message.type === 'snapshot') {
              clearTimeout(handshake);
              attempt = 0;
              setConnected(true);
              latest.current.receive(message.data as T);
            } else if (message.type === 'presence' && message.topic === topic && message.data && typeof message.data.observed_at === 'string'
              && Number.isFinite(Date.parse(message.data.observed_at))) {
              const value: ChatPresence = { observed_at: message.data.observed_at, receivedAt: Date.now() };
              for (const role of ['customer', 'seller'] as const) {
                const peer = message.data[role];
                if (peer && typeof peer.online === 'boolean' && (peer.last_seen_at === null ||
                  (typeof peer.last_seen_at === 'string' && Number.isFinite(Date.parse(peer.last_seen_at)))))
                  value[role] = { online: peer.online, last_seen_at: peer.last_seen_at };
              }
              setPresence({ topic, owner, value });
            } else if (message.type === 'result' || message.type === 'error') {
              const request = pending.get(message.id);
              if (request) {
                clearTimeout(request.timer);
                pending.delete(message.id);
                if (message.type === 'error') request.reject(new Error(message.error));
                else {
                  request.resolve();
                  publishDataChange(topic.startsWith('thread:') ? `/thread-chat/${topic.slice(7)}` : topic.startsWith('order:') ? `/order-chat/${topic.slice(6)}` : topic.startsWith('product:') ? `/product-chat/${topic.slice(8)}` : topic === 'tickets' ? '/tickets' : '/seller/support/');
                }
              } else if (message.type === 'error') latest.current.report(message.error);
            }
          } catch { latest.current.report('Không thể đọc cập nhật chat. Vui lòng mở lại cuộc trò chuyện.'); }
        };
        ws.onerror = () => { /* onclose reconnects; drafts stay in the component. */ };
        ws.onclose = event => {
          if (stopped || transport.current?.ws !== ws) return;
          clearTimeout(handshake);
          setConnected(false);
          setPresence(null);
          failPending('Kết nối bị ngắt trước khi nhận xác nhận. Kiểm tra tin nhắn sau khi kết nối lại.');
          transport.current = null;
          schedule(event.code === 4000);
        };
      } catch (error) {
        if (!stopped && controller === active) {
          if (error instanceof ApiError && error.retryAfter) retryAt = Date.now() + error.retryAfter * 1000;
          latest.current.report(active.signal.aborted ? 'Kết nối chat đang chậm. Đang thử lại…' : (error as Error).message);
          schedule();
        }
      } finally { if (controller === active) { controller = undefined; clearTimeout(requestTimeout); } }
    };
    const disconnect = () => {
      controller?.abort(); controller = undefined;
      clearTimeout(requestTimeout); clearTimeout(handshake);
      const current = transport.current;
      failPending('Kết nối bị ngắt trước khi nhận xác nhận. Kiểm tra tin nhắn sau khi kết nối lại.');
      transport.current = null; setConnected(false); setPresence(null);
      current?.ws.close();
      schedule(true);
    };
    retryNow.current = () => { if (!stopped && Date.now() >= retryAt) { attempt = 0; disconnect(); } };
    const resume = () => {
      if (document.hidden) return;
      if (Date.now() < retryAt) return;
      if (transport.current && Date.now() - lastPacket > 12000) { disconnect(); return; }
      if (!transport.current) { clearTimeout(retry); void open(); }
    };
    const offline = () => { disconnect(); };
    const visibility = () => {
      const ws = transport.current?.ws;
      if (presenceEnabled && ws?.readyState === WebSocket.OPEN) {
        try { ws.send(JSON.stringify({ type: 'presence', active: !document.hidden })); } catch { /* onclose reconnects. */ }
      }
      resume();
    };
    const watch = setInterval(() => {
      if (!document.hidden && transport.current && Date.now() - lastPacket > 45000) disconnect();
    }, 5000);
    const sessionChanged = (event: Event) => {
      if ((event as CustomEvent<string>).detail === '/auth/logout') {
        stopped = true;
        controller?.abort();
        clearTimeout(retry);
        clearTimeout(handshake);
        clearTimeout(requestTimeout); clearInterval(watch);
        failPending('Bạn đã đăng xuất.');
        transport.current?.ws.close();
        transport.current = null;
        setConnected(false);
        setPresence(null);
      }
    };
    void open();
    window.addEventListener('online', resume);
    window.addEventListener('offline', offline);
    window.addEventListener('focus', resume);
    window.addEventListener('keynest:data-changed', sessionChanged);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      stopped = true;
      retryNow.current = () => {};
      controller?.abort();
      clearTimeout(retry); clearTimeout(handshake);
      clearTimeout(requestTimeout); clearInterval(watch);
      failPending('Cuộc trò chuyện đã đóng.');
      transport.current?.ws.close();
      transport.current = null;
      window.removeEventListener('online', resume);
      window.removeEventListener('offline', offline);
      window.removeEventListener('focus', resume);
      window.removeEventListener('keynest:data-changed', sessionChanged);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [topic, owner]);
  const send = useCallback((input: unknown) => new Promise<void>((resolve, reject) => {
    const current = transport.current;
    if (!current || current.ws.readyState !== WebSocket.OPEN) {
      reject(new Error('Chat đang kết nối lại. Vui lòng chờ rồi gửi tin nhắn.'));
      return;
    }
    const id = crypto.randomUUID();
    const timer = setTimeout(() => {
      current.pending.delete(id);
      reject(new Error('Chưa nhận được xác nhận. Kiểm tra cuộc trò chuyện trước khi gửi lại.'));
    }, 20000);
    current.pending.set(id, { resolve, reject, timer });
    try { current.ws.send(JSON.stringify({ id, input })); }
    catch {
      clearTimeout(timer);
      current.pending.delete(id);
      reject(new Error('Không thể gửi tin nhắn. Vui lòng chờ kết nối lại.'));
    }
  }), []);
  const reconnect = useCallback(() => retryNow.current(), []);
  return { connected, send, reconnect, presence: presence?.topic === topic && presence.owner === owner ? presence.value : null };
}
