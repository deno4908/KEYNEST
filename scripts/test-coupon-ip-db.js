import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

export async function testCouponIpDb(db) {
  const scalar = async (sql, args = []) => Object.values((await db.query(sql, args)).rows[0])[0];
  const reject = async (sql, args, message) => {
    await db.exec('savepoint coupon_reject');
    try { await assert.rejects(db.query(sql, args), message ? { message } : undefined); }
    finally { await db.exec('rollback to coupon_reject; release coupon_reject'); }
  };
  const ipError = 'IP này đã dùng hoặc đang giữ lượt của mã giảm giá này.';
  await db.exec('begin');
  try {
    const first = randomUUID(), second = randomUUID(), product = randomUUID(), variant = randomUUID();
    for (const user of [first, second]) {
      await db.query('insert into auth.users(id,email) values($1,$2)', [user, `${user}@coupon-ip.test`]);
      await db.query('update public.profiles set balance=10000000 where id=$1', [user]);
    }
    await db.query("insert into products(id,slug,name,category,platform) values($1,$2,'IP fixture','game','PC')", [product, 'ip-' + product]);
    await db.query("insert into variants(id,product_id,name,price,original_price,delivery,stock) values($1,$2,'Fixture',100000,100000,'manual',1000)", [variant, product]);
    await db.exec("insert into coupons(code,percent,max_discount) values('IPFIXTURE',10,100000),('IPOTHER',10,100000),('IPHISTORY',10,100000)");
    const payload = { items: [{ variant_id: variant, quantity: 1 }], method: 'sepay', coupon: 'IPFIXTURE', customer_note: 'Fixture information' };
    const create = (user, ip, key = randomUUID(), body = payload) => scalar('select create_order_with_ip($1,$2,$3,$4)', [user, body, key, ip]);
    const quote = (user, ip) => scalar('select quote_coupon_with_ip($1,$2,$3,$4)', [user, payload.coupon, payload.items, ip]);
    const state = () => scalar(`select jsonb_build_object('orders',(select count(*) from orders),
      'payments',(select count(*) from payments),'ledger',(select count(*) from wallet_ledger),
      'claims',(select count(*) from coupon_ip_claims),'stock',(select stock from variants where id=$1),
      'balances',(select jsonb_agg(balance order by id) from profiles where id in ($2,$3)))`, [variant, first, second]);

    // Equivalent IPv4/mapped IPv6 hosts share one key, exact IPv6 addresses stay distinct.
    for (const ip of ['192.0.2.45', '::ffff:192.0.2.45', '::ffff:c000:22d'])
      assert.equal(await scalar('select host(coupon_host_ip($1))', [ip]), '192.0.2.45');
    assert.equal(await scalar('select host(coupon_host_ip($1))', ['2001:0db8:0:0::1']), '2001:db8::1');
    for (const ip of [null, '192.0.2.0/24', '2001:db8::/64'])
      await reject('select coupon_host_ip($1)', [ip]);
    await reject('select create_order($1,$2,$3)', [first, payload, randomUUID()]);

    assert.equal((await quote(first, '192.0.2.45')).discount, 10000);
    assert.equal(await scalar('select count(*)::int from coupon_ip_claims where code=$1', [payload.coupon]), 0, 'preview never reserves');
    const key = randomUUID();
    await db.exec('set local role service_role');
    const order = await create(first, '192.0.2.45', key);
    await db.exec('reset role');
    const beforeRetry = await state();
    assert.equal(await create(first, '2001:db8::99', key), order, 'idempotent replay does not claim another IP');
    assert.deepEqual(await state(), beforeRetry);
    for (const ip of ['192.0.2.45', '::ffff:192.0.2.45', '::ffff:c000:22d']) {
      await reject('select create_order_with_ip($1,$2,$3,$4)', [second, payload, randomUUID(), ip], ipError);
      await reject('select quote_coupon_with_ip($1,$2,$3,$4)', [second, payload.coupon, payload.items, ip], ipError);
    }
    await reject('select create_order_with_ip($1,$2,$3,$4)', [second, { ...payload, method: 'wallet' }, randomUUID(), '192.0.2.45'], ipError);
    assert.deepEqual(await state(), beforeRetry, 'failed IP claims roll back order, stock, wallet and payment writes');
    const ipv6 = await create(second, '2001:db8::1');
    await reject('select create_order_with_ip($1,$2,$3,$4)', [first, payload, randomUUID(), '2001:0db8:0:0::1'], ipError);
    assert.ok(await create(second, '192.0.2.45', randomUUID(), { ...payload, coupon: 'IPOTHER' }));

    await scalar('select cancel_order($1,$2)', [first, order]);
    assert.equal(await scalar('select active from coupon_ip_claims where order_id=$1', [order]), false);
    const replacement = await create(second, '192.0.2.45');
    assert.equal(await create(first, '192.0.2.45', key), order, 'cancelled retry cannot reserve again');
    await reject("update orders set status='pending' where id=$1", [order], ipError);
    assert.equal(await scalar('select status from orders where id=$1', [order]), 'cancelled');
    await db.query("update payments set expires_at=now()-interval '1 second' where order_id=$1", [replacement]);
    await scalar('select expire_payments()');
    assert.equal(await scalar('select active from coupon_ip_claims where order_id=$1', [replacement]), false);
    const paid = await create(first, '192.0.2.45', randomUUID(), { ...payload, method: 'wallet' });
    await scalar('select refund_order($1)', [paid]);
    assert.equal(await scalar('select active from coupon_ip_claims where order_id=$1', [paid]), true);
    await reject('select create_order_with_ip($1,$2,$3,$4)', [second, payload, randomUUID(), '192.0.2.45'], ipError);

    const legacyKey = randomUUID(), legacyPayload = { ...payload, coupon: 'IPHISTORY' };
    const legacy = await scalar('select create_order_without_ip($1,$2,$3)', [first, legacyPayload, legacyKey]);
    assert.equal(await create(first, '192.0.2.88', legacyKey, legacyPayload), legacy);
    assert.equal(await scalar('select count(*)::int from coupon_ip_claims where order_id=$1', [legacy]), 0, 'historical orders have no invented IP');
    assert.ok(await scalar('select create_order($1,$2,$3)', [first, { ...payload, coupon: '' }, randomUUID()]));
    assert.ok(ipv6);

    for (const role of ['anon', 'authenticated', 'service_role']) {
      assert.equal(await scalar("select has_table_privilege($1,'coupon_ip_claims','SELECT')", [role]), false);
      for (const fn of ['create_order_without_ip(uuid,jsonb,uuid)', 'create_order_before_sellers(uuid,jsonb,uuid)', 'coupon_host_ip(inet)', 'sync_coupon_ip_claim()'])
        assert.equal(await scalar("select has_function_privilege($1,$2,'EXECUTE')", [role, fn]), false);
      for (const fn of ['create_order_with_ip(uuid,jsonb,uuid,inet)', 'quote_coupon_with_ip(uuid,text,jsonb,inet)'])
        assert.equal(await scalar("select has_function_privilege($1,$2,'EXECUTE')", [role, fn]), role === 'service_role');
    }
    assert.equal(await scalar("select relrowsecurity from pg_class where oid='public.coupon_ip_claims'::regclass"), true);
  } finally { await db.exec('rollback'); }
}
