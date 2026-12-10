import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withLegalConsent } from './helpers/legal.js';
import { couponHostIp, couponIpMessage, couponRequestIp } from '../server/coupon-ip.js';

process.env.NODE_ENV = 'test';
process.env.APP_MODE = 'demo';
process.env.TRUST_PROXY = '0';
process.env.DEMO_DATA_PATH = join(mkdtempSync(join(tmpdir(), 'keynest-coupon-ip-')), 'store.json');
const { app, store } = await import('../server/index.js');

test('coupon IP comes from the verified connection identity, never body or arbitrary headers', () => {
  for (const value of ['192.0.2.45', '::ffff:192.0.2.45', '::FFFF:c000:22d'])
    assert.equal(couponHostIp(value), '192.0.2.45');
  for (const value of [undefined, '', 'unknown', '192.0.2.0/24', 'fe80::1%eth0'])
    assert.throws(() => couponHostIp(value), { status: 503 });
  assert.equal(couponRequestIp({ ip: '192.0.2.45', body: { ip: '198.51.100.1' }, headers: { 'cf-connecting-ip': '198.51.100.1' } }), '192.0.2.45');
});

test('real API reserves coupons by IP across accounts, checks preview, rejects spoofed inputs and keeps retries safe', async t => {
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api`;
  const req = async (path, body, cookie = '', extra = {}) => {
    const response = await fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: { Origin: 'http://127.0.0.1:5173', 'X-App-Request': 'keynest', 'Content-Type': 'application/json',
        Cookie: cookie, 'Idempotency-Key': randomUUID(), ...extra },
      ...(body ? { body: JSON.stringify(withLegalConsent(path, body)) } : {}),
    });
    return { status: response.status, data: await response.json(), cookie: response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ') };
  };
  const first = await req('/auth/login', { email: 'student@keynest.local', password: 'Student123!' });
  const second = await req('/auth/register', { email: 'ipfixture@example.test', name: 'IP fixture', password: 'FixturePassword123!' });
  assert.equal(first.status, 200);assert.equal(second.status, 200);
  const variant = store.db.products.find(p => p.slug === 'hollow-knight').variants[0];
  store.db.coupons.push({ code: 'IPFIXTURE', active: true, percent: 10, max_discount: 100000 });
  const payload = { items: [{ variant_id: variant.id, quantity: 1 }], method: 'sepay', coupon: 'IPFIXTURE', customer_note: '' };
  const preview = { code: payload.coupon, items: payload.items };
  assert.equal((await req('/coupons/preview', preview, first.cookie)).status, 200);
  assert.equal((store.db.coupon_ips || []).length, 0);
  const key = randomUUID();
  const order = await req('/orders', payload, first.cookie, { 'Idempotency-Key': key });
  assert.equal(order.status, 201);
  const retry = await req('/orders', payload, first.cookie, { 'Idempotency-Key': key });
  assert.equal(retry.status, 201);assert.equal(retry.data.id, order.data.id);
  assert.equal(store.db.coupon_ips.length, 1);
  for (const path of ['/orders', '/coupons/preview']) {
    const blocked = await req(path, path === '/orders' ? payload : preview, second.cookie,
      { 'X-Forwarded-For': '198.51.100.5', 'CF-Connecting-IP': '198.51.100.5', 'X-Real-IP': '198.51.100.5' });
    assert.equal(blocked.status, 400);assert.equal(blocked.data.error, couponIpMessage);
  }
  assert.equal((await req('/orders', { ...payload, ip: '198.51.100.5' }, second.cookie)).status, 400);
  assert.equal((await req('/coupons/preview', { ...preview, ip: '198.51.100.5' }, second.cookie)).status, 400);
  assert.equal((await req(`/orders/${order.data.id}/cancel`, {}, first.cookie)).status, 200);
  const concurrent = await Promise.all([req('/orders', payload, first.cookie), req('/orders', payload, second.cookie)]);
  assert.deepEqual(concurrent.map(result => result.status).sort(), [201, 400]);
  assert.equal((await req('/coupons/preview', preview, second.cookie)).status, 400);
  const publicOrders = await req('/orders', null, first.cookie);
  assert.doesNotMatch(JSON.stringify(publicOrders.data), /coupon_ips|127\.0\.0\.1/);

  // This test connection now represents the one trusted local reverse proxy.
  app.set('trust proxy', 'loopback');
  const different = await req('/orders', payload, second.cookie, { 'X-Forwarded-For': '2001:db8::45' });
  assert.equal(different.status, 201);
  const equivalent = await req('/coupons/preview', preview, first.cookie, { 'X-Forwarded-For': '2001:0db8:0:0::45' });
  assert.equal(equivalent.status, 400);assert.equal(equivalent.data.error, couponIpMessage);
  const invalid = await req('/orders', payload, second.cookie, { 'X-Forwarded-For': 'not-an-ip' });
  assert.equal(invalid.status, 503);
  app.set('trust proxy', false);
});

test('Supabase coupon calls bind a separate IP parameter; missing schema fails closed and never falls back', async () => {
  const { SupabaseStore } = await import('../server/supabase-store.js');
  const calls = [];
  let fail = false;
  const store = {
    client: { rpc(name, parameters) { calls.push({ name, parameters });return {
      abortSignal() { return Promise.resolve(fail ? { data: null, error: { code: 'PGRST202' } } : { data: name === 'create_order_with_ip' ? 'order' : { discount: 10 }, error: null }); },
    }; } },
    expire: async () => {}, query: async q => (await q).data, orders: async () => [{ id: 'order' }],
  };
  const body = { coupon: 'EXAMPLE', items: [] };
  await SupabaseStore.prototype.quoteCoupon.call(store, 'user', 'EXAMPLE', [], '::ffff:192.0.2.45');
  await SupabaseStore.prototype.createOrder.call(store, 'user', body, 'key', '192.0.2.45');
  assert.deepEqual(calls.map(call => call.name), ['quote_coupon_with_ip', 'create_order_with_ip']);
  assert.equal(calls[0].parameters.p_ip, '192.0.2.45');assert.equal(calls[1].parameters.p_payload, body);
  fail = true;
  await assert.rejects(SupabaseStore.prototype.createOrder.call(store, 'user', body, 'key', '192.0.2.45'), { status: 503 });
  assert.equal(calls.at(-1).name, 'create_order_with_ip');
});
