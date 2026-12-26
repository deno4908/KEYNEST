import { useEffect, useState } from 'react';
import type { ChatPresence, ChatPeerPresence } from './useChatLive';

export function presenceText(peer: ChatPeerPresence | undefined, timing: ChatPresence | null, now: number) {
  if (!peer) return 'Đã kết nối chat trực tiếp';
  if (peer.online) return 'Đang hoạt động';
  if (!peer.last_seen_at || !timing) return 'Hiện không hoạt động';
  // Elapsed time uses the server observation, so a fast/slow browser clock
  // cannot claim the seller was active in the future.
  const elapsed = Math.max(0, Date.parse(timing.observed_at) - Date.parse(peer.last_seen_at)) + Math.max(0, now - timing.receivedAt);
  const minutes = Math.floor(elapsed / 60000);
  if (minutes < 1) return 'Vừa mới hoạt động';
  if (minutes < 60) return `Hoạt động ${minutes} phút trước`;
  if (minutes < 1440) return `Hoạt động ${Math.floor(minutes / 60)} giờ trước`;
  return `Hoạt động ${Math.floor(minutes / 1440)} ngày trước`;
}

export function ChatPresenceStatus({ connected, presence, seller }: { connected: boolean; presence: ChatPresence | null; seller: boolean }) {
  const [now, setNow] = useState(Date.now());
  const peer = presence?.[seller ? 'seller' : 'customer'];
  useEffect(() => {
    setNow(Date.now());
    if (!connected || !peer?.last_seen_at || peer.online) return;
    const timer = window.setInterval(() => setNow(Date.now()), 30000);
    return () => window.clearInterval(timer);
  }, [connected, peer?.online, peer?.last_seen_at, presence?.receivedAt]);
  const online = connected && peer?.online;
  return <small className={`order-chat-connection${online ? ' is-online' : connected ? ' is-offline' : ''}`} role="status">
    <span aria-hidden="true" />{connected ? presenceText(peer, presence, now) : 'Đang kết nối lại chat…'}
  </small>;
}
