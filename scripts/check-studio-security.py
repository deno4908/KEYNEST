#!/usr/bin/env python3
"""Read-only Studio roles, access boundary and origin-security diagnostics."""
import datetime as dt
import argparse
import ipaddress
import http.client
import json
import os
from pathlib import Path
import re
import socket
import ssl
import subprocess
import sys
import urllib.error
import urllib.request

SQL = r"""
begin read only;
select jsonb_build_object(
 'roles',(select jsonb_agg(jsonb_build_object('role',r.rolname,'superuser',r.rolsuper,
  'bypass_rls',r.rolbypassrls,'create_role',r.rolcreaterole,'create_database',r.rolcreatedb,
  'public_create',has_schema_privilege(r.oid,'public','CREATE'),
  'auth_users_select',has_table_privilege(r.oid,'auth.users','SELECT'),
  'tables_not_owned',(select count(*) from pg_class c join pg_namespace n on n.oid=c.relnamespace
   where n.nspname='public' and c.relkind in ('r','p','v','m','S','f') and not pg_has_role(r.oid,c.relowner,'USAGE')),
  'routines_not_owned',(select count(*) from pg_proc p join pg_namespace n on n.oid=p.pronamespace
   where n.nspname='public' and not pg_has_role(r.oid,p.proowner,'USAGE'))))
  from pg_roles r where r.rolname in ('postgres','supabase_admin')),
 'public_table_owners',(select coalesce(jsonb_object_agg(owner,n),'{}') from
  (select pg_get_userbyid(c.relowner) owner,count(*) n from pg_class c join pg_namespace ns on ns.oid=c.relnamespace
   where ns.nspname='public' and c.relkind in ('r','p','v','m','S','f') group by c.relowner) s),
 'public_routine_owners',(select coalesce(jsonb_object_agg(owner,n),'{}') from
  (select pg_get_userbyid(p.proowner) owner,count(*) n from pg_proc p join pg_namespace ns on ns.oid=p.pronamespace
   where ns.nspname='public' group by p.proowner) s),
 'studio_rpc',jsonb_build_object(
  'exists',to_regprocedure('public.studio_session_allowed(uuid,uuid,uuid,boolean)') is not null,
  'service_execute',has_function_privilege('service_role','public.studio_session_allowed(uuid,uuid,uuid,boolean)','EXECUTE'),
  'browser_execute',has_function_privilege('authenticated','public.studio_session_allowed(uuid,uuid,uuid,boolean)','EXECUTE')),
 'admin_sessions',(select jsonb_build_object('total',count(*),
   'password_allowed',count(*) filter(where public.studio_session_allowed(p.id,a.auth_session_id,a.id,false)),
   'oauth_allowed',count(*) filter(where public.studio_session_allowed(p.id,a.auth_session_id,a.id,true)))
  from public.profiles p join public.app_sessions a on a.user_id=p.id where p.role='admin'),
 'known_server_ip_blocked',exists(select 1 from public.ip_bans where ip='__SELFHOST_IP__'::inet
   and revoked_at is null and (expires_at is null or expires_at>now())),
 'ids_accuracy_installed',to_regclass('public.ids_incident_live') is not null);
rollback;
"""


def run(args, stdin=None, timeout=25):
    try: result=subprocess.run(args,input=stdin,capture_output=True,text=True,timeout=timeout)
    except (OSError,subprocess.TimeoutExpired): return None
    return result.stdout if result.returncode==0 else None


def safe_role(value):
    return value if value in ('postgres','supabase_admin','supabase_read_only_user') else 'other' if value else 'unset'


def container_summary(containers):
    result=[]
    for container in containers:
        env=dict(item.split('=',1) for item in container.get('Config',{}).get('Env',[]) if '=' in item)
        name=container.get('Name','').lstrip('/')
        item={'name':name,'running':container.get('State',{}).get('Running',False),
            'health':container.get('State',{}).get('Health',{}).get('Status','not_configured'),
            'public_ports':[]}
        for internal,bindings in (container.get('NetworkSettings',{}).get('Ports') or {}).items():
            for binding in bindings or []:
                item['public_ports'].append({'container_port':internal,'host_port':binding.get('HostPort'),
                    'loopback':binding.get('HostIp') in ('127.0.0.1','::1')})
        if name=='supabase-studio':
            item.update(sql_write_role=safe_role(env.get('POSTGRES_USER_READ_WRITE')),
                sql_read_role=safe_role(env.get('POSTGRES_USER_READ_ONLY')),
                meta_crypto_key_present=bool(env.get('PG_META_CRYPTO_KEY')),
                public_url_matches=env.get('SUPABASE_PUBLIC_URL','').rstrip('/')=='https://db.keynest.store')
        if name=='supabase-meta': item['meta_default_role']=safe_role(env.get('PG_META_DB_USER'))
        if name=='supabase-envoy': item['basic_auth_configured']=bool(env.get('DASHBOARD_USERNAME') and env.get('DASHBOARD_PASSWORD'))
        result.append(item)
    return result


