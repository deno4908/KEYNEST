import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { sellerConversation } from '../server/seller-conversations.js';

function fixture() {
  const buyer = { id: randomUUID(), role: 'customer', balance: 100 }, seller = { id: randomUUID(), role: 'seller' },
    other = { id: randomUUID(), role: 'seller' }, admin = { id: randomUUID(), role: 'admin' };
  const item = { id: randomUUID(), seller_id: seller.id, name: 'Direct refund test', quantity: 1, price: 100000, delivered_at: new Date().toISOString() };
  const sibling = { ...item, id: randomUUID() };
  const order = { id: randomUUID(), number: 'KN-DEMO-REFUND', user_id: buyer.id, items: [item, sibling], status: 'completed', total: 199999, subtotal: 200000, paid_at: new Date().toISOString() };
  const store = { db: { users: [buyer, seller, other, admin], orders: [order], tickets: [], ledger: [] }, audit() {}, save() {} };
  return { store, buyer, seller, other, admin, order, item, sibling };
}

test('direct seller refund credits only its item once and never fabricates buyer agreement', async () => {
  const { store, buyer, seller, item, sibling } = fixture();
  const expected = (await sellerConversation(store, seller.id, item.id)).refund_amount;
  const done = await sellerConversation(store, seller.id, item.id, 'seller_refund', 'Seller confirms the product cannot be activated');
  assert.equal(done.dispute.status, 'refunded'); assert.equal(done.dispute.requested_by, seller.id);
  assert.equal(done.dispute.agreed_by, undefined); assert.equal(done.can_seller_refund, false);
  assert.equal(buyer.balance, 100 + expected); assert.equal(sibling.refunded_at, undefined);
  await assert.rejects(sellerConversation(store, seller.id, item.id, 'seller_refund', 'Repeated refund must fail'));
  assert.equal(store.db.ledger.length, 1); assert.equal(buyer.balance, 100 + expected);
});

test('buyer, admin, another seller and ineligible item cannot use the direct seller action', async () => {
  const f = fixture(), reason = 'Confirmed seller refund reason';
  for (const actor of [f.buyer, f.admin, f.other]) await assert.rejects(sellerConversation(f.store, actor.id, f.item.id, 'seller_refund', reason));
  await assert.rejects(sellerConversation(f.store, f.seller.id, f.item.id, 'seller_refund', 'short'));
  f.item.seller_settled_at = new Date().toISOString();
  await assert.rejects(sellerConversation(f.store, f.seller.id, f.item.id, 'seller_refund', reason));
  delete f.item.seller_settled_at;
  f.item.delivered_at = new Date(Date.now() - 49 * 3600000).toISOString();
  await assert.rejects(sellerConversation(f.store, f.seller.id, f.item.id, 'seller_refund', reason));
  assert.equal(f.store.db.ledger.length, 0); assert.equal(f.buyer.balance, 100);
});
