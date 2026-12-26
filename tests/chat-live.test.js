import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as httpServer } from 'node:http';
import { WebSocket } from 'ws';
import { createChatLive } from '../server/chat-live.js';
import { SELLER_TERMS_VERSION } from '../shared/seller-terms.js';

process.env.NODE_ENV = 'test';
process.env.APP_MODE = 'demo';
process.env.APP_ORIGIN = 'http://127.0.0.1:5173';
const dir = mkdtempSync(join(tmpdir(), 'keynest-chat-live-'));
process.env.DEMO_DATA_PATH = join(dir, 'store.json');
const { createServer, store, chatLive } = await import('../server/index.js');
const origin = process.env.APP_ORIGIN;

function observe(ws) {
  const messages = [], listeners = new Set();
  ws.on('message', value => {
    const message = JSON.parse(value.toString());
    messages.push(message);
    for (const listener of listeners) listener();
  });
  return {
    ws, messages,
    wait(predicate, from = 0) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { listeners.delete(check); reject(new Error('Timed out waiting for socket event')); }, 4000);
        const check = () => {
          const found = messages.slice(from).find(predicate);
          if (found) { clearTimeout(timer); listeners.delete(check); resolve(found); }
        };
        listeners.add(check); check();
      });
    },
    async send(input) {
      const id = randomUUID();
      ws.send(JSON.stringify({ id, input }));
      return this.wait(message => message.id === id);
    },
  };
}
const ready = ws => new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
const snapshot = stream => stream.messages.find(message => message.type === 'snapshot').data;
const denied = ws => new Promise((resolve, reject) => {
  ws.once('unexpected-response', (request, response) => { response.resume(); ws.terminate(); resolve(response.statusCode); });
  ws.on('error', () => {});
  ws.once('open', () => { ws.terminate(); reject(new Error('Unexpected upgrade')); });
});