def nginx_summary(dump):
    if dump is None: return {'available':False}
    return {'available':True,
        'gate_auth_request':bool(re.search(r'^\s*auth_request\s+/_keynest/check\s*;',dump,re.M)),
        'gate_snippet_loaded':'# configuration file /etc/nginx/snippets/keynest-studio-gate-locations.conf:' in dump,
        'upstream_tls_verified':bool(re.search(r'^\s*proxy_ssl_verify\s+on\s*;',dump,re.M)),
        'tls_protocols':sorted(set(re.findall(r'\bTLSv1(?:\.[0-3])?\b','\n'.join(re.findall(r'^\s*ssl_protocols\s+([^;]+);',dump,re.M))))),
        'hsts_declared':bool(re.search(r'add_header\s+Strict-Transport-Security\s+',dump)),
        'server_tokens_off':bool(re.search(r'^\s*server_tokens\s+off\s*;',dump,re.M)),
        'cloudflare_real_ip':bool(re.search(r'^\s*real_ip_header\s+CF-Connecting-IP\s*;',dump,re.M)),
        'client_cert_required':bool(re.search(r'^\s*ssl_verify_client\s+on\s*;',dump,re.M))}


def inspect_response(response):
    body=response.read(262144)
    headers=response.headers
    return {'status':response.status,'gate_marker':headers.get('X-Keynest-Studio-Gate')=='1',
        'portal':b'KEYNEST / DATABASE CONSOLE' in body,'cloudflare':bool(headers.get('CF-Ray')),
        'hsts_present':bool(headers.get('Strict-Transport-Security')),
        'basic_challenge':bool(headers.get('WWW-Authenticate'))}


def public_probe(url):
    try:
        request=urllib.request.Request(url,headers={'User-Agent':'Mozilla/5.0 KEYNEST-Read-Only-Check'})
        try: response=urllib.request.urlopen(request,timeout=12)
        except urllib.error.HTTPError as error: response=error
        with response: return inspect_response(response)
    except Exception: return {'unavailable':True}


class LoopbackTLS(http.client.HTTPSConnection):
    def connect(self):
        self.sock=self._context.wrap_socket(socket.create_connection(('127.0.0.1',443),timeout=8),server_hostname='db.keynest.store')


def local_probe(path):
    connection=LoopbackTLS('db.keynest.store',context=ssl.create_default_context(),timeout=8)
    try:
        connection.request('GET',path,headers={'User-Agent':'Mozilla/5.0 KEYNEST-Read-Only-Check'})
        return inspect_response(connection.getresponse())
    except Exception: return {'unavailable':True}
    finally: connection.close()


def diagnostic_sql(address):
    return SQL.replace('__SELFHOST_IP__',str(ipaddress.ip_address(address)))


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--selfhost-ip',required=True,type=lambda value:str(ipaddress.ip_address(value)))
    args=parser.parse_args()
    if os.name!='posix' or os.geteuid()!=0 or not Path('/opt/supabase/docker-compose.yml').is_file():
        raise ValueError('ROOT_ON_SELFHOST_REQUIRED')
    raw=run(['docker','inspect','supabase-studio','supabase-meta','supabase-envoy','supabase-db'])
    if raw is None: raise ValueError('SUPABASE_CONTAINERS_REQUIRED')
    database=run(['docker','exec','-i','--user','postgres','supabase-db','psql','-X','-qAt','--no-password',
        '-v','ON_ERROR_STOP=1','-U','supabase_admin','-d','postgres'],diagnostic_sql(args.selfhost_ip))
    if database is None: raise ValueError('READ_ONLY_DATABASE_CHECK_FAILED')
    # Execute only this fixed read-only statement against the local meta API.
    # No credentials, arbitrary SQL or returned database values are forwarded.
    meta=run(['docker','exec','supabase-meta','node','-e',
        "fetch('http://127.0.0.1:8080/query',{method:'POST',signal:AbortSignal.timeout(8000),headers:{'Content-Type':'application/json'},body:JSON.stringify({query:'select current_user,session_user;'})}).then(async r=>console.log(JSON.stringify({status:r.status,data:r.ok?await r.json():null}))).catch(()=>console.log('{}'))"])
    meta=json.loads(meta) if meta else {}
    rows=meta.get('data')
    actual=rows[0] if isinstance(rows,list) and rows and isinstance(rows[0],dict) else {}
    ufw=run(['ufw','status'])
    nginx=run(['nginx','-T'])
    report={'format':1,'read_only':True,'credentials_included':False,
        'checked_utc':dt.datetime.now(dt.timezone.utc).isoformat(),
        'ntp_synchronized':(run(['timedatectl','show','-p','NTPSynchronized','--value']) or '').strip()=='yes',
        'containers':container_summary(json.loads(raw)),'database':json.loads(database),
        'meta_query':{'status':meta.get('status'),'current_role':safe_role(actual.get('current_user'))},
        'nginx':nginx_summary(nginx),
        'firewall_active':bool(ufw and re.search(r'^Status: active\s*$',ufw,re.M)),
        'tunnel_active':any((run(['systemctl','is-active',name]) or '').strip()=='active'
            for name in ['keynest-studio-tunnel.service','cloudflared.service']),
        'routes':{path:local_probe(path) for path in ['/','/project/default/sql','/api/platform/profile','/_keynest/check','/_keynest/access','/auth/v1/health']},
        'web_verification':public_probe('https://keynest.store/api/studio-gate/check')}
    print(json.dumps(report))


if __name__=='__main__':
    try: main()
    except Exception as error:
        label=str(error) if isinstance(error,ValueError) and re.fullmatch(r'[A-Z_]{1,80}',str(error)) else 'READ_ONLY_CHECK_NOT_COMPLETED'
        print('STUDIO_SECURITY_CHECK_STOPPED: '+label,file=sys.stderr)
        sys.exit(1)
