#!/usr/bin/env python3
"""Install the Studio gate on SELF-HOST; keep Supabase service APIs available."""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request
import urllib.error

ROOT = Path(__file__).resolve().parent
DOMAIN = 'db.keynest.store'
MARKER = 'include /etc/nginx/snippets/keynest-studio-gate-locations.conf;'


def command(args, stdin=None):
    result = subprocess.run(args, input=stdin, capture_output=True, timeout=40)
    if result.returncode:
        Path('/root/keynest-studio-gate-private-errors.log').write_bytes(result.stderr)
        raise ValueError('LOCAL_COMMAND_FAILED')
    return result.stdout


def http(url, headers=None):
    request = urllib.request.Request(url, headers=headers or {})
    try:
        with urllib.request.urlopen(request, timeout=12) as response:
            return response.status, response.headers, response.read(262144)
    except urllib.error.HTTPError as response:
        return response.code, response.headers, response.read(262144)


def tokens(text):
    pattern = r'''\#[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\$\{[^}]+\}|[{};]|[^\s{};\#]+'''
    return [(m.group(), m.start(), m.end()) for m in re.finditer(pattern, text) if not m.group().startswith('#')]


def nodes(text):
    parts = tokens(text)
    def read(index, nested=False):
        result = []
        while index < len(parts):
            if parts[index][0] == '}':
                if not nested: raise ValueError('NGINX_PARSE')
                return result, index + 1
            start = index
            while index < len(parts) and parts[index][0] not in (';', '{', '}'): index += 1
            if index == len(parts) or index == start: raise ValueError('NGINX_PARSE')
            delimiter = parts[index]
            args = [p[0].strip('"\'') for p in parts[start:index]]
            if delimiter[0] == '{':
                children, following = read(index + 1, True)
                result.append(dict(args=args, children=children, body_start=delimiter[2], end=parts[following-1][2]))
                index = following
            elif delimiter[0] == ';':
                result.append(dict(args=args, children=[], body_start=None, end=delimiter[2]))
                index += 1
            else: raise ValueError('NGINX_PARSE')
        if nested: raise ValueError('NGINX_PARSE')
        return result, index
    return read(0)[0]


def walk(tree):
    for node in tree:
        yield node
        yield from walk(node['children'])


def patch_site(text):
    found = []
    for server in walk(nodes(text)):
        if server['args'] != ['server']: continue
        children = server['children']
        names = [v for n in children if n['args'][0] == 'server_name' for v in n['args'][1:]]
        ssl = any(n['args'][0] == 'listen' and any('443' in v for v in n['args'][1:]) for n in children)
        if DOMAIN not in names or not ssl: continue
        for n in walk(children):
            if n['args'] == ['satisfy', 'any'] or n['args'][:1] == ['auth_request']:
                raise ValueError('EXISTING_ACCESS_POLICY_REQUIRES_REVIEW')
        if 'proxy_pass http://127.0.0.1:8000' not in text[server['body_start']:server['end']]:
            raise ValueError('UNEXPECTED_GATEWAY')
        found.append(server['body_start'])
    if len(found) != 1: raise ValueError('EXPECTED_ONE_DB_TLS_SERVER')
    at = found[0]
    if MARKER in text: raise ValueError('ALREADY_INSTALLED_USE_CHECK')
    addition = '\n    # KEYNEST: every Studio route requires a current admin session.\n    satisfy all;\n    auth_request /_keynest/check;\n    error_page 403 =403 /_keynest/access;\n    ' + MARKER + '\n'
    return text[:at] + addition + text[at:]


def snippet():
    text = '''# Service APIs retain their normal Supabase authentication, independently of Studio.
'''
    proxy = '''
        proxy_pass http://127.0.0.1:8000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 75s;
'''
    for prefix in ('auth','rest','storage','realtime','functions','graphql'):
        for match in ('= /'+prefix+'/v1', '^~ /'+prefix+'/v1/'):
            text += 'location '+match+' {\n    auth_request off;\n'+proxy+'}\n'
    for asset, mime in (('access','text/html'),('access.css','text/css'),('access.js','application/javascript')):
        filename = 'access.html' if asset == 'access' else asset
        text += '''location = /_keynest/ASSET {
    auth_request off;
    alias /var/www/keynest-studio/FILENAME;
    default_type MIME;
    add_header Cache-Control "no-store" always;
    add_header X-Frame-Options "DENY" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header Referrer-Policy "no-referrer" always;
    add_header Content-Security-Policy "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" always;
}
'''.replace('ASSET',asset).replace('FILENAME',filename).replace('MIME',mime)
    upstream = '''
    proxy_ssl_server_name on;
    proxy_ssl_name keynest.store;
    proxy_ssl_verify on;
    proxy_ssl_trusted_certificate /etc/ssl/certs/ca-certificates.crt;
    proxy_set_header Host keynest.store;
    proxy_set_header Authorization "";
    proxy_set_header Cookie $http_cookie;
    proxy_set_header User-Agent $http_user_agent;
    proxy_set_header Origin $http_origin;
    proxy_set_header X-App-Request $http_x_app_request;
    proxy_connect_timeout 4s;
    proxy_read_timeout 10s;
    proxy_cache off;
'''
    text += '''location = /_keynest/check {
    internal;
    auth_request off;
    proxy_pass_request_body off;
    proxy_method GET;
    proxy_set_header Content-Length "";
    proxy_pass https://keynest.store/api/studio-gate/check;
'''+upstream+''' }
location = /_keynest/exchange {
    auth_request off;
    client_max_body_size 4k;
    proxy_pass https://keynest.store/api/studio-gate/exchange;
'''+upstream+''' }
'''
    return text


