import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  openChatThread,
  threadConversation,
  listChatThreads,
  syncPurchaseThreads,
  threadUnreadCounts,
  readThreadMessages,
  refundThreadItems,
  threadAttachment,
  threadSchemaReady,
  threadSourceCounts,
  threadAlerts,
} from "../server/chat-threads.js";
import { moneyAction } from "../server/action-verification.js";
import { sellerConversation } from '../server/seller-conversations.js';

test('partial and missing migrations keep the previous chat transport active until money operations are ready',async()=>{
  for(const version of [null,1,2]){
    const calls=[];
    const store={client:{rpc:async name=>{calls.push(name);return name==='chat_thread_schema_version'?version===null?{error:{code:'PGRST202'}}:{data:version}:{data:{threads:{}}};}},query:async q=>(await q).data};
    assert.equal(await threadSchemaReady(store),version===2);
    assert.equal(await threadSchemaReady(store),version===2);
    assert.equal(calls.filter(name=>name==='chat_thread_schema_version').length,1,'schema discovery is cached');
    if(version!==2){assert.equal(await threadSourceCounts(store,randomUUID()),null);assert.equal(await threadAlerts(store,randomUUID(),[]),null);assert.equal(calls.length,1);}
  }
});

test('event bubbles use the verified buyer, seller or admin author, including the immediate refund response',async()=>{
  const buyer=randomUUID(),seller=randomUUID(),admin=randomUUID(),outsider=randomUUID(),thread=randomUUID();
  const messages=[{id:randomUUID(),kind:'purchase',role:'system',body:'Purchase'},{id:randomUUID(),kind:'request',role:'system',body:'Request'},{id:randomUUID(),kind:'refund',role:'system',body:'Seller refund'},{id:randomUUID(),kind:'refund',role:'system',body:'Admin refund'}];
  const rows=messages.map((message,index)=>({...message,author_id:[buyer,buyer,seller,admin][index],thread:{buyer_id:buyer,seller_id:seller},email:'private@example.test'}));
  let lookups=0;
  const store={client:{rpc:async(name,args)=>{assert.ok(['thread_conversation','refund_thread_items'].includes(name));if(args.p_actor===outsider)throw new Error('Denied');return{data:{messages:structuredClone(messages)}};},
    from(table){assert.equal(table,'chat_thread_messages');return{select(fields){assert.equal(fields,'id,author_id,thread:chat_threads!inner(buyer_id,seller_id)');return this;},eq(field,id){assert.equal(field,'thread_id');assert.equal(id,thread);return this;},in(field,ids){assert.equal(field,'id');lookups++;return{data:rows.filter(row=>ids.includes(row.id))};}};}},query:async work=>(await work).data};
  const view=await threadConversation(store,buyer,thread);
  assert.deepEqual(view.messages.map(message=>message.sender_role),['customer','customer','seller','admin']);
  assert.ok(!JSON.stringify(view).includes('private@example.test'));
  const refunded=await refundThreadItems(store,seller,thread,{action:'refund',item_ids:[randomUUID()],reason:'Warranty refund by the verified seller',request_id:randomUUID()});
  assert.equal(refunded.messages[2].sender_role,'seller');
  assert.equal(lookups,1,'already resolved event authors do not slow every snapshot/reconnect');
  await assert.rejects(threadConversation(store,outsider,thread));
  assert.equal(lookups,1,'cached roles never bypass conversation authorization');
});

