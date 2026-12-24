import assert from 'node:assert/strict';

export async function testSellerDirectRefundsDb(db, { buyer, seller, admin, outsider, variants, createOrder }) {
  const scalar = async (sql, args = []) => Object.values((await db.query(sql, args)).rows[0])[0];
  const refund = (actor, item, reason = 'Seller confirms refund because the product is unavailable') => scalar('select refund_seller_item($1,$2,$3)', [actor, item, reason]);
  const rejected = async work => {
    await db.exec('savepoint rejected_seller_refund');
    await assert.rejects(work);
    await db.exec('rollback to rejected_seller_refund; release savepoint rejected_seller_refund');
  };
  await db.exec('begin');
  try {
    await db.query('update profiles set balance=100000000 where id=$1', [buyer]);
    const order = await createOrder(variants.map(variant_id => ({ variant_id, quantity: 1 })));
    await db.query('update orders set total=199999,discount=1 where id=$1', [order]);
    const items = (await db.query('select id from order_items where order_id=$1 order by id', [order])).rows.map(row => row.id);
    const before = Number(await scalar('select balance from profiles where id=$1', [buyer]));
    for (const actor of [buyer, admin, outsider]) await rejected(() => refund(actor, items[0]));
    for (const reason of [null, 'short', 'x'.repeat(2001)]) await rejected(() => refund(seller, items[0], reason));
    assert.equal((await scalar('select seller_conversation($1,$2)', [seller, items[0]])).can_seller_refund, true);
    assert.equal((await scalar('select seller_conversation($1,$2)', [buyer, items[0]])).can_seller_refund, false);
    const done = await refund(seller, items[0]);
    assert.equal(done.dispute.status, 'refunded');
    assert.equal(done.dispute.requested_by, seller);
    assert.equal(done.dispute.agreed_by, null, 'seller approval never manufactures buyer consent');
    assert.equal(done.can_seller_refund, false);
    assert.equal(Number(await scalar('select balance from profiles where id=$1', [buyer])), before + 99999);
    assert.equal(await scalar('select refunded_at from order_items where id=$1', [items[1]]), null);
    await rejected(() => refund(seller, items[0]));
    assert.equal(Number(await scalar("select count(*) from wallet_ledger where user_id=$1 and description like $2", [buyer, `%${items[0]}`])), 1);
    await scalar('select seller_conversation($1,$2,$3,$4)', [buyer, items[1], 'request', 'Buyer reports that the second product did not work']);
    const completed = await refund(seller, items[1]);
    assert.equal(completed.dispute.requested_by, buyer);
    assert.equal(completed.order_status, 'refunded');
    assert.equal(Number(await scalar('select balance from profiles where id=$1', [buyer])), before + 199999);
    const next = await createOrder([{ variant_id: variants[0], quantity: 1 }]);
    const target = await scalar('select id from order_items where order_id=$1', [next]);
    await db.query('insert into account_controls(user_id,suspended) values($1,true) on conflict(user_id) do update set suspended=true', [seller]);
    await rejected(() => refund(seller, target));
    await db.query('update account_controls set suspended=false where user_id=$1', [seller]);
    await db.query("update order_items set delivered_at=clock_timestamp()-interval '49 hours' where id=$1", [target]);
    await rejected(() => refund(seller, target));
    await db.query('update order_items set delivered_at=null,seller_settled_at=clock_timestamp() where id=$1', [target]);
    await rejected(() => refund(seller, target));
    await db.query('update order_items set seller_settled_at=null where id=$1', [target]);
    await db.query('update orders set paid_at=null where id=$1', [next]);
    await rejected(() => refund(seller, target));
    await db.query('update orders set paid_at=clock_timestamp() where id=$1', [next]);
    await scalar('select seller_conversation($1,$2,$3,$4)', [buyer, target, 'request', 'Buyer requests a refund for admin review']);
    await scalar('select seller_conversation($1,$2,$3,$4)', [admin, target, 'reject', 'Admin has reviewed and rejected this request']);
    await rejected(() => refund(seller, target));
    for (const role of ['anon', 'authenticated']) assert.equal(await scalar("select has_function_privilege($1,'public.refund_seller_item(uuid,uuid,text)','EXECUTE')", [role]), false);
    assert.equal(await scalar("select has_function_privilege('service_role','public.refund_seller_item(uuid,uuid,text)','EXECUTE')"), true);
    assert.equal(await scalar("select has_function_privilege('service_role','public.complete_item_refund(uuid,uuid,text)','EXECUTE')"), false);
  } finally { await db.exec('rollback'); }
}