def atomic(path, data, mode=None):
    previous = path.stat() if path.exists() else None
    fd, tmp = tempfile.mkstemp(prefix='.keynest-gate.', dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as f: f.write(data)
        os.chmod(tmp, mode if mode is not None else (previous.st_mode & 0o777) if previous else 0o644)
        if previous: os.chown(tmp, previous.st_uid, previous.st_gid)
        os.replace(tmp,path)
    finally:
        if os.path.exists(tmp): os.unlink(tmp)


def main():
    if os.name != 'posix' or os.geteuid() != 0 or not Path('/opt/supabase/docker-compose.yml').is_file():
        raise ValueError('WRONG_VPS')
    os.umask(0o077)
    code, headers, _ = http('https://keynest.store/api/studio-gate/check')
    if code != 403 or headers.get('X-Keynest-Studio-Gate') != '1': raise ValueError('WEB_GATE_NOT_READY')
    version = subprocess.run(['nginx','-V'],capture_output=True,timeout=10)
    if b'--with-http_auth_request_module' not in version.stderr: raise ValueError('NGINX_AUTH_REQUEST_MODULE_REQUIRED')
    candidates = []
    for p in Path('/etc/nginx/sites-enabled').glob('*'):
        if not p.is_file(): continue
        original = p.read_bytes()
        if DOMAIN in original.decode('utf-8',errors='replace'):
            updated = patch_site(original.decode('utf-8'))
            candidates.append((p.resolve(),original,updated.encode()))
    if len(candidates) != 1: raise ValueError('ONE_SITE_REQUIRED')
    site,original,updated = candidates[0]
    if not site.is_relative_to('/etc/nginx'): raise ValueError('SITE_OUTSIDE_NGINX')
    backup = Path(tempfile.mkdtemp(prefix='keynest-studio-gate-before.',dir='/root'))
    (backup/'site.conf').write_bytes(original)
    dest = Path('/etc/nginx/snippets/keynest-studio-gate-locations.conf')
    if dest.exists(): raise ValueError('EXISTING_SNIPPET_REQUIRES_REVIEW')
    public = Path('/var/www/keynest-studio')
    if public.exists(): raise ValueError('EXISTING_ASSETS_REQUIRES_REVIEW')
    public.mkdir(mode=0o755,parents=True)
    public.chmod(0o755)
    for name in ('access.html','access.css','access.js'):
        atomic(public/name,(ROOT/name).read_bytes(),0o644)
    try:
        atomic(dest,snippet().encode(),0o644)
        atomic(site,updated)
        command(['nginx','-t'])
        command(['systemctl','reload','nginx'])
        time.sleep(1)
        for path in ('/','/project/default/auth/users','/api/platform/profile','/api/platform/pg-meta/default/tables'):
            code, headers, body = http('https://'+DOMAIN+path)
            if code != 403 or b'KEYNEST / DATABASE CONSOLE' not in body: raise ValueError('STUDIO_ROUTE_NOT_GATED')
        code, headers, body = http('https://'+DOMAIN+'/_keynest/access')
        if code != 200 or b'KEYNEST / DATABASE CONSOLE' not in body: raise ValueError('ACCESS_PORTAL_FAILED')
        code, _, body = http('https://'+DOMAIN+'/auth/v1/health')
        if b'KEYNEST / DATABASE CONSOLE' in body or code not in (200,401): raise ValueError('AUTH_API_FAILED')
    except Exception:
        atomic(site,original)
        if dest.is_file(): dest.unlink()
        command(['nginx','-t'])
        command(['systemctl','reload','nginx'])
        for name in ('access.html','access.css','access.js'):
            asset = public/name
            if asset.is_file() and not asset.is_symlink(): asset.unlink()
        try: public.rmdir()
        except OSError: pass
        raise
    print('KEYNEST_STUDIO_ADMIN_GATE_INSTALLED')
    print('Root, Auth Users and Studio APIs: admin gate required. Supabase Auth API: preserved.')
    print('Existing Studio Basic authentication remains at the gateway after KEYNEST verification.')
    print('Private previous Nginx configuration: '+str(backup))


if __name__ == '__main__':
    try: main()
    except Exception as error:
        reason = str(error) if re.fullmatch('[A-Z_]{1,80}',str(error)) else 'INSTALLATION_DID_NOT_VERIFY'
        print('STUDIO_GATE_STOPPED: '+reason+'. Send only this status; keep raw diagnostics private.',file=sys.stderr)
        sys.exit(1)