function fixture() {
  const buyer = randomUUID(),
    seller = randomUUID(),
    other = randomUUID(),
    admin = randomUUID(),
    stranger = randomUUID();
  const db = {
    users: [
      { id: buyer, name: "Buyer", role: "customer", balance: 0 },
      {
        id: seller,
        name: "Seller",
        seller_name: "Shop",
        role: "seller",
        balance: 100,
        seller_debt: 0,
      },
      { id: other, name: "Other", role: "seller", balance: 0 },
      { id: admin, role: "admin", balance: 0 },
      { id: stranger, role: "customer", balance: 0 },
    ],
    products: [],
    orders: [],
    tickets: [],
    ledger: [],
    notifications: [],
    seller_disputes: [],
  };
  const product = (sid) => {
    const p = {
      id: randomUUID(),
      name: "Product",
      slug: "demo",
      seller_id: sid,
      active: true,
      review_status: "approved",
    };
    db.products.push(p);
    return p;
  };
  const p = product(seller),
    q = product(seller),
    foreign = product(other);
  const store = { db, save() {} };
  const order = (product, days = 30, age = 3, settled = false) => {
    const at = new Date().toISOString(),
      item = {
        id: randomUUID(),
        seller_id: product.seller_id,
        name: product.name,
        variant_name: "Global",
        quantity: 1,
        price: 10000,
        warranty_days: days,
        delivered_at: new Date(Date.now() - age * 86400000).toISOString(),
        seller_settled_at: settled ? at : null,
        seller_net: 8371,
      };
    const o = {
      id: randomUUID(),
      number: `KN-${randomUUID().slice(0, 12)}`,
      user_id: buyer,
      status: "completed",
      subtotal: 10000,
      total: 9001,
      paid_at: at,
      created_at: at,
      items: [item],
    };
    db.orders.push(o);
    return { order: o, item };
  };
  return { store, buyer, seller, other, admin, stranger, p, q, foreign, order };
}
test("one pair shares prepurchase, purchases, old messages, private files and exact notification receipts", async () => {
  const f = fixture(),
    { store, buyer, seller, p, q, foreign, other, stranger, admin } = f;
  const thread = await openChatThread(store, buyer, { product_id: p.id });
  assert.equal(
    await openChatThread(store, buyer, { product_id: q.id }),
    thread,
  );
  assert.notEqual(
    await openChatThread(store, buyer, { product_id: foreign.id }),
    thread,
  );
  await assert.rejects(
    openChatThread(store, stranger, { item_id: randomUUID() }),
  );
  await assert.rejects(
    openChatThread(store, buyer, { product_id: p.id, item_id: randomUUID() }),
  );
  const input = {
    action: "message",
    body: "Before buying",
    request_id: randomUUID(),
  };
  await threadConversation(store, buyer, thread, input);
  await threadConversation(store, buyer, thread, input);
  assert.equal(
    (await threadConversation(store, seller, thread)).messages.length,
    1,
  );
  await assert.rejects(threadConversation(store, stranger, thread));
  await assert.rejects(threadConversation(store, other, thread));
  await assert.rejects(
    threadConversation(store, admin, thread, {
      ...input,
      request_id: randomUUID(),
    }),
  );
  assert.equal(
    (await threadConversation(store, admin, thread)).can_message,
    false,
  );
  const a = f.order(p),
    b = f.order(q),
    c = f.order(foreign);
  syncPurchaseThreads(store, true);
  syncPurchaseThreads(store, true);
  assert.equal(
    await openChatThread(store, seller, { item_id: b.item.id }),
    thread,
  );
  const view = await threadConversation(store, seller, thread);
  assert.equal(view.messages.filter((m) => m.kind === "purchase").length, 2);
  assert.equal(view.items.length, 2);
  assert.ok(!view.items.some((i) => i.id === c.item.id));
  assert.equal((await listChatThreads(store, buyer)).total, 2);
  assert.equal((await threadUnreadCounts(store, seller))[thread], 3);
  const mids = view.messages.map((m) => m.id);
  const unscoped = { id: "account:event", user_id: seller, read_at: null };
  store.db.notifications.push(unscoped);
  assert.equal(
    (
      await readThreadMessages(store, seller, thread, {
        message_ids: mids.slice(0, 2),
      })
    ).updated,
    2,
  );
  assert.equal((await threadUnreadCounts(store, seller))[thread], 1);
  assert.equal(unscoped.read_at, null);
  await assert.rejects(
    readThreadMessages(store, stranger, thread, { message_ids: mids }),
  );
  const legacy = randomUUID(),
    mid = randomUUID(),
    file = randomUUID();
  store.db.product_chats = [
    {
      id: legacy,
      buyer_id: buyer,
      seller_id: seller,
      product_id: q.id,
      created_at: new Date().toISOString(),
    },
  ];
  store.db.product_chat_messages = [
    {
      id: mid,
      chat_id: legacy,
      author_id: seller,
      body: "Historical support",
      created_at: new Date().toISOString(),
    },
  ];
  store.db.order_chat_attachments = [
    {
      id: file,
      product_chat_id: legacy,
      product_message_id: mid,
      name: "old.txt",
      bytes: 1,
      mime: "text/plain",
      ready: true,
    },
  ];
  assert.equal(
    await openChatThread(store, buyer, { legacy_chat_id: legacy }),
    thread,
  );
  assert.ok(
    (await threadConversation(store, buyer, thread)).messages.some(
      (m) => m.id === mid && m.attachments[0].id === file,
    ),
  );
  assert.equal((await threadAttachment(store, buyer, thread, file)).id, file);
  await assert.rejects(threadAttachment(store, other, thread, file));
  assert.equal(a.order.status, "completed");
});
test("warranty batches reject invalid sets atomically, repay only original seller net and retry safely", async () => {
  const f = fixture(),
    { store, buyer, seller, admin, p, q, foreign } = f;
  const t = await openChatThread(store, buyer, { product_id: p.id });
  const a = f.order(p, 30, 3, true),
    b = f.order(q),
    expired = f.order(p, 2, 3),
    none = f.order(p, 0),
    outside = f.order(foreign);
  syncPurchaseThreads(store, true);
  const input = (ids) => ({
    action: "refund",
    item_ids: ids,
    reason: "Warranty products could not be replaced",
    request_id: randomUUID(),
  });
  for (const ids of [
    [a.item.id, expired.item.id],
    [a.item.id, none.item.id],
    [a.item.id, outside.item.id],
    [a.item.id, a.item.id],
  ])
    await assert.rejects(refundThreadItems(store, seller, t, input(ids)));
  await assert.rejects(refundThreadItems(store, buyer, t, input([a.item.id])));
  await assert.rejects(refundThreadItems(store, admin, t, input([a.item.id])));
  assert.equal(store.db.users.find((u) => u.id === buyer).balance, 0);
  assert.equal(store.db.tickets.length, 0);
  const request = { ...input([a.item.id, b.item.id]), action: "request" };
  await refundThreadItems(store, buyer, t, request);
  await refundThreadItems(store, buyer, t, request);
  assert.equal(store.db.seller_disputes.length, 2);
  const body = input([a.item.id, b.item.id]);
  await refundThreadItems(store, seller, t, body);
  await refundThreadItems(store, seller, t, {
    ...body,
    item_ids: [b.item.id, a.item.id],
  });
  assert.equal(store.db.users.find((u) => u.id === buyer).balance, 18002);
  assert.equal(store.db.users.find((u) => u.id === seller).balance, 0);
  assert.equal(store.db.users.find((u) => u.id === seller).seller_debt, 8271);
  assert.equal(
    store.db.orders.find((o) => o.id === outside.order.id).items[0].refunded_at,
    undefined,
  );
  assert.equal(
    store.db.chat_thread_messages.filter((m) => m.kind === "refund").length,
    1,
  );
  await assert.rejects(
    refundThreadItems(store, seller, t, {
      ...body,
      reason: "Changing a committed confirmation is rejected",
    }),
  );
  assert.equal(moneyAction(`/thread-chat/${t}/refunds`, body), "thread-refund");
  assert.equal(moneyAction(`/thread-chat/${t}/refunds`, request), null);
});
test('admin review can resolve an in-time warranty request after seller settlement and expiry',async()=>{
  const f=fixture(),t=await openChatThread(f.store,f.buyer,{product_id:f.p.id}),a=f.order(f.p,30,3,true);
  f.store.audit=()=>{};syncPurchaseThreads(f.store,true);
  await refundThreadItems(f.store,f.buyer,t,{action:'request',item_ids:[a.item.id],reason:'The delivered product needs warranty support',request_id:randomUUID()});
  a.item.delivered_at=new Date(Date.now()-40*86400000).toISOString();
  f.store.db.seller_disputes.find(d=>d.item_id===a.item.id).created_at=new Date(Date.now()-20*86400000).toISOString();
  await sellerConversation(f.store,f.admin,a.item.id,'refund','Admin resolves the request filed within warranty');
  assert.equal(a.item.refund_amount,9001);assert.equal(f.store.db.users.find(u=>u.id===f.buyer).balance,9001);
  assert.equal(f.store.db.users.find(u=>u.id===f.seller).seller_debt,8271);
});

test("failed persistence restores a complete demo batch, including balances, receipts and tickets", async () => {
  const f = fixture(),
    t = await openChatThread(f.store, f.buyer, { product_id: f.p.id }),
    a = f.order(f.p);
  syncPurchaseThreads(f.store, true);
  const before = structuredClone(f.store.db);
  f.store.save = () => {
    throw new Error("disk full");
  };
  await assert.rejects(
    refundThreadItems(f.store, f.seller, t, {
      action: "refund",
      item_ids: [a.item.id],
      reason: "Cannot replace this product",
      request_id: randomUUID(),
    }),
  );
  assert.deepEqual(f.store.db, before);
});
