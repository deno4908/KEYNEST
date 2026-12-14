#!/usr/bin/env python3
"""Connect a dedicated, remotely managed Cloudflare Tunnel for Studio.

The operator pastes its token into a hidden terminal prompt. Credentials never
appear in process arguments, command output or the repository. This stage does
not change DNS or close public ports; first verify the published Tunnel route.
"""
import base64
import getpass
import hashlib
import http.client
import json
import os
from pathlib import Path
import platform
import re
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
import uuid

DOMAIN='db.keynest.store'
UNIT='keynest-studio-tunnel.service'
METRICS_PORT=20242
TUNNEL_CONFIG_DIR=Path('/etc/keynest-studio-tunnel')
BINARY=Path('/usr/local/lib/keynest-studio/cloudflared')
SERVICE=Path('/etc/systemd/system')/UNIT
RELEASE_API='https://api.github.com/repos/cloudflare/cloudflared/releases/latest'
UNIT_TEXT='''[Unit]
Description=KEYNEST dedicated Cloudflare Tunnel
After=network-online.target nginx.service
Wants=network-online.target

[Service]
Type=simple
DynamicUser=yes
LoadCredential=tunnel-token:/etc/keynest-studio-tunnel/token
ExecStart=/usr/local/lib/keynest-studio/cloudflared tunnel --no-autoupdate --loglevel warn --metrics 127.0.0.1:20242 run --protocol http2 --token-file ${CREDENTIALS_DIRECTORY}/tunnel-token
Restart=on-failure
RestartSec=5
TimeoutStopSec=20
NoNewPrivileges=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectHome=yes
ProtectSystem=strict
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictSUIDSGID=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK
CapabilityBoundingSet=
UMask=0077

[Install]
WantedBy=multi-user.target
'''


def command(arguments,check=True):
    result=subprocess.run(arguments,capture_output=True,text=True,timeout=35)
    if check and result.returncode: raise ValueError('LOCAL_TUNNEL_COMMAND_FAILED')
    return result


def token_identity(value):
    if not isinstance(value,str) or not 100<=len(value)<=4096 or re.search(r'\s',value): raise ValueError('INVALID_TUNNEL_TOKEN')
    try:
        payload=json.loads(base64.b64decode(value+'='*((-len(value))%4),validate=True))
        account=payload['a'];tunnel=str(uuid.UUID(payload['t']));secret=payload['s']
        if not re.fullmatch(r'[a-fA-F0-9]{32}',account) or not isinstance(secret,str) or not 32<=len(secret)<=512:
            raise ValueError()
        return tunnel
    except Exception: raise ValueError('INVALID_TUNNEL_TOKEN') from None


def release_asset(release,machine):
    architecture={'x86_64':'amd64','aarch64':'arm64'}.get(machine)
    if not architecture: raise ValueError('UNSUPPORTED_TUNNEL_ARCHITECTURE')
    tag=release.get('tag_name','')
    if not isinstance(tag,str) or not re.fullmatch(r'\d{4}\.\d{1,2}\.\d{1,2}',tag) or release.get('draft') or release.get('prerelease'):
        raise ValueError('UNEXPECTED_CLOUDFLARED_RELEASE')
    name='cloudflared-linux-'+architecture
    assets=[asset for asset in release.get('assets',[]) if asset.get('name')==name]
    if len(assets)!=1: raise ValueError('EXPECTED_CLOUDFLARED_ASSET_MISSING')
    asset=assets[0];url=asset.get('browser_download_url','');digest=asset.get('digest','')
    expected='https://github.com/cloudflare/cloudflared/releases/download/'+tag+'/'+name
    size=asset.get('size')
    if url!=expected or not isinstance(digest,str) or not re.fullmatch(r'sha256:[a-f0-9]{64}',digest) or type(size) is not int or not 1000000<=size<=150000000:
        raise ValueError('RELEASE_CHECKSUM_OR_SOURCE_NOT_VERIFIED')
    return url,digest.split(':')[1],tag,asset['size']


def download_binary():
    request=urllib.request.Request(RELEASE_API,headers={'User-Agent':'KEYNEST-Tunnel-Setup','Accept':'application/vnd.github+json'})
    with urllib.request.urlopen(request,timeout=25) as response: release=json.loads(response.read(1000000))
    url,digest,tag,size=release_asset(release,platform.machine())
    request=urllib.request.Request(url,headers={'User-Agent':'KEYNEST-Tunnel-Setup'})
    with urllib.request.urlopen(request,timeout=90) as response: binary=response.read(size+1)
    if len(binary)!=size or hashlib.sha256(binary).hexdigest()!=digest or not binary.startswith(b'\x7fELF'):
        raise ValueError('CLOUDFLARED_DOWNLOAD_CHECKSUM_FAILED')
    return binary,{'version':tag,'sha256':digest}


def probe(port,path,expected=None):
    connection=http.client.HTTPConnection('127.0.0.1',port,timeout=3)
    try:
        connection.request('GET',path,headers={'Host':DOMAIN})
        response=connection.getresponse();body=response.read(1024)
        return response.status==200 and (expected is None or body==expected)
    except (OSError,http.client.HTTPException):return False
    finally:connection.close()


def atomic(path,data,mode):
    path.parent.mkdir(parents=True,exist_ok=True)
    handle,temporary=tempfile.mkstemp(prefix='.keynest-tunnel.',dir=path.parent)
    try:
        with os.fdopen(handle,'wb') as stream:stream.write(data);stream.flush();os.fsync(stream.fileno())
        os.chmod(temporary,mode);os.replace(temporary,path)
    finally:
        if os.path.exists(temporary):os.unlink(temporary)


