import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { randomUUID } from 'node:crypto';
import { createActionVerification, moneyAction } from '../server/action-verification.js';
import { createMemoryNonceStore } from '../server/request-nonces.js';
import { SELLER_TERMS_VERSION } from '../shared/seller-terms.js';
import { createOperations } from '../server/operations.js';

async function fixture(t, options = {}) {
  let time = Date.now(), writes = 0, sends = 0, revoked = 0, factors = [], factorCalls = [];
  const uid = randomUUID(), sid = randomUUID(), nonceStore = options.nonceStore || createMemoryNonceStore(() => time);
  const payload = { amount: 50000, bank: 'VCB', account_number: '123456789', account_name: 'Test Seller', idempotency: randomUUID() };
  const serviceOptions = {
    config: { mode: 'supabase', encryption: 'c'.repeat(64), url: 'https://auth.example.invalid', anon: 'fake-public-key' },
    store: options.store || {}, clock: () => time, nonceStore, limiter: () => (req, res, next) => next(),
    makeAuthClient: () => ({ auth: {
      signInWithOtp: async value => { sends++; assert.equal(value.email, 'seller@example.test'); assert.equal(value.options.shouldCreateUser, false); return {}; },
      verifyOtp: async value => value.token === '123456'
        ? { data: { user: { id: uid }, session: { access_token: 'temporary-test-session' } } }
        : { data: {}, error: new Error('wrong') },
      signOut: async value => { assert.equal(value.scope, 'local'); revoked++; return {}; },
    }}),
    fetcher: async (url, init) => {
      factorCalls.push(String(url));
      assert.match(String(url), new RegExp(`/factors/${factors[0].id}/(challenge|verify)$`));
      if (String(url).endsWith('/challenge')) return Response.json({ id: 'test-challenge' });
      return JSON.parse(init.body).code === '654321' ? Response.json({ access_token: 'provider-verified-test-token' }) : new Response('{}', {status: 400});
    },
  };
  const services = [createActionVerification(serviceOptions), createActionVerification(serviceOptions)];
  const app = express(); app.use(express.json());
  app.use((req, res, next) => {
    // Trusted upstream Auth fixture; these headers are never used in production.
    req.user = { id: uid, role: req.headers['x-fixture-role'] || 'seller', seller_terms_version: SELLER_TERMS_VERSION };
    req.authUser = { id: uid, email: 'seller@example.test', email_confirmed_at: '2026-01-01T00:00:00Z', factors };
    req.authToken = `fixture.${Buffer.from(JSON.stringify({ sub: uid, session_id: req.headers['x-fixture-session'] || sid })).toString('base64url')}.fixture`;
    next();
  });
  let replica = 0;
  app.use((req, res, next) => services[replica++ % 2].guard(req, res, next));
  app.use('/auth/action-verification', services[0].router);
  app.post('/seller/withdrawals', (req, res) => { writes++; res.json({ ok: true }); });
  app.post(['/admin/orders/:id/refund', '/admin/sellers/withdrawals/:id', '/order-chat/:id', '/thread-chat/:id/refunds'], (req, res) => { writes++; res.json({ ok: true }); });
  app.use((error, req, res, next) => res.status(error.status || 500).json({ error: error.message, code: error.code }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const request = (path, body, headers = {}) => fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const start = async (path = '/seller/withdrawals', body = payload, headers = {}) => {
    const response = await request('/auth/action-verification/start', { path, body }, headers);
    assert.equal(response.status, 200); return response.json();
  };
  const verify = async (challenge, path = '/seller/withdrawals', body = payload, headers = {}) => {
    const response = await request('/auth/action-verification/verify', { path, body, challenge, code: factors.length ? '654321' : '123456' }, headers);
    assert.equal(response.status, 200); return (await response.json()).proof;
  };
  return { request, start, verify, payload, stats: () => ({ writes, sends, revoked, factorCalls }),
    tick: ms => { time += ms; }, setFactors: value => { factors = value; } };
}

test('financial proof binds exact amount/destination/session, expires and consumes atomically across replicas', async t => {
  const f = await fixture(t);
  const denied = await f.request('/seller/withdrawals', f.payload);
  assert.equal(denied.status, 403); assert.equal((await denied.json()).code, 'ACTION_VERIFICATION_REQUIRED');
  assert.equal(f.stats().writes, 0);
  const pending = await f.start(); assert.equal(pending.method, 'email'); assert.match(pending.details.join(' '), /123456789/);
  assert.equal((await f.request('/auth/action-verification/verify', { path: '/seller/withdrawals', body: f.payload, challenge: pending.challenge, code: '000000' })).status, 400);
  const proof = await f.verify(pending.challenge);
  assert.equal(f.stats().revoked, 1, 'temporary email session is revoked, not delivered to the browser');
  for (const body of [{ ...f.payload, amount: 60000 }, { ...f.payload, account_number: '987654321' }, { ...f.payload, bank: 'OTHER' }])
    assert.equal((await f.request('/seller/withdrawals', body, { 'X-Action-Proof': proof })).status, 403);
  assert.equal((await f.request('/seller/withdrawals', f.payload, { 'X-Action-Proof': proof + 'ff' })).status, 403);
  assert.equal((await f.request('/seller/withdrawals', f.payload, { 'X-Action-Proof': proof, 'X-Fixture-Session': randomUUID() })).status, 403);
  // A send receipt must never be accepted as proof, even with valid encryption.
  assert.equal((await f.request('/seller/withdrawals', f.payload, { 'X-Action-Proof': pending.challenge })).status, 403);
  const results = await Promise.all([f.request('/seller/withdrawals', f.payload, { 'X-Action-Proof': proof }), f.request('/seller/withdrawals', f.payload, { 'X-Action-Proof': proof })]);
  assert.deepEqual(results.map(r => r.status).sort(), [200,403]); assert.equal(f.stats().writes, 1);
  assert.equal((await f.request('/seller/withdrawals', f.payload, { 'X-Action-Proof': proof })).status, 403);
  f.tick(2 * 60000);
  const next = await f.start(), expired = await f.verify(next.challenge);
  f.tick(120001);
  assert.equal((await f.request('/seller/withdrawals', f.payload, { 'X-Action-Proof': expired })).status, 403);
  assert.equal(f.stats().writes, 1);
});

test('refund/payout proofs require admin, reflect stored amount and reject a changed transaction or route', async t => {
  const oid = randomUUID(), wid = randomUUID();
  const order = { id: oid, number: 'KN-TEST', total: 100000, status: 'completed', user_id: randomUUID(), items: [{ refund_amount: 10000 }] };
  const withdrawal = { id: wid, amount: 50000, bank: 'VCB', account_number: '11111111', account_name: 'Stored seller', status: 'pending', user_id: randomUUID() };
  const store = { query: async q => q, client: { from: table => ({ select: () => ({ eq: (field, id) => ({ maybeSingle: async () => table === 'orders' && id === oid ? order : table === 'seller_withdrawals' && id === wid ? withdrawal : null }) }) }) } };
  const f = await fixture(t, { store }), headers = { 'X-Fixture-Role': 'admin' };
  const path = `/admin/orders/${oid}/refund`, body = { ticket_id: randomUUID(), method: 'wallet', reason: 'Confirmed refund test reason' };
  assert.equal((await f.request('/auth/action-verification/start', {path,body})).status,403);
  const pending = await f.start(path, body, headers);
  assert.match(pending.details.join(' '), /90[.,]000/);
  const proof = await f.verify(pending.challenge, path, body, headers);
  order.items[0].refund_amount = 20000;
  assert.equal((await f.request(path, body, { ...headers, 'X-Action-Proof': proof })).status,403);
  assert.equal(f.stats().writes,0);
  f.tick(120001);
  const payoutPath = `/admin/sellers/withdrawals/${wid}`, payoutBody = { status: 'paid', reference: 'TEST-BANK-TX', reason: 'Confirmed test payment' };
  const payout = await f.start(payoutPath, payoutBody, headers), payoutProof = await f.verify(payout.challenge, payoutPath, payoutBody, headers);
  assert.match(payout.details.join(' '), /11111111/);
  assert.equal((await f.request(path, body, { ...headers, 'X-Action-Proof': payoutProof })).status,403);
  assert.equal((await f.request(payoutPath, payoutBody, { ...headers, 'X-Action-Proof': payoutProof })).status,200);
});

test('verified MFA requires fresh owned Authenticator verification and never downgrades to email', async t => {
  const f = await fixture(t);
  const pendingEmail = await f.start();
  f.setFactors([{ id: randomUUID(), factor_type: 'totp', status: 'verified' }]);
  assert.equal((await f.request('/auth/action-verification/verify', { path: '/seller/withdrawals', body: f.payload, challenge: pendingEmail.challenge, code: '123456' })).status, 403);
  const pending = await f.start(); assert.equal(pending.method, 'totp'); assert.equal(f.stats().sends, 1);
  assert.equal((await f.request('/auth/action-verification/verify', { path: '/seller/withdrawals', body: f.payload, challenge: pending.challenge, code: '654321', factor_id: randomUUID() })).status, 403);
  assert.equal(f.stats().factorCalls.length, 0, 'a foreign factor never reaches the provider');
  const proof = await f.verify(pending.challenge);
  assert.equal(f.stats().factorCalls.length, 2);
  assert.equal((await f.request('/seller/withdrawals', f.payload, { 'X-Action-Proof': proof })).status, 200);
});

test('encoded/case/trailing-slash routes still require proof; unconfirmed email never reaches session admission', async () => {
  const id = '11111111-1111-4111-8111-111111111111';
  assert.equal(moneyAction(`/ADMIN/ORDERS/%31${id.slice(1)}/REFUND/`, {}), 'refund');
  assert.equal(moneyAction(`/order-chat/${id}`, { action: 'agree' }), 'agree');
  assert.equal(moneyAction(`/order-chat/${id}`, { action: 'refund' }), 'item-refund');
  assert.equal(moneyAction(`/order-chat/${id}`, { action: 'seller_refund' }), 'seller-item-refund');
  assert.equal(moneyAction(`/order-chat/${id}`, { action: 'message' }), null);
  assert.equal(moneyAction(`/admin/sellers/withdrawals/${id}`, { status: 'paid' }), 'payout');
  const operations = createOperations({ client: { rpc: () => assert.fail('Unconfirmed email reached DB admission') } });
  await assert.rejects(operations.authorize({ user: { id }, authUser: { email_confirmed_at: null } }, 'test'), error => error.code === 'EMAIL_VERIFICATION_REQUIRED');
});

test('item refund and counterparty agreement use their own permissions and bind the request generation', async t => {
  const id = randomUUID(), path = `/order-chat/${id}`, agreement = { action: 'agree', body: '' };
  const conversation = { item_id: id, name: 'Test item', order_number: 'KN-TEST', refund_amount: 50000,
    dispute: { order_id: randomUUID(), item_id: id, requested_by: randomUUID(), created_at: new Date().toISOString(), status: 'open', can_agree: false, can_resolve: true } };
  const store = { query: async q => q, client: { rpc: async (name, args) => { assert.equal(name, 'seller_conversation'); assert.equal(args.p_action, 'read'); return conversation; } } };
  const f = await fixture(t, { store });
  assert.equal((await f.request('/auth/action-verification/start', { path, body: agreement })).status,403);
  assert.equal(f.stats().sends,0);
  conversation.dispute.can_agree = true;
  const pending = await f.start(path, agreement), proof = await f.verify(pending.challenge, path, agreement);
  conversation.dispute.created_at = new Date(Date.now() + 1000).toISOString();
  assert.equal((await f.request(path, agreement, { 'X-Action-Proof': proof })).status,403);
  f.tick(120001);
  const refund = { action: 'refund', body: 'Administrator confirmed item refund' }, admin = { 'X-Fixture-Role': 'admin' };
  assert.equal((await f.request('/auth/action-verification/start', { path, body: refund })).status,403);
  const next = await f.start(path, refund, admin), grant = await f.verify(next.challenge, path, refund, admin);
  assert.equal((await f.request(path, refund, { ...admin, 'X-Action-Proof': grant })).status,200);
  assert.equal(f.stats().writes,1);
});

test('direct seller refunds require verified ownership, bind the amount/reason/session and consume proof once', async t => {
  const id = randomUUID(), path = `/order-chat/${id}`, body = { action: 'seller_refund', body: 'Seller confirms a faulty delivered product' };
  const conversation = { item_id: id, name: 'Test item', order_number: 'KN-DIRECT', refund_amount: 50000,
    viewer_role: 'seller', can_seller_refund: true, dispute: null };
  const store = { query: async q => q, client: { rpc: async (name, args) => {
    assert.equal(name, 'seller_conversation'); assert.equal(args.p_action, 'read'); return conversation;
  } } };
  const f = await fixture(t, { store });
  assert.equal((await f.request(path, body)).status, 403);
  for (const role of ['customer', 'admin']) assert.equal((await f.request('/auth/action-verification/start', { path, body }, { 'X-Fixture-Role': role })).status, 403);
  for (const field of ['can_seller_refund', 'viewer_role']) {
    const original = conversation[field]; conversation[field] = field === 'viewer_role' ? 'customer' : false;
    assert.equal((await f.request('/auth/action-verification/start', { path, body })).status, 403); conversation[field] = original;
  }
  const pending = await f.start(path, body), proof = await f.verify(pending.challenge, path, body);
  assert.match(pending.title, /hoàn tiền cho người mua/); assert.match(pending.details.join(' '), /50[.,]000/);
  assert.equal((await f.request(path, { ...body, body: 'Changed refund reason after confirmation' }, { 'X-Action-Proof': proof })).status, 403);
  assert.equal((await f.request(path, body, { 'X-Action-Proof': proof, 'X-Fixture-Session': randomUUID() })).status, 403);
  conversation.refund_amount++;
  assert.equal((await f.request(path, body, { 'X-Action-Proof': proof })).status, 403);
  conversation.refund_amount--;
  conversation.can_seller_refund = false;
  assert.equal((await f.request(path, body, { 'X-Action-Proof': proof })).status, 403);
  conversation.can_seller_refund = true;
  const results = await Promise.all([f.request(path, body, { 'X-Action-Proof': proof }), f.request(path, body, { 'X-Action-Proof': proof })]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 403]); assert.equal(f.stats().writes, 1);
});

test('batch warranty refund proof binds every selected item, warranty deadline, reason and current session', async t => {
  const id=randomUUID(),a=randomUUID(),b=randomUUID(),path=`/thread-chat/${id}/refunds`;
  const body={action:'refund',item_ids:[a,b],reason:'Seller confirms warranty refund for selected products',request_id:randomUUID()};
  const conversation={viewer_role:'seller',items:[{id:a,name:'First',order_number:'KN-A',amount:10000,warranty_expires_at:'2099-01-01T00:00:00Z',can_refund:true,dispute:null},{id:b,name:'Second',order_number:'KN-B',amount:20000,warranty_expires_at:'2099-01-01T00:00:00Z',can_refund:true,dispute:null}]};
  const store={query:async q=>q,client:{rpc:async name=>{assert.equal(name,'thread_conversation');return conversation;}}};
  const f=await fixture(t,{store});
  assert.equal((await f.request(path,body)).status,403);
  for(const role of ['admin','customer'])assert.equal((await f.request('/auth/action-verification/start',{path,body},{'X-Fixture-Role':role})).status,403);
  const pending=await f.start(path,body),proof=await f.verify(pending.challenge,path,body);
  assert.ok(pending.details.join(' ').includes('KN-A'));assert.ok(pending.details.join(' ').includes('KN-B'));
  for(const changed of [{...body,item_ids:[a]},{...body,reason:'Changed reason after authenticating'},{...body,request_id:randomUUID()}])assert.equal((await f.request(path,changed,{'X-Action-Proof':proof})).status,403);
  conversation.items[1].amount++;
  assert.equal((await f.request(path,body,{'X-Action-Proof':proof})).status,403);conversation.items[1].amount--;
  conversation.items[1].warranty_expires_at='2099-02-01T00:00:00Z';
  assert.equal((await f.request(path,body,{'X-Action-Proof':proof})).status,403);conversation.items[1].warranty_expires_at='2099-01-01T00:00:00Z';
  conversation.items[1].can_refund=false;assert.equal((await f.request(path,body,{'X-Action-Proof':proof})).status,409);conversation.items[1].can_refund=true;
  assert.equal((await f.request(path,body,{'X-Action-Proof':proof,'X-Fixture-Session':randomUUID()})).status,403);
  const result=await Promise.all([f.request(path,body,{'X-Action-Proof':proof}),f.request(path,body,{'X-Action-Proof':proof})]);
  assert.deepEqual(result.map(row=>row.status).sort(),[200,403]);assert.equal(f.stats().writes,1);
});
