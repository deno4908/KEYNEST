import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowUpRight, MessageCircle, X } from 'lucide-react';
import { useStore } from './App';
import { Avatar } from './Avatar';
import { OrderChat } from './OrderChat';
import { useChatAlerts, type ChatAlert } from './Notifications';
import './chat-alerts.css';

function ChatAlertPopup({ alert, open, dismiss }: { alert: ChatAlert; open: () => void; dismiss: () => void }) {
  const [leaving, setLeaving] = useState(false);
  const exitTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (exitTimer.current) clearTimeout(exitTimer.current); }, []);
  function leave(showChat = false) {
    if (exitTimer.current) return;
    if (showChat) open();
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) { dismiss(); return; }
    setLeaving(true);
    // Keep the card mounted briefly so dismissing it can finish its animation.
    exitTimer.current = setTimeout(dismiss, 180);
  }
  return <article className={`chat-alert${leaving ? ' is-leaving' : ''}`} inert={leaving}>
    <Avatar name={alert.sender_name} url={alert.sender_avatar} className="chat-alert-avatar" />
    <div className="chat-alert-copy"><span><MessageCircle size={12} />Tin nhắn mới</span><strong>{alert.sender_name}</strong><p>{alert.preview}</p><small>{alert.context}</small>
      <button type="button" onClick={() => leave(true)}>Mở trò chuyện<ArrowUpRight size={15} /></button>
    </div>
    <button type="button" className="chat-alert-close" aria-label={`Ẩn thông báo từ ${alert.sender_name}`} onClick={() => leave()}><X size={17} /></button>
  </article>;
}

export function ChatAlerts() {
  const { user } = useStore();
  const alerts = useChatAlerts();
  const [popups, setPopups] = useState<ChatAlert[]>([]);
  const [opened, setOpened] = useState<ChatAlert | null>(null);
  const seen = useRef<Set<string> | null>(null);
  useLayoutEffect(() => { seen.current = null; setPopups([]); setOpened(null); }, [user?.id]);
  useEffect(() => {
    if (!alerts || !user) return;
    if (!seen.current) { seen.current = new Set(alerts.map(alert => alert.id)); return; }
    const fresh = alerts.filter(alert => !seen.current!.has(alert.id));
    for (const alert of alerts) seen.current.add(alert.id);
    while (seen.current.size > 2000) seen.current.delete(seen.current.values().next().value!);
    const activeModal = [...document.querySelectorAll('[aria-modal="true"]')].at(-1);
    const incoming = fresh.filter(alert => ![...document.querySelectorAll<HTMLElement>('[data-chat-topic]')].some(log => {
      const rect = log.getBoundingClientRect();
      return log.dataset.chatTopic === `${alert.kind}:${alert.conversation_id}` && !document.hidden
        && rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight
        && (!activeModal || activeModal.contains(log));
    }));
    setPopups(current => {
      const unread = new Set(alerts.map(alert => alert.id));
      const next = current.filter(alert => unread.has(alert.id));
      for (const alert of incoming.reverse()) {
        const old = next.findIndex(row => row.kind === alert.kind && row.conversation_id === alert.conversation_id);
        if (old >= 0) next.splice(old, 1);
        next.unshift(alert);
      }
      return next.slice(0, 3);
    });
  }, [alerts, user?.id]);
  if (!user) return null;
  return <>
    {createPortal(<aside className="chat-alerts" aria-label="Tin nhắn mới" aria-live="polite" aria-relevant="additions">
      {popups.map(alert => <ChatAlertPopup key={alert.id} alert={alert} open={() => setOpened(alert)}
        dismiss={() => setPopups(current => current.filter(row => row.id !== alert.id))} />)}
    </aside>, document.getElementById('toast-viewport') || document.body)}
    {opened && createPortal(<OrderChat itemId={opened.conversation_id} kind={opened.kind} close={() => setOpened(null)} />, document.body)}
  </>;
}
