import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {PGlite} from '@electric-sql/pglite';
import {databaseStep} from '../scripts/database-sql.js';

test('IDS setup guard preserves owners/privileges and rolls back unrelated SQL or grants',async()=>{
  const sql=databaseStep('071_ids_exempt_mail.sql');
  const guarded=execFileSync(process.platform==='win32'?'python':'python3',['-c',"import importlib.util,sys;s=importlib.util.spec_from_file_location('setup','deploy/ids/apply-exemption.py');m=importlib.util.module_from_spec(s);s.loader.exec_module(m);print(m.checked_sql(sys.stdin.read()))"],{input:sql,encoding:'utf8'});
  const db=new PGlite();
  try {
    await db.exec(`create role anon;create role authenticated;create role service_role;create schema auth;
      create table security_alert_emails(id uuid,claim_token uuid,status text,attempts int,sent_at timestamptz,lease_until timestamptz,last_error text,available_at timestamptz);
      create function unrelated_ids_fixture() returns int language sql as $$select 1$$;`);
    const old=databaseStep('061_security_center.sql').match(/create function public\.finish_security_alert_email[\s\S]*?end \$\$;/)[0];
    await db.exec(old+`revoke all on function finish_security_alert_email(uuid,uuid,boolean,text) from public,anon,authenticated;
      grant execute on function finish_security_alert_email(uuid,uuid,boolean,text) to service_role;`);
    const fingerprint=async()=>JSON.stringify((await db.query("select proowner,proacl,prosecdef,proconfig from pg_proc where oid='finish_security_alert_email(uuid,uuid,boolean,text)'::regprocedure")).rows);
    const before=await fingerprint();
    await db.exec(guarded);assert.equal(await fingerprint(),before);
    await db.exec(guarded);assert.equal(await fingerprint(),before,'Idempotent after installation');
    for(const edit of [
      'grant execute on function finish_security_alert_email(uuid,uuid,boolean,text) to anon;',
      'grant select on security_alert_emails to authenticated;',
      'create or replace function unrelated_ids_fixture() returns int language sql as $$select 2$$;',
      'alter role service_role superuser;',
    ]) {
      await assert.rejects(db.exec(guarded.replace('do $ids_guard$',edit+'\ndo $ids_guard$')));
      await db.exec('rollback');assert.equal(await fingerprint(),before);
      assert.equal((await db.query('select unrelated_ids_fixture() value')).rows[0].value,1);
    }
  } finally {await db.close();}
});
