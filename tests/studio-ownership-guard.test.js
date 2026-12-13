import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {PGlite} from '@electric-sql/pglite';
import {pgcrypto} from '@electric-sql/pglite/contrib/pgcrypto';
import {databaseSteps,databaseStep} from '../scripts/database-sql.js';

test('Studio app ownership permits postgres DDL while preserving authorization, managed owners and browser grants',async()=>{
  const db=new PGlite({extensions:{pgcrypto}});
  try {
    await db.exec(`create role anon;create role authenticated;create role service_role bypassrls;create role supabase_admin superuser;
      create schema auth;grant usage on schema auth,public to anon,authenticated,service_role;
      create table auth.users(id uuid primary key,email text,encrypted_password text,raw_user_meta_data jsonb default '{}',email_confirmed_at timestamptz);
      create table auth.sessions(id uuid primary key,user_id uuid references auth.users(id),created_at timestamptz default now(),aal text default 'aal1');
      create table auth.mfa_factors(user_id uuid references auth.users(id),status text);
      create table auth.refresh_tokens(id uuid primary key,session_id uuid references auth.sessions(id) on delete cascade);
      create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
      grant execute on function auth.uid() to anon,authenticated,service_role;`);
    await db.exec(databaseSteps.filter(s=>Number(s.name.slice(0,3))<70).map(s=>s.sql).join('\n'));
    const scalar=async(sql,params=[])=>Object.values((await db.query(sql,params)).rows[0])[0];
    await db.exec(`alter view public.ids_incident_live owner to supabase_admin;
      alter function public.ids_event_weight(text) owner to supabase_admin;
      alter function public.ids_window(uuid,timestamptz,integer) owner to supabase_admin;
      alter function public.studio_session_allowed(uuid,uuid,uuid,boolean) owner to supabase_admin;
      set session authorization supabase_admin;
      alter role postgres rename to fixture_bootstrap;
      create role postgres bypassrls;
      grant usage,create on schema public to postgres;
      grant usage on schema auth to postgres;grant select on all tables in schema auth to postgres;`);
    // PostgreSQL forbids removing SUPERUSER from initdb's bootstrap OID. Keep
    // it under a fixture name and model Studio with a separate non-superuser.
    await db.exec(databaseStep('070_studio_app_ownership.sql').replaceAll("r.rolname='supabase_admin'","r.rolname='fixture_bootstrap'"));
    const prepare=sql=>execFileSync(process.platform==='win32'?'python':'python3',['-c',
      "import importlib.util,sys;from pathlib import Path;p=Path('deploy/studio/apply-app-ownership.py');s=importlib.util.spec_from_file_location('guard',p);m=importlib.util.module_from_spec(s);s.loader.exec_module(m);print(m.checked_sql(sys.stdin.read()))"],{input:sql,encoding:'utf8'});
    const source=databaseStep('070_studio_app_ownership.sql');
    await assert.rejects(db.exec(prepare(source.replace(/commit;\s*$/,'grant select on public.profiles to anon;\ncommit;'))),/Browser or service privileges changed/);
    await db.exec('rollback;');
    assert.equal(await scalar("select relowner::regrole::text from pg_class where oid='ids_incident_live'::regclass"),'supabase_admin');
    await db.exec(prepare(source));
    assert.equal(await scalar("select relowner::regrole::text from pg_class where oid='ids_incident_live'::regclass"),'postgres');
    assert.equal(await scalar("select has_table_privilege('anon','profiles','SELECT')"),false);
    assert.equal(await scalar("select rolsuper from pg_roles where rolname='postgres'"),false);
    await db.exec(`set role postgres;create table public.studio_edit_fixture(id int);alter table public.studio_edit_fixture add column value text;
      alter view public.ids_incident_live set (security_invoker=true);`);
    const definition=await scalar("select pg_get_functiondef('public.ids_event_weight(text)'::regprocedure)");
    await db.exec(definition);
    await db.exec('drop table public.studio_edit_fixture;reset role;');
    await db.exec(prepare(source)); // Idempotent on an already aligned database.
  } finally {await db.close();}
});
