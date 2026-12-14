#!/usr/bin/env python3
"""Read-only, allowlisted security evidence. Never dump environment/config values."""
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys


def run(args, stdin=None):
    try:
        result = subprocess.run(args, input=stdin, capture_output=True, text=True, timeout=35)
        return result.stdout if result.returncode == 0 else None
    except (OSError, subprocess.TimeoutExpired):
        return None


def file_mode(path):
    p = Path(path)
    if not p.exists():
        return {"present": False}
    s = p.lstat()
    return {"present": True, "symlink": stat.S_ISLNK(s.st_mode),
            "mode": oct(stat.S_IMODE(s.st_mode)), "uid": s.st_uid,
            "world_readable": bool(s.st_mode & stat.S_IROTH)}


def unit(name):
    fields = 'Id,LoadState,ActiveState,User,Group,DynamicUser,NoNewPrivileges,PrivateTmp,ProtectSystem,ProtectHome,UMask'
    text = run(['systemctl', 'show', name, '-p', fields])
    return dict(line.split('=', 1) for line in (text or '').splitlines() if '=' in line)


def nginx_evidence(text):
    if text is None:
        return {"inspected": False}
    # Output only literals from a fixed grammar. Never output arbitrary Nginx
    # lines: map values, proxy headers and upstream URLs may contain credentials.
    return {"inspected": True,
            "tls_protocols": sorted(set(re.findall(r'\bTLSv1(?:\.[0-3])?\b', '\n'.join(re.findall(r'^\s*ssl_protocols\s+([^;]+);', text, re.M))))),
            "modsecurity_on_count": len(re.findall(r'^\s*modsecurity\s+on\s*;', text, re.M)),
            "auth_request_count": len(re.findall(r'^\s*auth_request\s+[^;]+;', text, re.M)),
            "http_basic_configured": bool(re.search(r'^\s*auth_basic\s+(?!off\s*;)', text, re.M)),
            "rate_zones": re.findall(r'^\s*limit_req_zone\s+[^;]*?\brate=([0-9]+r/[sm])\s*;', text, re.M),
            "rate_limit_status": sorted(set(re.findall(r'^\s*limit_req_status\s+(\d{3})\s*;', text, re.M))),
            "loopback_proxy_ports": sorted(set(int(x) for x in re.findall(r'\bproxy_pass\s+https?://127\.0\.0\.1:(\d+)(?:/|;)', text))),
            "real_ip_header": sorted(set(re.findall(r'^\s*real_ip_header\s+(CF-Connecting-IP|X-Forwarded-For|X-Real-IP)\s*;', text, re.M))),
            "maintenance_gate_present": 'keynest-migration/maintenance' in text}


def listeners(text):
    result = []
    for line in (text or '').splitlines():
        fields = line.split()
        if len(fields) < 4:
            continue
        endpoint = fields[3]
        match = re.search(r':([0-9]+)$', endpoint)
        if not match:
            continue
        host = endpoint[:match.start()].strip('[]')
        scope = 'loopback' if host in ('127.0.0.1', '::1') else 'all_interfaces' if host in ('*', '0.0.0.0', '::') else 'specific_interface'
        result.append({"port": int(match.group(1)), "scope": scope})
    return result


def docker_evidence(documents):
    reports = []
    for c in documents:
        env = dict(x.split('=', 1) for x in c.get('Config', {}).get('Env', []) if '=' in x)
        ports = []
        for port, bindings in c.get('NetworkSettings', {}).get('Ports', {}).items():
            for bind in bindings or []:
                ports.append({"container_port": port, "host_port": bind.get('HostPort'),
                              "loopback": bind.get('HostIp') in ('127.0.0.1', '::1')})
        name = c.get('Name', '').lstrip('/')
        report = {"name": name, "running": c.get('State', {}).get('Running') is True,
                  "health": c.get('State', {}).get('Health', {}).get('Status', 'not_configured'),
                  "published_ports": ports}
        if name == 'supabase-auth':
            report['auth'] = {"jwt_exp_seconds": env.get('GOTRUE_JWT_EXP'),
                              "signup_autoconfirm": env.get('GOTRUE_MAILER_AUTOCONFIRM'),
                              "totp_enroll": env.get('GOTRUE_MFA_TOTP_ENROLL_ENABLED'),
                              "totp_verify": env.get('GOTRUE_MFA_TOTP_VERIFY_ENABLED'),
                              "smtp_password_present": bool(env.get('GOTRUE_SMTP_PASS'))}
        if name in ('supabase-envoy', 'supabase-kong'):
            report['studio_basic_auth_configured'] = any(bool(env.get(k)) for k in
                ('DASHBOARD_BASIC_AUTH', 'DASHBOARD_PASSWORD'))
        reports.append(report)
    return reports


