begin;

-- Existing app ACLs stay explicit. Prevent newly created objects from inheriting
-- the self-host defaults that grant browser roles ALL privileges in public.
-- Run as supabase_admin on self-host (or a role allowed to alter both owners).
do $$
declare owner_name text;
begin
 for owner_name in select rolname from pg_catalog.pg_roles where rolname in ('postgres','supabase_admin') loop
  execute format('alter default privileges for role %I in schema public revoke all on tables from public,anon,authenticated',owner_name);
  execute format('alter default privileges for role %I in schema public revoke all on sequences from public,anon,authenticated',owner_name);
  execute format('alter default privileges for role %I in schema public revoke all on functions from public,anon,authenticated',owner_name);
  -- Per-schema REVOKE cannot override PostgreSQL's global PUBLIC EXECUTE default.
  -- This applies to future routines created by these two owners in any schema;
  -- required browser execution must be granted explicitly by its migration.
  execute format('alter default privileges for role %I revoke execute on functions from public,anon,authenticated',owner_name);
 end loop;
end $$;
revoke create on schema public from public,anon,authenticated;

notify pgrst,'reload schema';
commit;
