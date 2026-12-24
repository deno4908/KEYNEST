import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { databaseStep } from './database-sql.js';

export async function testChatAttachmentsDb(db, { buyer, seller, admin, item, otherItem }) {
  const scalar = async (sql, args = []) => Object.values((await db.query(sql, args)).rows[0])[0];
  const reserve = (actor, target, id, meta = {}) => scalar('select reserve_order_chat_attachment($1,$2,$3,$4)',
    [actor, target, id, JSON.stringify({ name: 'bằng chứng.txt', mime: 'text/plain', bytes: 256, sha256: 'a'.repeat(64), width: null, height: null, ...meta })]);
  const send = (actor, target, id, files, body = '') => scalar('select seller_conversation($1,$2,$3,$4,$5,$6::uuid[])', [actor, target, 'message', body, id, files]);
  const rejected = async work => {
    await db.exec('savepoint rejected_attachment');
    await assert.rejects(work);
    await db.exec('rollback to rejected_attachment; release savepoint rejected_attachment');
  };
  await db.exec('begin');
  try {
    const file = randomUUID(), request = randomUUID();
    const reserved = await reserve(buyer, item, file);
    assert.equal(reserved.ready, false);
    assert.equal((await reserve(buyer, item, file)).id, file);
    await rejected(() => reserve(buyer, item, file, { sha256: 'b'.repeat(64) }));
    await rejected(() => reserve(seller, item, file));
    await rejected(() => reserve(admin, item, randomUUID()));
    await rejected(() => send(buyer, item, request, [file]));
    await db.query('update order_chat_attachments set ready=true where id=$1', [file]);
    const sent = await send(buyer, item, request, [file]);
    const message = sent.messages.find(row => row.attachments?.some(attachment => attachment.id === file));
    assert.equal(message.body, '');
    assert.deepEqual(Object.keys(message.attachments[0]).sort(), ['bytes', 'height', 'id', 'mime', 'name', 'width']);
    assert.equal(await scalar('select message_id from order_chat_attachments where id=$1', [file]), message.id);
    assert.equal((await send(buyer, item, request, [file])).messages.length, sent.messages.length);
    assert.equal((await scalar('select seller_conversation($1,$2)', [seller, item])).messages.find(row => row.id === message.id).attachments[0].id, file);
    await rejected(() => send(buyer, item, request, [file], 'Changed retry'));
    await rejected(() => send(buyer, item, randomUUID(), [file]));
    await rejected(() => send(seller, item, randomUUID(), [file]));
    await rejected(() => send(buyer, otherItem, randomUUID(), [file]));
    await rejected(() => send(buyer, item, randomUUID(), [file, file]));
    await rejected(() => send(buyer, item, randomUUID(), Array.from({ length: 5 }, () => randomUUID())));
    await rejected(() => send(buyer, item, randomUUID(), [null]));
    await rejected(() => send(buyer, item, randomUUID(), null));
    await rejected(() => send(admin, item, randomUUID(), [file]));
    const pending = randomUUID();
    await reserve(buyer, item, pending);
    await db.query("update order_chat_attachments set ready=true,created_at=clock_timestamp()-interval '25 hours' where id=$1", [pending]);
    await rejected(() => send(buyer, item, randomUUID(), [pending]));
    await rejected(() => reserve(buyer, item, pending));
    assert.equal(await scalar('select message_id from order_chat_attachments where id=$1', [pending]), null);
    const files = Array.from({ length: 4 }, () => randomUUID());
    for (const id of files) await reserve(seller, item, id);
    await db.query('update order_chat_attachments set ready=true where id=any($1::uuid[])', [files]);
    const all = await send(seller, item, randomUUID(), files, 'Bốn tệp trong cùng tin nhắn');
    assert.deepEqual(all.messages.find(row => row.body === 'Bốn tệp trong cùng tin nhắn').attachments.map(row => row.id), files);
    for (let i = 0; i < 12; i++) await reserve(buyer, item, randomUUID(), { bytes: 8388608 });
    await rejected(() => reserve(buyer, item, randomUUID(), { bytes: 8388608 }));
    for (let i = 0; i < 36; i++) await reserve(seller, item, randomUUID(), { bytes: 1 });
    await rejected(() => reserve(seller, item, randomUUID(), { bytes: 1 }));
    await db.query('update account_controls set suspended=true where user_id=$1', [buyer]);
    await rejected(() => reserve(buyer, item, randomUUID()));
    for (const role of ['anon', 'authenticated']) {
      assert.equal(await scalar("select has_table_privilege($1,'public.order_chat_attachments','SELECT')", [role]), false);
      for (const signature of ['public.reserve_order_chat_attachment(uuid,uuid,uuid,jsonb)', 'public.seller_conversation(uuid,uuid,text,text,uuid,uuid[])'])
        assert.equal(await scalar("select has_function_privilege($1,$2,'EXECUTE')", [role, signature]), false);
    }
    assert.equal(await scalar("select has_function_privilege('service_role','public.seller_conversation(uuid,uuid,text,text,uuid,uuid[])','EXECUTE')"), true);
    await db.exec(`create schema storage; grant usage on schema storage to anon,authenticated;
      create table storage.buckets(id text primary key,name text,public boolean,file_size_limit bigint,allowed_mime_types text[]);
      create table storage.objects(id uuid primary key default gen_random_uuid(),bucket_id text);
      alter table storage.objects enable row level security;
      grant select,insert,update,delete on storage.objects to anon,authenticated;
      create policy broad_legacy_policy on storage.objects for all to anon,authenticated using(true) with check(true);`);
    const setup = databaseStep('072_order_chat_attachments').split('-- Storage is absent')[1].match(/do \$\$ begin[\s\S]*?end \$\$;/)[0];
    await db.exec(setup);
    assert.equal(await scalar("select public from storage.buckets where id='order-chat-attachments'"), false);
    await db.exec("insert into storage.objects(bucket_id) values('order-chat-attachments'),('other-assets')");
    for (const role of ['anon', 'authenticated']) {
      await db.exec(`set role ${role}`);
      assert.equal(Number(await scalar('select count(*) from storage.objects')), 1);
      await rejected(() => db.exec("insert into storage.objects(bucket_id) values('order-chat-attachments')"));
      await db.exec('reset role');
    }
  } finally { await db.exec('reset role; rollback'); }
}