test('real HTTP authentication and bidirectional order/support WebSocket delivery', async t => {
  const server = createServer().listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const sockets = [];
  t.after(async () => {
    for (const stream of sockets) stream.ws.terminate();
    chatLive.close();
    await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  async function request(path, body, cookie = '', requestOrigin = origin) {
    const response = await fetch(`${base}/api${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { Origin: requestOrigin, 'X-App-Request': 'keynest', 'Content-Type': 'application/json', Cookie: cookie },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, data: await response.json(),
      cookie: response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ') };
  }
  const login = email => request('/auth/login', { email, password: email.startsWith('admin@') ? 'Admin123!' : email.startsWith('student@') ? 'Student123!' : 'Seller123!' });
  const buyer = store.db.users.find(user => user.email === 'student@keynest.local');
  const seller = store.register('live-seller@example.test', 'Seller123!', 'Live seller');
  store.updateProfile(seller.id, { role: 'seller', seller_name: 'Current shop', avatar_url: '/api/media/seller.webp', seller_terms_version: SELLER_TERMS_VERSION });
  store.updateProfile(buyer.id, { name: 'Current buyer', avatar_url: '/api/media/buyer.webp' });
  const outsider = store.register('live-outsider@example.test', 'Seller123!', 'Other customer');
  const buyerSession = await login(buyer.email), sellerSession = await login(seller.email),
    outsiderSession = await login(outsider.email), adminSession = await login('admin@keynest.local');
  const itemId = randomUUID(), otherItem = randomUUID(), orderId = randomUUID();
  const order = { id: orderId, number: 'LIVE-ORDER', user_id: buyer.id, status: 'processing',
    paid_at: new Date().toISOString(), created_at: new Date().toISOString(), total: 100000, subtotal: 100000,
    items: [{ id: itemId, seller_id: seller.id, seller_name: seller.name, name: 'Live product', variant_name: 'Test', price: 100000, quantity: 1 }] };
  store.db.orders.push(order, { ...order, id: randomUUID(), items: [{ ...order.items[0], id: otherItem }] });
  store.save();
  const issue = (topic, cookie) => request('/chat/live-ticket', { topic }, cookie);
  const connect = async (topic, cookie) => {
    const ticket = await issue(topic, cookie);
    assert.equal(ticket.status, 200);
    const stream = observe(new WebSocket(`${base.replace('http:', 'ws:')}/api/chat/live`,
      ['keynest-chat', `ticket.${ticket.data.ticket}`], { origin }));
    sockets.push(stream);
    await ready(stream.ws);
    await stream.wait(message => message.type === 'snapshot');
    return stream;
  };
  await t.test('unauthenticated, foreign-origin and unrelated conversation access fail', async () => {
    assert.equal((await issue(`order:${itemId}`, '')).status, 401);
    assert.equal((await request('/chat/live-ticket', { topic: `order:${itemId}` }, buyerSession.cookie, 'https://evil.test')).status, 403);
    assert.equal((await issue(`order:${itemId}`, outsiderSession.cookie)).status, 403);
    assert.equal((await issue('seller-support', buyerSession.cookie)).status, 403);
    assert.equal((await issue('order:invalid', buyerSession.cookie)).status, 400);
    assert.equal(await denied(new WebSocket(`${base.replace('http:', 'ws:')}/api/chat/live`, ['keynest-chat'], { origin })), 401);
  });
  const buyerStream = await connect(`order:${itemId}`, buyerSession.cookie);
  const sellerStream = await connect(`order:${itemId}`, sellerSession.cookie);
  const otherStream = await connect(`order:${otherItem}`, buyerSession.cookie);
  await t.test('HTTP and live snapshots use the same current buyer and seller identities', async () => {
    const expected = { customer: { name: 'Current buyer', avatar_url: '/api/media/buyer.webp' }, seller: { name: 'Current shop', avatar_url: '/api/media/seller.webp' } };
    assert.deepEqual(snapshot(buyerStream).participants, expected);
    assert.deepEqual(snapshot(sellerStream).participants, expected);
    assert.deepEqual((await request(`/order-chat/${itemId}`, undefined, sellerSession.cookie)).data.participants, expected);
    assert.equal(snapshot(buyerStream).seller_name, 'Current shop');
  });
  await t.test('authenticated conversation presence shows the actual counterparty without leaking user IDs', async () => {
    sellerStream.ws.send(JSON.stringify({ type: 'presence', active: true }));
    buyerStream.ws.send(JSON.stringify({ type: 'presence', active: true }));
    const incoming = await buyerStream.wait(message => message.type === 'presence' && message.data.seller.online);
    await sellerStream.wait(message => message.type === 'presence' && message.data.customer.online);
    assert.equal(incoming.topic, `order:${itemId}`);
    assert.deepEqual(Object.keys(incoming.data.seller).sort(), ['last_seen_at', 'online']);
    assert.ok(!JSON.stringify(incoming.data).includes(seller.id));
    assert.ok(!JSON.stringify(incoming.data).includes(buyer.id));
  });
  await t.test('tickets are single-use and upgrades check Origin independently', async () => {
    const ticket = await issue(`order:${itemId}`, buyerSession.cookie);
    const url = `${base.replace('http:', 'ws:')}/api/chat/live`;
    const protocols = ['keynest-chat', `ticket.${ticket.data.ticket}`];
    assert.equal(await denied(new WebSocket(url, protocols, { origin: 'https://evil.test' })), 403);
    const socket = new WebSocket(url, protocols, { origin });
    sockets.push({ ws: socket }); await ready(socket);
    assert.equal(await denied(new WebSocket(url, protocols, { origin })), 401);
    socket.terminate();
  });
  const first = { action: 'message', body: 'Buyer to seller over WebSocket', request_id: randomUUID() };
  const sellerInbox = await connect('inbox', sellerSession.cookie), outsiderInbox = await connect('inbox', outsiderSession.cookie);
  await t.test('prepurchase HTTP opening and real socket rooms isolate buyers and return immediate receipt counters', async () => {
    const product = { id: randomUUID(), seller_id: seller.id, active: true, review_status: 'approved', name: 'Before purchase', slug: 'before-purchase' };
    store.db.products.push(product); store.save();
    const ordersBefore = store.db.orders.length;
    const opened = await request('/product-chat', { product_id: product.id }, buyerSession.cookie);
    assert.equal(opened.status, 200);
    const chat = opened.data.id;
    assert.equal((await request('/product-chat', { product_id: product.id, seller_id: outsider.id }, buyerSession.cookie)).status, 400);
    assert.equal((await issue(`product:${chat}`, outsiderSession.cookie)).status, 403);
    const customer = await connect(`product:${chat}`, buyerSession.cookie), merchant = await connect(`product:${chat}`, sellerSession.cookie);
    const input = { action: 'message', body: 'Question without checkout', request_id: randomUUID() };
    assert.equal((await customer.send(input)).type, 'result');
    await merchant.wait(message => message.type === 'snapshot' && message.data.messages.some(row => row.body === input.body));
    const alert = await sellerInbox.wait(message => message.type === 'snapshot' && message.data.chat_alerts.some(row => row.preview === input.body));
    assert.deepEqual(alert.data.chat_alerts.find(row => row.preview === input.body), {
      id: `product-chat:${store.db.product_chat_messages.find(row => row.request_id === input.request_id).id}`, kind: 'thread', conversation_id: store.db.chat_threads.find(row=>row.buyer_id===buyer.id&&row.seller_id===seller.id).id,
      context: 'Tư vấn & hỗ trợ đơn hàng', sender_name: buyer.name, sender_avatar: buyer.avatar_url, preview: input.body,
      created_at: store.db.notifications.find(row => row.id === `product-chat:${store.db.product_chat_messages.find(row => row.request_id === input.request_id).id}`).created_at,
    });
    const mid = store.db.product_chat_messages.find(row => row.request_id === input.request_id).id;
    assert.equal((await request('/notifications?chat_counts=1', undefined, sellerSession.cookie)).data.product_chat_unread[chat], 1);
    assert.equal((await request(`/product-chat/${chat}/read`, { message_ids: [mid] }, outsiderSession.cookie)).status, 403);
    const receipt = await request(`/product-chat/${chat}/read`, { message_ids: [mid] }, sellerSession.cookie);
    assert.equal(receipt.status, 200); assert.equal(receipt.data.inbox.product_chat_unread[chat], undefined);
    assert.equal(receipt.data.inbox.unread_count >= 0, true);
    await sellerInbox.wait(message => message.type === 'snapshot' && message.data.product_chat_unread[chat] === undefined && !message.data.chat_alerts.some(row => row.conversation_id === chat), sellerInbox.messages.length - 1);
    assert.equal(store.db.orders.length, ordersBefore);
    customer.ws.terminate(); merchant.ws.terminate();
  });
  await t.test('messages persist, reach both peers with their own permissions and stay in their room', async () => {
    assert.equal((await buyerStream.send(first)).type, 'result');
    const received = await sellerStream.wait(message => message.type === 'snapshot' && message.data.messages.some(row => row.body === first.body));
    await sellerInbox.wait(message => message.type === 'snapshot' && message.data.chat_alerts.some(row => row.preview === first.body && row.kind === 'thread' && row.conversation_id === store.db.chat_threads.find(t=>t.buyer_id===buyer.id&&t.seller_id===seller.id).id));
    assert.ok(outsiderInbox.messages.every(message => message.type !== 'snapshot' || message.data.chat_alerts.length === 0));
    assert.equal(received.data.viewer_role, 'seller');
    assert.equal(buyerStream.messages.at(-2).data.viewer_role, 'customer');
    assert.equal((await buyerStream.send(first)).type, 'result');
    assert.equal(store.db.seller_chat_messages.filter(message => message.request_id === first.request_id).length, 1);
    assert.equal((await sellerStream.send({ ...first, body: 'Seller replies immediately', request_id: randomUUID() })).type, 'result');
    await buyerStream.wait(message => message.type === 'snapshot' && message.data.messages.some(row => row.body === 'Seller replies immediately'));
    assert.ok(otherStream.messages.every(message => message.type !== 'snapshot' || message.data.messages.length === 0));
  });
  await t.test('HTTP read receipts and shared inbox counters isolate participants and new messages', async () => {
    const messages = store.db.seller_chat_messages.filter(row => row.item_id === itemId && row.author_id === seller.id).map(row => row.id);
    const feed = () => request('/notifications?unread=1&page_size=8&chat_counts=1', undefined, buyerSession.cookie);
    const unrelated = { id: `order:receipt-${randomUUID()}`, user_id: buyer.id, title: 'Order status', href: `/orders/${orderId}`, created_at: new Date().toISOString(), read_at: null };
    store.db.notifications.push(unrelated);
    const before = (await feed()).data.unread_count;
    assert.equal((await feed()).data.order_chat_unread[itemId], messages.length);
    for (const cookie of [outsiderSession.cookie, adminSession.cookie])
      assert.equal((await request(`/order-chat/${itemId}/read`, { message_ids: messages }, cookie)).status, 403);
    assert.equal((await request(`/order-chat/${itemId}/read`, { message_ids: messages }, buyerSession.cookie, 'https://foreign.invalid')).status, 403);
    assert.equal((await request(`/order-chat/${itemId}/read`, { message_ids: messages, user_id: outsider.id }, buyerSession.cookie)).status, 400);
    assert.equal((await request(`/order-chat/${otherItem}/read`, { message_ids: messages }, buyerSession.cookie)).status, 403);
    const read = await request(`/order-chat/${itemId}/read`, { message_ids: messages }, buyerSession.cookie);
    assert.equal(read.status, 200); assert.equal(read.data.ok, true);
    assert.equal((await feed()).data.order_chat_unread[itemId], undefined);
    assert.equal((await feed()).data.unread_count, before - messages.length, 'header count drops by exactly the acknowledged message notifications');
    assert.equal(unrelated.read_at, null, 'an order update for the same order remains unread');
  });
  await t.test('one buyer/seller thread shares order and prepurchase history and delivers new messages both ways',async()=>{
    const opened=await request('/thread-chat',{item_id:itemId},buyerSession.cookie),thread=opened.data.id;
    assert.equal(opened.data.kind,'thread');
    assert.equal((await request('/thread-chat',{item_id:otherItem},sellerSession.cookie)).data.id,thread);
    assert.equal((await request('/thread-chat',{product_id:store.db.products.find(p=>p.slug==='before-purchase').id},buyerSession.cookie)).data.id,thread);
    assert.equal((await issue(`thread:${thread}`,outsiderSession.cookie)).status,403);
    const customer=await connect(`thread:${thread}`,buyerSession.cookie),merchant=await connect(`thread:${thread}`,sellerSession.cookie);
    const initial=snapshot(customer);
    assert.ok(initial.messages.some(m=>m.kind==='purchase'));assert.ok(initial.messages.some(m=>m.body==='Question without checkout'));
    assert.ok(initial.messages.some(m=>m.body==='Buyer to seller over WebSocket'));
    const input={action:'message',body:'Unified buyer message',request_id:randomUUID()};
    assert.equal((await customer.send(input)).type,'result');
    await merchant.wait(m=>m.type==='snapshot'&&m.data.messages.some(row=>row.body===input.body));
    assert.equal((await merchant.send({...input,body:'Unified seller reply',request_id:randomUUID()})).type,'result');
    await customer.wait(m=>m.type==='snapshot'&&m.data.messages.some(row=>row.body==='Unified seller reply'));
    await buyerStream.send({...first,body:'Old tab writing to the shared history',request_id:randomUUID()});
    await merchant.wait(m=>m.type==='snapshot'&&m.data.messages.some(row=>row.body==='Old tab writing to the shared history'));
    const count=store.db.chat_thread_messages.length;
    assert.equal((await customer.send({action:'refund',item_ids:[itemId],reason:'Cannot bypass HTTP confirmation',request_id:randomUUID()})).status,400);
    assert.equal(store.db.chat_thread_messages.length,count);
    customer.ws.terminate();merchant.ws.terminate();
  });
  await t.test('admin observers stay read-only and malformed commands do not write', async () => {
    const balances = JSON.stringify(store.db.users.map(user => [user.id, user.balance]));
    for (const action of ['agree', 'refund', 'seller_refund']) {
      const blocked = await connect(`order:${itemId}`, buyerSession.cookie);
      assert.equal((await blocked.send({ action, body: 'Must use the protected HTTP transaction flow' })).status, 403);
    }
    assert.equal(JSON.stringify(store.db.users.map(user => [user.id, user.balance])), balances);
    const admin = await connect(`order:${itemId}`, adminSession.cookie);
    assert.equal(snapshot(admin).can_message, false);
    const count = store.db.seller_chat_messages.length;
    assert.equal((await admin.send({ ...first, request_id: randomUUID() })).status, 403);
    assert.equal((await buyerStream.send({ action: 'message', body: 'x'.repeat(3001), request_id: randomUUID() })).status, 400);
    assert.equal(store.db.seller_chat_messages.length, count);
  });
  await t.test('HTTP writes still notify sockets and reconnect restores missed history', async () => {
    const response = await request(`/order-chat/${itemId}`, { ...first, body: 'Legacy HTTP client', request_id: randomUUID() }, buyerSession.cookie);
    assert.equal(response.status, 200);
    await sellerStream.wait(message => message.type === 'snapshot' && message.data.messages.some(row => row.body === 'Legacy HTTP client'));
    sellerStream.ws.terminate();
    await buyerStream.send({ ...first, body: 'Sent while seller offline', request_id: randomUUID() });
    const reconnected = await connect(`order:${itemId}`, sellerSession.cookie);
    assert.ok(snapshot(reconnected).messages.some(row => row.body === 'Sent while seller offline'));
  });
  await t.test('support conversations push both ways and never expose another customer tickets', async () => {
    const ticket = store.createTicket(buyer.id, { order_id: orderId, subject: 'Live support', message: 'Please help with order' });
    const customer = await connect('tickets', buyerSession.cookie);
    const merchant = await connect('seller-support', sellerSession.cookie);
    const unrelated = await connect('tickets', outsiderSession.cookie);
    assert.equal((await merchant.send({ id: ticket.id, body: 'Seller support answer' })).type, 'result');
    await customer.wait(message => message.type === 'snapshot' && message.data.some(row => row.messages.some(m => m.body === 'Seller support answer')));
    assert.equal((await customer.send({ id: ticket.id, body: 'Buyer support follow-up' })).type, 'result');
    await merchant.wait(message => message.type === 'snapshot' && message.data.some(row => row.messages.some(m => m.body === 'Buyer support follow-up')));
    assert.equal((await unrelated.send({ id: ticket.id, body: 'Try another customer ticket' })).status, 404);
    assert.ok(unrelated.messages.every(message => message.type !== 'snapshot' || message.data.length === 0));
  });
  await t.test('revoked sessions cannot receive later private messages or send new ones', async () => {
    const until = buyerStream.messages.length;
    for (const session of store.db.app_sessions) if (session.user_id === buyer.id) session.revoked_at = new Date().toISOString();
    const seller = await connect(`order:${itemId}`, sellerSession.cookie);
    await seller.send({ ...first, body: 'After buyer revocation', request_id: randomUUID() });
    await buyerStream.wait(message => message.type === 'error' && message.status === 401, until);
    assert.ok(!buyerStream.messages.slice(until).some(message => message.type === 'snapshot'));
    assert.equal((await issue(`order:${itemId}`, buyerSession.cookie)).status, 401);
  });
  await t.test('inbox transport cannot execute conversation writes', async () => {
    const count = store.db.seller_chat_messages.length;
    assert.equal((await sellerInbox.send({ action: 'message', body: 'Cannot send through inbox', request_id: randomUUID() })).status, 403);
    assert.equal(store.db.seller_chat_messages.length, count);
  });
});

test('transport bounds writes, renews idle sessions, and does not poll data while idle', async t => {
  let reads = 0, writes = 0;
  const hub = createChatLive({ origin, authorize: async () => ({ id: 'test-user' }),
    load: async () => { reads++; return []; }, command: async () => { writes++; },
    writeLimit: 2, lifetimeMs: 5000, heartbeatMs: 1000, ticketMs: 500 });
  const server = httpServer(); hub.attach(server); server.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const url = `ws://127.0.0.1:${server.address().port}/api/chat/live`;
  t.after(async () => { hub.close(); await new Promise(resolve => server.close(resolve)); });
  const ticket = await hub.issue('tickets', { id: 'test-user' }, {});
  const stream = observe(new WebSocket(url, ['keynest-chat', `ticket.${ticket.ticket}`], { origin }));
  await ready(stream.ws); await stream.wait(message => message.type === 'snapshot');
  const initialReads = reads;
  // Observe a real heartbeat. A 50 ms deadline tests scheduler contention
  // rather than idle database behavior on busy CI/developer machines.
  await stream.wait(message => message.type === 'heartbeat');
  assert.equal(reads, initialReads, 'heartbeats must not fetch conversations');
  await stream.send({ body: 'first' }); await stream.send({ body: 'second' });
  assert.equal((await stream.send({ body: 'third' })).status, 429);
  assert.equal(writes, 2);
  const closeCode = await new Promise(resolve => stream.ws.once('close', resolve));
  assert.equal(closeCode, 4000);
  const expired = await hub.issue('tickets', { id: 'test-user' }, {});
  await new Promise(resolve => setTimeout(resolve, 600));
  assert.equal(await denied(new WebSocket(url, ['keynest-chat', `ticket.${expired.ticket}`], { origin })), 401);
});

test('a committed command snapshot is reused without an extra history read', async t => {
  let reads = 0;
  const hub = createChatLive({ origin, authorize: async () => ({ id: 'snapshot-user' }),
    load: async () => { reads++; return { messages: [] }; },
    command: async () => ({ data: { messages: ['Committed message'] } }),
  });
  const server = httpServer(); hub.attach(server); server.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => { hub.close(); await new Promise(resolve => server.close(resolve)); });
  const ticket = await hub.issue('tickets', { id: 'snapshot-user' }, {});
  const stream = observe(new WebSocket(`ws://127.0.0.1:${server.address().port}/api/chat/live`, ['keynest-chat', `ticket.${ticket.ticket}`], { origin }));
  await ready(stream.ws); await stream.wait(message => message.type === 'snapshot');
  assert.equal(reads, 2);
  assert.equal((await stream.send({ body: 'Committed message' })).type, 'result');
  assert.equal(reads, 2);
  assert.deepEqual(stream.messages.filter(message => message.type === 'snapshot').at(-1).data.messages, ['Committed message']);
});

test('tickets supply authorized history early, Upgrade catches missed messages without duplicate session verification', async t => {
  let version = 1, reads = 0, checks = 0, revoked = false;
  let releaseCatchup;
  const catchup = new Promise(resolve => { releaseCatchup = resolve; });
  const user = { id: 'early-history-user' };
  const hub = createChatLive({ origin,
    authorize: async () => {
      checks++;
      if (revoked) throw Object.assign(new Error('Session revoked'), { status: 401 });
      return user;
    },
    load: async (topic, viewer) => { if (++reads === 2) await catchup; return { viewer: viewer.id, version }; },
    command: async () => {},
  });
  const server = httpServer(); hub.attach(server); server.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => { hub.close(); await new Promise(resolve => server.close(resolve)); });
  const ticket = await hub.issue('tickets', user, {});
  assert.deepEqual(ticket.initial, { viewer: user.id, version: 1 });
  assert.equal(reads, 1, 'initial history reuses the existing ownership read');
  version = 2; // Another participant wrote after the HTTP response, before Upgrade.
  const stream = observe(new WebSocket(`ws://127.0.0.1:${server.address().port}/api/chat/live`,
    ['keynest-chat', `ticket.${ticket.ticket}`], { origin }));
  await ready(stream.ws);
  await stream.wait(message => message.type === 'ready');
  assert.ok(!stream.messages.some(message => message.type === 'snapshot'), 'the authenticated ready signal does not wait for another database history read');
  releaseCatchup();
  const first = await stream.wait(message => message.type === 'snapshot');
  assert.deepEqual(first.data, { viewer: user.id, version: 2 });
  assert.equal(checks, 1, 'Upgrade already verified the session for the first delivery');
  assert.equal(reads, 2);
  version = 3;
  hub.invalidate('tickets');
  await stream.wait(message => message.type === 'snapshot' && message.data.version === 3);
  assert.equal(checks, 2, 'later deliveries must revalidate the session');
  const beforeRevocation = stream.messages.length;
  revoked = true;
  hub.invalidate('tickets');
  await stream.wait(message => message.type === 'error' && message.status === 401, beforeRevocation);
  assert.equal(checks, 3);
  assert.equal(reads, 3, 'revoked sessions receive no further conversation reads or snapshots');
  assert.ok(!stream.messages.slice(beforeRevocation).some(message => message.type === 'snapshot'));
});
