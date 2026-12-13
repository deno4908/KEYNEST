begin;

-- Studio already connects as postgres. Align application-object ownership with
-- that role without making it a superuser or changing managed Supabase schemas.
-- Bootstrap once as supabase_admin (or another existing database superuser).
do $$
declare item record; object_type text;
begin
 for item in
  select c.oid,c.relkind,n.nspname,c.relname from pg_catalog.pg_class c
  join pg_catalog.pg_namespace n on n.oid=c.relnamespace
  join pg_catalog.pg_roles r on r.oid=c.relowner
  where n.nspname='public' and r.rolname='supabase_admin' and c.relkind in ('r','p','v','m','S','f')
   and not exists(select 1 from pg_catalog.pg_depend d where d.classid='pg_catalog.pg_class'::regclass
    and d.objid=c.oid and d.deptype='e')
  order by case when c.relkind='S' then 1 else 0 end,c.oid
 loop
  object_type:=case item.relkind when 'v' then 'view' when 'm' then 'materialized view'
   when 'S' then 'sequence' when 'f' then 'foreign table' else 'table' end;
  execute format('alter %s %I.%I owner to postgres',object_type,item.nspname,item.relname);
 end loop;
 for item in
  select p.oid,p.prokind,n.nspname,p.proname,pg_catalog.pg_get_function_identity_arguments(p.oid) as args
  from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid=p.pronamespace
  join pg_catalog.pg_roles r on r.oid=p.proowner
  where n.nspname='public' and r.rolname='supabase_admin' and p.prokind in ('f','p')
   and not exists(select 1 from pg_catalog.pg_depend d where d.classid='pg_catalog.pg_proc'::regclass
    and d.objid=p.oid and d.deptype='e')
 loop
  execute format('alter %s %I.%I(%s) owner to postgres',
   case item.prokind when 'p' then 'procedure' else 'function' end,item.nspname,item.proname,item.args);
 end loop;
end $$;

notify pgrst,'reload schema';
commit;
