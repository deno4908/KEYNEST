import test from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '@supabase/supabase-js';
import { SupabaseStore } from '../server/supabase-store.js';
import { orderChatConversation, sellerConversation } from '../server/seller-conversations.js';

test('chat authorizes before looking up current participant names/photos and returns only public identity fields', async () => {
  const profiles = [{ id: 'buyer', name: 'Current buyer', avatar_url: '/api/media/buyer.webp', email: 'private@example.test', balance: 100 },
    { id: 'seller', name: 'Seller account', seller_name: 'Current shop', avatar_url: '/api/media/seller.webp', email: 'private-shop@example.test' }];
  let allowed = true; const calls = [];
  const store = Object.create(SupabaseStore.prototype);
  store.client = createClient('https://chat-identities.invalid', 'test-key', {
    auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: async input => {
      const url = new URL(input); calls.push(url);
      const table = url.pathname.split('/').at(-1);
      if (table === 'seller_conversation') return Response.json(allowed ? { seller_name: 'Old shop snapshot', messages: [] } : { code: '42501', message: 'Access denied' }, { status: allowed ? 200 : 403 });
      if (table === 'order_items') return Response.json({ seller_id: 'seller', order: { user_id: 'buyer' } });
      assert.equal(table, 'profiles'); return Response.json(profiles);
    } },
  });
  const result = await orderChatConversation(store, 'viewer', 'item');
  assert.deepEqual(result.participants, { customer: { name: 'Current buyer', avatar_url: '/api/media/buyer.webp' }, seller: { name: 'Current shop', avatar_url: '/api/media/seller.webp' } });
  assert.equal(result.seller_name, 'Current shop');
  assert.equal(calls.length, 3); assert.ok(calls[0].pathname.endsWith('/rpc/seller_conversation'));
  assert.equal(calls[2].searchParams.get('select'), 'id,name,seller_name,avatar_url');
  assert.equal(calls[2].searchParams.get('id'), 'in.(buyer,seller)');
  assert.ok(!JSON.stringify(result).includes('private@')); assert.ok(!JSON.stringify(result).includes('balance'));
  profiles[0].avatar_url = null; profiles[1].seller_name = 'Renamed shop';
  const updated = await orderChatConversation(store, 'viewer', 'item');
  assert.equal(updated.participants.customer.avatar_url, null); assert.equal(updated.participants.seller.name, 'Renamed shop');
  allowed = false; calls.length = 0;
  await assert.rejects(orderChatConversation(store, 'outsider', 'item')); assert.equal(calls.length, 1, 'no profile query after denied RPC');
});

test('seller refund uses its service RPC and fails closed if migration is absent', async () => {
  const commands = [], store = { client: { rpc: async (name, args) => {
    commands.push([name, args]); return { error: { code: 'PGRST202' } };
  } }, query: () => assert.fail('Missing migration must not use a fallback') };
  await assert.rejects(sellerConversation(store, 'seller', 'item', 'seller_refund', 'Confirmed refund reason'), e => e.status === 503);
  assert.deepEqual(commands, [['refund_seller_item', { p_actor: 'seller', p_item: 'item', p_reason: 'Confirmed refund reason' }]]);
});
