import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

export async function testProductChatDb(db, { buyer, seller, admin, product }) {
  const scalar = async (sql, args = []) => Object.values((await db.query(sql, args)).rows[0])[0];
  const rejected = async work => { await db.exec('savepoint chat_denied'); await assert.rejects(work); await db.exec('rollback to chat_denied; release savepoint chat_denied'); };
  const open = actor => scalar('select open_product_chat($1,$2)', [actor, product]);
  const conversation = (actor, chat, body = '', request = null, files = []) => scalar('select product_conversation($1,$2,$3,$4,$5,$6::uuid[])', [actor, chat, request ? 'message' : 'read', body, request, files]);
  await db.exec('begin');
  try {
    const outsider = randomUUID();
    await db.query("insert into auth.users(id,email,raw_user_meta_data) values($1,'prechat-test@example.test','{\"name\":\"Other buyer\"}')", [outsider]);
    const orderCount = await scalar('select count(*) from orders');
    const chat = await open(buyer), other = await open(outsider);
    assert.equal(await open(buyer), chat, 'opening repeatedly returns the existing private conversation');
    assert.notEqual(chat, other);
    await rejected(() => open(seller));
    await rejected(() => conversation(outsider, chat));
    const request = randomUUID();
    await conversation(buyer, chat, 'Question before buying', request);
    await conversation(buyer, chat, 'Question before buying', request);
    assert.equal((await conversation(seller, chat)).messages.length, 1);
    assert.equal((await conversation(admin, chat)).can_message, false);
    await rejected(() => conversation(admin, chat, 'Observer cannot send', randomUUID()));
    await rejected(() => conversation(buyer, chat, 'Changed retry', request));
    assert.equal((await scalar('select product_chat_unread_counts($1)', [seller]))[chat], 1);
    assert.equal((await scalar('select list_product_chats($1,1)', [outsider])).total, 1);
    assert.equal((await scalar('select list_product_chats($1,1)', [seller])).total, 2);
    assert.equal((await scalar('select list_product_chats($1,1)', [seller])).items.find(row => row.id === chat).peer_name.length > 0, true);
    const mid = (await conversation(seller, chat)).messages[0].id;
    await rejected(() => scalar('select read_product_chat_messages($1,$2,$3::uuid[])', [outsider, chat, [mid]]));
    await rejected(() => scalar('select read_product_chat_messages($1,$2,$3::uuid[])', [seller, other, [mid]]));
    assert.equal((await scalar('select read_product_chat_messages($1,$2,$3::uuid[])', [seller, chat, [mid]])).updated, 1);
    assert.equal((await scalar('select read_product_chat_messages($1,$2,$3::uuid[])', [seller, chat, [mid]])).updated, 0);
    assert.deepEqual(await scalar('select product_chat_unread_counts($1)', [seller]), {});
    const file = randomUUID(), meta = { name: 'photo.webp', mime: 'image/webp', bytes: 100, sha256: 'a'.repeat(64), width: 10, height: 10 };
    await scalar('select reserve_product_chat_attachment($1,$2,$3,$4::jsonb)', [buyer, chat, file, JSON.stringify(meta)]);
    await rejected(() => conversation(buyer, chat, '', randomUUID(), [file]));
    await db.query('update order_chat_attachments set ready=true where id=$1', [file]);
    await rejected(() => conversation(outsider, other, '', randomUUID(), [file]));
    await rejected(() => scalar('select reserve_product_chat_attachment($1,$2,$3,$4::jsonb)', [buyer, other, file, JSON.stringify(meta)]));
    await rejected(() => scalar('select reserve_order_chat_attachment($1,$2,$3,$4::jsonb)', [buyer, randomUUID(), file, JSON.stringify(meta)]));
    const sent = await conversation(buyer, chat, '', randomUUID(), [file]);
    assert.equal(sent.messages.at(-1).attachments[0].id, file);
    await rejected(() => conversation(buyer, chat, '', randomUUID(), [file]));
    assert.equal(await scalar('select count(*) from orders'), orderCount, 'prepurchase chat creates no orders or financial changes');
    await db.query('insert into account_controls(user_id,suspended) values($1,true) on conflict(user_id) do update set suspended=true', [buyer]);
    await rejected(() => conversation(buyer, chat));
    await rejected(() => conversation(seller, chat, 'Cannot contact suspended buyer', randomUUID()));
    for (const role of ['anon','authenticated']) {
      for (const table of ['product_chats','product_chat_messages']) assert.equal(await scalar('select has_table_privilege($1,$2,$3)', [role, `public.${table}`, 'SELECT']), false);
      for (const fn of ['open_product_chat(uuid,uuid)','product_conversation(uuid,uuid,text,text,uuid,uuid[])','list_product_chats(uuid,integer)','product_chat_unread_counts(uuid)','read_product_chat_messages(uuid,uuid,uuid[])','reserve_product_chat_attachment(uuid,uuid,uuid,jsonb)'])
        assert.equal(await scalar('select has_function_privilege($1,$2,$3)', [role, `public.${fn}`, 'EXECUTE']), false);
    }
    assert.equal(await scalar("select has_function_privilege('service_role','public.product_chat_access(uuid,uuid)','EXECUTE')"), false);
  } finally { await db.exec('rollback'); }
}
