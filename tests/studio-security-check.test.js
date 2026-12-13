import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {PGlite} from '@electric-sql/pglite';

test('Studio diagnostic emits allowlisted metadata and executes its SQL in a read-only transaction',async()=>{
  const sql=execFileSync(process.platform==='win32'?'python':'python3',['-c',String.raw`
import importlib.util,io,json
from pathlib import Path
p=Path('scripts/check-studio-security.py');s=importlib.util.spec_from_file_location('check',p);m=importlib.util.module_from_spec(s);s.loader.exec_module(m)
c={'Name':'/supabase-studio','State':{'Running':True},'Config':{'Env':['POSTGRES_PASSWORD=PRIVATE','SUPABASE_SERVICE_KEY=PRIVATE','PG_META_CRYPTO_KEY=PRIVATE','POSTGRES_USER_READ_WRITE=postgres']}}
result=m.container_summary([c]);assert result[0]['sql_write_role']=='postgres';assert result[0]['meta_crypto_key_present'];assert 'PRIVATE' not in json.dumps(result)
n=m.nginx_summary('auth_request /_keynest/check;\nproxy_set_header Authorization PRIVATE;\nserver_tokens off;');assert n['gate_auth_request'];assert 'PRIVATE' not in json.dumps(n)
class Response(io.BytesIO):
    status=403;headers={'Authorization':'PRIVATE','Set-Cookie':'PRIVATE','X-Keynest-Studio-Gate':'1'}
assert 'PRIVATE' not in json.dumps(m.inspect_response(Response(b'PRIVATE')))
assert m.safe_role('PRIVATE')=='other'
print(m.diagnostic_sql('192.0.2.87'))
`],{encoding:'utf8'});
  assert.match(sql,/begin read only;/);
  const db=new PGlite();
  try {
    await db.exec(`create role anon;create role authenticated;create role service_role;create role supabase_admin superuser;
      create schema auth;
      create table auth.users(id uuid primary key,email_confirmed_at timestamptz);
      create table auth.sessions(id uuid primary key,user_id uuid,created_at timestamptz,aal text,not_after timestamptz);
      create table auth.mfa_factors(user_id uuid,status text);
      create table public.profiles(id uuid primary key,role text);
      create table public.app_sessions(id uuid primary key,user_id uuid,auth_session_id uuid,revoked_at timestamptz);
      create table public.account_controls(user_id uuid,suspended boolean,sessions_revoked_before timestamptz,session_exception uuid);
      create table public.ip_bans(ip inet,revoked_at timestamptz,expires_at timestamptz);
      create function public.password_age_policy(uuid) returns jsonb language sql as $$select '{"expired":false}'::jsonb$$;`);
    await db.exec(readFileSync('supabase/migrations/066_studio_admin_access.sql','utf8'));
    const results=await db.exec(sql);
    const report=results.find(r=>r.rows.length)?.rows[0].jsonb_build_object;
    assert.ok(report.studio_rpc.exists);assert.equal(report.studio_rpc.browser_execute,false);
    assert.equal(report.studio_rpc.service_execute,true);assert.equal(report.known_server_ip_blocked,false);
    assert.equal(report.admin_sessions.total,0);assert.equal(report.roles.length,2);
  } finally {await db.close();}
});
