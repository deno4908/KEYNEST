import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { SELLER_TERMS_VERSION } from "../shared/seller-terms.js";

export async function testChatThreadsDb(db) {
  const scalar = async (sql, args = []) =>
    Object.values((await db.query(sql, args)).rows[0])[0];
  const denied = async (work) => {
    await db.exec("savepoint thread_denied");
    await assert.rejects(work);
    await db.exec("rollback to thread_denied; release thread_denied");
  };
  await db.exec("begin");
  try {
    const buyer = randomUUID(),
      seller = randomUUID(),
      other = randomUUID(),
      stranger = randomUUID(),
      admin = randomUUID();
    for (const [id, role] of [
      [buyer, "customer"],
      [seller, "seller"],
      [other, "seller"],
      [stranger, "customer"],
      [admin, "admin"],
    ]) {
      await db.query("insert into auth.users(id,email) values($1,$2)", [
        id,
        `${id}@thread.test`,
      ]);
      await db.query("update profiles set role=$2,balance=0 where id=$1", [
        id,
        role,
      ]);
      if (role === "seller")
        await db.query(
          "update profiles set seller_terms_version=$2,seller_terms_accepted_at=now() where id=$1",
          [id, SELLER_TERMS_VERSION],
        );
    }
    const makeProduct = async (sid, name) => {
      const product = await scalar(
        "insert into products(slug,name,category,platform,seller_id) values($1,$2,'game','Steam',$3) returning id",
        [randomUUID(), name, sid],
      );
      const variant = await scalar(
        "insert into variants(product_id,name,price,original_price,delivery,stock,warranty_days) values($1,$2,10000,10000,'manual',20,30) returning id",
        [product, name],
      );
      await db.query(
        "update products set active=true,review_status='approved' where id=$1",
        [product],
      );
      return { product, variant, name };
    };
    const p = await makeProduct(seller, "First product"),
      q = await makeProduct(seller, "Second product"),
      foreign = await makeProduct(other, "Other shop");
    const open = (actor, product) =>
      scalar("select open_chat_thread($1,$2)", [actor, product]);
    const thread = await open(buyer, p.product);
    assert.equal(
      await open(buyer, q.product),
      thread,
      "one pair for different products",
    );
    const another = await open(buyer, foreign.product),
      outsider = await open(stranger, p.product);
    assert.notEqual(another, thread);
    assert.notEqual(outsider, thread);
    const read = (actor, id = thread) =>
      scalar("select thread_conversation($1,$2)", [actor, id]);
    await denied(() => read(stranger));
    assert.equal((await read(admin)).can_message, false);
    await denied(() =>
      scalar(
        "select thread_conversation($1,$2,'message','observer write',$3)",
        [admin, thread, randomUUID()],
      ),
    );
    const request = randomUUID();
    await scalar(
      "select thread_conversation($1,$2,'message','Before purchase',$3)",
      [buyer, thread, request],
    );
    await scalar(
      "select thread_conversation($1,$2,'message','Before purchase',$3)",
      [buyer, thread, request],
    );
    await denied(() =>
      scalar("select thread_conversation($1,$2,'message','Changed retry',$3)", [
        buyer,
        thread,
        request,
      ]),
    );
    assert.equal((await read(seller)).messages.length, 1);
    const legacy = await scalar("select open_product_chat($1,$2)", [
      buyer,
      p.product,
    ]);
    await scalar(
      "select product_conversation($1,$2,'message','Historical product reply',$3)",
      [seller, legacy, randomUUID()],
    );
    assert.equal(
      await scalar("select open_chat_thread($1,null,null,$2)", [buyer, legacy]),
      thread,
    );
    const order = async (product, days = 30, age = 3, settled = false) => {
      const oid = await scalar(
        "insert into orders(user_id,subtotal,total,method,status,idempotency,fingerprint,paid_at) values($1,10000,9001,'wallet','completed',$2,'{}',clock_timestamp()) returning id",
        [buyer, randomUUID()],
      );
      const item = await scalar(
        "insert into order_items(order_id,variant_id,product_id,name,variant_name,price,quantity,delivery) values($1,$2,$3,$4,$4,10000,1,'manual') returning id",
        [oid, product.variant, product.product, product.name],
      );
      // Simulate the immutable purchased warranty snapshot and delivered time.
      await db.query(
        "update order_items set warranty_days=$2,delivered_at=clock_timestamp()-make_interval(days=>$3),seller_settled_at=case when $4 then clock_timestamp()-interval '1 day' end,seller_net=8371,seller_gross=9001,seller_fee=630 where id=$1",
        [item, days, age, settled],
      );
      await db.exec(
        "set constraints all immediate;set constraints all deferred",
      );
      return { oid, item };
    };
    const a = await order(p, 30, 3, true),
      b = await order(q, 30, 3, false),
      expired = await order(p, 2, 3, false),
      none = await order(p, 0, 0, false),
      outside = await order(foreign);
    const event = (await read(seller)).messages.find(
      (m) => m.kind === "purchase" && m.payload.order_id === a.oid,
    );
    assert.ok(event);
    assert.equal(event.payload.items.length, 1);
    assert.equal(
      (await read(seller)).items.find((i) => i.id === a.item).can_refund,
      true,
      "settled 48h revenue does not shorten 30-day warranty",
    );
    assert.equal(
      (await read(seller)).items.find((i) => i.id === expired.item).can_refund,
      false,
    );
    assert.equal(
      (await read(seller)).items.find((i) => i.id === none.item).can_refund,
      false,
    );
    assert.ok(!(await read(seller)).items.some((i) => i.id === outside.item));
    assert.equal(
      (await scalar("select list_chat_threads($1)", [seller])).total,
      2,
      "one buyer thread plus the other buyer, never a product thread",
    );
    const count = (await scalar("select thread_unread_counts($1)", [seller]))[
      thread
    ];
    assert.ok(count >= 5);
    const mid = (await read(seller)).messages.find(
      (m) => m.body === "Before purchase",
    ).id;
    await scalar("select read_thread_messages($1,$2,$3::uuid[])", [
      seller,
      thread,
      [mid, event.id],
    ]);
    assert.equal(
      (await scalar("select thread_unread_counts($1)", [seller]))[thread],
      count - 2,
    );
    await denied(() =>
      scalar("select read_thread_messages($1,$2,$3::uuid[])", [
        seller,
        outsider,
        [mid],
      ]),
    );
    await denied(() =>
      scalar("select read_thread_messages($1,$2,$3::uuid[])", [
        stranger,
        thread,
        [mid],
      ]),
    );
    const legacyFile = randomUUID(),
      legacyMessage = await scalar(
        "insert into seller_chat_messages(item_id,author_id,body,request_id) values($1,$2,'Historical order message',$3) returning id",
        [a.item, buyer, randomUUID()],
      );
    await db.query(
      "insert into order_chat_attachments(id,item_id,author_id,message_id,name,mime,bytes,sha256,ready) values($1,$2,$3,$4,'evidence.txt','text/plain',10,$5,true)",
      [legacyFile, a.item, buyer, legacyMessage, "a".repeat(64)],
    );
    assert.equal(
      (
        await scalar("select to_jsonb(thread_attachment($1,$2,$3))", [
          seller,
          thread,
          legacyFile,
        ])
      ).id,
      legacyFile,
    );
    await denied(() =>
      scalar("select thread_attachment($1,$2,$3)", [
        seller,
        outsider,
        legacyFile,
      ]),
    );
    // Membership in two threads must not grant access to the other thread's
    // file, including nullable columns used by the preserved legacy schema.
    await denied(()=>scalar('select thread_attachment($1,$2,$3)',[buyer,another,legacyFile]));
    const privateDraft=randomUUID();
    await db.query("insert into order_chat_attachments(id,item_id,author_id,name,mime,bytes,sha256,ready) values($1,$2,$3,'draft.txt','text/plain',10,$4,true)",[privateDraft,a.item,buyer,'c'.repeat(64)]);
    await denied(()=>scalar('select thread_attachment($1,$2,$3)',[buyer,thread,privateDraft]));
    await denied(()=>scalar('select thread_attachment($1,$2,$3)',[buyer,another,privateDraft]));
    const file = randomUUID(),
      meta = {
        name: "new.txt",
        mime: "text/plain",
        bytes: 10,
        sha256: "b".repeat(64),
      };
    await scalar("select reserve_thread_attachment($1,$2,$3,$4)", [
      buyer,
      thread,
      file,
      JSON.stringify(meta),
    ]);
    await db.query("update order_chat_attachments set ready=true where id=$1", [
      file,
    ]);
    await scalar(
      "select thread_conversation($1,$2,'message','',$3,$4::uuid[])",
      [buyer, thread, randomUUID(), [file]],
    );
    const refund = (
      actor,
      items,
      action = "refund",
      request = randomUUID(),
      reason = "Warranty refund for selected products",
    ) =>
      scalar("select refund_thread_items($1,$2,$3,$4::uuid[],$5,$6)", [
        actor,
        thread,
        action,
        items,
        reason,
        request,
      ]);
    for (const bad of [
      [a.item, expired.item],
      [a.item, none.item],
      [a.item, outside.item],
      [a.item, a.item],
    ])
      await denied(() => refund(seller, bad));
    assert.equal(
      await scalar("select balance::int from profiles where id=$1", [buyer]),
      0,
      "no partial batch refund",
    );
    await denied(() => refund(buyer, [a.item]));
    await denied(() => refund(admin, [a.item]));
    await denied(() => refund(stranger, [a.item], "request"));
    const req = randomUUID();
    await refund(buyer, [a.item, b.item], "request", req);
    assert.equal(
      await scalar(
        "select count(*)::int from seller_disputes where item_id=any($1::uuid[]) and status='open'",
        [[a.item, b.item]],
      ),
      2,
    );
    await refund(buyer, [b.item, a.item], "request", req);
    // One settled item, pending withdrawals and insufficient seller balance.
    await db.query("update profiles set balance=500 where id=$1", [seller]);
    await db.query(
      "insert into seller_withdrawals(user_id,amount,bank,account_number,account_name,idempotency) values($1,50000,'TEST','123456','Seller',$2)",
      [seller, randomUUID()],
    );
    const batch = randomUUID();
    await db.exec("set local role service_role");
    await refund(seller, [a.item, b.item], "refund", batch);
    await db.exec("reset role");
    assert.equal(
      await scalar("select balance::int from profiles where id=$1", [buyer]),
      18002,
    );
    assert.equal(
      await scalar("select balance::int from profiles where id=$1", [seller]),
      42129,
      "pending withdrawal is returned then only original net recovered",
    );
    assert.equal(
      await scalar("select seller_debt::int from profiles where id=$1", [
        seller,
      ]),
      0,
    );
    await refund(seller, [b.item, a.item], "refund", batch);
    assert.equal(
      await scalar("select balance::int from profiles where id=$1", [buyer]),
      18002,
      "retry cannot double credit",
    );
    await denied(() => refund(seller, [a.item], "refund", batch));
    await denied(() => refund(seller, [a.item]));
    assert.equal(
      await scalar("select refunded_at from order_items where id=$1", [
        expired.item,
      ]),
      null,
    );
    assert.equal(
      await scalar("select refunded_at from order_items where id=$1", [
        outside.item,
      ]),
      null,
    );
    const low = await order(p, 30, 3, true);
    await db.query("update profiles set balance=100 where id=$1", [seller]);
    await refund(seller, [low.item]);
    assert.equal(
      await scalar("select seller_debt::int from profiles where id=$1", [
        seller,
      ]),
      8271,
      "only unrecovered original net becomes debt",
    );
    assert.equal(
      await scalar("select balance::int from profiles where id=$1", [seller]),
      0,
    );
    const fresh = await order(p, 30, 0, false);
    await db.exec("savepoint batch_rollback");
    await refund(seller, [fresh.item]);
    await db.exec("rollback to batch_rollback;release batch_rollback");
    assert.equal(
      await scalar("select refunded_at from order_items where id=$1", [
        fresh.item,
      ]),
      null,
    );
    const escalated = await order(p, 30, 3, true);
    await refund(buyer, [escalated.item], "request");
    await db.query(
      "update order_items set delivered_at=clock_timestamp()-interval '40 days' where id=$1",
      [escalated.item],
    );
    await db.query(
      "update seller_disputes set created_at=clock_timestamp()-interval '20 days' where item_id=$1",
      [escalated.item],
    );
    await denied(() => refund(seller, [escalated.item]));
    await db.exec("set local role service_role");
    await scalar(
      "select seller_conversation($1,$2,'refund','Admin resolves the request filed within warranty')",
      [admin, escalated.item],
    );
    await db.exec("reset role");
    assert.ok(
      await scalar("select refunded_at from order_items where id=$1", [
        escalated.item,
      ]),
      "existing admin resolution handles an in-time warranty request after payout and expiry",
    );
    assert.ok(
      (await read(buyer)).messages.some(
        (m) =>
          m.kind === "refund" &&
          m.payload.items.some((i) => i.id === escalated.item),
      ),
    );
    assert.ok(!JSON.stringify(await read(buyer)).includes("account_number"));
    for (const role of ["anon", "authenticated"]) {
      for (const table of [
        "chat_threads",
        "chat_thread_messages",
        "chat_refund_batches",
      ])
        assert.equal(
          await scalar("select has_table_privilege($1,$2,$3)", [
            role,
            table,
            "SELECT",
          ]),
          false,
        );
      for (const fn of [
        "thread_conversation(uuid,uuid,text,text,uuid,uuid[])",
        "refund_thread_items(uuid,uuid,text,uuid[],text,uuid)",
        "thread_attachment(uuid,uuid,uuid)",
      ])
        assert.equal(
          await scalar("select has_function_privilege($1,$2,$3)", [
            role,
            fn,
            "EXECUTE",
          ]),
          false,
        );
    }
    assert.equal(
      await scalar(
        "select has_function_privilege('service_role','chat_thread_history(uuid)','EXECUTE')",
      ),
      false,
    );
    assert.equal(
      await scalar(
        "select has_function_privilege('service_role','refund_thread_items(uuid,uuid,text,uuid[],text,uuid)','EXECUTE')",
      ),
      true,
    );
  } finally {
    await db.exec("rollback");
  }
}
