import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

export async function testLogoutDb(db) {
  const scalar = async (sql, params = []) => Object.values((await db.query(sql, params)).rows[0])[0];
  await db.exec('begin');
  try {
    const uid = randomUUID(), other = randomUUID();
    const tracked = randomUUID(), fresh = randomUUID(), keep = randomUUID(), foreign = randomUUID();
    for (const id of [uid, other]) await db.query('insert into auth.users(id,email) values($1,$2)', [id, `${id}@logout.example.test`]);
    for (const id of [tracked, fresh, keep, foreign]) {
      await db.query('insert into auth.sessions(id,user_id) values($1,$2)', [id, id === foreign ? other : uid]);
      await db.query('insert into auth.refresh_tokens(id,session_id) values($1,$2)', [randomUUID(), id]);
    }
    await db.query("select authorize_app_session($1,$2,'tracked-logout','Test')", [uid, tracked]);
    // A provider-table failure must roll back the application tombstone and
    // token deletion too, so an unconfirmed response can safely be retried.
    await db.exec(`create function pg_temp.fail_logout_delete() returns trigger language plpgsql as $$
      begin raise exception 'simulated Auth delete failure'; end $$;
      create trigger test_logout_failure before delete on auth.sessions
      for each row execute function pg_temp.fail_logout_delete();
      savepoint failed_logout;`);
    await assert.rejects(db.query('select logout_app_session($1,$2)', [uid, tracked]), /simulated Auth delete failure/);
    await db.exec('rollback to failed_logout; release failed_logout; drop trigger test_logout_failure on auth.sessions;');
    assert.equal(await scalar('select revoked_at is null from app_sessions where auth_session_id=$1', [tracked]), true);
    assert.equal(await scalar('select count(*)::int from auth.sessions where id=$1', [tracked]), 1);
    assert.equal(await scalar('select count(*)::int from auth.refresh_tokens where session_id=$1', [tracked]), 1);
    await db.exec('set local role service_role');
    assert.equal(await scalar('select logout_app_session($1,$2)', [uid, tracked]), true);
    await db.exec('reset role');
    assert.equal(await scalar('select revoked_at is not null from app_sessions where auth_session_id=$1', [tracked]), true);
    assert.equal(await scalar('select count(*)::int from auth.sessions where id=$1', [tracked]), 0);
    assert.equal(await scalar('select count(*)::int from auth.refresh_tokens where session_id=$1', [tracked]), 0);
    assert.equal(await scalar('select count(*)::int from auth.sessions where id=any($1::uuid[])', [[fresh, keep, foreign]]), 3);
    assert.equal((await scalar("select authorize_app_session($1,$2,'tracked-logout','Test')", [uid, tracked])).status, 'revoked');
    assert.equal(await scalar('select logout_app_session($1,$2)', [uid, tracked]), true);
    assert.equal(await scalar('select logout_app_session($1,$2)', [uid, foreign]), false);
    assert.equal(await scalar('select count(*)::int from auth.sessions where id=$1', [foreign]), 1);
    // Suspension and a device never registered in app_sessions must not trap a
    // user in their session. Other devices and accounts survive unchanged.
    await db.query('insert into account_controls(user_id,suspended) values($1,true)', [uid]);
    assert.equal(await scalar('select logout_app_session($1,$2)', [uid, fresh]), true);
    assert.equal(await scalar('select count(*)::int from auth.refresh_tokens where session_id=$1', [fresh]), 0);
    assert.equal(await scalar('select count(*)::int from auth.sessions where id=any($1::uuid[])', [[keep, foreign]]), 2);
    assert.equal(await scalar('select logout_app_session(null,$1)', [keep]), false);
    for (const role of ['anon', 'authenticated'])
      assert.equal(await scalar("select has_function_privilege($1,'public.logout_app_session(uuid,uuid)','EXECUTE')", [role]), false);
    assert.equal(await scalar("select has_function_privilege('service_role','public.logout_app_session(uuid,uuid)','EXECUTE')"), true);
  } finally { await db.exec('rollback'); }
}
