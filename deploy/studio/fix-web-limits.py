#!/usr/bin/env python3
"""Give Studio checks a separate Nginx budget while preserving the API policy."""
import glob
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

spec = importlib.util.spec_from_file_location('studio_parser', Path(__file__).with_name('install-gate.py'))
parser = importlib.util.module_from_spec(spec)
spec.loader.exec_module(parser)
ROUTE = '/api/studio-gate/check'
ZONE = 'keynest_studio_check'
MARKER = '# KEYNEST separate Studio verification budget v1'
ZONE_LINE = 'limit_req_zone $binary_remote_addr zone=keynest_studio_check:10m rate=10r/s;'


def directive_start(text, node):
    # The parser stores the end and body start. Find the first token of this
    # directive without regex-matching braces/comments/quoted values.
    target = node['body_start']
    parts = parser.tokens(text)
    for index, token in enumerate(parts):
        if (target is not None and token[0] == '{' and token[2] == target) or (target is None and token[0] == ';' and token[2] == node['end']):
            while index > 0 and parts[index-1][0] not in (';', '{', '}'):
                index -= 1
            return parts[index][1]
    raise ValueError('DIRECTIVE_BOUNDARY_NOT_FOUND')


def expand(text, files, prefix, stack=()):
    edits = []
    for node in parser.walk(parser.nodes(text)):
        if node['args'][:1] != ['include']:
            continue
        if len(node['args']) != 2 or '$' in node['args'][1]:
            raise ValueError('DYNAMIC_INCLUDE_REQUIRES_REVIEW')
        pattern = Path(node['args'][1])
        if not pattern.is_absolute():
            pattern = prefix / pattern
        matches = sorted(Path(p).resolve() for p in glob.glob(str(pattern)))
        if not matches and not glob.has_magic(str(pattern)):
            raise ValueError('INCLUDE_NOT_FOUND')
        values = []
        for path in matches:
            if path not in files or path in stack or len(stack) > 20:
                raise ValueError('INCLUDE_GRAPH_REQUIRES_REVIEW')
            values.append(expand(files[path], files, prefix, stack+(path,)))
        edits.append((directive_start(text, node), node['end'], '\n'.join(values)))
    for start, end, replacement in sorted(edits, reverse=True):
        text = text[:start] + replacement + text[end:]
    return text


def tls_servers(text):
    for node in parser.walk(parser.nodes(text)):
        if node['args'] != ['server']:
            continue
        names = [v for child in node['children'] if child['args'][:1] == ['server_name'] for v in child['args'][1:]]
        tls = any(child['args'][:1] == ['listen'] and any(v == '443' or v.endswith(':443') for v in child['args'][1:]) for child in node['children'])
        if 'keynest.store' in names and tls:
            yield node


def raw(text, node):
    return text[directive_start(text, node):node['end']]


def location_patch(server_text, parent_limits=()):
    server = next(iter(tls_servers(server_text)), None)
    if server is None:
        raise ValueError('TLS_WEB_SERVER_NOT_FOUND')
    children = server['children']
    locations = [n for n in children if n['args'][:1] == ['location']]
    matches = []
    for node in locations:
        args = node['args'][1:]
        if len(args) == 2 and args[0] in ('~', '~*'):
            try:
                if re.search(args[1], ROUTE, re.I if args[0] == '~*' else 0):
                    raise ValueError('REGEX_ROUTE_REQUIRES_REVIEW')
            except re.error:
                raise ValueError('REGEX_ROUTE_REQUIRES_REVIEW') from None
        prefix = args[0] if len(args) == 1 else args[1] if len(args) == 2 and args[0] == '^~' else None
        if args == ['=', ROUTE]:
            raise ValueError('EXISTING_EXACT_ROUTE_REQUIRES_REVIEW')
        if prefix and ROUTE.startswith(prefix) and prefix.startswith('/'):
            matches.append((len(prefix), node))
    if not matches:
        raise ValueError('API_PROXY_LOCATION_NOT_FOUND')
    location = max(matches, key=lambda item: item[0])[1]
    body = server_text[location['body_start']:location['end']-1]
    parts = parser.nodes(body)
    if any(n['args'][0] in ('location', 'rewrite', 'try_files', 'alias', 'auth_request', 'error_page') for n in parser.walk(parts)):
        raise ValueError('COMPLEX_API_ROUTE_REQUIRES_REVIEW')
    proxies = [n for n in parser.walk(parts) if n['args'][:1] == ['proxy_pass']]
    if len(proxies) != 1 or proxies[0]['args'] != ['proxy_pass','http://127.0.0.1:3001']:
        raise ValueError('UNEXPECTED_WEB_PROXY')
    local_limits = [raw(body, n) for n in parts if n['args'][:1] == ['limit_req']]
    server_limits = [raw(server_text, n) for n in children if n['args'][:1] == ['limit_req']]
    effective = local_limits or server_limits or list(parent_limits)
    if not any(re.search(r'\bzone=keynest_api(?:\s|;)', value) for value in effective):
        raise ValueError('GENERAL_API_LIMIT_NOT_FOUND')
    retained = [value for value in effective if not re.search(r'\bzone=keynest_api(?:\s|;)', value)]
    edits = [(directive_start(body, n),n['end'],'') for n in parts if n['args'][0] in ('limit_req','limit_req_status')]
    for start, end, replacement in sorted(edits, reverse=True):
        body = body[:start]+replacement+body[end:]
    # Copy the selected proxy's security/header/body settings and every other
    # effective rate limit. Exact match avoids touching other application APIs.
    addition = '\n    '+MARKER+'\n    location = '+ROUTE+' {\n'
    addition += '\n'.join('        '+value for value in retained)+'\n'
    addition += '        limit_req zone=keynest_studio_check burst=599 nodelay;\n        limit_req_status 429;\n'
    addition += body+'\n    }\n'
    return addition


