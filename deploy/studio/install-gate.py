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
PROBE_USER_AGENT = 'Mozilla/5.0 KEYNEST-Connection-Check'


def command(args, stdin=None):
    result = subprocess.run(args, input=stdin, capture_output=True, timeout=40)
    if result.returncode:
        Path('/root/keynest-studio-gate-private-errors.log').write_bytes(result.stderr)
        raise ValueError('LOCAL_COMMAND_FAILED')
    return result.stdout


def http(url, headers=None):
    # The public edge can reject urllib's default client before Node sees it.
    # Identify installer probes explicitly; real Nginx requests still forward
    # the browser's original User-Agent so sealed cookie binding stays intact.
    request = urllib.request.Request(url, headers={'User-Agent': PROBE_USER_AGENT, **(headers or {})})
    try:
        response = urllib.request.urlopen(request, timeout=12)
    except urllib.error.HTTPError as response:
        with response:
            return response.code, response.headers, response.read(262144)
    with response:
        return response.status, response.headers, response.read(262144)


def require_web_gate(url='https://keynest.store/api/studio-gate/check'):
    # A denied anonymous request must come from our actual enabled backend.
    # No Origin is supplied: ordinary Studio page navigation has no Origin.
    code, headers, _ = http(url)
    verified = code == 403 and headers.get('X-Keynest-Studio-Gate') == '1'
    print('KEYNEST_STUDIO_WEB_PROBE=' + json.dumps({'status': code, 'backend_verified': verified}), flush=True)
    if verified:
        return
    # Distinguish a policy requiring Origin before changing production Nginx.
    # Never invent a browser Origin in the production auth/exchange proxy.
    origin_code, origin_headers, _ = http(url, {'Origin': 'https://' + DOMAIN})
    if origin_code == 403 and origin_headers.get('X-Keynest-Studio-Gate') == '1':
        raise ValueError('WEB_GATE_ORIGIN_POLICY_REQUIRES_REVIEW')
    raise ValueError('WEB_GATE_NOT_READY')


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
                result.append(dict(args=args, children=children, start=parts[start][1], body_start=delimiter[2], end=parts[following-1][2]))
                index = following
            elif delimiter[0] == ';':
                result.append(dict(args=args, children=[], start=parts[start][1], body_start=None, end=delimiter[2]))
                index += 1
            else: raise ValueError('NGINX_PARSE')
        if nested: raise ValueError('NGINX_PARSE')
        return result, index
    return read(0)[0]


def walk(tree):
    for node in tree:
        yield node
        yield from walk(node['children'])


def target_servers(text):
    found = []
    for server in walk(nodes(text)):
        if server['args'] != ['server']: continue
        children = server['children']
        names = [v for n in children if n['args'][0] == 'server_name' for v in n['args'][1:]]
        ssl = any(n['args'][0] == 'listen' and any(v == '443' or v.endswith(':443') for v in n['args'][1:]) for n in children)
        if DOMAIN not in names or not ssl: continue
        found.append(server)
    return found


def patch_site(text):
    found = target_servers(text)
    if len(found) != 1: raise ValueError('EXPECTED_ONE_DB_TLS_SERVER')
    if MARKER in text: raise ValueError('ALREADY_INSTALLED_USE_CHECK')
    for server in found:
        children = server['children']
        for n in walk(children):
            if n['args'] == ['satisfy', 'any'] or n['args'][:1] == ['auth_request']:
                raise ValueError('EXISTING_ACCESS_POLICY_REQUIRES_REVIEW')
        if not any(n['args'] == ['proxy_pass','http://127.0.0.1:8000'] for n in walk(children)):
            raise ValueError('UNEXPECTED_GATEWAY')
    at = found[0]['body_start']
    addition = '\n    # KEYNEST: every Studio route requires a current admin session.\n    satisfy all;\n    auth_request /_keynest/check;\n    error_page 403 =403 /_keynest/access;\n    ' + MARKER + '\n'
    return text[:at] + addition + text[at:]


