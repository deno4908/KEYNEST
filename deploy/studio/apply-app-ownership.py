#!/usr/bin/env python3
"""Align Studio application ownership with guarded privileges and rollback."""
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

BEFORE = r"""
create temporary table studio_roles_before on commit drop as select oid,rolname,rolsuper,rolcreaterole,rolcreatedb,rolbypassrls from pg_roles;
create temporary table studio_functions_before on commit drop as
 select p.oid,md5(pg_get_functiondef(p.oid)) as definition,p.proowner,n.nspname from pg_proc p
 join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('public','auth') and p.prokind in ('f','p');
create temporary table studio_owners_before on commit drop as
 select c.oid,c.relowner,n.nspname from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='auth';
create temporary table studio_acl_before on commit drop as
 select 'relation' as kind,c.oid,r.role,priv.name,has_table_privilege(r.role,c.oid,priv.name) as allowed
 from pg_class c join pg_namespace n on n.oid=c.relnamespace
 cross join unnest(array['anon','authenticated','service_role']) r(role)
 cross join unnest(array['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) priv(name)
 where n.nspname in ('public','auth') and c.relkind in ('r','p','v','m','f')
 union all select 'sequence',c.oid,r.role,priv.name,has_sequence_privilege(r.role,c.oid,priv.name)
 from pg_class c join pg_namespace n on n.oid=c.relnamespace
 cross join unnest(array['anon','authenticated','service_role']) r(role)
 cross join unnest(array['USAGE','SELECT','UPDATE']) priv(name) where n.nspname in ('public','auth') and c.relkind='S'
 union all select 'function',p.oid,r.role,'EXECUTE',has_function_privilege(r.role,p.oid,'EXECUTE')
 from pg_proc p join pg_namespace n on n.oid=p.pronamespace
 cross join unnest(array['anon','authenticated','service_role']) r(role) where n.nspname in ('public','auth');
create temporary table studio_sessions_before on commit drop as
 select a.id,public.studio_session_allowed(p.id,a.auth_session_id,a.id,false) as password,
 public.studio_session_allowed(p.id,a.auth_session_id,a.id,true) as oauth
 from public.profiles p join public.app_sessions a on a.user_id=p.id where p.role='admin';
"""

VERIFY = r"""
do $studio_guard$
begin
 if exists(select 1 from studio_roles_before b join pg_roles r on r.oid=b.oid where
  (b.rolname,b.rolsuper,b.rolcreaterole,b.rolcreatedb,b.rolbypassrls) is distinct from
  (r.rolname,r.rolsuper,r.rolcreaterole,r.rolcreatedb,r.rolbypassrls)) then raise exception 'Role powers changed'; end if;
 if exists(select 1 from studio_owners_before b join pg_class c on c.oid=b.oid where b.relowner<>c.relowner)
  then raise exception 'Managed relation owner changed'; end if;
 if exists(select 1 from studio_functions_before b join pg_proc p on p.oid=b.oid where
  md5(pg_get_functiondef(p.oid))<>b.definition or (b.nspname='auth' and b.proowner<>p.proowner))
  then raise exception 'Function definition or managed owner changed'; end if;
 if exists(select 1 from studio_acl_before b where b.allowed is distinct from case b.kind
  when 'relation' then has_table_privilege(b.role,b.oid,b.name)
  when 'sequence' then has_sequence_privilege(b.role,b.oid,b.name)
  else has_function_privilege(b.role,b.oid,b.name) end) then raise exception 'Browser or service privileges changed'; end if;
 if exists(select 1 from studio_sessions_before b join public.app_sessions a on a.id=b.id where
  b.password is distinct from public.studio_session_allowed(a.user_id,a.auth_session_id,a.id,false) or
  b.oauth is distinct from public.studio_session_allowed(a.user_id,a.auth_session_id,a.id,true))
  then raise exception 'Studio authorization changed'; end if;
 if exists(select 1 from pg_class c join pg_namespace n on n.oid=c.relnamespace join pg_roles r on r.oid=c.relowner
  where n.nspname='public' and r.rolname='supabase_admin' and c.relkind in ('r','p','v','m','S','f')
   and not exists(select 1 from pg_depend d where d.classid='pg_class'::regclass and d.objid=c.oid and d.deptype='e'))
  or exists(select 1 from pg_proc p join pg_namespace n on n.oid=p.pronamespace join pg_roles r on r.oid=p.proowner
   where n.nspname='public' and r.rolname='supabase_admin' and p.prokind in ('f','p')
   and not exists(select 1 from pg_depend d where d.classid='pg_proc'::regclass and d.objid=p.oid and d.deptype='e'))
  then raise exception 'Application ownership incomplete'; end if;
end $studio_guard$;
"""


