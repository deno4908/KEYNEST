import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { WebSocket } from 'ws';
import { createChatLive } from '../server/chat-live.js';
import { createChatPresence } from '../server/chat-presence.js';
import { AppError } from '../server/security.js';

test('foreground presence aggregates tabs and debounces disconnects without inventing last-seen history', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1800000000000 });
  const changes = [], hub = createChatPresence({ changed: uid => changes.push(uid), graceMs: 5000 });
  t.after(() => hub.close());
  const a = { uid: 'seller', active: false }, b = { uid: 'seller', active: false };
  const view = () => hub.snapshot({ seller: 'seller', customer: 'unknown' });
  assert.deepEqual(view().customer, { online: false, last_seen_at: null });
  hub.update(a, true); hub.update(b, true); hub.update(a, false);
  t.mock.timers.tick(6000);
  assert.equal(view().seller.online, true, 'a visible second tab keeps the account online');
  hub.update(b, false);
  const disconnectedAt = Date.now();
  t.mock.timers.tick(4999);
  assert.equal(view().seller.online, true, 'brief renewal must not flicker offline');
  hub.update(a, true);
  t.mock.timers.tick(5001);
  assert.equal(view().seller.online, true);
  hub.update(a, false);
  const finalDisconnect = Date.now();
  t.mock.timers.tick(5000);
  assert.deepEqual(view().seller, { online: false, last_seen_at: new Date(finalDisconnect).toISOString() });
  assert.notEqual(finalDisconnect, disconnectedAt);
  assert.deepEqual(changes, ['seller', 'seller']);
});

test('offline presence memory expires, stays bounded, and shutdown cancels delayed notifications', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1800000000000 });
  const changes = [], hub = createChatPresence({ changed: uid => changes.push(uid), graceMs: 10, retentionMs: 100, maxHistory: 1 });
  for (const uid of ['one', 'two']) {
    const client = { uid, active: false };
    hub.update(client, true); hub.update(client, false); t.mock.timers.tick(10);
  }
  hub.prune();
  assert.equal(hub.snapshot({ customer: 'one' }).customer.last_seen_at, null);
  t.mock.timers.tick(101); hub.prune();
  assert.equal(hub.snapshot({ seller: 'two' }).seller.last_seen_at, null);
  const client = { uid: 'closing', active: false };
  hub.update(client, true); hub.update(client, false);
  const before = changes.length;
  hub.close(); t.mock.timers.tick(1000);
  assert.equal(changes.length, before);
});

function observe(ws) {
  const messages = [], listeners = new Set();
  ws.on('message', raw => { messages.push(JSON.parse(raw.toString())); for (const fn of listeners) fn(); });
  return { ws, messages, wait(predicate, from = 0) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { listeners.delete(check); reject(new Error('Presence event not received')); }, 5000);
      function check() { const value = messages.slice(from).find(predicate); if (value) { clearTimeout(timer); listeners.delete(check); resolve(value); } }
      listeners.add(check); check();
    });
  } };
}

test('real WebSockets publish only authorized peer presence across tabs and revalidate revoked watchers', async t => {
  const topic = `thread:${randomUUID()}`, revoked = new Set(), sockets = [];
  let reads = 0, commands = 0;
  const hub = createChatLive({ origin: 'http://presence.test', heartbeatMs: 100, presenceGraceMs: 50,
    authorize: async context => { if (revoked.has(context.uid)) throw new AppError('Revoked', 401); return { id: context.uid }; },
    load: async (channel, actor) => {
      reads++;
      if (channel !== 'inbox' && !['buyer', 'seller'].includes(actor.id)) throw new AppError('Forbidden', 403);
      return { messages: [] };
    },
    presencePeers: async (channel, actor) => {
      if (channel === 'inbox') return null;
      if (channel !== topic || !['buyer', 'seller'].includes(actor.id)) throw new AppError('Forbidden', 403);
      return { customer: 'buyer', seller: 'seller' };
    },
    command: async () => { commands++; },
  });
  const server = createServer(); hub.attach(server); server.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => { for (const socket of sockets) socket.ws.terminate(); hub.close(); await new Promise(resolve => server.close(resolve)); });
  async function connect(uid, channel = 'inbox') {
    const ticket = await hub.issue(channel, { id: uid }, { uid });
    const stream = observe(new WebSocket(`ws://127.0.0.1:${server.address().port}/api/chat/live`,
      ['keynest-chat', `ticket.${ticket.ticket}`], { origin: 'http://presence.test' }));
    sockets.push(stream);
    await stream.wait(value => value.type === 'snapshot');
    return stream;
  }
  await assert.rejects(hub.issue(topic, { id: 'outsider' }, { uid: 'outsider' }), error => error.status === 403);
  const buyer = await connect('buyer', topic), stranger = await connect('outsider');
  const sellerTab = await connect('seller'), secondSellerTab = await connect('seller');
  const initial = await buyer.wait(value => value.type === 'presence');
  assert.equal(initial.data.seller.online, false);
  assert.equal(initial.data.seller.last_seen_at, null);
  const readsBefore = reads;
  sellerTab.ws.send(JSON.stringify({ type: 'presence', active: true }));
  const online = await buyer.wait(value => value.type === 'presence' && value.data.seller.online);
  assert.equal(online.topic, topic);
  assert.deepEqual(Object.keys(online.data).sort(), ['customer', 'observed_at', 'seller']);
  assert.deepEqual(Object.keys(online.data.seller).sort(), ['last_seen_at', 'online']);
  secondSellerTab.ws.send(JSON.stringify({ type: 'presence', active: true }));
  const before = buyer.messages.length;
  const closed = new Promise(resolve => sellerTab.ws.once('close', resolve));
  sellerTab.ws.close(); await closed;
  await secondSellerTab.wait(value => value.type === 'heartbeat');
  assert.ok(!buyer.messages.slice(before).some(value => value.type === 'presence' && !value.data.seller.online));
  secondSellerTab.ws.send(JSON.stringify({ type: 'presence', active: false }));
  const offline = await buyer.wait(value => value.type === 'presence' && !value.data.seller.online && value.data.seller.last_seen_at, before);
  assert.ok(Number.isFinite(Date.parse(offline.data.seller.last_seen_at)));
  assert.ok(stranger.messages.every(value => value.type !== 'presence'), 'unrelated inboxes get no presence directory');
  assert.equal(reads, readsBefore, 'presence and heartbeats do not reload chat histories');
  assert.equal(commands, 0, 'control frames never execute message or financial commands');
  const spoofFrom = secondSellerTab.messages.length;
  secondSellerTab.ws.send(JSON.stringify({ type: 'presence', active: true, user_id: 'buyer' }));
  await secondSellerTab.wait(value => value.type === 'error' && value.status === 400, spoofFrom);
  const rapidFrom = buyer.messages.length;
  secondSellerTab.ws.send(JSON.stringify({ type: 'presence', active: true }));
  secondSellerTab.ws.send(JSON.stringify({ type: 'presence', active: false }));
  await buyer.wait(value => value.type === 'presence' && !value.data.seller.online && value.data.seller.last_seen_at, rapidFrom);
  const revokeFrom = buyer.messages.length;
  revoked.add('buyer');
  secondSellerTab.ws.send(JSON.stringify({ type: 'presence', active: true }));
  await buyer.wait(value => value.type === 'error' && value.status === 401, revokeFrom);
  assert.ok(!buyer.messages.slice(revokeFrom).some(value => value.type === 'presence'), 'revoked sessions receive no new presence');
});
