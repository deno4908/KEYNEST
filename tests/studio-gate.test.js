import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import express from 'express';
import cookieParser from 'cookie-parser';
import { PGlite } from '@electric-sql/pglite';
import { createStudioGate } from '../server/studio-gate.js';
import { createMemoryNonceStore } from '../server/request-nonces.js';

test('Studio grants are admin-only, single-use, origin/agent-bound; cookie checks revalidate and fail closed', async t => {
  let now = Date.now(), active = true, offline = false, calls = 0;
  const uid = randomUUID(), sid = randomUUID(), appId = randomUUID();
  const token = `h.${Buffer.from(JSON.stringify({ sub: uid, session_id: sid, amr: [{method:'password'}] })).toString('base64url')}.s`;
  const config = { mode:'supabase', production:true, encryption:'ab'.repeat(32), studio:{enabled:true,origin:'https://db.keynest.store'} };
  const gate = createStudioGate({ config, clock:()=>now, nonceStore:createMemoryNonceStore(()=>now),
    store:{client:{rpc(name,args){
      calls++; assert.equal(name,'studio_session_allowed'); assert.equal(args.p_session,sid);
      return {abortSignal:async()=>({data:active,error:offline?{}:null})};
    }}} });
  const serverApp = express(); serverApp.use(express.json(),cookieParser());
  serverApp.use('/admin',(req,res,next)=>{
    req.user={id:uid,role:req.get('x-role')||'admin'}; req.authToken=token;req.sessionId=appId;next();
  },gate.privateRouter);
  serverApp.use('/gate',gate.publicRouter);
  serverApp.use((e,req,res,next)=>res.status(e.status||400).json({error:e.message}));
  const server=serverApp.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));t.after(()=>server.close());
  const base=`http://127.0.0.1:${server.address().port}`;
  const headers={'content-type':'application/json','user-agent':'StudioBrowser','origin':config.studio.origin,'x-app-request':'keynest-studio'};
  const issue=()=>fetch(base+'/admin/studio/access',{method:'POST',headers});
  const exchange=(grant,extra={})=>fetch(base+'/gate/exchange',{method:'POST',headers:{...headers,...extra},body:JSON.stringify({grant})});
  const getGrant=async()=>new URLSearchParams(new URL((await (await issue()).json()).url).hash.slice(1)).get('grant');
  assert.equal((await fetch(base+'/admin/studio/access',{method:'POST',headers:{...headers,'x-role':'customer'}})).status,403);
  const grant=await getGrant();assert.ok(grant);assert.ok(!grant.includes(uid));
  assert.equal((await exchange(grant,{origin:'https://evil.test'})).status,403);
  assert.equal((await exchange(grant,{'user-agent':'DifferentBrowser'})).status,403);
  assert.equal((await exchange(grant.slice(0,-1)+'z')).status,403);
  const response=await exchange(grant);assert.equal(response.status,200);
  const setCookie=response.headers.getSetCookie()[0];
  assert.match(setCookie,/^__Host-kn_studio=/);assert.match(setCookie,/HttpOnly/);assert.match(setCookie,/Secure/);assert.match(setCookie,/SameSite=Strict/);
  assert.doesNotMatch(setCookie,/Domain=|Bearer|refresh_token|access_token/);
  assert.equal((await exchange(grant)).status,403);
  const cookie=setCookie.split(';')[0];
  const check=()=>fetch(base+'/gate/check',{headers:{...headers,cookie}});
  assert.equal((await check()).status,204);
  assert.equal((await check()).status,204);
  assert.equal(calls,1);
  active=false;now+=1001;assert.equal((await check()).status,403);
  offline=true;now+=1001;assert.equal((await check()).status,503);
  active=true;offline=false;now+=1001;assert.equal((await check()).status,204);
  now+=15*60000;const before=calls;assert.equal((await check()).status,403);assert.equal(calls,before);
  const expired=await getGrant();now+=60001;assert.equal((await exchange(expired)).status,403);
});

test('Studio DB permission rejects missing/revoked/suspended/non-admin/expired sessions and requires MFA when enrolled', async () => {
  const db=new PGlite();const uid=randomUUID(),sid=randomUUID(),app=randomUUID();
  try {
    await db.exec(`create role anon;create role authenticated;create role service_role;
      create schema auth;
      create table auth.users(id uuid primary key,email_confirmed_at timestamptz);
      create table auth.sessions(id uuid primary key,user_id uuid,created_at timestamptz,aal text,not_after timestamptz);
      create table auth.mfa_factors(user_id uuid,status text);
      create table public.profiles(id uuid primary key,role text);
      create table public.app_sessions(id uuid primary key,user_id uuid,auth_session_id uuid,revoked_at timestamptz);
      create table public.account_controls(user_id uuid,suspended boolean,sessions_revoked_before timestamptz,session_exception uuid);
      create table public.fixture_policy(expired boolean);insert into public.fixture_policy values(false);
      create function public.password_age_policy(uuid) returns jsonb language sql as 'select jsonb_build_object(''expired'',expired) from public.fixture_policy';`);
    await db.exec(readFileSync('supabase/migrations/066_studio_admin_access.sql','utf8'));
    const check=async(oauth=false)=>(await db.query('select public.studio_session_allowed($1,$2,$3,$4) ok',[uid,sid,app,oauth])).rows[0].ok;
    assert.equal(await check(),false);
    await db.query('insert into auth.users values($1,now());',[uid]);
    await db.query("insert into public.profiles values($1,'admin')",[uid]);
    await db.query("insert into auth.sessions(id,user_id,created_at,aal) values($1,$2,now(),'aal1')",[sid,uid]);
    await db.query('insert into public.app_sessions values($1,$2,$3,null)',[app,uid,sid]);
    assert.equal(await check(),true);
    for(const [sql,undo] of [
      ["update profiles set role='customer'","update profiles set role='admin'"],
      ['update auth.users set email_confirmed_at=null','update auth.users set email_confirmed_at=now()'],
      ['update app_sessions set revoked_at=now()','update app_sessions set revoked_at=null'],
      ["update auth.sessions set not_after=now()-interval '1 second'",'update auth.sessions set not_after=null'],
      ['update fixture_policy set expired=true','update fixture_policy set expired=false']]) {
      await db.exec(sql);assert.equal(await check(),false,sql);await db.exec(undo);
    }
    await db.exec('update fixture_policy set expired=true');assert.equal(await check(true),true);await db.exec('update fixture_policy set expired=false');
    await db.query('insert into account_controls values($1,true,null,null)',[uid]);assert.equal(await check(),false);
    await db.exec("update account_controls set suspended=false,sessions_revoked_before=now()+interval '1 second'");assert.equal(await check(),false);
    await db.query('update account_controls set session_exception=$1',[sid]);assert.equal(await check(),true);
    await db.query("insert into auth.mfa_factors values($1,'verified')",[uid]);assert.equal(await check(),false);
    await db.exec("update auth.sessions set aal='aal2'");assert.equal(await check(),true);
    await db.exec('delete from auth.sessions');assert.equal(await check(),false);
    for(const role of ['anon','authenticated','service_role']) assert.equal((await db.query(
      "select has_function_privilege($1,'public.studio_session_allowed(uuid,uuid,uuid,boolean)','execute') ok",[role])).rows[0].ok,role==='service_role');
  }finally{await db.close();}
});
