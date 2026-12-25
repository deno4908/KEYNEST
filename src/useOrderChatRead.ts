import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';
import { useReadChatMessages } from './Notifications';

// A read receipt covers only incoming messages visible in the active chat.
// Opening a hidden tab or receiving a newer snapshot must not clear unseen IDs.
export function useOrderChatRead(root: RefObject<HTMLDivElement | null>, item: string, owner: string | undefined,
  active: boolean, version: string, kind: 'order' | 'product' | 'thread' = 'order') {
  const read = useReadChatMessages();
  const acknowledged = useRef({ key: '', ids: new Set<string>() });
  const key = `${owner}:${kind}:${item}`;
  if (acknowledged.current.key !== key) acknowledged.current = { key, ids: new Set() };
  useEffect(() => {
    const log = root.current;
    if (!active || !owner || !log) return;
    const controller = new AbortController(), seen = acknowledged.current.ids;
    let timer: ReturnType<typeof setTimeout> | undefined, busy = false, pending = false;
    const foreground = () => {
      const modal = [...document.querySelectorAll('[aria-modal="true"]')].at(-1);
      return !document.hidden && document.hasFocus() && (!modal || modal.contains(log));
    };
    const nodes = () => Array.from(log.querySelectorAll<HTMLElement>('[data-chat-incoming="true"][data-message-id]'));
    const visibleIds = () => {
      const bounds = log.getBoundingClientRect();
      return nodes().filter(node => {
        const id = node.dataset.messageId || '';
        if (!/^[0-9a-f-]{36}$/i.test(id) || seen.has(id)) return false;
        const rect = node.getBoundingClientRect();
        const visible = Math.min(rect.bottom, bounds.bottom, innerHeight) - Math.max(rect.top, bounds.top, 0);
        return rect.width > 0 && visible >= Math.min(20, rect.height / 2);
      }).map(node => node.dataset.messageId!).slice(0, 200);
    };
    const send = async () => {
      if (!foreground() || controller.signal.aborted) return;
      if (busy) { pending = true; return; }
      const ids = visibleIds();
      if (!ids.length) return;
      busy = true;
      try {
        await read(item, ids, controller.signal, kind);
        if (!controller.signal.aborted) for (const id of ids) seen.add(id);
      } catch { /* Keep unread counts until the server confirms a later retry. */ }
      finally {
        busy = false;
        if (pending && !controller.signal.aborted) { pending = false; schedule(); }
      }
    };
    const schedule = () => { clearTimeout(timer); timer = setTimeout(() => void send(), 250); };
    const observer = new IntersectionObserver(schedule, { root: log, threshold: [0, .1, .5, 1] });
    for (const node of nodes()) observer.observe(node);
    schedule();
    log.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('focus', schedule);
    document.addEventListener('visibilitychange', schedule);
    return () => {
      clearTimeout(timer); controller.abort(); observer.disconnect();
      log.removeEventListener('scroll', schedule);
      window.removeEventListener('focus', schedule);
      document.removeEventListener('visibilitychange', schedule);
    };
  }, [root, item, owner, active, version, kind, read]);
}
