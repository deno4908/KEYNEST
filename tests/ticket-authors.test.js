import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DemoStore } from '../server/demo-store.js';
import { sellerConversation } from '../server/seller-conversations.js';
import { loadTicketAuthors } from '../server/ticket-authors.js';

test('refund ticket ownership does not impersonate its seller author and replies keep real admin/customer identities', async () => {
  const buyer = { id: randomUUID(), role: 'customer', name: 'Buyer name', avatar_url: '/buyer.webp', balance: 0 },
    seller = { id: randomUUID(), role: 'seller', name: 'Seller account', seller_name: 'Seller shop', avatar_url: '/seller.webp', email: 'private@example.test', password_hash: 'private' },
    admin = { id: randomUUID(), role: 'admin', name: 'Actual support name', avatar_url: '/admin.webp' };
  const item = { id: randomUUID(), seller_id: seller.id, name: 'Product', quantity: 1, price: 50000 };
  const order = { id: randomUUID(), number: 'KN-TICKET-AUTHOR', user_id: buyer.id, items: [item], status: 'processing', total: 50000, subtotal: 50000, paid_at: new Date().toISOString() };
  const store = { db: { users: [buyer, seller, admin], orders: [order], tickets: [], ledger: [] }, audit() {}, save() {} };
  await sellerConversation(store, seller.id, item.id, 'seller_refund', 'Seller cannot deliver this item');
  store.db.tickets[0].messages = [{ id: 'legacy-outcome', role: 'admin', body: 'Seller cannot deliver this item', created_at: null }];
  const ticket = DemoStore.prototype.tickets.call(store, buyer.id)[0];
  assert.equal(ticket.user_id, buyer.id);
  assert.deepEqual(ticket.initial_author, { name: 'Seller shop', role: 'seller', avatar_url: '/seller.webp' });
  assert.equal(JSON.stringify(ticket.initial_author).includes('private'), false);
  assert.equal(ticket.messages[0].author, null, 'legacy outcome without an author ID must not invent an admin identity');
  assert.deepEqual(DemoStore.prototype.tickets.call(store, seller.id), [], 'author metadata never changes ticket ownership');
  DemoStore.prototype.replyTicket.call(store, ticket.id, 'Support investigated this refund', admin.id);
  DemoStore.prototype.addTicketMessage.call(store, buyer.id, ticket.id, 'Buyer follow-up information');
  const updated = DemoStore.prototype.tickets.call(store, buyer.id)[0];
  assert.equal(updated.initial_author.name, 'Seller shop');
  assert.deepEqual(updated.messages.slice(-2).map(message => [message.author.name, message.author.role]), [['Actual support name', 'admin'], ['Buyer name', 'customer']]);
});

test('Supabase author decoration reads only authorized ticket IDs and selected public profile fields', async () => {
  const seen = [];
  const tables = { tickets: [{ id: 'allowed-ticket', user_id: 'buyer', refund_item_id: 'item' }],
    ticket_messages: [{ id: 'message', author_id: 'admin' }], seller_disputes: [{ ticket_id: 'allowed-ticket', requested_by: 'seller', seller_id: 'seller' }],
    profiles: [{ id: 'buyer', name: 'Buyer' }, { id: 'seller', name: 'Seller', seller_name: 'Shop' }, { id: 'admin', name: 'Named admin' }] };
  const store = { query: async result => result, client: { from(table) { return { select(fields) { return { in(column, values) {
    seen.push({ table, fields, column, values }); return tables[table];
  } }; } }; } } };
  const result = await loadTicketAuthors(store, [{ id: 'allowed-ticket', messages: [{ id: 'message', role: 'admin', body: 'Reply', created_at: new Date().toISOString() }] }]);
  assert.equal(result[0].initial_author.name, 'Shop');
  assert.equal(result[0].messages[0].author.name, 'Named admin');
  for (const query of seen.filter(query => query.table !== 'profiles')) assert.deepEqual(query.values, ['allowed-ticket']);
  assert.equal(seen.find(query => query.table === 'profiles').fields, 'id,name,seller_name,avatar_url');
});
