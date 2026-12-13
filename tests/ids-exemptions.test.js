import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {createClient} from '@supabase/supabase-js';
import {createHash,randomUUID} from 'node:crypto';
import {createSecurityCenter} from '../server/security-center.js';
import {createSecurityEmailWorker} from '../server/security-alerts.js';
import {parseIdsExemptIps,isIdsExempt} from '../server/ids-identity.js';

const dbIp='192.0.2.87',otherIp='198.51.100.14';
const event=(patch={})=>({id:createHash('sha256').update(randomUUID()).digest('hex'),ip:otherIp,
  source:'app',kind:'auth_failure',route:'/api/auth/*',count:6,rule_ids:[],observed_at:new Date().toISOString(),...patch});
async function dashboard(t,center) {
  const app=express();app.use(center.router);
  const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const response=await fetch(`http://127.0.0.1:${server.address().port}/admin/security`);
  assert.equal(response.status,200);return response.json();
}

test('IDS exceptions accept exact canonical hosts only and never trust a body/header IP',async()=>{
  assert.deepEqual(parseIdsExemptIps(' '+dbIp+',::ffff:'+dbIp+',2001:0db8::0001'),[dbIp,'2001:db8::1']);
  assert.deepEqual(parseIdsExemptIps(''),[]);
  for(const value of ['0.0.0.0/0','192.0.2.0/24','2001:db8::/64','*','not-an-ip','fe80::1%eth0',Array(17).fill(dbIp).join(',')])
    assert.throws(()=>parseIdsExemptIps(value),/IDS_EXEMPT_IPS/);
  assert.equal(isIdsExempt('::ffff:c000:257',[dbIp]),true);
  const store={db:{users:[]},save(){}};
  const center=createSecurityCenter({store,config:{idsExemptIps:[dbIp]}});
  center.enqueue({ip:dbIp,originalUrl:'/api/orders'},'rate_limit');
  center.enqueue({ip:otherIp,headers:{'x-forwarded-for':dbIp,'cf-connecting-ip':dbIp},body:{ip:dbIp},originalUrl:'/api/auth/login'},'auth_failure');
  await center.flush();
  assert.equal(store.db.ids_incidents.length,1);assert.equal(store.db.ids_incidents[0].ip,otherIp);
  assert.equal(await center.record([event({ip:'::ffff:'+dbIp,source:'waf',kind:'waf_match',route:'/waf'})]),0);
  assert.equal(store.db.ids_events.length,1);
  assert.equal(await center.record([event({source:'waf',kind:'waf_match',route:'/waf'})]),1);
  assert.equal(store.db.ids_incidents[0].score,40,'Other IPs still accumulate real WAF and application evidence');
});

test('a fully exempt collector batch is acknowledged without RPC writes or retries',async()=>{
  let calls=0;
  const center=createSecurityCenter({store:{client:{rpc(){calls++;throw new Error('unexpected RPC');}}},config:{idsExemptIps:[dbIp]}});
  assert.equal(await center.record([event({ip:dbIp,source:'nginx',kind:'rate_limit',route:'/nginx/studio-check'})]),0);
  assert.equal(calls,0);
});

test('dashboard hides zero scores and historical exempt incidents/events, with correct totals and retained private evidence',async t=>{
  const store={db:{users:[]},save(){}};
  const before=createSecurityCenter({store,config:{}});
  await before.record([event({ip:dbIp}),event(),event({ip:'203.0.113.2',observed_at:new Date(Date.now()-3600000).toISOString()})]);
  const center=createSecurityCenter({store,config:{idsExemptIps:[dbIp]}});
  const data=await dashboard(t,center);
  assert.equal(data.total,1);assert.deepEqual(data.incidents.map(row=>row.ip),[otherIp]);
  assert.equal(data.events.length,2);assert.doesNotMatch(JSON.stringify(data),/192\.0\.2\.87/);
  assert.equal(store.db.ids_events.length,3);assert.equal(store.db.ids_incidents.length,3);
});

test('production dashboard applies private filters before pagination to incidents, event joins and mail joins',async t=>{
  const seen=[];
  const client=createClient('http://fixture.invalid','fixture-service-key',{auth:{persistSession:false,autoRefreshToken:false},global:{fetch:async(input)=>{
    const url=new URL(input);const table=url.pathname.split('/').at(-1);seen.push(url);
    if(table==='security_settings') return new Response(JSON.stringify({ids_window_seconds:300}));
    if(table==='ids_incident_live') {
      assert.equal(url.searchParams.get('ip'),`not.in.(${dbIp},2001:db8::1)`);
      assert.equal(url.searchParams.get('score'),'gt.0');
      assert.equal(url.searchParams.get('offset'),'0');assert.equal(url.searchParams.get('limit'),'25');
      return new Response(JSON.stringify([{id:'visible',ip:otherIp,score:4}]),{headers:{'content-range':'0-0/1'}});
    }
    if(table==='security_alert_emails' || url.searchParams.get('select').includes('incident:')) {
      assert.equal(url.searchParams.get('incident.ip'),`not.in.(${dbIp},2001:db8::1)`);
      assert.match(url.searchParams.get('select'),/incident:ids_incidents!inner\(ip\)/);
      assert.equal(url.searchParams.get('limit'),'30');
      return new Response(JSON.stringify([{id:table,incident:{ip:otherIp}}]));
    }
    return new Response('[]');
  }}});
  const data=await dashboard(t,createSecurityCenter({store:{client},config:{idsExemptIps:[dbIp,'2001:db8::1']}}));
  assert.equal(data.total,1);assert.equal(data.events[0].ip,otherIp);
  assert.equal('incident' in data.alerts[0],false);assert.equal('incident' in data.events[0],false);
  assert.doesNotMatch(JSON.stringify(data),/192\.0\.2\.87|idsExemptIps/);assert.equal(seen.length,5);
});

test('worker cancels older exempt mail using its lease and still sends other alerts',async()=>{
  const jobs=[dbIp,otherIp].map((ip,i)=>({id:'job'+i,claim_token:'lease'+i,payload:{ip:'::ffff:'+ip,email:'admin@example.test',signals:{}}}));
  const acks=[],sent=[],logs=[];
  const worker=createSecurityEmailWorker({config:{mode:'supabase',origin:'https://example.test',idsExemptIps:[dbIp],
    securityEmails:{enabled:true,apiKey:'fixture',sender:'security@example.test'}},
    store:{query:async request=>request,client:{rpc:async(name,input)=>{
      if(name==='claim_security_alert_email') return jobs.length?[jobs.shift()]:[];
      acks.push(input);return true;
    }}},logger:{error:(...args)=>logs.push(args)},fetcher:async(_,options)=>{
      sent.push(JSON.parse(options.body));return {ok:true,json:async()=>({})};
    }});
  await worker.tick();
  assert.deepEqual(acks[0],{p_id:'job0',p_claim:'lease0',p_sent:false,p_error:'ids_exempt_ip'});
  assert.equal(acks[1].p_sent,true);assert.equal(sent.length,1);
  assert.doesNotMatch(JSON.stringify(sent),/192\.0\.2\.87/);assert.equal(logs.length,0);
});
