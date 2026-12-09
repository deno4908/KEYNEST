import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

export async function testIpAccessDb(db) {
  const scalar = async (sql, params = []) =>
    Object.values((await db.query(sql, params)).rows[0])[0];
  await db.exec("begin; truncate public.ip_bans;");
  try {
    const admin = randomUUID(),
      customer = randomUUID(),
      suspended = randomUUID();
    for (const id of [admin, customer, suspended])
      await db.query("insert into auth.users(id,email) values($1,$2)", [
        id,
        `${id}@bans.example.test`,
      ]);
    await db.query(
      "update profiles set role='admin' where id=any($1::uuid[])",
      [[admin, suspended]],
    );
    await db.query(
      "insert into account_controls(user_id,suspended) values($1,true)",
      [suspended],
    );
    async function rejected(args, pattern) {
      await db.exec("savepoint rejected_ban");
      await assert.rejects(
        db.query("select set_ip_ban($1,$2,$3,$4,$5)", args),
        pattern,
      );
      await db.exec("rollback to rejected_ban");
    }
    const input = [admin, "192.0.2.44", "192.0.2.10", "Repeated abuse", 60];
    await rejected([customer, ...input.slice(1)], /Admin required/);
    await rejected([suspended, ...input.slice(1)], /Admin required/);
    await rejected(
      [admin, input[1], input[1], ...input.slice(3)],
      /Cannot ban current IP/,
    );
    await rejected(
      [admin, input[1], null, ...input.slice(3)],
      /Cannot ban current IP/,
    );
    await rejected(
      [admin, "192.0.2.0/24", ...input.slice(2)],
      /Host IP required/,
    );
    await rejected(
      [admin, "::ffff:192.0.2.44", ...input.slice(2)],
      /Host IP required/,
    );
    await rejected([...input.slice(0, 4), 0], /Invalid IP ban/);
    await rejected([...input.slice(0, 3), " ", 60], /Invalid IP ban/);
    const first = await scalar("select set_ip_ban($1,$2,$3,$4,$5)", input);
    assert.equal(first.ip, input[1]);
    assert.ok(first.expires_at);
    const changed = await scalar("select set_ip_ban($1,$2,$3,$4,$5)", [
      ...input.slice(0, 4),
      null,
    ]);
    assert.equal(changed.id, first.id);
    assert.equal(changed.expires_at, null);
    assert.equal(await scalar("select count(*)::int from ip_bans"), 1);
    const ipv6 = await scalar("select set_ip_ban($1,$2,$3,$4,$5)", [
      admin,
      "2001:0db8:0:0:0:0:0:1",
      input[2],
      "IPv6 abuse",
      15,
    ]);
    assert.equal(ipv6.ip, "2001:db8::1");
    assert.equal((await scalar("select active_ip_bans()")).length, 2);
    await db.query(
      "update ip_bans set expires_at=now()-interval '1 second' where id=$1",
      [ipv6.id],
    );
    assert.equal((await scalar("select active_ip_bans()")).length, 1);
    await db.query("select prune_ids_events()");
    assert.equal(
      (await scalar("select active_ip_bans()")).length,
      1,
      "permanent ban survives IDS pruning",
    );
    await db.exec("savepoint denied_unban");
    await assert.rejects(
      db.query("select revoke_ip_ban($1,$2)", [customer, first.id]),
      /Admin required/,
    );
    await db.exec("rollback to denied_unban");
    assert.equal(
      await scalar("select revoke_ip_ban($1,$2)", [admin, first.id]),
      true,
    );
    assert.equal(
      await scalar("select revoke_ip_ban($1,$2)", [admin, first.id]),
      false,
    );
    assert.deepEqual(await scalar("select active_ip_bans()"), []);
    assert.equal(
      await scalar(
        "select count(*)::int from audit_logs where user_id=$1 and action in ('ip_banned','ip_unbanned')",
        [admin],
      ),
      4,
    );
    for (const role of ["anon", "authenticated"]) {
      assert.equal(
        await scalar(
          "select has_table_privilege($1,'public.ip_bans','SELECT,INSERT,UPDATE,DELETE')",
          [role],
        ),
        false,
      );
      for (const fn of [
        "active_ip_bans()",
        "set_ip_ban(uuid,inet,inet,text,integer)",
        "revoke_ip_ban(uuid,uuid)",
      ])
        assert.equal(
          await scalar("select has_function_privilege($1,$2,'EXECUTE')", [
            role,
            fn,
          ]),
          false,
        );
    }
    assert.equal(
      await scalar(
        "select has_function_privilege('service_role','active_ip_bans()','EXECUTE')",
      ),
      true,
    );
  } finally {
    await db.exec("rollback");
  }
}