DATABASE_SQL = r"""
begin read only;
set local search_path=pg_catalog;
set local statement_timeout='30s';
select jsonb_build_object(
 'roles',(select jsonb_agg(jsonb_build_object('role',rolname,'superuser',rolsuper,'bypass_rls',rolbypassrls))
  from pg_roles where rolname in ('anon','authenticated','service_role','authenticator')),
 'tables',(select jsonb_agg(jsonb_build_object('name',c.relname,'kind',c.relkind,'rls',c.relrowsecurity,
  'anon_select',has_table_privilege('anon',c.oid,'SELECT'),
  'anon_write',has_table_privilege('anon',c.oid,'INSERT,UPDATE,DELETE,TRUNCATE'),
  'authenticated_select',has_table_privilege('authenticated',c.oid,'SELECT'),
  'authenticated_write',has_table_privilege('authenticated',c.oid,'INSERT,UPDATE,DELETE,TRUNCATE')) order by c.relname)
  from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname='public' and c.relkind in ('r','p','v','m')),
 'functions',(select jsonb_agg(jsonb_build_object('name',p.proname,'identity',pg_get_function_identity_arguments(p.oid),
  'security_definer',p.prosecdef,'fixed_search_path',exists(select 1 from unnest(p.proconfig) s where s like 'search_path=%'),
  'anon_execute',has_function_privilege('anon',p.oid,'EXECUTE'),
  'authenticated_execute',has_function_privilege('authenticated',p.oid,'EXECUTE'),
  'service_execute',has_function_privilege('service_role',p.oid,'EXECUTE')) order by p.proname,p.oid)
  from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname='public'
   and not exists(select 1 from pg_depend d where d.classid='pg_proc'::regclass and d.objid=p.oid and d.deptype='e')),
 'policies',(select jsonb_agg(jsonb_build_object('table',c.relname,'policy',p.polname,'command',p.polcmd,
  'roles',(select jsonb_agg(case when r=0 then 'PUBLIC' else r::regrole::text end) from unnest(p.polroles) r),
  'using_unconditional',pg_get_expr(p.polqual,p.polrelid)='true',
  'check_unconditional',pg_get_expr(p.polwithcheck,p.polrelid)='true'))
  from pg_policy p join pg_class c on c.oid=p.polrelid join pg_namespace n on n.oid=c.relnamespace
  where n.nspname in ('public','storage')),
 'default_privileges',(select jsonb_agg(jsonb_build_object('owner',a.defaclrole::regrole::text,
  'schema',case when a.defaclnamespace=0 then '*' else a.defaclnamespace::regnamespace::text end,
  'kind',a.defaclobjtype,'grantee',case when x.grantee=0 then 'PUBLIC' else x.grantee::regrole::text end,
  'privilege',x.privilege_type)) from pg_default_acl a cross join lateral aclexplode(a.defaclacl) x
  where a.defaclrole in ('postgres'::regrole,'supabase_admin'::regrole) and
   (a.defaclnamespace=0 or a.defaclnamespace='public'::regnamespace)),
 'auth_passwords',(select jsonb_build_object('with_password',count(*) filter(where coalesce(encrypted_password,'')<>''),
  'bcrypt',count(*) filter(where encrypted_password like '$2%')) from auth.users),
 'mfa',(select jsonb_build_object('verified',count(*) filter(where status='verified')) from auth.mfa_factors),
 'queue_health',(select jsonb_agg(to_jsonb(s)) from (
  select 'order_receipts' as queue,status,count(*) as jobs,
   max(extract(epoch from now()-created_at))::bigint as oldest_age_seconds,
   max(extract(epoch from sent_at-created_at))::bigint as max_sent_delay_seconds,
   count(*) filter(where status='pending' and available_at<=now()) as ready,
   count(*) filter(where status='sending' and lease_until<=now()) as expired_leases,
   max(attempts) as max_attempts from public.order_receipts group by status
  union all select 'security_alert_emails',status,count(*),max(extract(epoch from now()-created_at))::bigint,
   max(extract(epoch from sent_at-created_at))::bigint,
   count(*) filter(where status='pending' and available_at<=now()),
   count(*) filter(where status='sending' and lease_until<=now()),max(attempts)
  from public.security_alert_emails group by status) s)
);
commit;
"""


