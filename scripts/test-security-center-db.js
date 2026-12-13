import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';

export async function testSecurityCenterDb(db) {
  const scalar = async (sql, params = []) => Object.values((await db.query(sql, params)).rows[0])[0];
  const row = async (sql, params = []) => (await db.query(sql, params)).rows[0];
  await db.exec('begin; truncate public.security_alert_emails,public.ids_events,public.ids_incidents cascade;');
  try {
    const admin = randomUUID(), customer = randomUUID(), suspended = randomUUID();
    for (const id of [admin, customer, suspended])
      await db.query('insert into auth.users(id,email,encrypted_password) values($1,$2,$3)', [id, `${id}@security.example.test`, 'fixture-hash']);
    await db.query("update profiles set role='admin' where id=any($1::uuid[])", [[admin, suspended]]);
    await db.query('insert into account_controls(user_id,suspended) values($1,true)', [suspended]);
    const defaults = await row('select * from security_settings');
    assert.equal(defaults.password_max_age_days, 1);
    assert.equal((await scalar('select password_age_policy($1)', [customer])).expired, false);
    await db.exec("update security_settings set password_activated_at=now()-interval '3 days'; update password_age set changed_at=now()-interval '2 days'");
    assert.equal((await scalar('select password_age_policy($1)', [customer])).expired, true);
    const previousAge = await scalar('select changed_at from password_age where user_id=$1', [customer]);
    await db.query("update auth.users set raw_user_meta_data='{}',encrypted_password=encrypted_password where id=$1", [customer]);
    assert.deepEqual(await scalar('select changed_at from password_age where user_id=$1', [customer]), previousAge);
    await db.query("update auth.users set encrypted_password='changed-fixture-hash' where id=$1", [customer]);
    assert.equal((await scalar('select password_age_policy($1)', [customer])).expired, false);
    await db.exec('savepoint password_change');
    await db.query("update auth.users set encrypted_password='rolled-back-hash' where id=$1", [customer]);
    await db.exec('rollback to password_change');
    assert.equal(await scalar('select count(*)::int from password_age where user_id=$1', [customer]), 1);
    const session = randomUUID();
    await db.query('insert into auth.sessions(id,user_id) values($1,$2)', [session, customer]);
    const authorized = await scalar('select authorize_app_session($1,$2,$3,$4)', [customer, session, 'security-session-hash', 'Fixture browser']);
    assert.equal(authorized.status, 'ok'); assert.equal(authorized.password_policy.expired, false);
    const policy = { password_expiry_enabled: true, password_max_age_days: 2, ids_email_enabled: true,
      ids_threshold: 20, ids_window_seconds: 300, ids_email_cooldown_minutes: 60 };
    await db.exec('savepoint unauthorized_settings');
    await assert.rejects(db.query('select update_security_settings($1,$2)', [customer, policy]), /Admin required/);
    await db.exec('rollback to unauthorized_settings');
    await db.query('select update_security_settings($1,$2)', [admin, policy]);
    assert.equal(await scalar('select password_max_age_days from security_settings'), 2);
    await db.exec('savepoint invalid_settings');
    await assert.rejects(db.query('select update_security_settings($1,$2)', [admin, { ...policy, password_max_age_days: -1 }]));
    await db.exec('rollback to invalid_settings');

    const immediate = { ...policy, password_max_age_days: 0 };
    await db.query('select update_security_settings($1,$2)', [admin, immediate]);
    const activation = await scalar('select password_activated_at from security_settings');
    assert.equal((await scalar('select password_age_policy($1)', [customer])).expired, true);
    assert.equal((await scalar('select password_age_policy($1)', [admin])).expired, true);
    assert.equal((await scalar('select authorize_app_session($1,$2,$3,$4)', [customer, session, 'security-session-hash', 'Fixture browser'])).password_policy.expired, true);
    await db.query("update auth.users set raw_user_meta_data='{}' where id=$1", [customer]);
    assert.equal((await scalar('select password_age_policy($1)', [customer])).expired, true);
    await db.query("update auth.users set encrypted_password='immediate-rotated-hash' where id=$1", [customer]);
    const rotated = await scalar('select password_age_policy($1)', [customer]);
    assert.equal(rotated.expired, false); assert.equal(rotated.expires_at, null);
    await db.query('select update_security_settings($1,$2)', [admin, { ...immediate, ids_threshold: 21 }]);
    assert.deepEqual(await scalar('select password_activated_at from security_settings'), activation);
    assert.equal((await scalar('select password_age_policy($1)', [customer])).expired, false);
    await db.query('select update_security_settings($1,$2)', [admin, { ...immediate, password_expiry_enabled: false }]);
    assert.equal((await scalar('select password_age_policy($1)', [admin])).expired, false);
    await db.query('select update_security_settings($1,$2)', [admin, immediate]);
    assert.equal((await scalar('select password_age_policy($1)', [customer])).expired, true, 're-enabling zero starts a new rotation');
    const passwordless = randomUUID();
    await db.query('insert into auth.users(id,email) values($1,$2)', [passwordless, `${passwordless}@security.example.test`]);
    const withoutPassword = await scalar('select password_age_policy($1)', [passwordless]);
    assert.equal(withoutPassword.expired, false); assert.equal(withoutPassword.expires_at, null);
    // Restore the ordinary policy for the independent IDS assertions below.
    await db.query('select update_security_settings($1,$2)', [admin, policy]);

    const event = (kind = 'auth_failure', extra = {}) => ({ id: createHash('sha256').update(randomUUID()).digest('hex'),
      ip: '192.0.2.44', source: 'app', kind, route: '/api/auth/*', count: 1, rule_ids: [], ...extra });
    const first = Array.from({ length: 4 }, () => event());
    await db.query('select record_ids_events($1)', [JSON.stringify(first)]);
    assert.equal(await scalar('select count(*)::int from security_alert_emails'), 0);
    const fifth = event();
    await db.query('select record_ids_events($1)', [JSON.stringify([fifth])]);
    const incident = await row('select * from ids_incidents');
    assert.equal(incident.score, 20); assert.equal(incident.status, 'open');
    assert.equal(await scalar('select count(*)::int from security_alert_emails where recipient_id=$1', [admin]), 1);
    assert.equal(await scalar('select count(*)::int from security_alert_emails where recipient_id=$1', [suspended]), 0);
    assert.equal(await scalar('select record_ids_events($1)', [JSON.stringify([...first, fifth])]), 0);
    assert.equal(await scalar('select score from ids_incidents'), 20);
    await db.query('select record_ids_events($1)', [JSON.stringify([event('waf_match', { source: 'waf', rule_ids: [930120, 949110], route: '/waf' })])]);
    assert.equal(await scalar('select count(*)::int from security_alert_emails where recipient_id=$1', [admin]), 1);
    // Claim only the fixture admin job; current Auth email is resolved at send time.
    await db.query('delete from security_alert_emails where recipient_id<>$1', [admin]);
    await db.query("update auth.users set email='updated-admin@security.example.test' where id=$1", [admin]);
    const claimed = await row('select * from claim_security_alert_email()');
    assert.equal(claimed.payload.email, 'updated-admin@security.example.test');
    assert.equal(claimed.payload.ip, '192.0.2.44'); assert.deepEqual(claimed.payload.rule_ids, []);
    assert.equal(claimed.payload.score,20,'Mail keeps the threshold snapshot before later WAF events');
    await db.query("update security_alert_emails set lease_until=now()-interval '1 second' where id=$1", [claimed.id]);
    const reclaimed = await row('select * from claim_security_alert_email()');
    assert.notEqual(reclaimed.claim_token, claimed.claim_token);
    assert.equal(await scalar('select finish_security_alert_email($1,$2,true)', [claimed.id, claimed.claim_token]), false);
    assert.equal(await scalar('select finish_security_alert_email($1,$2,true)', [reclaimed.id, reclaimed.claim_token]), true);
    assert.equal(await scalar('select finish_security_alert_email($1,$2,true)', [reclaimed.id, reclaimed.claim_token]), false);
    await db.exec("update ids_incidents set last_alert_at=now()-interval '61 minutes'");
    await db.query('select record_ids_events($1)', [JSON.stringify([event()])]);
    assert.equal(await scalar("select count(*)::int from security_alert_emails where recipient_id=$1 and status='pending'", [admin]), 1);
    await db.query('delete from security_alert_emails where recipient_id<>$1', [admin]);
    assert.equal((await db.query('select * from claim_security_alert_email()')).rows.length, 0);
    await db.exec("update security_alert_emails set sent_at=now()-interval '6 minutes' where status='sent'");
    await db.query('insert into account_controls(user_id,suspended) values($1,true) on conflict(user_id) do update set suspended=true', [admin]);
    await db.query('select * from claim_security_alert_email()');
    assert.equal(await scalar("select count(*)::int from security_alert_emails where recipient_id=$1 and status='cancelled'", [admin]), 1);
    await db.exec("update ids_events set created_at=now()-interval '6 minutes'; update ids_incidents set window_started=now()-interval '6 minutes',status='reviewed',reviewed_at=now()-interval '6 minutes'");
    await db.query('select record_ids_events($1)', [JSON.stringify([event()])]);
    assert.equal(await scalar('select score from ids_incidents'), 4); assert.equal(await scalar('select status from ids_incidents'), 'reviewed');
    // Nginx rejects before Node: its separate source must use the same 1-point
    // rate-limit scoring and fenced dedup, without counting WAF rules twice.
    await db.query('update account_controls set suspended=false where user_id=$1', [admin]);
    const nginx = event('rate_limit', { source: 'nginx', ip: '192.0.2.75', route: '/nginx/api', count: 19 });
    await db.query('select record_ids_events($1)', [JSON.stringify([nginx])]);
    const nginxIncident = await row("select * from ids_incidents where ip='192.0.2.75'");
    assert.equal(nginxIncident.score, 19); assert.equal(nginxIncident.status, 'watching');
    assert.equal(await scalar('select count(*)::int from security_alert_emails where incident_id=$1', [nginxIncident.id]), 0);
    const twentieth = event('rate_limit', { source: 'nginx', ip: '192.0.2.75', route: '/nginx/api' });
    await db.query('select record_ids_events($1)', [JSON.stringify([twentieth])]);
    await db.query('select record_ids_events($1)', [JSON.stringify([nginx, twentieth])]);
    assert.equal(await scalar('select score from ids_incidents where id=$1', [nginxIncident.id]), 20);
    assert.equal(await scalar('select status from ids_incidents where id=$1', [nginxIncident.id]), 'open');
    assert.equal(await scalar('select count(*)::int from security_alert_emails where incident_id=$1 and recipient_id=$2', [nginxIncident.id, admin]), 1);
    for (const role of ['anon', 'authenticated']) {
      for (const table of ['security_settings', 'password_age', 'ids_incidents', 'ids_events', 'security_alert_emails'])
        assert.equal(await scalar('select has_table_privilege($1,$2,\'SELECT,INSERT,UPDATE,DELETE\')', [role, `public.${table}`]), false);
      for (const fn of ['record_ids_events(jsonb)', 'password_age_policy(uuid)', 'update_security_settings(uuid,jsonb)', 'claim_security_alert_email()', 'finish_security_alert_email(uuid,uuid,boolean,text)'])
        assert.equal(await scalar('select has_function_privilege($1,$2,\'EXECUTE\')', [role, fn]), false);
    }
    assert.equal(await scalar("select has_function_privilege('service_role','record_ids_events(jsonb)','EXECUTE')"), true);
  } finally { await db.exec('rollback'); }
}
