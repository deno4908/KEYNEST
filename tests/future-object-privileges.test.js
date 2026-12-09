import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';

test('future tables, identity sequences and definer RPCs deny browser access under both self-host owners', async () => {
  const db = new PGlite();
  try {
    await db.exec(`create role anon; create role authenticated; create role service_role;
      create role supabase_admin superuser;
      grant create on schema public to public;
      create function public.existing_catalog() returns int language sql as 'select 1';
      create table public.existing_catalog_table(id int);
      grant select on public.existing_catalog_table to anon,authenticated;
    `);
    for (const owner of ['postgres', 'supabase_admin']) {
      for (const type of ['tables', 'sequences', 'functions']) await db.exec(
        `alter default privileges for role ${owner} in schema public grant all on ${type} to anon,authenticated,service_role;`);
    }
    await db.exec(readFileSync('supabase/migrations/065_future_object_privileges.sql', 'utf8'));
    // Idempotent; existing public catalog grants must survive.
    await db.exec(readFileSync('supabase/migrations/065_future_object_privileges.sql', 'utf8'));
    for (const owner of ['postgres', 'supabase_admin']) {
      await db.exec(`set role ${owner};
        create table public.new_${owner}(id bigint generated always as identity);
        create function public.rpc_${owner}() returns int language sql security definer set search_path='' as 'select 1';
        reset role;`);
      for (const role of ['anon', 'authenticated', 'service_role']) {
        const result = (await db.query(`select
          has_table_privilege($1,$2,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE') as table_access,
          has_sequence_privilege($1,$3,'SELECT,UPDATE,USAGE') as sequence_access,
          has_function_privilege($1,$4,'EXECUTE') as rpc_access`,
        [role, `public.new_${owner}`, `public.new_${owner}_id_seq`, `public.rpc_${owner}()`])).rows[0];
        assert.deepEqual(result, { table_access: role === 'service_role', sequence_access: role === 'service_role', rpc_access: role === 'service_role' });
      }
    }
    assert.equal((await db.query("select has_function_privilege('anon','public.existing_catalog()','execute') as ok")).rows[0].ok, true);
    assert.equal((await db.query("select has_table_privilege('anon','public.existing_catalog_table','select') as ok")).rows[0].ok, true);
    assert.equal((await db.query("select has_schema_privilege('anon','public','create') as ok")).rows[0].ok, false);
  } finally { await db.close(); }
});