def plan(files, main, prefix):
    if any(MARKER in text or re.search(r'\bzone=keynest_studio_check\b', text) for text in files.values()):
        raise ValueError('ALREADY_CONFIGURED_RUN_REPORT')
    main_tree = parser.nodes(files[main])
    http = [n for n in main_tree if n['args'] == ['http']]
    if len(http) != 1:
        raise ValueError('ONE_HTTP_BLOCK_REQUIRED')
    flattened = expand(files[main], files, prefix, (main,))
    flat_http = next(n for n in parser.nodes(flattened) if n['args'] == ['http'])
    parent_limits = [raw(flattened, n) for n in flat_http['children'] if n['args'][:1] == ['limit_req']]
    targets = [(path, server) for path, text in files.items() for server in tls_servers(text)]
    if len(targets) != 1:
        raise ValueError('ONE_WEB_TLS_SERVER_REQUIRED')
    site, server = targets[0]
    if not main.is_relative_to(prefix) or not site.is_relative_to(prefix):
        raise ValueError('CONFIG_OUTSIDE_NGINX')
    # Expand this server's include files privately before copying proxy policy.
    server_source = files[site][directive_start(files[site],server):server['end']]
    addition = location_patch(expand(server_source, files, prefix), parent_limits)
    edits = {main: [(http[0]['body_start'], '\n    '+MARKER+'\n    '+ZONE_LINE+'\n')]}
    edits.setdefault(site, []).append((server['body_start'], addition))
    changed = {}
    for path, changes in edits.items():
        text = files[path]
        for at, addition in sorted(changes, reverse=True):
            text = text[:at]+addition+text[at:]
        changed[path] = text
    candidate_files = {**files, **changed}
    candidate = expand(candidate_files[main], candidate_files, prefix, (main,))
    if candidate.count('limit_req zone=keynest_studio_check burst=599 nodelay;') != 1:
        raise ValueError('EXPECTED_ONE_STUDIO_LIMIT')
    return changed, candidate


def command(args):
    result = subprocess.run(args, capture_output=True, timeout=30)
    if result.returncode:
        raise ValueError('LOCAL_COMMAND_FAILED')
    return result.stdout.decode('utf-8')


def backend_check():
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    request = urllib.request.Request('http://127.0.0.1:3001'+ROUTE, headers={'Host':'keynest.store'})
    try:
        response = opener.open(request, timeout=10)
    except urllib.error.HTTPError as response:
        with response:
            if response.code == 403 and response.headers.get('X-Keynest-Studio-Gate') == '1':
                return
    else:
        response.close()
    raise ValueError('ENABLED_WEB_GATE_REQUIRED')


def verify_origin():
    # One ordinary anonymous request over the production TLS server; no burst.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    request = urllib.request.Request('https://keynest.store'+ROUTE, headers={'User-Agent':'Mozilla/5.0 KEYNEST-Connection-Check'})
    try:
        response = opener.open(request, timeout=15)
    except urllib.error.HTTPError as response:
        with response:
            if response.code == 403 and response.headers.get('X-Keynest-Studio-Gate') == '1':
                return
    else:
        response.close()
    raise ValueError('PUBLIC_GATE_VERIFICATION_FAILED')


