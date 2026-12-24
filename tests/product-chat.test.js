import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { openProductChat, productConversation, listProductChats, productChatUnreadCounts, readProductChatMessages } from '../server/product-chat.js';

test('prepurchase chat isolates participants, persists messages and exact receipts without creating orders', async () => {
  const buyer = randomUUID(), seller = randomUUID(), outsider = randomUUID(), admin = randomUUID(), product = randomUUID();
  const store = { db: { users: [{ id: buyer, role: 'customer', name: 'Buyer' }, { id: seller, role: 'seller', name: 'Seller', seller_name: 'Shop' },
    { id: outsider, role: 'customer' }, { id: admin, role: 'admin' }], products: [{ id: product, name: 'Demo product', slug: 'demo', seller_id: seller, review_status: 'approved', active: true }], orders: [], notifications: [] }, save() {} };
  const chat = await openProductChat(store, buyer, product), other = await openProductChat(store, outsider, product);
  assert.equal(await openProductChat(store, buyer, product), chat);
  await assert.rejects(openProductChat(store, seller, product));
  const input = { action: 'message', body: 'Question before buying', request_id: randomUUID() };
  await productConversation(store, buyer, chat, input); await productConversation(store, buyer, chat, input);
  assert.equal((await productConversation(store, seller, chat)).messages.length, 1);
  assert.equal((await productConversation(store, admin, chat)).can_message, false);
  await assert.rejects(productConversation(store, outsider, chat));
  await assert.rejects(productConversation(store, admin, chat, { ...input, request_id: randomUUID() }));
  await assert.rejects(productConversation(store, buyer, chat, { action: 'refund', body: '', request_id: randomUUID() }));
  assert.deepEqual(await productChatUnreadCounts(store, seller), { [chat]: 1 });
  const mid = store.db.product_chat_messages[0].id;
  await assert.rejects(readProductChatMessages(store, seller, other, { message_ids: [mid] }));
  await assert.rejects(readProductChatMessages(store, buyer, chat, { message_ids: [mid] }));
  assert.equal((await readProductChatMessages(store, seller, chat, { message_ids: [mid] })).updated, 1);
  assert.deepEqual(await productChatUnreadCounts(store, seller), {});
  assert.equal((await listProductChats(store, buyer)).total, 1); assert.equal((await listProductChats(store, seller)).total, 2);
  assert.deepEqual(store.db.orders, []);
  store.db.account_controls = [{ user_id: buyer, suspended: true }];
  await assert.rejects(productConversation(store, buyer, chat));
  await assert.rejects(productConversation(store, seller, chat, { ...input, request_id: randomUUID() }));
});
