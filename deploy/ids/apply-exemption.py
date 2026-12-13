#!/usr/bin/env python3
"""Install the fenced mail cancellation or stage an exact-IP IDS exception.

No credentials, addresses or application data are printed. Run on each host
through the private administration helper, before deploying the new backend.
"""
import argparse
import ipaddress
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile

BEFORE = """
create temporary table ids_functions_before on commit drop as
 select p.oid,p.proowner,p.proacl,p.prosecdef,p.proconfig,md5(pg_get_functiondef(p.oid)) definition
 from pg_proc p join pg_namespace n on n.oid=p.pronamespace
 where n.nspname in ('public','auth') and p.prokind in ('f','p');
create temporary table ids_relations_before on commit drop as
 select c.oid,c.relowner,c.relacl from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname in ('public','auth');
create temporary table ids_roles_before on commit drop as select oid,rolsuper,rolcreaterole,rolcreatedb,rolbypassrls from pg_roles;
"""
VERIFY = """
do $ids_guard$
declare target oid:='public.finish_security_alert_email(uuid,uuid,boolean,text)'::regprocedure;
begin
 if exists(select 1 from ids_functions_before b full join
   (select p.* from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname in ('public','auth') and p.prokind in ('f','p')) p on p.oid=b.oid
   where b.oid is null or p.oid is null or
    (b.proowner,b.proacl,b.prosecdef,b.proconfig) is distinct from (p.proowner,p.proacl,p.prosecdef,p.proconfig)
    or (b.oid<>target and b.definition<>md5(pg_get_functiondef(p.oid))))
  then raise exception 'IDS definitions or privileges changed unexpectedly'; end if;
 if exists(select 1 from ids_relations_before b full join
   (select c.* from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname in ('public','auth')) c on c.oid=b.oid
   where b.oid is null or c.oid is null or (b.relowner,b.relacl) is distinct from (c.relowner,c.relacl))
  then raise exception 'Relation ownership or privileges changed'; end if;
 if exists(select 1 from ids_roles_before b full join pg_roles r on r.oid=b.oid where
   b.oid is null or r.oid is null or (b.rolsuper,b.rolcreaterole,b.rolcreatedb,b.rolbypassrls)
   is distinct from (r.rolsuper,r.rolcreaterole,r.rolcreatedb,r.rolbypassrls))
  then raise exception 'Role powers changed'; end if;
 if has_function_privilege('anon',target,'EXECUTE') or has_function_privilege('authenticated',target,'EXECUTE')
   or not has_function_privilege('service_role',target,'EXECUTE')
   or position('ids_exempt_ip' in pg_get_functiondef(target))=0 then raise exception 'IDS cancellation not private or incomplete'; end if;
end $ids_guard$;
"""


def checked_sql(source):
    if not re.match(r'\s*begin;',source,re.I) or not re.search(r'commit;\s*$',source,re.I):
        raise ValueError('SQL_TRANSACTION_REQUIRED')
    source=re.sub(r'\A\s*begin;',lambda _: 'begin;\n'+BEFORE,source,count=1,flags=re.I)
    return re.sub(r'commit;\s*$',lambda _: VERIFY+'\ncommit;\n',source,count=1,flags=re.I)


def execute(source):
    return subprocess.run(['docker','exec','-i','--user','postgres','supabase-db','psql','-X','-qAt','--no-password',
        '-v','ON_ERROR_STOP=1','-U','supabase_admin','-d','postgres'],input=source,capture_output=True,text=True,timeout=90)


def configure_database(migration):
    if not Path('/opt/supabase/docker-compose.yml').is_file(): raise ValueError('SELFHOST_REQUIRED')
    source=Path(migration).read_text(encoding='utf-8')
    backup=Path(tempfile.mkdtemp(prefix='keynest-ids-exempt-db-before.',dir='/root'))
    before=execute("begin read only;select pg_get_functiondef('public.finish_security_alert_email(uuid,uuid,boolean,text)'::regprocedure);rollback;")
    if before.returncode: raise ValueError('MAIL_FUNCTION_BACKUP_FAILED')
    (backup/'restore-function.sql').write_text(before.stdout,encoding='utf-8')
    result=execute("set lock_timeout='10s';set statement_timeout='45s';\n"+checked_sql(source))
    if result.returncode:
        (backup/'apply-private.log').write_text(result.stdout+result.stderr,encoding='utf-8')
        raise ValueError('MAIL_MIGRATION_ROLLED_BACK')
    print('KEYNEST_IDS_EXEMPT_DATABASE_READY')
    print('Fenced cancellation installed. Existing privileges, owners and unrelated SQL preserved.')
    print('Private rollback SQL: '+str(backup/'restore-function.sql'))


