#!/usr/bin/env python3
"""Remove public Nginx listeners only after the production Tunnel is verified.

SSH, firewall rules, DNS, SQL and container settings are unchanged. Config files
are backed up; a failed restart, listener check or public probe restores them.
"""
import importlib.util
import http.client
import ipaddress
import json
import os
from pathlib import Path
import re
import shlex
import sys
import tempfile
import time

ROOT=Path(__file__).resolve().parent
spec=importlib.util.spec_from_file_location('studio_hardening',ROOT/'harden-nginx.py')
harden=importlib.util.module_from_spec(spec);spec.loader.exec_module(harden)
gate=harden.gate
MARKER='# KEYNEST Studio origin listeners are loopback-only v1'


def listener(arguments):
    """Return (address, port) for a TCP listen directive; reject ambiguity."""
    if not arguments or arguments[0]!='listen':raise ValueError('LISTEN_DIRECTIVE_REQUIRED')
    value=arguments[1]
    if value.startswith('unix:'):return None,None
    if value.isdigit():return '0.0.0.0',int(value)
    if value.startswith('['):
        match=re.fullmatch(r'\[([^]]+)\]:(\d+)',value)
        if not match:raise ValueError('UNREVIEWED_NGINX_LISTEN_ADDRESS')
        address,port=match.groups()
    else:
        address,separator,port=value.rpartition(':')
        if not separator or not port.isdigit():raise ValueError('UNREVIEWED_NGINX_LISTEN_ADDRESS')
        if address=='*':address='0.0.0.0'
    try:return str(ipaddress.ip_address(address)),int(port)
    except ValueError:raise ValueError('UNREVIEWED_NGINX_LISTEN_ADDRESS') from None


def loopback_listeners(text,ports=(80,443)):
    changes=[]
    for server in gate.walk(gate.nodes(text)):
        if server['args']!=['server']:continue
        if not any(child['args'][0]=='listen' for child in server['children']):
            raise ValueError('IMPLICIT_PUBLIC_LISTENER_REQUIRES_REVIEW')
        known={};updates=[]
        names={a for child in server['children'] if child['args'][0]=='server_name' for a in child['args'][1:]}
        for child in server['children']:
            args=child['args']
            if args[0]!='listen':continue
            address,port=listener(args)
            if address is None:continue
            local=ipaddress.ip_address(address).is_loopback
            if not local and port not in ports:raise ValueError('OTHER_PUBLIC_NGINX_PORT_REQUIRES_REVIEW')
            if port not in ports:continue
            if not local and names-{gate.DOMAIN,'_',''}:raise ValueError('OTHER_PUBLIC_HOST_REQUIRES_REVIEW')
            flags=tuple(a for a in args[2:] if not a.startswith('ipv6only='))
            # Keep distinct IPv4/IPv6 public listeners from turning into two
            # conflicting declarations for the same loopback socket.
            if port in known:
                if flags!=known[port]:raise ValueError('CONFLICTING_LISTEN_OPTIONS_REQUIRE_REVIEW')
                updates.append((child['start'],child['end'],''))
            else:
                known[port]=flags
                replacement='listen 127.0.0.1:'+str(port)+(' '+' '.join(flags) if flags else '')+';'
                updates.append((child['start'],child['end'],replacement))
        changes.extend(updates)
    result=harden.edit(text,changes)
    if result!=text and MARKER not in result:result=MARKER+'\n'+result
    return result


def tunnel_ready():
    connection=http.client.HTTPConnection('127.0.0.1',20242,timeout=4)
    try:
        connection.request('GET','/ready');response=connection.getresponse();response.read(2048)
        if response.status!=200:raise ValueError('TUNNEL_CONNECTOR_NOT_READY')
    finally:connection.close()
    code,_,body=gate.http('http://127.0.0.1:9080'+harden.READY_PATH,{'Host':gate.DOMAIN})
    if code!=200 or body!=harden.READY_BODY.encode():raise ValueError('LOOPBACK_TUNNEL_ORIGIN_NOT_READY')
    code,headers,body=gate.http('https://'+gate.DOMAIN+harden.READY_PATH)
    if code!=200 or not headers.get('CF-Ray') or body!=harden.READY_BODY.encode():
        raise ValueError('MAIN_HOSTNAME_NOT_VERIFIED_THROUGH_TUNNEL')
    harden.verify_public()
    code,_,body=gate.http('https://keynest.store/api/health')
    try:health=json.loads(body)
    except (ValueError,UnicodeError):health={}
    if code!=200 or health.get('ok') is not True:raise ValueError('WEB_HEALTH_NOT_CONFIRMED')


def public_web_listeners(output,ports=(80,443)):
    found=[]
    for line in output.splitlines():
        fields=line.split()
        if len(fields)<4:continue
        value=fields[3]
        address,separator,port=value.rpartition(':')
        if not separator or not port.isdigit() or int(port) not in ports:continue
        address=address.strip('[]')
        try:local=ipaddress.ip_address(address).is_loopback
        except ValueError:local=False
        if not local:found.append(int(port))
    return sorted(set(found))


def public_container_web_ports(bindings):
    found=[]
    for ports in bindings:
        for entries in (ports or {}).values():
            for entry in entries or []:
                if entry.get('HostPort') not in ('80','443'):continue
                try:local=ipaddress.ip_address(entry.get('HostIp','')).is_loopback
                except ValueError:local=False
                if not local:found.append(int(entry['HostPort']))
    return sorted(set(found))


def require_nginx_web_port_owners(output):
    for line in output.splitlines():
        if not public_web_listeners(line):continue
        owners=re.findall(r'\("([^"\n]+)"',line)
        if not owners or set(owners)!={'nginx'}:raise ValueError('PUBLIC_WEB_PORT_OWNERS_REQUIRE_REVIEW')