def checked_sql(source):
    if not re.match(r'\s*begin;',source,re.I) or not re.search(r'commit;\s*$',source,re.I): raise ValueError('SQL_TRANSACTION_REQUIRED')
    source=re.sub(r'\A\s*begin;',lambda _: 'begin;\n'+BEFORE,source,count=1,flags=re.I)
    return re.sub(r'commit;\s*$',lambda _: VERIFY+'\ncommit;\n',source,count=1,flags=re.I)


def execute(source):
    return subprocess.run(['docker','exec','-i','--user','postgres','supabase-db','psql','-X','-qAt','--no-password',
        '-v','ON_ERROR_STOP=1','-U','supabase_admin','-d','postgres'],input=source,capture_output=True,text=True,timeout=90)


def main():
    if os.name!='posix' or os.geteuid()!=0 or not Path('/opt/supabase/docker-compose.yml').is_file():
        raise ValueError('ROOT_ON_SELFHOST_REQUIRED')
    os.umask(0o077)
    source=Path(__file__).with_name('070_studio_app_ownership.sql').read_text(encoding='utf-8')
    backup=Path(tempfile.mkdtemp(prefix='keynest-studio-access-before.',dir='/root'))
    before=execute("begin read only;select jsonb_build_object('relations',(select jsonb_agg(jsonb_build_object('schema',n.nspname,'name',c.relname,'kind',c.relkind,'owner',pg_get_userbyid(c.relowner))) from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public'),'functions',(select jsonb_agg(jsonb_build_object('oid',p.oid,'owner',pg_get_userbyid(p.proowner))) from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public'));rollback;")
    if before.returncode: raise ValueError('PRIVATE_METADATA_BACKUP_FAILED')
    (backup/'metadata-before.json').write_text(before.stdout,encoding='utf-8')
    result=execute("set lock_timeout='10s';set statement_timeout='45s';\n"+checked_sql(source))
    if result.returncode:
        (backup/'apply-private.log').write_text(result.stdout+result.stderr,encoding='utf-8')
        raise ValueError('GUARDED_STUDIO_REPAIR_ROLLED_BACK')
    print('KEYNEST_STUDIO_APP_OWNERSHIP_READY')
    print('Application objects use postgres. Browser/service privileges, SQL definitions and role powers preserved.')
    print('Application/Auth rows, IP bans and services unchanged.')
    print('Private previous metadata: '+str(backup))
    # The backend refreshes IP bans every five seconds. Never use a fake grant
    # or disable authentication to prove the repaired transport.
    for _ in range(8):
        request=urllib.request.Request('https://keynest.store/api/studio-gate/check',headers={'User-Agent':'Mozilla/5.0 KEYNEST-Read-Only-Check'})
        try:
            try: response=urllib.request.urlopen(request,timeout=10)
            except urllib.error.HTTPError as error: response=error
            with response:
                if response.status==403 and response.headers.get('X-Keynest-Studio-Gate')=='1':
                    print('KEYNEST_STUDIO_VERIFICATION_TRANSPORT_READY');return
        except Exception: pass
        time.sleep(2)
    raise ValueError('DATABASE_READY_WEB_GATE_PROBE_NOT_CONFIRMED')


if __name__=='__main__':
    try: main()
    except Exception as error:
        label=str(error) if isinstance(error,ValueError) and re.fullmatch(r'[A-Z_]{1,80}',str(error)) else 'STUDIO_REPAIR_NOT_CONFIRMED'
        print('STUDIO_REPAIR_STOPPED: '+label,file=sys.stderr);sys.exit(1)
