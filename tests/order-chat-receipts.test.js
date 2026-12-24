import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chatReceiptInput, orderChatUnreadCounts, readOrderChatMessages } from '../server/order-chat-receipts.js';

function fixture() {
  const buyer = randomUUID(), seller = randomUUID(), admin = randomUUID(), outsider = randomUUID(), item = randomUUID(), sibling = randomUUID();
  const messages = Array.from({ length: 12 }, () => ({ id: randomUUID(), item_id: item, author_id: seller, body: 'Incoming message' }));
  const other = { ...messages[0], id: randomUUID(), item_id: sibling };
  const notices = [...messages, other].map(message => ({ id: `seller-chat:${message.id}`, user_id: buyer, read_at: null }));
  notices.push({ id: 'order:status', user_id: buyer, read_at: null },
    { id: `seller-chat:${messages[0].id}`, user_id: outsider, read_at: null });
  const store = { db: { users: [{ id: buyer, role: 'customer' }, { id: seller, role: 'seller' }, { id: admin, role: 'admin' }, { id: outsider, role: 'customer' }],
    orders: [{ id: randomUUID(), user_id: buyer, status: 'completed', paid_at: new Date().toISOString(), subtotal: 10000, total: 10000,
      items: [{ id: item, seller_id: seller, price: 5000, quantity: 1 }, { id: sibling, seller_id: seller, price: 5000, quantity: 1 }] }],
    seller_chat_messages: [...messages, other], seller_disputes: [], notifications: notices }, save() {} };
  return { store, buyer, seller, admin, outsider, item, sibling, messages, other, notices };
}

test('chat counters span all notifications and receipts mark only the selected incoming messages', async () => {
  const f = fixture();
  assert.deepEqual(await orderChatUnreadCounts(f.store, f.buyer), { [f.item]: 12, [f.sibling]: 1 });
  for (const actor of [f.seller, f.admin, f.outsider]) assert.deepEqual(await orderChatUnreadCounts(f.store, actor), {});
  const body = { message_ids: f.messages.slice(0, 8).map(message => message.id) };
  assert.equal((await readOrderChatMessages(f.store, f.buyer, f.item, body)).updated, 8);
  const stamp = f.notices[0].read_at;
  assert.equal((await readOrderChatMessages(f.store, f.buyer, f.item, body)).updated, 0); assert.equal(f.notices[0].read_at, stamp);
  assert.deepEqual(await orderChatUnreadCounts(f.store, f.buyer), { [f.item]: 4, [f.sibling]: 1 });
  for (const actor of [f.seller, f.admin, f.outsider]) await assert.rejects(readOrderChatMessages(f.store, actor, f.item, body));
  await assert.rejects(readOrderChatMessages(f.store, f.buyer, f.item, { message_ids: [f.other.id] }));
  const arriving = { ...f.messages[0], id: randomUUID() };
  f.store.db.seller_chat_messages.push(arriving);
  f.notices.push({ id: `seller-chat:${arriving.id}`, user_id: f.buyer, created_at: '2000-01-01T00:00:00Z', read_at: null });
  await readOrderChatMessages(f.store, f.buyer, f.item, { message_ids: f.messages.map(message => message.id) });
  assert.deepEqual(await orderChatUnreadCounts(f.store, f.buyer), { [f.item]: 1, [f.sibling]: 1 });
  assert.equal(f.notices.find(notice => notice.id === 'order:status').read_at, null, 'order updates remain unread');
  assert.equal(f.notices.find(notice => notice.user_id === f.outsider).read_at, null, 'another recipient remains unread');
  f.store.db.account_controls = [{ user_id: f.buyer, suspended: true }];
  await assert.rejects(orderChatUnreadCounts(f.store, f.buyer));
  await assert.rejects(readOrderChatMessages(f.store, f.buyer, f.item, { message_ids: [arriving.id] }));
});

test('receipt payload rejects arbitrary actors, invalid UUIDs, duplicate IDs and oversized batches', () => {
  const id = randomUUID();
  for (const body of [{}, { message_ids: [] }, { message_ids: [null] }, { message_ids: ['bad'] }, { message_ids: [id, id] },
    { message_ids: [id], user_id: randomUUID() }, { message_ids: Array.from({ length: 201 }, () => randomUUID()) }]) assert.equal(chatReceiptInput.safeParse(body).success, false);
  assert.equal(chatReceiptInput.safeParse({ message_ids: Array.from({ length: 200 }, () => randomUUID()) }).success, true);
});

test('Supabase counts and receipts use only scoped service RPCs and missing migration never fakes a receipt', async () => {
  const calls = [], actor = randomUUID(), item = randomUUID(), id = randomUUID();
  let missing = false;
  const store = { client: { rpc: async (name, args) => { calls.push([name, args]); return missing ? { error: { code: 'PGRST202' } } : { data: name === 'order_chat_unread_counts' ? { [item]: 2 } : { ok: true, updated: 1 } }; } }, query: async result => (await result).data };
  assert.deepEqual(await orderChatUnreadCounts(store, actor), { [item]: 2 });
  assert.deepEqual(await readOrderChatMessages(store, actor, item, { message_ids: [id] }), { ok: true, updated: 1 });
  assert.deepEqual(calls, [['order_chat_unread_counts', { p_actor: actor }], ['read_order_chat_messages', { p_actor: actor, p_item: item, p_messages: [id] }]]);
  missing = true; assert.equal(await orderChatUnreadCounts(store, actor), null);
  await assert.rejects(readOrderChatMessages(store, actor, item, { message_ids: [id] }), e => e.status === 503);
});