def main():
    if os.name!='posix' or os.geteuid()!=0 or not Path('/opt/supabase/docker-compose.yml').is_file():
        raise ValueError('ROOT_ON_SELFHOST_REQUIRED')
    os.umask(0o077)
    # The current SSH session must never use one of the web ports being closed.
    ssh=os.environ.get('SSH_CONNECTION','').split()
    if len(ssh)!=4 or ssh[-1] in ('80','443'):raise ValueError('SAFE_SSH_MANAGEMENT_PORT_REQUIRED')
    if gate.command(['systemctl','is-active','keynest-studio-tunnel.service']).strip()!=b'active':
        raise ValueError('DEDICATED_TUNNEL_SERVICE_REQUIRED')
    # Docker DNAT can expose a port without an ss LISTEN entry. Do not claim
    # to close such a path merely by changing Nginx.
    containers=gate.command(['docker','ps','-q']).decode().splitlines()
    if not containers or len(containers)>100 or any(not re.fullmatch(r'[a-f0-9]{12,64}',item) for item in containers):
        raise ValueError('CONTAINER_PORT_INVENTORY_REQUIRES_REVIEW')
    bindings=gate.command(['docker','inspect','--format','{{json .NetworkSettings.Ports}}',*containers]).decode()
    if public_container_web_ports([json.loads(line) for line in bindings.splitlines()]):
        raise ValueError('PUBLIC_CONTAINER_WEB_PORT_REQUIRES_REVIEW')
    # Public readiness is deliberately 404 on the old public listeners and 200
    # only on the loopback Tunnel path. Test the main hostname before any edit.
    tunnel_ready()
    before,unconfirmed=harden.discover(gate.command(['nginx','-T']).decode())
    if unconfirmed:raise ValueError('HARDENING_CONFIG_REQUIRES_CONFIRMATION')
    changes={}
    for path,data in before.items():
        candidate=loopback_listeners(data.decode()).encode()
        if candidate!=data:
            if not path.is_relative_to(Path('/etc/nginx')):raise ValueError('EXTERNAL_LISTEN_FILE_REQUIRES_REVIEW')
            changes[path]=candidate
    if not changes:
        if public_web_listeners(gate.command(['ss','-H','-lnt']).decode()):raise ValueError('OTHER_PROCESS_EXPOSES_WEB_PORT')
        print('KEYNEST_STUDIO_ORIGIN_LISTENERS_SEALED');return
    require_nginx_web_port_owners(gate.command(['ss','-H','-lntp']).decode())
    processes=gate.command(['ps','-C','nginx','-o','args=']).decode()
    if processes.count('nginx: master process')!=1:raise ValueError('ONE_NGINX_MASTER_REQUIRED')
    backup=Path(tempfile.mkdtemp(prefix='keynest-studio-origin-before.',dir='/root'))
    manifest={}
    for index,path in enumerate(changes):
        item=backup/(str(index)+'.conf');item.write_bytes(before[path]);manifest[str(path)]=str(item)
    (backup/'files.json').write_text(json.dumps(manifest))
    rollback='#!/bin/sh\nset -eu\n'+''.join('cp -- '+shlex.quote(item)+' '+shlex.quote(path)+'\n' for path,item in manifest.items())
    rollback+='nginx -t\nsystemctl restart nginx\n'
    (backup/'rollback.sh').write_text(rollback);(backup/'rollback.sh').chmod(0o700)
    print('Private previous Nginx files: '+str(backup),flush=True)
    print('Rollback: bash '+str(backup/'rollback.sh'),flush=True)
    try:
        for path,data in changes.items():
            if path.read_bytes()!=before[path]:raise ValueError('NGINX_CONFIG_CHANGED_DURING_PREFLIGHT')
            gate.atomic(path,data)
        # Reload opens replacement sockets before closing the old sockets.
        # An existing wildcard listener conflicts with the new loopback bind
        # on the same port, even when nginx -t succeeds. Restart is deliberate.
        gate.command(['nginx','-t']);gate.command(['systemctl','restart','nginx'])
        for _ in range(20):
            if not public_web_listeners(gate.command(['ss','-H','-lnt']).decode()):break
            time.sleep(.5)
        else:raise ValueError('PUBLIC_WEB_LISTENER_REMAINS')
        tunnel_ready()
    except Exception:
        for path in changes:gate.atomic(path,before[path])
        gate.command(['nginx','-t']);gate.command(['systemctl','restart','nginx'])
        print('KEYNEST_STUDIO_ORIGIN_SEAL_ROLLED_BACK',flush=True);raise
    print('KEYNEST_STUDIO_ORIGIN_LISTENERS_SEALED')
    print('Production Tunnel, Studio gate, Auth denial and web health verified. SSH and firewall rules unchanged.')
    print('Origin ports 80/443 have loopback listeners only. Confirm new direct connections fail from outside.')
    print('Public HTTP-01 certificate renewal needs a separate DNS-01 plan; Tunnel uses its loopback HTTP origin.')
    print('Private previous Nginx files: '+str(backup))
    print('Rollback: bash '+str(backup/'rollback.sh'))


if __name__=='__main__':
    try:main()
    except Exception as error:
        label=str(error) if isinstance(error,ValueError) and re.fullmatch(r'[A-Z_]{1,80}',str(error)) else 'ORIGIN_SEAL_NOT_CONFIRMED'
        print('STUDIO_ORIGIN_SEAL_STOPPED: '+label,file=sys.stderr);sys.exit(1)
