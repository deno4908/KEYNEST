import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

export async function testOrderChatReceiptsDb(db, { buyer, seller, admin, outsider, item }) {
  const scalar = async (sql, args = []) => Object.values((await db.query(sql, args)).rows[0])[0];
  const counts = actor => scalar('select order_chat_unread_counts($1)', [actor]);
  const read = (actor, target, ids) => scalar('select read_order_chat_messages($1,$2,$3::uuid[])', [actor, target, ids]);
  const rejected = async work => {
    await db.exec('savepoint rejected_receipt'); await assert.rejects(work);
    await db.exec('rollback to rejected_receipt; release savepoint rejected_receipt');
  };
  await db.exec('begin');
  try {
    const otherItem = randomUUID();
    await db.query(`insert into order_items(id,order_id,product_id,variant_id,name,variant_name,quantity,price,delivery,seller_id)
      select $1,order_id,product_id,variant_id,name,variant_name,quantity,price,delivery,seller_id from order_items where id=$2`, [otherItem, item]);
    await db.query("update notifications set read_at=clock_timestamp() where user_id=any($1::uuid[])", [[buyer, seller, admin, outsider]]);
    const orderNotice = `order:receipt-test-${randomUUID()}`;
    await db.query("insert into notifications(id,user_id,title,href) values($1,$2,'Order status','/seller?tab=sales')", [orderNotice, seller]);
    const messages = Array.from({ length: 12 }, () => randomUUID()), second = randomUUID();
    for (const [target, ids] of [[item, messages], [otherItem, [second]]]) for (const id of ids) {
      await db.query('insert into seller_chat_messages(id,item_id,author_id,body,request_id) values($1,$2,$3,$4,$5)', [id, target, buyer, 'Receipt test message', randomUUID()]);
      await db.query("insert into notifications(id,user_id,title,href) values('seller-chat:'||$1,$2,'Receipt test','/seller?tab=sales')", [id, seller]);
    }
    assert.equal((await counts(seller))[item], 12, 'count includes messages beyond the eight-item notification preview');
    assert.equal((await counts(seller))[otherItem], 1);
    assert.deepEqual(await counts(buyer), {}); assert.deepEqual(await counts(admin), {}); assert.deepEqual(await counts(outsider), {});
    await rejected(() => read(outsider, item, [messages[0]]));
    await rejected(() => read(admin, item, [messages[0]]));
    await rejected(() => read(buyer, item, [messages[0]]));
    await rejected(() => read(seller, item, [second]));
    for (const invalid of [null, [], [messages[0], messages[0]], [null], Array(201).fill(messages[0])]) await rejected(() => read(seller, item, invalid));
    assert.equal((await read(seller, item, messages.slice(0, 8))).updated, 8);
    const stamp = await scalar("select read_at from notifications where id='seller-chat:'||$1", [messages[0]]);
    assert.equal((await read(seller, item, messages.slice(0, 8))).updated, 0);
    assert.deepEqual(await scalar("select read_at from notifications where id='seller-chat:'||$1", [messages[0]]), stamp, 'retry preserves read time');
    assert.equal((await counts(seller))[item], 4); assert.equal((await counts(seller))[otherItem], 1);
    assert.equal((await read(seller, item, messages)).updated, 4);
    assert.equal((await counts(seller))[item], undefined);
    assert.equal(await scalar('select read_at from notifications where id=$1 and user_id=$2', [orderNotice, seller]), null,
      'reading all messages in a conversation leaves unrelated order notifications unread');
    assert.equal(await scalar("select count(*)::int from notifications where user_id=$1 and read_at is null", [seller]), 2,
      'global badge retains only the other conversation and the order update');
    // A new message is not included in a receipt made from an older snapshot.
    const arriving = randomUUID();
    await db.query('insert into seller_chat_messages(id,item_id,author_id,body,request_id) values($1,$2,$3,$4,$5)', [arriving, item, buyer, 'Arrived after snapshot', randomUUID()]);
    await db.query("insert into notifications(id,user_id,title,href,created_at) values('seller-chat:'||$1,$2,'New receipt','/seller',clock_timestamp()-interval '1 hour')", [arriving, seller]);
    await read(seller, item, messages);
    assert.equal((await counts(seller))[item], 1, 'old timestamps cannot make an unseen message read');
    const reply = randomUUID();
    await db.query('insert into seller_chat_messages(id,item_id,author_id,body,request_id) values($1,$2,$3,$4,$5)', [reply, item, seller, 'Seller replies', randomUUID()]);
    await db.query("insert into notifications(id,user_id,title,href) values('seller-chat:'||$1,$2,'Seller reply','/orders')", [reply, buyer]);
    assert.equal((await counts(buyer))[item], 1); await read(buyer, item, [reply]);
    assert.deepEqual(await counts(buyer), {});
    await db.query('insert into account_controls(user_id,suspended) values($1,true) on conflict(user_id) do update set suspended=true', [seller]);
    await rejected(() => counts(seller)); await rejected(() => read(seller, item, [arriving]));
    for (const role of ['anon', 'authenticated', 'service_role']) for (const fn of ['order_chat_unread_counts(uuid)', 'read_order_chat_messages(uuid,uuid,uuid[])'])
      assert.equal(await scalar('select has_function_privilege($1,$2,$3)', [role, `public.${fn}`, 'EXECUTE']), role === 'service_role');
  } finally { await db.exec('rollback'); }
}
