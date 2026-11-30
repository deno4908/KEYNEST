import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import snapshot from '../shared/disposable-email-domains.json' with { type: 'json' };
import { signupEmailDomain, isDisposableSignupEmail, assertSignupEmailAllowed } from '../server/signup-email-policy.js';
import { registerSupabase, createRegistration } from '../server/registration.js';
import { createMemoryNonceStore } from '../server/request-nonces.js';
import { databaseStep } from '../scripts/database-sql.js';
import { accountLegal } from './helpers/legal.js';

test('disposable domain matching covers case, subdomains and IDNA without blocking lookalikes or regular providers', () => {
  for (const email of ['user@euploading.com', 'User@EUPLOADing.COM', 'member+alias@sub.mailinator.com', 'test@10minutemail.com'])
    assert.equal(isDisposableSignupEmail(email), true, email);
  for (const domain of ['gmail.com', 'outlook.com', 'hotmail.com', 'yahoo.com', 'proton.me', 'icloud.com', 'example.test', 'mailinator.com.example.test'])
    assert.equal(isDisposableSignupEmail(`member+offer@${domain}`), false, domain);
  assert.equal(signupEmailDomain('member@ｅｕｐｌｏａｄｉｎｇ.com'), 'euploading.com');
  assert.equal(isDisposableSignupEmail('member@ｅｕｐｌｏａｄｉｎｇ.com'), true);
  for (const value of [null, '', 'missing-at', 'a@@mailinator.com', 'a@mailinator.com/path', 'a@example.test#mailinator.com', 'a@domain with spaces.test'])
    assert.equal(signupEmailDomain(value), null, String(value));
  assert.equal(snapshot.license, 'CC0-1.0'); assert.match(snapshot.revision, /^[a-f0-9]{40}$/);
});

test('the Supabase policy is authoritative, supports a false-positive override, and fails closed on errors', async () => {
  let result = false;
  const store = { query: async value => value, client: { rpc: async (name, input) => {
    assert.equal(name, 'signup_email_is_disposable'); assert.equal(input.p_domain, 'euploading.com');
    if (result instanceof Error) throw result; return result;
  } } };
  await assertSignupEmailAllowed(store, 'member@euploading.com');
  result = true;
  await assert.rejects(assertSignupEmailAllowed(store, 'member@euploading.com'), error => error.status === 400 && error.code === 'DISPOSABLE_EMAIL');
  for (const invalid of [null, {}, new Error('database unavailable')]) {
    result = invalid;
    await assert.rejects(assertSignupEmailAllowed(store, 'member@euploading.com'), error => error.status === 503);
  }
});

test('rejected signup never creates an Auth account or sends email', async () => {
  let policyChecks = 0;
  const store = { query: async value => value, client: {
    rpc: async name => { assert.equal(name, 'signup_email_is_disposable'); policyChecks++; return true; },
    auth: { admin: { createUser: () => assert.fail('Blocked signup reached account creation') } },
  } };
  const client = { auth: { resend: () => assert.fail('Blocked signup sent an email') } };
  await assert.rejects(registerSupabase(store, client, { email: 'user@euploading.com', name: 'User', password: 'ExamplePass123!', legal: accountLegal }), error => error.code === 'DISPOSABLE_EMAIL');
  assert.equal(policyChecks, 1);
});

test('pending signup resend and verification recheck policy before contacting email Auth', async () => {
  let blocked = false;
  const email = 'pending@euploading.com';
  const store = { query: async value => value, client: {
    rpc: async name => name === 'signup_email_is_disposable' ? blocked : {},
    auth: { admin: {
      createUser: async () => ({ data: { user: { id: 'pending-user', email } } }),
      getUserById: async () => ({ data: { user: { id: 'pending-user', email } } }),
    } },
  } };
  let sends = 0;
  const client = { auth: {
    resend: async () => { sends++; return {}; },
    verifyOtp: () => assert.fail('Blocked signup reached OTP verification'),
  } };
  const service = createRegistration({ config: { encryption: 'a'.repeat(64) }, store, makeAuthClient: () => client, nonceStore: createMemoryNonceStore() });
  const pending = await service.register({ email, name: 'Pending', password: 'ExamplePass123!', legal: accountLegal });
  blocked = true;
  await assert.rejects(service.resend(email), error => error.code === 'DISPOSABLE_EMAIL');
  await assert.rejects(service.verify({ challenge: pending.challenge, code: '123456' }), error => error.code === 'DISPOSABLE_EMAIL');
  assert.equal(sends, 1);
});

