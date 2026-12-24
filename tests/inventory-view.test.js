import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { randomUUID } from 'node:crypto';
import { createClient } from '@supabase/supabase-js';
import { SupabaseStore } from '../server/supabase-store.js';
import { inventoryViewRouter } from '../server/inventory-view.js';
import { encrypt } from '../server/security.js';
import { SELLER_TERMS_VERSION } from '../shared/seller-terms.js';

async function fixture(t, hosted = false) {
  const admin = { id: randomUUID(), role: 'admin' }, seller = { id: randomUUID(), role: 'seller', seller_terms_version: SELLER_TERMS_VERSION };
  const outsider = { ...seller, id: randomUUID() }, buyer = { id: randomUUID(), role: 'customer' };
  const variant = { id: randomUUID(), unlimited: false, delivery: 'key' }, shared = { id: randomUUID(), unlimited: true, delivery: 'key' };
  const otherVariant = { id: randomUUID(), unlimited: false, delivery: 'key' }, value = 'DEMO-ONLY-ACCOUNT\npassword: sample-value';
  const key = '7'.repeat(64), files = [
    { id: randomUUID(), variant_id: variant.id, secret: encrypt(value, key), secret_hash: 'private-hash' },
    { id: randomUUID(), variant_id: variant.id, secret: encrypt('ASSIGNED-DEMO', key), order_id: randomUUID(), item_id: randomUUID() },
    { id: randomUUID(), variant_id: otherVariant.id, secret: encrypt('OTHER-DEMO', key) },
  ];
  const products = [{ seller_id: seller.id, variants: [variant, shared] }, { seller_id: outsider.id, variants: [otherVariant] }];
  const audits = [], requests = [];
  const store = Object.create(SupabaseStore.prototype);
  store.key = key; store.audit = async (...row) => { audits.push(row); };
  if (!hosted) {
    store.db = { products, inventory: files, sharedKeys: { [shared.id]: encrypt('SHARED-DEMO', key) } };
    store.inventory = async (id, f) => {
      const rows = files.filter(row => row.variant_id === id && (f.state === 'all' || (f.state === 'assigned' ? !!row.order_id : !row.order_id)));
      return { total: rows.length, page: f.page, page_size: f.page_size, items: rows.slice((f.page - 1) * f.page_size, f.page * f.page_size) };
    };
  } else {
    store.client = createClient('https://inventory-test.invalid', 'test-key', {
      auth: { persistSession: false, autoRefreshToken: false }, global: { fetch: async input => {
        const url = new URL(input); requests.push(url);
        const table = url.pathname.split('/').at(-1), vid = url.searchParams.get(table === 'variants' ? 'id' : 'variant_id')?.slice(3);
        let data;
        if (table === 'variants') {
          const product = products.find(p => p.variants.some(v => v.id === vid));
          data = { ...product.variants.find(v => v.id === vid), product: { seller_id: product.seller_id } };
        } else if (table === 'variant_shared_keys') data = url.searchParams.get('select') === 'secret' ? { secret: encrypt('SHARED-DEMO', key) } : { variant_id: shared.id };
        else if (table === 'inventory') {
          const id = url.searchParams.get('id')?.slice(3);
          const rows = files.filter(row => row.variant_id === vid && (!id || row.id === id));
          data = id ? (rows[0] || null) : rows.map(({ id, variant_id, order_id, item_id }) => ({ id, variant_id, order_id, item_id }));
        } else assert.fail(`Unexpected table ${table}`);
        return Response.json(data, { headers: { 'Content-Range': '0-1/2' } });
      } },
    });
  }
  const app = express(); app.use(express.json());
  const users = { admin, seller, outsider, buyer };
  app.use(inventoryViewRouter({ store, auth: (req, res, next) => {
    req.user = users[req.get('X-Fixture-User')]; if (!req.user) return res.sendStatus(401); next();
  }, limiter: () => (req, res, next) => next() }));
  app.use((e, req, res, next) => res.status(e.status || (e.name === 'ZodError' ? 400 : 503)).json({ error: 'Selected error' }));
  const server = app.listen(0, '127.0.0.1'); await new Promise(r => server.once('listening', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const request = async (path, user = 'seller', body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: body ? 'POST' : 'GET',
      headers: { 'X-Fixture-User': user, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, cache: res.headers.get('cache-control'), data: await res.json().catch(() => null) };
  };
  return { request, store, variant, shared, files, value, audits, requests, seller, admin };
}

for (const hosted of [false, true]) test(`${hosted ? 'Supabase' : 'demo'} inventory authorizes before reading secrets and audits scoped reveals`, async t => {
  const f = await fixture(t, hosted), path = `/seller/variants/${f.variant.id}/inventory`;
  for (const user of ['buyer', 'outsider', 'admin']) assert.equal((await f.request(path, user)).status, 403);
  assert.equal((await f.request(path, 'missing')).status, 401);
  const list = await f.request(`${path}?state=all&page=1&page_size=1`);
  assert.equal(list.status, 200); assert.match(list.cache, /no-store/);
  assert.ok(list.data.items.every(row => Object.keys(row).sort().join() === 'id,state'));
  for (const privateValue of [f.value, f.files[0].secret, 'secret_hash', 'order_id', 'item_id']) assert.ok(!JSON.stringify(list.data).includes(privateValue));
  assert.equal(f.audits.length, 0, 'list does not decrypt or audit secret reads');
  assert.equal((await f.request(`${path}/${f.files[2].id}/reveal`, 'seller', {})).status, 404, 'entry in another variant is inaccessible');
  assert.equal((await f.request(`${path}/shared/reveal`, 'seller', {})).status, 404);
  const reveal = await f.request(`${path}/${f.files[0].id}/reveal`, 'seller', {});
  assert.equal(reveal.status, 200); assert.equal(reveal.data.value, f.value); assert.match(reveal.cache, /no-store/);
  assert.deepEqual(f.audits[0], [f.seller.id, 'view_inventory_entry', `${f.variant.id}:${f.files[0].id}`]);
  assert.ok(!JSON.stringify(f.audits).includes(f.value));
  assert.equal((await f.request(`/admin/variants/${f.variant.id}/inventory/${f.files[1].id}/reveal`, 'admin', {})).data.value, 'ASSIGNED-DEMO');
  const shared = `/seller/variants/${f.shared.id}/inventory`;
  assert.deepEqual((await f.request(shared)).data.items, [{ id: 'shared', state: 'shared' }]);
  assert.equal((await f.request(`${shared}/shared/reveal`, 'seller', {})).data.value, 'SHARED-DEMO');
  f.store.audit = async () => { throw new Error('Unavailable'); };
  assert.equal((await f.request(`${path}/${f.files[0].id}/reveal`, 'seller', {})).status, 503, 'no secret returned without audit');
  if (hosted) {
    assert.ok(f.requests.filter(url => url.pathname.endsWith('/inventory') && url.searchParams.has('id')).every(url => url.searchParams.has('variant_id') && url.searchParams.get('select') === 'secret'));
    assert.ok(f.requests.filter(url => url.pathname.endsWith('/variants')).every(url => !url.searchParams.get('select').includes('*')));
  }
});

test('inventory validates filters, body, current seller terms and corrupt stored ciphertext', async t => {
  const f = await fixture(t), path = `/seller/variants/${f.variant.id}/inventory`;
  for (const query of ['state=arbitrary', 'page=0', 'page_size=51', 'page=1.5', 'table=profiles']) assert.equal((await f.request(`${path}?${query}`)).status, 400);
  assert.equal((await f.request(`${path}/${f.files[0].id}/reveal`, 'seller', { user_id: f.admin.id })).status, 400);
  f.files[0].secret = 'broken-ciphertext';
  assert.equal((await f.request(`${path}/${f.files[0].id}/reveal`, 'seller', {})).status, 503);
  f.seller.seller_terms_version = 'obsolete';
  assert.equal((await f.request(path)).status, 403);
});