def collect(source):
    expected = '/opt/keynest/current/server/index.js' if source == 'web' else '/opt/supabase/docker-compose.yml'
    if not Path(expected).is_file():
        raise ValueError('WRONG_VPS')
    report = {"format": 1, "read_only": True, "credentials_included": False,
              "source": source, "observed_at_utc": datetime.now(timezone.utc).isoformat(),
              "nginx": nginx_evidence(run(['nginx', '-T'])),
              "tcp_listeners": listeners(run(['ss', '-H', '-lnt'])),
              "services": {name: unit(name) for name in
                (('keynest.service', 'keynest-redis.service', 'keynest-ids.timer', 'keynest-backup.timer') if source == 'web'
                 else ('nginx.service', 'keynest-studio-tunnel.service', 'keynest-selfhost-backup.timer', 'keynest-selfhost-backup.service'))},
              "private_files": {p: file_mode(p) for p in
                (('/opt/keynest/.env', '/var/lib/keynest-backup/rclone.conf') if source == 'web' else
                 ('/opt/supabase/.env', '/opt/supabase/docker-compose.keynest-auth.yml',
                  '/etc/keynest-selfhost-backup/config.json', '/var/lib/keynest-selfhost-backup/rclone.conf',
                  '/etc/keynest-studio-tunnel/token'))}}
    ssh = run(['sshd', '-T'])
    allowed = {'permitrootlogin', 'passwordauthentication', 'pubkeyauthentication',
               'maxauthtries', 'permitemptypasswords', 'allowtcpforwarding', 'x11forwarding'}
    report['ssh'] = dict(line.split(None, 1) for line in (ssh or '').splitlines()
                         if line.split(None, 1)[0] in allowed)
    waf_file = Path('/etc/modsecurity/modsecurity.conf')
    report['waf_engine'] = re.findall(r'^\s*SecRuleEngine\s+(On|Off|DetectionOnly)\b',
                                     waf_file.read_text(errors='replace') if waf_file.is_file() else '', re.M)
    if source == 'selfhost':
        names = (run(['docker', 'ps', '-aq']) or '').split()
        raw = run(['docker', 'inspect', *names]) if names else None
        report['containers'] = docker_evidence(json.loads(raw)) if raw else []
        db = run(['docker', 'exec', '-i', '--user', 'postgres', 'supabase-db', 'psql', '-X', '-qAt',
                  '--no-password', '-v', 'ON_ERROR_STOP=1', '-U', 'supabase_admin', '-d', 'postgres', '-f', '-'], DATABASE_SQL)
        report['database'] = json.loads(db) if db else {"inspection_completed": False}
    return report


if __name__ == '__main__':
    try:
        if len(sys.argv) != 2 or sys.argv[1] not in ('web', 'selfhost') or os.name != 'posix' or os.geteuid() != 0:
            raise ValueError('ROOT_AND_SOURCE_REQUIRED')
        print(json.dumps(collect(sys.argv[1]), ensure_ascii=False))
    except (Exception, KeyboardInterrupt):
        # Exceptions and subprocess stderr can contain private configuration.
        print('SECURITY_EVIDENCE_STOPPED: read-only inspection did not complete; no configuration or data was changed.', file=sys.stderr)
        sys.exit(1)