test('the pasted signup policy migration imports the exact domain snapshot with LF, CRLF and mixed line endings', async () => {
  const migration = readFileSync(new URL('../supabase/migrations/059_signup_email_policy.sql', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const variants = [
    ['LF', migration],
    ['CRLF', migration.replace(/\n/g, '\r\n')],
    ['mixed', migration.replace(/\n/g, (newline, offset) => offset % 2 ? '\r\n' : newline)],
  ];
  for (const [name, sql] of variants) {
    const db = new PGlite();
    try {
      await db.exec('create role anon; create role authenticated; create role service_role bypassrls; create schema auth; create table auth.users(email text);');
      await db.exec(sql);
      assert.deepEqual((await db.query('select domain from public.signup_email_domains order by domain')).rows.map(row => row.domain), snapshot.domains, name);
      await assert.rejects(db.query("insert into auth.users(email) values('user@euploading.com')"), /DISPOSABLE_EMAIL/);
    } finally { await db.close(); }
  }
});

test('database signup guard covers direct email/OAuth/admin inserts, preserves existing accounts and hides policy from browsers', async () => {
  const db = new PGlite();
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role bypassrls; create role supabase_auth_admin;
      create schema auth;
      create table auth.users(id uuid primary key,email text,encrypted_password text,raw_app_meta_data jsonb default '{}');
      create table public.signup_profiles(id uuid primary key references auth.users(id), email text);
      create function public.test_profile() returns trigger language plpgsql security definer set search_path='' as $$
        begin insert into public.signup_profiles values(new.id,new.email); return new; end $$;
      create trigger profile_insert after insert on auth.users for each row execute function public.test_profile();
      grant usage on schema auth,public to supabase_auth_admin;
      grant insert,select,update on auth.users to supabase_auth_admin;`);
    const existing = randomUUID();
    await db.query("insert into auth.users(id,email,encrypted_password) values($1,'existing@euploading.com','old')", [existing]);
    await db.exec(databaseStep('059_signup_email_policy'));
    assert.deepEqual((await db.query('select domain from public.signup_email_domains order by domain')).rows.map(row => row.domain), snapshot.domains);
    const classified = async domain => (await db.query('select public.signup_email_is_disposable($1) as blocked', [domain])).rows[0].blocked;
    assert.equal(await classified(' EUPLOADing.COM. '), true);
    assert.equal(await classified('sub.euploading.com'), true);
    assert.equal(await classified('euploading.com.example.test'), false);
    for (const provider of ['email', 'google', 'discord', 'admin']) {
      const uid = randomUUID();
      await db.exec('set role supabase_auth_admin');
      await assert.rejects(db.query('insert into auth.users(id,email,raw_app_meta_data) values($1,$2,$3)',
        [uid, 'new@sub.euploading.com', JSON.stringify({ provider })]), /DISPOSABLE_EMAIL/);
      await db.exec('reset role');
      assert.equal((await db.query('select count(*)::int as n from public.signup_profiles where id=$1', [uid])).rows[0].n, 0);
    }
    for (const value of ['bypass@ｅｕｐｌｏａｄｉｎｇ.com', 'bypass@euploading。com', 'bypass@@euploading.com'])
      await assert.rejects(db.query('insert into auth.users(id,email) values($1,$2)', [randomUUID(), value]), /Invalid signup email domain/);
    for (const email of ['member+offer@gmail.com', 'employee@business.example', 'member@mailinator.com.example.test'])
      await db.query('insert into auth.users(id,email) values($1,$2)', [randomUUID(), email]);
    await db.exec('set role supabase_auth_admin');
    await db.query("update auth.users set encrypted_password='new' where id=$1", [existing]);
    await db.exec('reset role');
    assert.equal((await db.query('select encrypted_password from auth.users where id=$1', [existing])).rows[0].encrypted_password, 'new');
    await db.exec("update public.signup_email_domains set blocked=false,source='manual' where domain='euploading.com'");
    assert.equal(await classified('euploading.com'), false);
    assert.equal(await classified('sub.euploading.com'), false);
    await db.exec("insert into public.signup_email_domains(domain,blocked) values('abuse.euploading.com',true)");
    assert.equal(await classified('abuse.euploading.com'), true);
    assert.equal(await classified('safe.euploading.com'), false);
    for (const role of ['anon', 'authenticated']) {
      assert.equal((await db.query("select has_table_privilege($1,'public.signup_email_domains','SELECT') as ok", [role])).rows[0].ok, false);
      for (const fn of ['signup_email_is_disposable(text)', 'guard_signup_email()'])
        assert.equal((await db.query("select has_function_privilege($1,$2,'EXECUTE') as ok", [role, fn])).rows[0].ok, false);
    }
    await db.exec('set role service_role');
    assert.equal(await classified('abuse.euploading.com'), true);
    await db.exec('reset role');
  } finally { await db.close(); }
});

test('the real registration API blocks disposable email before saving a demo user and permits a regular email', async t => {
  const base = resolve(tmpdir()), directory = mkdtempSync(join(base, 'keynest-signup-policy-'));
  process.env.NODE_ENV = 'test'; process.env.APP_MODE = 'demo'; process.env.APP_ORIGIN = 'http://127.0.0.1:5173';
  process.env.KAFKA_ENABLED = 'false'; process.env.REDIS_ENABLED = 'false'; process.env.RECAPTCHA_ENABLED = 'false';
  process.env.DEMO_DATA_PATH = join(directory, 'store.json');
  const { app, store } = await import('../server/index.js');
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    if (!directory.startsWith(base + sep) || !directory.includes('keynest-signup-policy-')) throw new Error('Unexpected test directory');
    rmSync(directory, { recursive: true });
  });
  const before = store.db.users.length;
  const register = email => fetch(`http://127.0.0.1:${server.address().port}/api/auth/register`, {
    method: 'POST', headers: { Origin: process.env.APP_ORIGIN, 'X-App-Request': 'keynest', 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, name: `User ${randomUUID()}`, password: 'ExamplePass123!', legal: accountLegal }),
  });
  for (const email of ['member@euploading.com', 'member@sub.mailinator.com']) {
    const response = await register(email);
    assert.equal(response.status, 400);
    assert.equal((await response.json()).code, 'DISPOSABLE_EMAIL');
    assert.equal(store.db.users.length, before);
  }
  const response = await register(`member-${randomUUID()}@example.test`);
  assert.equal(response.status, 200); assert.equal(store.db.users.length, before + 1);
});