def active_site(dump, config_root=Path('/etc/nginx')):
    # nginx -T reports files actually included by this installation, including
    # conf.d and inline nginx.conf servers. Ignore disabled files and deduplicate
    # aliases to the same physical file; never guess a distro-specific layout.
    config_root = config_root.resolve()
    paths = []
    for name in re.findall(r'^# configuration file (.+):\s*$', dump, re.M):
        path = Path(name).resolve(strict=True)
        if path not in paths: paths.append(path)
    if not paths: raise ValueError('LOADED_NGINX_CONFIG_FILES_NOT_FOUND')
    candidates = []
    for path in paths:
        original = path.read_bytes()
        text = original.decode('utf-8')
        if DOMAIN not in text or not target_servers(text): continue
        if not path.is_relative_to(config_root): raise ValueError('SITE_OUTSIDE_NGINX')
        candidates.append((path, original, patch_site(text).encode('utf-8')))
    print('KEYNEST_STUDIO_SITE_DISCOVERY=' + json.dumps({'loaded_files':len(paths),'target_files':len(candidates)}), flush=True)
    if len(candidates) != 1: raise ValueError('ONE_SITE_REQUIRED')
    return candidates[0]


def snippet():
    text = '''# Service APIs retain their normal Supabase authentication, independently of Studio.
'''
    proxy = '''
        proxy_pass http://127.0.0.1:8000;
        proxy_intercept_errors off;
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
    proxy_ssl_verify_depth 5;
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
    require_web_gate()
    version = subprocess.run(['nginx','-V'],capture_output=True,timeout=10)
    if b'--with-http_auth_request_module' not in version.stderr: raise ValueError('NGINX_AUTH_REQUEST_MODULE_REQUIRED')
    site,original,updated = active_site(command(['nginx','-T']).decode('utf-8'))
    backup = Path(tempfile.mkdtemp(prefix='keynest-studio-gate-before.',dir='/root'))
    (backup/'site.conf').write_bytes(original)
    dest = Path('/etc/nginx/snippets/keynest-studio-gate-locations.conf')
    if dest.exists(): raise ValueError('EXISTING_SNIPPET_REQUIRES_REVIEW')
    public = Path('/var/www/keynest-studio')
    if public.exists(): raise ValueError('EXISTING_ASSETS_REQUIRES_REVIEW')
    created_dirs = []
    public_created = False
    try:
        # Minimal Nginx installations may not have snippets or /var/www yet.
        # Set traversal permissions only on the directories created here.
        for parent in (dest.parent, public.parent):
            if not parent.exists():
                parent.mkdir(mode=0o755)
                parent.chmod(0o755)
                created_dirs.append(parent)
        public.mkdir(mode=0o755)
        public_created = True
        public.chmod(0o755)
        for name in ('access.html','access.css','access.js'):
            atomic(public/name,(ROOT/name).read_bytes(),0o644)
        atomic(dest,snippet().encode(),0o644)
        atomic(site,updated)
        command(['nginx','-t'])
        command(['systemctl','reload','nginx'])
        time.sleep(1)
        for path in ('/','/project/default/auth/users','/api/platform/profile','/api/platform/pg-meta/default/tables'):
            code, headers, body = http('https://'+DOMAIN+path)
            print('KEYNEST_STUDIO_ROUTE_CHECK='+json.dumps({'path':path,'status':code,'portal':b'KEYNEST / DATABASE CONSOLE' in body}),flush=True)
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
        print('KEYNEST_STUDIO_NGINX_ROLLBACK_RELOADED',flush=True)
        if public_created:
            for name in ('access.html','access.css','access.js'):
                asset = public/name
                if asset.is_file() and not asset.is_symlink(): asset.unlink()
            try: public.rmdir()
            except OSError: pass
        for parent in reversed(created_dirs):
            try: parent.rmdir()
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