def canonical_ip(value):
    if '%' in value or '/' in value: raise ValueError('EXACT_HOST_IP_REQUIRED')
    address=ipaddress.ip_address(value)
    return str(address.ipv4_mapped or address) if isinstance(address,ipaddress.IPv6Address) else str(address)


def rewrite_env(source,address):
    address=canonical_ip(address)
    # Preserve the original file bytes and all unrelated values, comments and
    # line endings. Refuse duplicate/unsupported definitions instead of guessing.
    pattern=rb'(?m)^[ \t]*(?:export[ \t]+)?IDS_EXEMPT_IPS[ \t]*=([^\r\n]*)(?:\r?\n|$)'
    matches=list(re.finditer(pattern,source))
    if len(matches)>1: raise ValueError('DUPLICATE_IDS_ENV_DEFINITION')
    entries=[]
    if matches:
        value=matches[0].group(1).strip().decode('ascii')
        if value[:1] in ('"',"'"):
            if len(value)<2 or value[-1]!=value[0]: raise ValueError('INVALID_IDS_ENV_DEFINITION')
            value=value[1:-1]
        entries=[canonical_ip(ip.strip()) for ip in value.split(',') if ip.strip()]
    entries=list(dict.fromkeys(entries+[address]))
    if len(entries)>16: raise ValueError('TOO_MANY_IDS_EXEMPT_IPS')
    newline=b'\r\n' if b'\r\n' in source else b'\n'
    line=b'IDS_EXEMPT_IPS='+','.join(entries).encode('ascii')+newline
    if matches:
        match=matches[0];result=source[:match.start()]+line+source[match.end():]
    else: result=source+(newline if source and not source.endswith(b'\n') else b'')+line
    return result,len(entries)


def configure_web(address):
    env=Path('/opt/keynest/.env')
    current=Path('/opt/keynest/current')
    if not (current/'server/index.js').is_file() or not env.is_file() or env.is_symlink(): raise ValueError('WEB_ENV_REQUIRED')
    if (current/'.env').resolve()!=env.resolve(): raise ValueError('RELEASE_ENV_LINK_REQUIRED')
    original=env.read_bytes();changed,count=rewrite_env(original,address)
    backup=Path(tempfile.mkdtemp(prefix='keynest-ids-exempt-web-before.',dir='/root'))
    (backup/'web.env').write_bytes(original)
    metadata=env.stat()
    handle,temporary=tempfile.mkstemp(prefix='.ids-exempt.',dir=env.parent)
    try:
        with os.fdopen(handle,'wb') as target:
            target.write(changed);target.flush();os.fsync(target.fileno())
        os.chown(temporary,metadata.st_uid,metadata.st_gid)
        os.chmod(temporary,stat.S_IMODE(metadata.st_mode))
        if env.read_bytes()!=original: raise ValueError('ENV_CHANGED_DURING_UPDATE')
        os.replace(temporary,env)
    finally:
        if os.path.exists(temporary): os.unlink(temporary)
    if env.read_bytes()!=changed: raise ValueError('ENV_UPDATE_NOT_CONFIRMED')
    print('KEYNEST_IDS_EXEMPT_WEB_CONFIG_READY hosts='+str(count))
    print('Private IDS-only configuration staged; the next backend deployment activates it.')
    print('WAF, rate limits, IP bans and authentication unchanged. No service restart or email sends.')
    print('Private previous environment: '+str(backup/'web.env'))


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    sub=parser.add_subparsers(dest='mode',required=True)
    sub.add_parser('database').add_argument('--migration',required=True)
    sub.add_parser('web').add_argument('--ip',required=True)
    args=parser.parse_args()
    if os.name!='posix' or os.geteuid()!=0: raise ValueError('ROOT_REQUIRED')
    os.umask(0o077)
    if args.mode=='database': configure_database(args.migration)
    else: configure_web(args.ip)


if __name__=='__main__':
    try: main()
    except Exception as error:
        label=str(error) if isinstance(error,ValueError) and re.fullmatch(r'[A-Z_]{1,80}',str(error)) else 'IDS_EXEMPT_UPDATE_NOT_CONFIRMED'
        print('IDS_EXEMPT_STOPPED: '+label,file=sys.stderr);sys.exit(1)
