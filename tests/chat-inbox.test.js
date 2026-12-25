import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chatInbox, chatRecipients } from '../server/chat-inbox.js';

test('private inbox hydrates only incoming participant messages, including the self-host query path', async () => {
  const buyer = randomUUID(), seller = randomUUID(), stranger = randomUUID(), item = randomUUID(), chat = randomUUID();
  const orderMessage = randomUUID(), productMessage = randomUUID(), forged = randomUUID(), orphan = randomUUID();
  const records = {
    seller_chat_messages: [{ id: orderMessage, item_id: item, author_id: seller, body: 'Order reply', secret: 'not exposed' }, { id: forged, item_id: item, author_id: stranger, body: 'Unauthorized message' }, { id: orphan, item_id: randomUUID(), author_id: seller, body: 'Missing parent' }],
    product_chat_messages: [{ id: productMessage, chat_id: chat, author_id: seller, body: '' }],
    order_items: [{ id: item, name: 'Order product', seller_id: seller, order: { user_id: buyer } }],
    product_chats: [{ id: chat, product_name: 'Product question', buyer_id: buyer, seller_id: seller }],
    profiles: [{ id: seller, name: 'Seller personal name', seller_name: 'Actual shop', avatar_url: '/api/media/seller.webp', email: 'private@example.test' }, { id: stranger, name: 'Other person' }],
  };
  const client = { from(table) {
    return { table, select() { return this; }, in(field, values) { this.values = values; this.field = field; return this; }, eq(field, value) { return this.in(field, [value]); }, maybeSingle() { this.single = true; return this; } };
  } };
  const store = { client, query: async query => {
    const rows = records[query.table].filter(row => query.values.includes(row[query.field]));
    return query.single ? rows[0] || null : rows;
  } };
  const notices = [orderMessage, forged, orphan].map(id => ({ id: `seller-chat:${id}`, created_at: '2026-12-25T00:00:00Z' }));
  notices.push({ id: `product-chat:${productMessage}`, created_at: '2026-12-25T01:00:00Z' });
  const operations = { notifications: async (actor, filters) => {
    assert.equal(actor, buyer); assert.equal(filters.unread, true);
    return { items: notices, unread_count: 4 };
  } };
  const result = await chatInbox(store, operations, buyer);
  assert.deepEqual(result.chat_alerts.map(row => [row.kind, row.sender_name, row.preview]), [
    ['product', 'Actual shop', 'Đã gửi ảnh hoặc tệp đính kèm'], ['order', 'Actual shop', 'Order reply'],
  ]);
  assert.ok(!JSON.stringify(result.chat_alerts).includes('private@example.test'));
  assert.ok(!JSON.stringify(result.chat_alerts).includes('not exposed'));
  assert.deepEqual(await chatRecipients(store, `order:${item}`), [buyer, seller]);
  assert.deepEqual(await chatRecipients(store, `product:${chat}`), [buyer, seller]);
  const outsider = await chatInbox(store, { notifications: async () => ({ items: notices }) }, stranger);
  assert.deepEqual(outsider.chat_alerts, []);
});
