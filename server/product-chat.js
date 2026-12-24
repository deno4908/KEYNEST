import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { AppError } from './security.js';
import { chatReceiptInput } from './order-chat-receipts.js';

export const productMessageInput = z.object({ action: z.literal('message'), body: z.string().trim().max(3000).default(''), request_id: z.uuid(),
  attachment_ids: z.array(z.uuid()).max(4).refine(ids => new Set(ids).size === ids.length).default([]) }).strict()
  .refine(input => input.body.length > 0 || input.attachment_ids.length > 0, 'Tin nhắn không hợp lệ.');
const unavailable = () => new AppError('Chat sản phẩm chưa sẵn sàng. Vui lòng thử lại sau.', 503);
async function rpc(store, name, input) {
  const result = await store.client.rpc(name, input);
  if (['42P01', '42883', 'PGRST202', 'PGRST205'].includes(result.error?.code)) throw unavailable();
  return store.query(Promise.resolve(result));
}
function actorFor(store, actor) {
  const user = store.db.users.find(user => user.id === actor);
  if (!user || store.db.account_controls?.some(row => row.user_id === actor && row.suspended)) throw new AppError('Không có quyền truy cập.', 403);
  return user;
}
function access(store, actor, id) {
  const user = actorFor(store, actor), chat = store.db.product_chats?.find(row => row.id === id);
  if (!chat || (![chat.buyer_id, chat.seller_id].includes(actor) && user.role !== 'admin')) throw new AppError('Không có quyền truy cập cuộc trò chuyện.', 403);
  return { user, chat };
}
export async function openProductChat(store, actor, product) {
  if (!store.db) return rpc(store, 'open_product_chat', { p_actor: actor, p_product: product });
  actorFor(store, actor);
  const p = store.db.products.find(row => row.id === product), seller = store.db.users.find(user => user.id === p?.seller_id);
  if (!p?.active || p.review_status !== 'approved' || seller?.role !== 'seller' || seller.id === actor
    || store.db.account_controls?.some(row => row.user_id === seller.id && row.suspended)) throw new AppError('Sản phẩm không còn bán.', 409);
  const chats = store.db.product_chats ||= [];
  const old = chats.find(row => row.buyer_id === actor && row.product_id === product && row.seller_id === seller.id);
  if (old) return old.id;
  if (chats.filter(row => row.buyer_id === actor && Date.parse(row.created_at) > Date.now() - 86400000).length >= 20)
    throw new AppError('Đã đạt giới hạn cuộc trò chuyện mới trong 24 giờ.', 429);
  const id = randomUUID(), now = new Date().toISOString();
  chats.push({ id, product_id: product, buyer_id: actor, seller_id: seller.id, product_name: p.name, product_slug: p.slug, created_at: now, updated_at: now });
  store.save(); return id;
}
export async function productConversation(store, actor, id, command) {
  const input = command ? productMessageInput.parse(command) : undefined;
  if (!store.db) return rpc(store, 'product_conversation', { p_actor: actor, p_chat: id,
    ...(input ? { p_action: input.action, p_body: input.body, p_request: input.request_id, p_attachments: input.attachment_ids } : {}) });
  const { chat } = access(store, actor, id), db = store.db;
  const writable = [chat.buyer_id, chat.seller_id].includes(actor) && db.users.some(user => user.id === chat.seller_id && user.role === 'seller')
    && !db.account_controls?.some(row => [chat.buyer_id, chat.seller_id].includes(row.user_id) && row.suspended);
  const messages = db.product_chat_messages ||= [];
  if (input) {
    if (!writable) throw new AppError('Không có quyền truy cập cuộc trò chuyện.', 403);
    const old = messages.find(row => row.author_id === actor && row.request_id === input.request_id);
    if (old && (old.chat_id !== id || old.body !== input.body || JSON.stringify(old.attachment_ids) !== JSON.stringify(input.attachment_ids))) throw new AppError('Mã gửi đã được sử dụng.', 409);
    const files = input.attachment_ids.map(fileId => db.order_chat_attachments?.find(file => file.id === fileId));
    if (files.some(file => !file || file.product_chat_id !== id || file.author_id !== actor || !file.ready
      || (file.product_message_id !== old?.id && (file.product_message_id || Date.parse(file.created_at) <= Date.now() - 86400000))))
      throw new AppError('Tệp chưa sẵn sàng, đã dùng hoặc không thuộc cuộc trò chuyện.', 409);
    if (!old) {
      const mid = randomUUID(), now = new Date().toISOString();
      messages.push({ id: mid, chat_id: id, author_id: actor, body: input.body, request_id: input.request_id, attachment_ids: input.attachment_ids, created_at: now });
      for (const file of files) file.product_message_id = mid;
      chat.updated_at = now;
      (db.notifications ||= []).push({ id: `product-chat:${mid}`, user_id: actor === chat.buyer_id ? chat.seller_id : chat.buyer_id,
        title: `Tin nhắn sản phẩm · ${chat.product_name}`, href: `/messages?chat=${id}`, created_at: now, read_at: null });
      store.save();
    }
  }
  const person = (uid, seller = false) => { const user = db.users.find(row => row.id === uid); return { name: (seller ? user?.seller_name : '') || user?.name || (seller ? 'Người bán' : 'Người mua'), avatar_url: user?.avatar_url || null }; };
  const participants = { customer: person(chat.buyer_id), seller: person(chat.seller_id, true) };
  return { id, name: chat.product_name, product_slug: chat.product_slug, seller_name: participants.seller.name, participants,
    can_message: writable, viewer_role: actor === chat.buyer_id ? 'customer' : actor === chat.seller_id ? 'seller' : 'admin', can_request: false, can_seller_refund: false, dispute: null,
    messages: messages.filter(row => row.chat_id === id).slice(-200).map(row => ({ id: row.id, body: row.body, created_at: row.created_at, role: row.author_id === chat.buyer_id ? 'customer' : 'seller',
      attachments: (db.order_chat_attachments || []).filter(file => file.product_message_id === row.id && file.ready).map(({ id, name, mime, bytes, width, height }) => ({ id, name, mime, bytes, width, height })) })) };
}
export async function listProductChats(store, actor, page = 1) {
  if (!store.db) return rpc(store, 'list_product_chats', { p_actor: actor, p_page: page });
  const user = actorFor(store, actor);
  const chats = (store.db.product_chats || []).filter(chat => user.role === 'admin' || [chat.buyer_id, chat.seller_id].includes(actor)).sort((a, b) => b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id));
  return { page, pages: Math.ceil(chats.length / 20), total: chats.length, items: chats.slice((page - 1) * 20, page * 20).map(chat => {
    const peer = store.db.users.find(row => row.id === (actor === chat.seller_id ? chat.buyer_id : chat.seller_id));
    return { id: chat.id, name: chat.product_name, product_slug: chat.product_slug, updated_at: chat.updated_at, peer_name: actor === chat.seller_id ? peer?.name : peer?.seller_name || peer?.name, avatar_url: peer?.avatar_url,
      preview: store.db.product_chat_messages?.filter(row => row.chat_id === chat.id).at(-1)?.body.slice(0, 120) };
  }) };
}
export async function productChatUnreadCounts(store, actor) {
  if (!store.db) {
    const result = await store.client.rpc('product_chat_unread_counts', { p_actor: actor });
    if (['42883', 'PGRST202'].includes(result.error?.code)) return null;
    return store.query(Promise.resolve(result));
  }
  actorFor(store, actor);
  const chats = new Set((store.db.product_chats || []).filter(chat => [chat.buyer_id, chat.seller_id].includes(actor)).map(chat => chat.id));
  const notices = new Set((store.db.notifications || []).filter(row => row.user_id === actor && !row.read_at).map(row => row.id)), counts = {};
  for (const message of store.db.product_chat_messages || []) if (chats.has(message.chat_id) && message.author_id !== actor && notices.has(`product-chat:${message.id}`)) counts[message.chat_id] = (counts[message.chat_id] || 0) + 1;
  return counts;
}
export async function readProductChatMessages(store, actor, id, body) {
  const { message_ids: ids } = chatReceiptInput.parse(body);
  if (!store.db) return rpc(store, 'read_product_chat_messages', { p_actor: actor, p_chat: id, p_messages: ids });
  const { chat } = access(store, actor, id);
  const incoming = new Set((store.db.product_chat_messages || []).filter(row => row.chat_id === id && row.author_id !== actor).map(row => row.id));
  if (![chat.buyer_id, chat.seller_id].includes(actor) || ids.some(mid => !incoming.has(mid))) throw new AppError('Không có quyền truy cập cuộc trò chuyện.', 403);
  const notices = new Set(ids.map(mid => `product-chat:${mid}`)); let updated = 0;
  for (const notice of store.db.notifications || []) if (notice.user_id === actor && !notice.read_at && notices.has(notice.id)) { notice.read_at = new Date().toISOString(); updated++; }
  store.save(); return { ok: true, updated };
}
export function productChatRouter({ store, auth, limiter, operations }) {
  const router = Router(), uuid = z.uuid();
  router.post('/product-chat', auth, limiter(10, 60000, 'product-chat-open'), async (req, res) => {
    const { product_id } = z.object({ product_id: uuid }).strict().parse(req.body);
    res.set('Cache-Control', 'private, no-store').json({ id: await openProductChat(store, req.user.id, product_id) });
  });
  router.get('/product-chat', auth, limiter(60, 60000, 'product-chat-list'), async (req, res) => {
    const { page } = z.object({ page: z.coerce.number().int().min(1).max(10000).default(1) }).strict().parse(req.query);
    res.set('Cache-Control', 'private, no-store').json(await listProductChats(store, req.user.id, page));
  });
  router.post('/product-chat/:id/read', auth, limiter(60, 60000, 'product-chat-receipts'), async (req, res) => {
    const result = await readProductChatMessages(store, req.user.id, uuid.parse(req.params.id), req.body);
    let inbox; try { inbox = await operations.notifications(req.user.id, { page: 1, page_size: 8, unread: true, chat_counts: true }); } catch { /* Receipt already committed. */ }
    res.set('Cache-Control', 'private, no-store').json({ ...result, ...(inbox ? { inbox } : {}) });
  });
  return router;
}
