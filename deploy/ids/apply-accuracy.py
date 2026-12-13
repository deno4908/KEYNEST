#!/usr/bin/env python3
"""Apply IDS metadata migration on SELF-HOST, with private backup and ACL guards."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

BEFORE = r"""
create temporary table keynest_ids_acl_before on commit drop as
 select 'table'::text as kind,c.oid,c.relacl::text as acl,null::text as body from pg_catalog.pg_class c
 join pg_catalog.pg_namespace n on n.oid=c.relnamespace where n.nspname in ('public','auth')
 union all
 select 'function',p.oid,p.proacl::text,case when p.oid in
  ('public.record_ids_events(jsonb)'::regprocedure,'public.claim_security_alert_email()'::regprocedure)
  then null else md5(p.prosrc) end from pg_catalog.pg_proc p
 join pg_catalog.pg_namespace n on n.oid=p.pronamespace where n.nspname in ('public','auth');
"""
VERIFY = r"""
do $ids_guard$
declare browser text;
begin
 if public.ids_event_weight('waf_observation')<>0 or public.ids_event_weight('waf_match')<>6
  or position('public.ids_window' in pg_get_functiondef('public.record_ids_events(jsonb)'::regprocedure))=0
  or position('job.snapshot' in pg_get_functiondef('public.claim_security_alert_email()'::regprocedure))=0
  or not exists(select 1 from pg_catalog.pg_class where oid='public.ids_incident_live'::regclass and reloptions @> array['security_invoker=true'])
  or not exists(select 1 from information_schema.columns where table_schema='public' and table_name='security_alert_emails' and column_name='snapshot' and data_type='jsonb')
  or not exists(select 1 from information_schema.columns where table_schema='public' and table_name='ids_events' and column_name='received_at')
  then raise exception 'IDS verification failed'; end if;
 foreach browser in array array['anon','authenticated'] loop
  if has_table_privilege(browser,'public.ids_incident_live','SELECT')
   or has_function_privilege(browser,'public.ids_window(uuid,timestamptz,integer)','EXECUTE')
   or has_function_privilege(browser,'public.ids_event_weight(text)','EXECUTE')
   or has_function_privilege(browser,'public.record_ids_events(jsonb)','EXECUTE')
   or has_function_privilege(browser,'public.claim_security_alert_email()','EXECUTE') then raise exception 'IDS browser privilege changed'; end if;
 end loop;
 if not has_table_privilege('service_role','public.ids_incident_live','SELECT')
  or not has_function_privilege('service_role','public.ids_window(uuid,timestamptz,integer)','EXECUTE') then raise exception 'IDS service privilege missing'; end if;
 if exists(select 1 from keynest_ids_acl_before b left join pg_catalog.pg_class c on b.kind='table' and c.oid=b.oid
  left join pg_catalog.pg_proc p on b.kind='function' and p.oid=b.oid
  where (b.kind='table' and (c.oid is null or c.relacl::text is distinct from b.acl)) or
   (b.kind='function' and (p.oid is null or p.proacl::text is distinct from b.acl or
    (b.body is not null and md5(p.prosrc) is distinct from b.body)))) then raise exception 'Existing object ACL or unrelated function changed'; end if;
end $ids_guard$;
"""


def checked_sql(source):
    if not re.match(r'\s*begin;',source,re.I) or not re.search(r'commit;\s*$',source,re.I):
        raise ValueError('TRANSACTION_BOUNDARY_REQUIRED')
    source = re.sub(r'\A\s*begin;', 'begin;\n'+BEFORE,source,count=1,flags=re.I)
    return re.sub(r'commit;\s*$',lambda _: VERIFY+'\ncommit;\n',source,count=1,flags=re.I)


def sql_command():
    return ['docker','exec','-i','--user','postgres','supabase-db','psql','-X','-qAt','--no-password',
            '-v','ON_ERROR_STOP=1','-U','supabase_admin','-d','postgres']


def execute(source, timeout=120):
    return subprocess.run(sql_command(),input=source,capture_output=True,text=True,encoding='utf-8',timeout=timeout)


def main():
    if os.name!='posix' or os.geteuid()!=0 or not Path('/opt/supabase/docker-compose.yml').is_file():
        raise ValueError('ROOT_ON_SELFHOST_REQUIRED')
    os.umask(0o077)
    source=Path(__file__).with_name('069_ids_accuracy.sql').read_text(encoding='utf-8')
    probe=execute("select jsonb_build_object('live',to_regclass('public.ids_incident_live') is not null,'window',to_regprocedure('public.ids_window(uuid,timestamptz,integer)') is not null,'snapshot',exists(select 1 from information_schema.columns where table_schema='public' and table_name='security_alert_emails' and column_name='snapshot'));")
    if probe.returncode: raise ValueError('DATABASE_PREFLIGHT_FAILED')
    installed=json.loads(probe.stdout)
    if any(installed.values()):
        if not all(installed.values()): raise ValueError('PARTIAL_IDS_MIGRATION_REQUIRES_REVIEW')
        result=execute('begin;'+BEFORE+VERIFY+'rollback;')
        if result.returncode: raise ValueError('EXISTING_IDS_MIGRATION_DID_NOT_VERIFY')
        print('KEYNEST_IDS_DATABASE_ACCURACY_READY already_installed=true');return
    backup=Path(tempfile.mkdtemp(prefix='keynest-ids-accuracy-before.',dir='/root'))
    metadata=execute("select jsonb_build_object('functions',(select jsonb_agg(jsonb_build_object('oid',p.oid,'definition',pg_get_functiondef(p.oid),'acl',p.proacl)) from pg_proc p where p.oid in ('public.record_ids_events(jsonb)'::regprocedure,'public.claim_security_alert_email()'::regprocedure)),'queue_status',(select jsonb_object_agg(status,n) from (select status,count(*) n from public.security_alert_emails group by status) s));")
    if metadata.returncode: raise ValueError('PRIVATE_METADATA_BACKUP_FAILED')
    (backup/'ids-before.json').write_text(metadata.stdout,encoding='utf-8')
    (backup/'migration.sql').write_text(source,encoding='utf-8')
    result=execute("set lock_timeout='10s'; set statement_timeout='45s';\n"+checked_sql(source))
    if result.returncode:
        (backup/'apply-private.log').write_text(result.stdout+result.stderr,encoding='utf-8')
        raise ValueError('IDS_MIGRATION_DID_NOT_VERIFY_KEEP_CURRENT_RELEASE')
    print('KEYNEST_IDS_DATABASE_ACCURACY_READY')
    print('Event-time rolling windows, frozen mail evidence and service-only access verified.')
    print('Existing object permissions and unrelated functions unchanged. No application/Auth rows or services modified.')
    print('Private previous IDS definitions: '+str(backup))


if __name__=='__main__':
    try: main()
    except Exception as error:
        label=str(error) if isinstance(error,ValueError) else 'DATABASE_UPDATE_NOT_CONFIRMED'
        if not re.fullmatch(r'[A-Z_]{1,80}',label): label='DATABASE_UPDATE_NOT_CONFIRMED'
        print('IDS_ACCURACY_STOPPED: '+label,file=sys.stderr)
        sys.exit(1)
