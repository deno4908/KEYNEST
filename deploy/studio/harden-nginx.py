#!/usr/bin/env python3
"""Harden the existing Studio gate and prepare a loopback-only Tunnel origin.

This stage does not close production ports or alter DNS. The separate Tunnel
activation must succeed before public origin access can be removed.
"""
import importlib.util
import json
import os
from pathlib import Path
import re
import shlex
import socket
import subprocess
import sys
import tempfile
import time

ROOT=Path(__file__).resolve().parent
spec=importlib.util.spec_from_file_location('studio_gate_installer',ROOT/'install-gate.py')
gate=importlib.util.module_from_spec(spec);spec.loader.exec_module(gate)
DOMAIN=gate.DOMAIN
ORIGIN_PORT=9080
MARKER='# KEYNEST Studio origin hardening v1'
READY_PATH='/_keynest/tunnel-ready'
READY_BODY='KEYNEST_TUNNEL_ORIGIN_V1'
HEADERS={
    'Strict-Transport-Security':'"max-age=86400"',
    'X-Frame-Options':'"DENY"',
    'X-Content-Type-Options':'"nosniff"',
    'Referrer-Policy':'"no-referrer"',
}


def edit(text,changes):
    for start,end,value in sorted(changes,reverse=True): text=text[:start]+value+text[end:]
    return text


def harden_headers(text):
    changes=[]
    for node in gate.walk(gate.nodes(text)):
        children=node['children']
        # Nginx stops inheriting all add_header values as soon as a child has
        # its own header. Apply this to every such scope, including the portal.
        if node['args']!=['server'] and not any(c['args'][0]=='add_header' for c in children): continue
        if node['body_start'] is None: continue
        present={c['args'][1].lower():c for c in children if c['args'][0]=='add_header' and len(c['args'])>1}
        missing=[]
        for name,value in HEADERS.items():
            old=present.get(name.lower())
            directive=f'add_header {name} {value} always;'
            if old:
                if name=='Strict-Transport-Security': changes.append((old['start'],old['end'],directive))
            else: missing.append(directive)
        if missing: changes.append((node['body_start'],node['body_start'],'\n    '+'\n    '.join(missing)+'\n'))
    return edit(text,changes)


def modern_tls(text):
    return edit(text,[(node['start'],node['end'],'ssl_protocols TLSv1.2 TLSv1.3;')
        for node in gate.walk(gate.nodes(text)) if node['args'][0]=='ssl_protocols'])


def harden_site(text):
    servers=gate.target_servers(text)
    if len(servers)!=1 or gate.MARKER not in text: raise ValueError('INSTALLED_STUDIO_GATE_REQUIRED')
    server=servers[0]
    if not any(c['args']==['auth_request','/_keynest/check'] for c in server['children']): raise ValueError('STUDIO_AUTH_REQUEST_REQUIRED')
    root=[n for n in server['children'] if n['args']==['location','/']]
    if len(root)!=1 or not any(n['args']==['proxy_pass','http://127.0.0.1:8000'] for n in root[0]['children']):
        raise ValueError('EXPECTED_STUDIO_GATEWAY_REQUIRED')
    if MARKER not in text:
        if any(n['args'][0] in ('return','rewrite','real_ip_header','set_real_ip_from') for n in server['children']):
            raise ValueError('EXISTING_SERVER_POLICY_REQUIRES_REVIEW')
        if any(n['args'][0]=='listen' and any('9080' in a for a in n['args'][1:]) for n in gate.walk(gate.nodes(text))):
            raise ValueError('ORIGIN_PORT_ALREADY_CONFIGURED')
        additions=f'''
    {MARKER}
    listen 127.0.0.1:{ORIGIN_PORT};
    set_real_ip_from 127.0.0.1;
    real_ip_header CF-Connecting-IP;
    real_ip_recursive on;
    location = {READY_PATH} {{
        auth_request off;
        if ($server_port != {ORIGIN_PORT}) {{ return 404; }}
        default_type text/plain;
        add_header Cache-Control "private, no-store" always;
        return 200 "{READY_BODY}";
    }}
'''
        root_cache='''
        # Authorized Studio assets and SQL responses must not become public cache entries.
        proxy_cache off;
        proxy_no_cache 1;
        proxy_cache_bypass 1;
        proxy_hide_header Cache-Control;
        add_header Cache-Control "private, no-store" always;
'''
        if any(n['args'][0] in ('proxy_cache','proxy_no_cache','proxy_cache_bypass') or n['args'][:2]==['add_header','Cache-Control'] for n in root[0]['children']):
            raise ValueError('EXISTING_STUDIO_CACHE_POLICY_REQUIRES_REVIEW')
        text=edit(text,[(server['body_start'],server['body_start'],additions),
                        (root[0]['body_start'],root[0]['body_start'],root_cache)])
    server=gate.target_servers(text)[0]
    if not any(c['args'][0]=='ssl_protocols' for c in server['children']):
        at=server['body_start'];text=text[:at]+'\n    ssl_protocols TLSv1.2 TLSv1.3;\n'+text[at:]
    return harden_locations(modern_tls(text))


