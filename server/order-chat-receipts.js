import { z } from 'zod';
import { AppError } from './security.js';
import { sellerConversation } from './seller-conversations.js';

export const chatReceiptInput = z.object({ message_ids: z.array(z.uuid()).min(1).max(200)
  .refine(ids => new Set(ids).size === ids.length) }).strict();

export async function orderChatUnreadCounts(store, actor) {
  if (!store.db) {
    const result = await store.client.rpc('order_chat_unread_counts', { p_actor: actor });
    // Keep the existing inbox available during a coordinated DB deployment.
    // Missing counters are unknown, never an invented zero/guessed count.
    if (['PGRST202', '42883'].includes(result.error?.code)) return null;
    return store.query(Promise.resolve(result));
  }
  const db = store.db, counts = {};
  if (!db.users.some(user => user.id === actor) || db.account_controls?.some(row => row.user_id === actor && row.suspended))
    throw new AppError('Không có quyền truy cập.', 403);
  const incoming = new Set((db.notifications || []).filter(row => row.user_id === actor && !row.read_at).map(row => row.id));
  const items = new Set(db.orders.filter(order => order.user_id === actor || order.items.some(item => item.seller_id === actor))
    .flatMap(order => order.items.filter(item => item.seller_id && !db.users.some(user => user.id === item.seller_id && user.role === 'admin')
      && (order.user_id === actor || item.seller_id === actor)).map(item => item.id)));
  for (const message of db.seller_chat_messages || []) if (items.has(message.item_id) && message.author_id !== actor && incoming.has(`seller-chat:${message.id}`))
    counts[message.item_id] = (counts[message.item_id] || 0) + 1;
  return counts;
}

export async function readOrderChatMessages(store, actor, item, input) {
  const { message_ids: ids } = chatReceiptInput.parse(input);
  if (!store.db) {
    const result = await store.client.rpc('read_order_chat_messages', { p_actor: actor, p_item: item, p_messages: ids });
    if (['PGRST202', '42883'].includes(result.error?.code)) throw new AppError('Trạng thái đã đọc chưa sẵn sàng. Vui lòng thử lại sau.', 503);
    return store.query(Promise.resolve(result));
  }
  const conversation = await sellerConversation(store, actor, item);
  if (!conversation.can_message) throw new AppError('Không có quyền truy cập cuộc trò chuyện.', 403);
  const messages = new Set((store.db.seller_chat_messages || []).filter(message => message.item_id === item && message.author_id !== actor).map(message => message.id));
  if (ids.some(id => !messages.has(id))) throw new AppError('Không có quyền truy cập cuộc trò chuyện.', 403);
  const notices = new Set(ids.map(id => `seller-chat:${id}`));
  let updated = 0;
  for (const notice of store.db.notifications || []) if (notice.user_id === actor && !notice.read_at && notices.has(notice.id)) {
    notice.read_at = new Date().toISOString(); updated++;
  }
  store.save(); return { ok: true, updated };
}
