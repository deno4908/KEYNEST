#!/usr/bin/env python3
"""Read-only, allowlisted diagnosis for a failed Studio Tunnel connector."""
import json
import os
from pathlib import Path
import re
import socket
import subprocess
import sys

PATTERNS={
    'credential_setup':r'Failed (?:at step CREDENTIALS|to set up credentials)|status=243/CREDENTIALS',
    'binary_execution':r'Failed at step EXEC|status=203/EXEC|Exec format error',
    'service_sandbox':r'Failed at step (?:NAMESPACE|USER|GROUP|CAPABILITIES)|status=\d+/(?:NAMESPACE|USER|GROUP|CAPABILITIES)',
    'permission_denied':r'permission denied|operation not permitted',
    'token_rejected':r'Provided Tunnel token is not valid|unauthori[sz]ed|invalid tunnel secret|authentication failed',
    'token_file_unreadable':r'Failed to read token file',
    'unsupported_option':r'flag provided but not defined|unknown flag|unrecognized option|Incorrect Usage',
    'dns_failure':r'failed to resolve|no such host|Temporary failure in name resolution',
    'tls_failure':r'x509:|certificate.*(?:expired|not yet valid|unknown authority)|tls.*handshake',
    'transport_timeout':r'timeout|timed out|failed to dial|failed to establish',
    'quic_failure':r'(?:failed|error|timeout).*quic|quic.*(?:failed|error|timeout)',
    'connection_registered':r'Registered tunnel connection',
}


def summarize(messages):
    result={name:0 for name in PATTERNS};latest=[]
    for message in messages:
        matches=[name for name,pattern in PATTERNS.items() if re.search(pattern,message,re.I)]
        for name in matches:result[name]+=1
        if matches:latest=matches
    return {'rows_checked':len(messages),'categories':result,'latest_matching_categories':latest}


def run(arguments):
    result=subprocess.run(arguments,capture_output=True,text=True,timeout=15)
    return result.stdout if result.returncode==0 else ''


def main():
    if os.name!='posix' or os.geteuid()!=0 or not Path('/opt/supabase/docker-compose.yml').is_file():raise ValueError('ROOT_ON_SELFHOST_REQUIRED')
    journal=run(['journalctl','-u','keynest-studio-tunnel.service','--since','-30 minutes','-n','250','--no-pager','-o','json'])
    messages=[]
    for line in journal.splitlines():
        try:message=json.loads(line).get('MESSAGE')
        except ValueError:continue
        if isinstance(message,str):messages.append(message)
    report={'read_only':True,'credentials_included':False,'journal':summarize(messages),'edge_network':[]}
    for host in ['region1.v2.argotunnel.com','region2.v2.argotunnel.com']:
        item={'endpoint':host,'dns_ok':False,'tcp_7844_ok':False}
        try:
            addresses=socket.getaddrinfo(host,7844,socket.AF_INET,socket.SOCK_STREAM)
            item['dns_ok']=bool(addresses)
            if addresses:
                with socket.create_connection(addresses[0][4],timeout=5):item['tcp_7844_ok']=True
        except OSError:pass
        report['edge_network'].append(item)
    print(json.dumps(report))
    print('KEYNEST_STUDIO_TUNNEL_DIAGNOSTIC_READY')


if __name__=='__main__':
    try:main()
    except Exception:print('STUDIO_TUNNEL_DIAGNOSTIC_STOPPED',file=sys.stderr);sys.exit(1)