def harden_locations(text):
    # This file contains the six public Supabase API locations and the private
    # gate. Keep every auth_request directive and upstream destination intact.
    changes=[]
    for node in gate.walk(gate.nodes(text)):
        if node['args'][:2]==['proxy_set_header','X-Forwarded-Proto']:
            changes.append((node['start'],node['end'],'proxy_set_header X-Forwarded-Proto https;'))
    return harden_headers(edit(text,changes))


def discover(dump,config_root=Path('/etc/nginx'),ssl_include=Path('/etc/letsencrypt/options-ssl-nginx.conf')):
    root=config_root.resolve();ssl_include=ssl_include.resolve();files={}
    for name in re.findall(r'^# configuration file (.+):\s*$',dump,re.M):
        path=Path(name).resolve(strict=True)
        # nginx -T can legitimately load distro modules and Certbot includes
        # outside /etc/nginx. Inspect loaded regular files; editing is narrower.
        metadata=path.stat()
        if not path.is_file() or metadata.st_size>2000000: raise ValueError('UNEXPECTED_NGINX_INCLUDE_FILE')
        # main() requires root, so production includes must be root-owned.
        if os.name=='posix' and (metadata.st_uid!=os.geteuid() or metadata.st_mode&0o022): raise ValueError('NGINX_INCLUDE_PERMISSIONS_REQUIRE_REVIEW')
        files[path]=path.read_bytes()
    sites=[p for p,data in files.items() if gate.target_servers(data.decode('utf-8'))]
    if len(sites)!=1: raise ValueError('ONE_LOADED_STUDIO_SITE_REQUIRED')
    if not sites[0].is_relative_to(root): raise ValueError('STUDIO_SITE_OUTSIDE_NGINX')
    # Updating the default TLS context is safe only on this dedicated DB host.
    for data in files.values():
        for node in gate.walk(gate.nodes(data.decode('utf-8'))):
            if node['args']!=['server']: continue
            tls=any(n['args'][0]=='listen' and 'ssl' in n['args'] for n in node['children'])
            names={a for n in node['children'] if n['args'][0]=='server_name' for a in n['args'][1:]}
            if tls and names!={DOMAIN}: raise ValueError('OTHER_TLS_SITE_REQUIRES_REVIEW')
    snippet=root/'snippets/keynest-studio-gate-locations.conf'
    if snippet not in files: raise ValueError('LOADED_GATE_SNIPPET_REQUIRED')
    updated={}
    for path,data in files.items():
        candidate=modern_tls(data.decode('utf-8')).encode('utf-8')
        if candidate!=data and not path.is_relative_to(root) and path!=ssl_include:
            raise ValueError('EXTERNAL_TLS_INCLUDE_REQUIRES_REVIEW')
        if path.is_relative_to(root) or path==ssl_include: updated[path]=candidate
    updated[sites[0]]=harden_site(files[sites[0]].decode('utf-8')).encode('utf-8')
    updated[snippet]=harden_locations(files[snippet].decode('utf-8')).encode('utf-8')
    print('KEYNEST_STUDIO_HARDENING_DISCOVERY='+json.dumps({'loaded_files':len(files),
        'external_readonly_files':sum(not p.is_relative_to(root) and p!=ssl_include for p in files),
        'certbot_tls_include_loaded':ssl_include in files}),flush=True)
    return files,{p:data for p,data in updated.items() if data!=files[p]}