def install():
    if os.name != 'posix' or os.geteuid() != 0:
        raise ValueError('ROOT_ON_WEB_REQUIRED')
    os.umask(0o077)
    import fcntl
    # Coordinate with the deployment/IDS installer without changing lock ownership.
    lock_fd = os.open('/opt/keynest/deploy.lock',os.O_RDONLY | getattr(os,'O_NOFOLLOW',0))
    try:
        fcntl.flock(lock_fd,fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        os.close(lock_fd)
        raise ValueError('DEPLOYMENT_IN_PROGRESS_RETRY_LATER') from None
    backend_check()
    verify_origin()
    dump = command(['nginx','-T'])
    names = re.findall(r'^# configuration file (.+):\s*$', dump, re.M)
    if not names:
        raise ValueError('LOADED_CONFIG_FILES_NOT_FOUND')
    main = Path(names[0]).resolve(strict=True)
    prefix = main.parent
    if prefix != Path('/etc/nginx'):
        raise ValueError('NGINX_PREFIX_REQUIRES_REVIEW')
    files = {Path(name).resolve(strict=True):Path(name).read_text(encoding='utf-8') for name in names}
    changed, candidate = plan(files, main, prefix)
    collector = Path('/usr/local/lib/keynest-ids/collect_waf.py')
    if collector.is_symlink() or not collector.is_file():
        raise ValueError('IDS_COLLECTOR_REQUIRES_REVIEW')
    collector_original = collector.read_text(encoding='utf-8')
    collector_updated = collector_patch(collector_original)
    compile(collector_updated, str(collector), 'exec')
    # Test the full candidate without writing any production configuration.
    with tempfile.TemporaryDirectory(prefix='keynest-studio-web-preflight.') as directory:
        path = Path(directory)/'nginx.conf'
        path.write_text(candidate,encoding='utf-8')
        command(['nginx','-t','-c',str(path)])
    print('KEYNEST_STUDIO_WEB_CANDIDATE_VALID',flush=True)
    changed[collector] = collector_updated
    files[collector] = collector_original
    backup = Path(tempfile.mkdtemp(prefix='keynest-studio-web-limit-before.',dir='/root'))
    manifest = []
    for index, path in enumerate(changed):
        if path.read_text(encoding='utf-8') != files[path]:
            raise ValueError('CONFIG_CHANGED_DURING_PREFLIGHT')
        metadata = path.stat()
        entry = backup/f'{index}.conf'
        entry.write_bytes(path.read_bytes())
        entry.chmod(0o600)
        manifest.append({'path':str(path),'backup':entry.name,'mode':metadata.st_mode&0o777,'uid':metadata.st_uid,'gid':metadata.st_gid})
    (backup/'manifest.json').write_text(json.dumps(manifest),encoding='utf-8')
    modified = False
    try:
        modified = True
        for path, text in changed.items():
            parser.atomic(path,text.encode('utf-8'))
        command(['nginx','-t'])
        command(['systemctl','reload','nginx'])
        time.sleep(1)
        command(['systemctl','is-active','nginx'])
        backend_check()
        verify_origin()
        active = command(['nginx','-T'])
        if ZONE_LINE not in active or 'limit_req zone=keynest_studio_check burst=599 nodelay;' not in active:
            raise ValueError('ACTIVE_LIMIT_NOT_CONFIRMED')
    except Exception:
        if modified:
            for row in manifest:
                parser.atomic(Path(row['path']),(backup/row['backup']).read_bytes(),row['mode'])
            command(['nginx','-t'])
            command(['systemctl','reload','nginx'])
            print('KEYNEST_STUDIO_WEB_LIMIT_ROLLED_BACK',flush=True)
        raise
    print('KEYNEST_STUDIO_WEB_LIMIT_READY rate=10r/s burst=599 backend=600/min',flush=True)
    print('General API budget, WAF and Studio admin authorization preserved.',flush=True)
    print('Previous private Nginx configuration: '+str(backup),flush=True)


def collector_patch(original):
    before = 'keynest_api|keynest_webhooks)'
    after = 'keynest_api|keynest_webhooks|keynest_studio_check)'
    before_route = "'/nginx/webhooks' if match['request_zone'] == 'keynest_webhooks' else '/nginx/api')"
    after_route = "'/nginx/webhooks' if match['request_zone'] == 'keynest_webhooks' else\n        '/nginx/studio-check' if match['request_zone'] == 'keynest_studio_check' else '/nginx/api')"
    if after in original and after_route in original:
        return original
    if original.count(before) != 1 or original.count(before_route) != 1:
        raise ValueError('IDS_COLLECTOR_VERSION_REQUIRES_REVIEW')
    return original.replace(before,after).replace(before_route,after_route)


if __name__ == '__main__':
    try:
        install()
    except Exception as error:
        label = str(error) if isinstance(error,ValueError) else 'INSTALLATION_NOT_CONFIRMED'
        if not re.fullmatch(r'[A-Z_]{1,64}',label):
            label = 'INSTALLATION_NOT_CONFIRMED'
        print('STUDIO_WEB_LIMIT_STOPPED: '+label,file=sys.stderr)
        sys.exit(1)
