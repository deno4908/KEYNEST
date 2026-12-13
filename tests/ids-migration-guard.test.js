import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {PGlite} from '@electric-sql/pglite';
import {pgcrypto} from '@electric-sql/pglite/contrib/pgcrypto';
import {databaseSteps,databaseStep} from '../scripts/database-sql.js';

test('IDS migration guard commits valid metadata and rolls back unrelated privilege changes', async () => {
  const db=new PGlite({extensions:{pgcrypto}});
  try {
    await db.exec(`create role anon;create role authenticated;create role service_role bypassrls;
      create schema auth;grant usage on schema auth,public to anon,authenticated,service_role;
      create table auth.users(id uuid primary key,email text,encrypted_password text,raw_user_meta_data jsonb default '{}',email_confirmed_at timestamptz);
      create table auth.sessions(id uuid primary key,user_id uuid references auth.users(id),created_at timestamptz default now(),aal text default 'aal1');
      create table auth.mfa_factors(user_id uuid references auth.users(id),status text);
      create table auth.refresh_tokens(id uuid primary key,session_id uuid references auth.sessions(id) on delete cascade);
      create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
      grant execute on function auth.uid() to anon,authenticated,service_role;`);
    await db.exec(databaseSteps.filter(step=>Number(step.name.slice(0,3))<69).map(step=>step.sql).join('\n'));
    const prepare=sql=>execFileSync(process.platform==='win32'?'python':'python3',['-c',
      "import importlib.util,sys;from pathlib import Path;p=Path('deploy/ids/apply-accuracy.py');s=importlib.util.spec_from_file_location('guard',p);m=importlib.util.module_from_spec(s);s.loader.exec_module(m);print(m.checked_sql(sys.stdin.read()))"],{input:sql,encoding:'utf8'});
    const source=databaseStep('069_ids_accuracy.sql');
    const tampered=source.replace(/commit;\s*$/,"grant select on public.profiles to anon;\ncommit;\n");
    await assert.rejects(db.exec(prepare(tampered)),/Existing object ACL or unrelated function changed/);
    await db.exec('rollback;');
    assert.equal((await db.query("select to_regclass('public.ids_incident_live') as found")).rows[0].found,null);
    assert.equal((await db.query("select has_table_privilege('anon','public.profiles','SELECT') as allowed")).rows[0].allowed,false);
    await db.exec(prepare(source));
    assert.equal((await db.query("select public.ids_event_weight('waf_observation') as weight")).rows[0].weight,0);
    assert.ok((await db.query("select to_regclass('public.ids_incident_live') as found")).rows[0].found);
  } finally { await db.close(); }
});
