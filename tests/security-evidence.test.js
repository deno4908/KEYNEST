import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { PGlite } from '@electric-sql/pglite';

test('read-only audit SQL reports effective grants, RLS, defaults and queue delays without row contents', async () => {
  const sql = execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-c',
    "import runpy; print(runpy.run_path('scripts/security-evidence.py')['DATABASE_SQL'])"], { encoding: 'utf8' });
  const db = new PGlite();
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role bypassrls;
      create role supabase_admin; create role authenticator;
      create schema auth;
      create table auth.users(encrypted_password text, email text);
      insert into auth.users values('$2b$PRIVATE_PASSWORD_HASH','PRIVATE_EMAIL');
      create table auth.mfa_factors(status text, secret text);
      insert into auth.mfa_factors values('verified','PRIVATE_MFA_SECRET');
      create table public.order_receipts(status text, created_at timestamptz, sent_at timestamptz,
        available_at timestamptz, lease_until timestamptz, attempts int, payload text);
      create table public.security_alert_emails(like public.order_receipts);
      insert into public.order_receipts values('sent', now()-interval '20 seconds',now(),now(),null,1,'PRIVATE_MAIL');
      insert into public.security_alert_emails values('pending',now(),null,now(),null,0,'PRIVATE_ALERT');
      alter table public.order_receipts enable row level security;
      create function public.private_rpc() returns int language sql security definer set search_path='' as 'select 1';
      revoke all on function public.private_rpc() from public,anon,authenticated;
      grant execute on function public.private_rpc() to service_role;
      alter default privileges for role postgres in schema public grant execute on functions to anon;
    `);
    const results = await db.exec(sql);
    const report = results.find(r => r.rows?.[0]?.jsonb_build_object)?.rows[0].jsonb_build_object;
    assert.ok(report);
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE_/);
    const rpc = report.functions.find(f => f.name === 'private_rpc');
    assert.equal(rpc.anon_execute, false); assert.equal(rpc.authenticated_execute, false);
    assert.equal(rpc.service_execute, true); assert.equal(rpc.fixed_search_path, true);
    assert.equal(report.tables.find(t => t.name === 'order_receipts').rls, true);
    assert.ok(report.default_privileges.some(a => a.grantee === 'anon' && a.privilege === 'EXECUTE'));
    assert.equal(report.queue_health.find(q => q.queue === 'order_receipts').max_sent_delay_seconds, 20);
    assert.equal(report.queue_health.find(q => q.queue === 'security_alert_emails').ready, 1);
  } finally { await db.close(); }
});
