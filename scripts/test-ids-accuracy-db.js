import assert from 'node:assert/strict';
import { createHash,randomUUID } from 'node:crypto';

export async function testIdsAccuracyDb(db) {
  const scalar=async(sql,params=[])=>Object.values((await db.query(sql,params)).rows[0])[0];
  const row=async(sql,params=[])=> (await db.query(sql,params)).rows[0];
  const event=(patch={})=>({id:createHash('sha256').update(randomUUID()).digest('hex'),ip:'192.0.2.18',
    source:'app',kind:'auth_failure',route:'/api/auth/*',count:1,rule_ids:[],...patch});
  const record=events=>scalar('select record_ids_events($1)',[JSON.stringify(events)]);
  const reject=async(events)=>{
    await db.exec('savepoint invalid_ids');
    await assert.rejects(record(events));
    await db.exec('rollback to invalid_ids');
  };
  await db.exec('begin;truncate security_alert_emails,ids_events,ids_incidents cascade;');
  try {
    const admin=randomUUID();
    await db.query('insert into auth.users(id,email) values($1,$2)',[admin,'ids-fixture@example.test']);
    await db.query("update profiles set role='admin' where id=$1",[admin]);
    await db.exec('update security_settings set ids_threshold=20,ids_window_seconds=300,ids_email_enabled=true');
    const ago=async(seconds)=>scalar("select now()-make_interval(secs=>$1)",[seconds]);
    const delayed=event({source:'nginx',kind:'rate_limit',route:'/nginx/studio-check',count:200,observed_at:await ago(3600)});
    await record([delayed]);
    let incident=await row("select * from ids_incident_live where ip='192.0.2.18'");
    assert.equal(incident.score,0);assert.equal(incident.event_count,0);
    assert.equal(await scalar('select count(*)::int from ids_events'),1);
    assert.equal(await scalar('select count(*)::int from security_alert_emails'),0,'Old backlog cannot create current alerts');
    const older=event({count:4,observed_at:await ago(240)}),newer=event({observed_at:await ago(60)});
    await record([older,newer]);
    incident=await row("select * from ids_incident_live where ip='192.0.2.18'");
    assert.equal(incident.score,20);assert.equal(incident.status,'open');assert.deepEqual(incident.sources,{app:5});
    const job=await row('select * from security_alert_emails where recipient_id=$1',[admin]);
    assert.equal(job.snapshot.score,20);assert.equal(job.snapshot.snapshot_version,2);
    await db.query("update ids_events set created_at=now()-interval '301 seconds' where id=$1",[older.id]);
    assert.equal(await scalar("select score from ids_incident_live where ip='192.0.2.18'"),4,'Scores decay without receiving another event');
    await record([event()]);
    assert.equal(await scalar("select score from ids_incident_live where ip='192.0.2.18'"),8);
    assert.equal(await record([older,newer]),0,'Retries cannot recreate evidence or queue another email');
    assert.equal(await scalar('select count(*)::int from security_alert_emails where recipient_id=$1',[admin]),1);
    // Resolve the admin's current address, but retain the detection evidence.
    await db.query("update auth.users set email='current-ids@example.test' where id=$1",[admin]);
    await db.query('delete from security_alert_emails where recipient_id<>$1',[admin]);
    const claim=await row('select * from claim_security_alert_email()');
    assert.equal(claim.payload.email,'current-ids@example.test');assert.equal(claim.payload.score,20);
    assert.deepEqual(claim.payload.sources,{app:5});assert.deepEqual(claim.payload.routes,{'/api/auth/*':5});
    assert.equal(await scalar('select finish_security_alert_email($1,$2,true)',[claim.id,claim.claim_token]),true);
    const observation=event({ip:'192.0.2.87',source:'waf',kind:'waf_observation',route:'/waf',count:1000,rule_ids:[930120]});
    await record([observation]);
    assert.equal(await scalar("select score from ids_incident_live where ip='192.0.2.87'"),0);
    const before=await scalar('select count(*)::int from security_alert_emails');
    await record([event({ip:'192.0.2.87',source:'waf',kind:'waf_match',route:'/waf',count:4,rule_ids:[930120]})]);
    assert.equal(await scalar("select score from ids_incident_live where ip='192.0.2.87'"),24,'Confirmed WAF blocks are not exempted by server IP');
    assert.ok(await scalar('select count(*)::int from security_alert_emails')>before);
    await reject([event({source:'nginx',kind:'auth_failure',route:'/nginx/api'})]);
    await reject([event({source:'app',kind:'waf_match'})]);
    await reject([event({source:'nginx',kind:'rate_limit',route:'/nginx/studio-check',rule_ids:[930120]})]);
    await reject([event({observed_at:await ago(86401)})]);
    await reject([event({observed_at:await ago(-301)})]);
    await db.exec('set local role service_role');
    assert.equal(await scalar("select score from ids_incident_live where ip='192.0.2.87'"),24);
    await db.exec('reset role');
    for (const role of ['anon','authenticated']) {
      assert.equal(await scalar("select has_table_privilege($1,'ids_incident_live','SELECT')",[role]),false);
      for (const fn of ['ids_window(uuid,timestamptz,integer)','ids_event_weight(text)'])
        assert.equal(await scalar("select has_function_privilege($1,$2,'EXECUTE')",[role,fn]),false);
    }
    // Never recreate legacy mail evidence from a now-mutated incident row.
    await db.exec("delete from security_alert_emails where status<>'sent'");
    const legacy=randomUUID();
    await db.query('insert into security_alert_emails(id,incident_id,recipient_id) values($1,$2,$3)',[legacy,incident.id,admin]);
    await db.query('select * from claim_security_alert_email()');
    const cancelled=await row('select status,last_error from security_alert_emails where id=$1',[legacy]);
    assert.equal(cancelled.status,'cancelled');assert.equal(cancelled.last_error,'legacy_snapshot_unavailable');
    assert.equal(await scalar("select count(*)::int from security_alert_emails where status='sent'"),1);
    // Exact-IP exceptions cancel old mail without lying about delivery or
    // allowing a stale worker to cancel somebody else's lease.
    const exemptJob=randomUUID(),lease=randomUUID();
    await db.query("insert into security_alert_emails(id,incident_id,recipient_id,status,claim_token,lease_until,attempts,snapshot) values($1,$2,$3,'sending',$4,now()+interval '2 minutes',1,$5)",
      [exemptJob,incident.id,admin,lease,JSON.stringify(job.snapshot)]);
    await db.exec('set local role service_role');
    assert.equal(await scalar("select finish_security_alert_email($1,$2,false,'ids_exempt_ip')",[exemptJob,randomUUID()]),false);
    assert.equal(await scalar("select finish_security_alert_email($1,$2,false,'ids_exempt_ip')",[exemptJob,lease]),true);
    assert.equal(await scalar("select finish_security_alert_email($1,$2,true)",[exemptJob,lease]),false);
    await db.exec('reset role');
    const suppressed=await row('select status,sent_at,claim_token,lease_until,last_error from security_alert_emails where id=$1',[exemptJob]);
    assert.deepEqual(suppressed,{status:'cancelled',sent_at:null,claim_token:null,lease_until:null,last_error:'ids_exempt_ip'});
    assert.equal(await scalar("select count(*)::int from claim_security_alert_email()"),0);
    for(const role of ['anon','authenticated']) assert.equal(await scalar("select has_function_privilege($1,'finish_security_alert_email(uuid,uuid,boolean,text)','EXECUTE')",[role]),false);
  } finally { await db.exec('rollback'); }
}
