import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { SELLER_TERMS_VERSION } from '../shared/seller-terms.js';

export async function testSupportEmailDb(db) {
  await db.exec('begin; truncate public.ticket_emails');
  try {
    const scalar = async (sql, params = []) => Object.values((await db.query(sql, params)).rows[0])[0];
    const existingAdmins = (await db.query(`select p.id from public.profiles p
      left join public.account_controls c on c.user_id=p.id where p.role='admin' and c.suspended is not true`)).rows.map(row => row.id);
    const [buyer, admin, secondAdmin, blockedAdmin, seller, otherSeller] = Array.from({ length: 6 }, () => randomUUID());
    const admins = [...existingAdmins, admin, secondAdmin].sort();
    for (const id of [buyer, admin, secondAdmin, blockedAdmin, seller, otherSeller])
      await db.query('insert into auth.users(id,email) values($1,$2)', [id, `${id}@alerts.example.test`]);
    await db.query("update public.profiles set role='admin' where id=any($1::uuid[])", [[admin, secondAdmin, blockedAdmin]]);
    for (const id of [seller, otherSeller]) await db.query(`update public.profiles set role='seller',seller_name=$3,
      seller_terms_version=$2,seller_terms_accepted_at=now(),seller_social_links='["https://example.test/shop"]' where id=$1`,
    [id, SELLER_TERMS_VERSION, `Shop ${id}`]);
    await db.query("insert into public.account_controls(user_id,suspended) values($1,true)", [blockedAdmin]);
    const order = randomUUID(), keys = [];
    await db.query(`insert into public.orders(id,user_id,subtotal,total,method,status,idempotency,fingerprint)
      values($1,$2,30000,30000,'wallet','completed',$3,'{}')`, [order, buyer, randomUUID()]);
    for (const owner of [seller, otherSeller, null]) {
      const product = randomUUID(), variant = randomUUID(), item = randomUUID(), key = randomUUID();
      await db.query(`insert into public.products(id,slug,name,category,platform,seller_id)
        values($1,$2,'Alert fixture','game','PC',$3)`, [product, `alert-${product}`, owner]);
      await db.query(`insert into public.variants(id,product_id,name,price,original_price,delivery,region)
        values($1,$2,'Standard',10000,10000,'key','Global')`, [variant, product]);
      await db.query(`insert into public.order_items(id,order_id,product_id,variant_id,name,variant_name,price,quantity,delivery)
        values($1,$2,$3,$4,'Alert fixture','Standard',10000,1,'key')`, [item, order, product, variant]);
      await db.query(`insert into public.inventory(id,variant_id,order_id,item_id,secret,secret_hash)
        values($1,$2,$3,$4,'encrypted-stock-must-not-leak',$5)`, [key, variant, order, item, key]);
      keys.push(key);
    }
    const ticket = async (kind, selected = [], refundItem = null) => {
      await db.query("update public.tickets set status='closed' where order_id=$1", [order]);
      return scalar(`insert into public.tickets(user_id,subject,message,kind,order_id,warranty_key_ids,refund_item_id)
        values($1,'Alert subject','Customer request content',$2,$3,$4,$5) returning id`, [buyer, kind, kind === 'warranty' ? order : null, selected, refundItem]);
    };
    const recipients = async id => (await db.query('select recipient_id from public.ticket_emails where ticket_id=$1 order by recipient_id', [id])).rows.map(row => row.recipient_id).sort();
    const support = await ticket('support');
    assert.deepEqual(await recipients(support), admins);
    const ownWarranty = await ticket('warranty', [keys[0]]);
    assert.deepEqual(await recipients(ownWarranty), [seller]);
    const mixed = await ticket('warranty', [keys[0], keys[2]]);
    assert.deepEqual(await recipients(mixed), [seller, ...admins].sort());
    const adminWarranty = await ticket('warranty', [keys[2]]);
    assert.deepEqual(await recipients(adminWarranty), admins);
    const secondWarranty = await ticket('warranty', [keys[1]]);
    assert.deepEqual(await recipients(secondWarranty), [otherSeller]);
    const refundItem = await scalar('select item_id from public.inventory where id=$1', [keys[1]]);
    const refundWarranty = await ticket('warranty', [], refundItem);
    assert.deepEqual(await recipients(refundWarranty), [otherSeller]);
    // Neither unrelated sellers nor the buyer receive another owner's alert.
    assert.ok(!(await recipients(mixed)).includes(otherSeller));
    assert.equal(await scalar('select count(*)::int from public.ticket_emails where recipient_id=$1', [buyer]), 0);
    await db.query("update public.profiles set role='customer' where id=$1", [otherSeller]);
    await db.query("update auth.users set email='updated-seller@alerts.example.test' where id=$1", [seller]);
    await db.exec("update public.ticket_emails set available_at=now()+interval '1 day'");
    const target = await scalar('select id from public.ticket_emails where ticket_id=$1', [ownWarranty]);
    await db.query("update public.ticket_emails set available_at=now()-interval '1 second' where id=$1", [target]);
    const first = (await db.query('select * from public.claim_ticket_email()')).rows[0];
    assert.equal(first.id, target);
    assert.equal(first.payload.email, 'updated-seller@alerts.example.test');
    assert.equal(first.payload.recipient_kind, 'seller');
    assert.doesNotMatch(JSON.stringify(first.payload), /encrypted-stock-must-not-leak/);
    assert.equal(await scalar('select status from public.ticket_emails where ticket_id=$1', [secondWarranty]), 'cancelled');
    assert.equal((await db.query('select * from public.claim_ticket_email()')).rows.length, 0);
    await db.query("update public.ticket_emails set lease_until=now()-interval '1 second' where id=$1", [target]);
    const second = (await db.query('select * from public.claim_ticket_email()')).rows[0];
    assert.notEqual(first.claim_token, second.claim_token);
    assert.equal(await scalar('select public.finish_ticket_email($1,$2,true)', [target, first.claim_token]), false);
    assert.equal(await scalar('select public.finish_ticket_email($1,$2,true)', [target, second.claim_token]), true);
    assert.equal(await scalar('select public.finish_ticket_email($1,$2,true)', [target, second.claim_token]), false);
    const retryId = await scalar('select id from public.ticket_emails where ticket_id=$1 and recipient_id=$2', [mixed, seller]);
    await db.query("update public.ticket_emails set available_at=now()-interval '1 second' where id=$1", [retryId]);
    const retry = (await db.query('select * from public.claim_ticket_email()')).rows[0];
    assert.equal(await scalar("select public.finish_ticket_email($1,$2,false,'provider_http_503')", [retry.id, retry.claim_token]), true);
    assert.equal(await scalar('select status from public.ticket_emails where id=$1', [retryId]), 'pending');
    assert.equal(await scalar('select available_at>now() from public.ticket_emails where id=$1', [retryId]), true);
    await db.query("update public.ticket_emails set attempts=7,available_at=now()-interval '1 second' where id=$1", [retryId]);
    const exhausted = (await db.query('select * from public.claim_ticket_email()')).rows[0];
    await db.query("select public.finish_ticket_email($1,$2,false,'provider_http_503')", [exhausted.id, exhausted.claim_token]);
    assert.equal(await scalar('select status from public.ticket_emails where id=$1', [retryId]), 'failed');
    await db.query('update public.tickets set deleted_at=now() where id=$1', [support]);
    await db.query('select * from public.claim_ticket_email()');
    assert.equal(await scalar("select count(*)::int from public.ticket_emails where ticket_id=$1 and status='cancelled'", [support]), admins.length);
    for (const role of ['anon', 'authenticated']) {
      assert.equal(await scalar("select has_table_privilege($1,'public.ticket_emails','SELECT,INSERT,UPDATE,DELETE')", [role]), false);
      for (const fn of ['queue_ticket_emails()', 'claim_ticket_email()', 'finish_ticket_email(uuid,uuid,boolean,text)'])
        assert.equal(await scalar("select has_function_privilege($1,$2,'EXECUTE')", [role, fn]), false);
    }
    assert.equal(await scalar("select has_function_privilege('service_role','claim_ticket_email()','EXECUTE')"), true);
  } finally { await db.exec('rollback'); }
}