def main():
    if os.name!='posix' or os.geteuid()!=0 or not Path('/opt/supabase/docker-compose.yml').is_file():raise ValueError('ROOT_ON_SELFHOST_REQUIRED')
    os.umask(0o077)
    if not probe(9080,'/_keynest/tunnel-ready',b'KEYNEST_TUNNEL_ORIGIN_V1'):raise ValueError('HARDENED_LOOPBACK_ORIGIN_REQUIRED')
    if command(['systemctl','is-active',UNIT],False).stdout.strip()=='active':
        if probe(METRICS_PORT,'/ready'):print('KEYNEST_STUDIO_TUNNEL_CONNECTED');return
        raise ValueError('EXISTING_TUNNEL_NEEDS_REVIEW')
    if command(['systemctl','is-active','cloudflared.service'],False).stdout.strip()=='active':raise ValueError('OTHER_CLOUDFLARED_SERVICE_REQUIRES_REVIEW')
    if command(['systemctl','is-enabled','cloudflared.service'],False).stdout.strip()=='enabled':raise ValueError('OTHER_CLOUDFLARED_SERVICE_REQUIRES_REVIEW')
    if any(Path(name).exists() for name in ['/etc/cloudflared/config.yml','/etc/cloudflared/config.yaml','/usr/local/etc/cloudflared/config.yml','/usr/local/etc/cloudflared/config.yaml']):
        raise ValueError('EXISTING_CLOUDFLARED_CONFIG_REQUIRES_REVIEW')
    if any(path.exists() or path.is_symlink() for path in [SERVICE,TUNNEL_CONFIG_DIR,BINARY]):raise ValueError('EXISTING_TUNNEL_FILES_REQUIRE_REVIEW')
    if BINARY.parent.exists() and (BINARY.parent.is_symlink() or BINARY.parent.stat().st_uid!=0 or BINARY.parent.stat().st_mode&0o022 or not BINARY.parent.stat().st_mode&0o001):
        raise ValueError('EXISTING_TUNNEL_DIRECTORY_REQUIRES_REVIEW')
    version=command(['systemctl','--version']).stdout
    match=re.search(r'^systemd (\d+)',version)
    if not match or int(match[1])<247:raise ValueError('SYSTEMD_CREDENTIAL_SUPPORT_REQUIRED')
    with socket.socket() as check:
        try:check.bind(('127.0.0.1',METRICS_PORT))
        except OSError:raise ValueError('TUNNEL_HEALTH_PORT_BUSY')
    if not sys.stdin.isatty() or not sys.stdout.isatty():raise ValueError('INTERACTIVE_HIDDEN_TOKEN_PROMPT_REQUIRED')
    binary,metadata=download_binary()
    print('Official cloudflared download verified. Paste only the dedicated Tunnel token in the hidden prompt.',flush=True)
    # Refuse getpass's echoing fallback if this terminal cannot hide input.
    import warnings
    with warnings.catch_warnings():
        warnings.simplefilter('error',getpass.GetPassWarning)
        token=getpass.getpass('Cloudflare Tunnel token (hidden; never send in chat): ')
    metadata['tunnel_id']=token_identity(token)
    try:
        TUNNEL_CONFIG_DIR.mkdir(mode=0o700)
        if not BINARY.parent.exists():
            BINARY.parent.mkdir(mode=0o755,parents=True)
            BINARY.parent.chmod(0o755)
        atomic(BINARY,binary,0o755)
        atomic(TUNNEL_CONFIG_DIR/'token',(token+'\n').encode(),0o600);token=None
        atomic(TUNNEL_CONFIG_DIR/'installation.json',json.dumps(metadata).encode(),0o600)
        atomic(SERVICE,UNIT_TEXT.encode(),0o644)
        command(['systemctl','daemon-reload']);command(['systemctl','enable','--now',UNIT])
        for _ in range(30):
            if probe(METRICS_PORT,'/ready'):break
            time.sleep(2)
        else:raise ValueError('TUNNEL_CONNECTION_NOT_READY')
    except BaseException:
        command(['systemctl','disable','--now',UNIT],False)
        for path in [SERVICE,TUNNEL_CONFIG_DIR/'token',TUNNEL_CONFIG_DIR/'installation.json',BINARY]:
            if path.is_file() and not path.is_symlink():path.unlink()
        if TUNNEL_CONFIG_DIR.is_dir():TUNNEL_CONFIG_DIR.rmdir()
        command(['systemctl','daemon-reload'],False)
        print('KEYNEST_STUDIO_TUNNEL_SETUP_ROLLED_BACK',flush=True);raise
    print('KEYNEST_STUDIO_TUNNEL_CONNECTED')
    print('Connector uses HTTP/2 over TLS, a dynamic user and private systemd credentials. DNS and public ports are unchanged.')
    print('Next: publish a temporary hostname to HTTP 127.0.0.1:9080; set HTTP Host Header to db.keynest.store.')
    print('Do not close public origin ports until the main hostname is verified through this Tunnel.')


if __name__=='__main__':
    try:main()
    except Exception as error:
        label=str(error) if isinstance(error,ValueError) and re.fullmatch(r'[A-Z_]{1,80}',str(error)) else 'TUNNEL_SETUP_NOT_CONFIRMED'
        print('STUDIO_TUNNEL_STOPPED: '+label,file=sys.stderr);sys.exit(1)