def verify_public():
    checks=[]
    for path in ['/','/project/default/sql','/api/platform/profile','/_keynest/access','/auth/v1/health']:
        code,headers,body=gate.http('https://'+DOMAIN+path)
        expected=200 if path=='/_keynest/access' else 401 if path=='/auth/v1/health' else 403
        portal=b'KEYNEST / DATABASE CONSOLE' in body
        valid=code==expected and bool(headers.get('Strict-Transport-Security')) and portal==(path!='/auth/v1/health')
        checks.append({'path':path,'status':code,'hsts':bool(headers.get('Strict-Transport-Security')),'verified':valid})
        if not valid: raise ValueError('HARDENED_PUBLIC_ROUTE_NOT_CONFIRMED')
    print('KEYNEST_STUDIO_HARDENED_HTTP='+json.dumps(checks),flush=True)


def main():
    if os.name!='posix' or os.geteuid()!=0 or not Path('/opt/supabase/docker-compose.yml').is_file(): raise ValueError('ROOT_ON_SELFHOST_REQUIRED')
    os.umask(0o077)
    before,changes=discover(gate.command(['nginx','-T']).decode('utf-8'))
    for name in ['access.html','access.css','access.js']:
        asset=Path('/var/www/keynest-studio')/name
        if asset.is_symlink() or not asset.is_file(): raise ValueError('EXISTING_PORTAL_ASSETS_REQUIRED')
        before[asset]=asset.read_bytes()
        candidate=(ROOT/name).read_bytes()
        if candidate!=before[asset]: changes[asset]=candidate
    if not changes: verify_public();print('KEYNEST_STUDIO_NGINX_HARDENING_READY');return
    with socket.socket() as probe:
        try: probe.bind(('127.0.0.1',ORIGIN_PORT))
        except OSError:
            owned=any(MARKER.encode() in data for path,data in before.items() if path.suffix=='.conf')
            code,_,body=gate.http(f'http://127.0.0.1:{ORIGIN_PORT}'+READY_PATH,{'Host':DOMAIN})
            if not owned or code!=200 or body!=READY_BODY.encode(): raise ValueError('LOOPBACK_ORIGIN_PORT_BUSY')
    backup=Path(tempfile.mkdtemp(prefix='keynest-studio-harden-before.',dir='/root'))
    manifest={}
    for index,path in enumerate(changes):
        item=backup/(str(index)+'.conf');item.write_bytes(before[path]);manifest[str(path)]=str(item)
    (backup/'files.json').write_text(json.dumps(manifest),encoding='utf-8')
    rollback='#!/bin/sh\nset -eu\n'+''.join('cp -- '+shlex.quote(item)+' '+shlex.quote(path)+'\n' for path,item in manifest.items())
    rollback+='nginx -t\nsystemctl reload nginx\n'
    (backup/'rollback.sh').write_text(rollback,encoding='utf-8');(backup/'rollback.sh').chmod(0o700)
    try:
        for path,data in changes.items():
            if path.read_bytes()!=before[path]: raise ValueError('NGINX_CONFIG_CHANGED_DURING_PREFLIGHT')
            gate.atomic(path,data)
        gate.command(['nginx','-t']);gate.command(['systemctl','reload','nginx']);time.sleep(1)
        code,_,body=gate.http(f'http://127.0.0.1:{ORIGIN_PORT}'+READY_PATH,{'Host':DOMAIN})
        if code!=200 or body!=READY_BODY.encode(): raise ValueError('LOOPBACK_TUNNEL_ORIGIN_NOT_READY')
        if gate.http('https://'+DOMAIN+READY_PATH)[0]!=404: raise ValueError('READINESS_ENDPOINT_EXPOSED_ON_PUBLIC_LISTENER')
        verify_public()
    except Exception:
        for path in changes: gate.atomic(path,before[path])
        gate.command(['nginx','-t']);gate.command(['systemctl','reload','nginx'])
        print('KEYNEST_STUDIO_HARDENING_ROLLED_BACK',flush=True);raise
    print('KEYNEST_STUDIO_NGINX_HARDENING_READY')
    print('TLS 1.2/1.3, HSTS and private Studio cache policy installed. Existing gate/Basic and service APIs preserved.')
    print('Tunnel origin is loopback-only. Production DNS and public ports have not changed.')
    print('Private previous Nginx files: '+str(backup))
    print('Rollback: bash '+str(backup/'rollback.sh'))


if __name__=='__main__':
    try: main()
    except Exception as error:
        label=str(error) if isinstance(error,ValueError) and re.fullmatch(r'[A-Z_]{1,80}',str(error)) else 'HARDENING_NOT_CONFIRMED'
        print('STUDIO_HARDENING_STOPPED: '+label,file=sys.stderr);sys.exit(1)
