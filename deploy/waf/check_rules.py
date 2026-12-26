#!/usr/bin/env python3
"""Exercise the actual Nginx ModSecurity connector on loopback, never production."""
import contextlib
import http.client
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import re
import socket
import subprocess
import tempfile
import threading
import time
from nginx_policy import UPLOAD_BYTES, upload_location


def modules_from_dump(dump, prefix=Path('/usr/share/nginx')):
    result = []
    for value in re.findall(r'^\s*load_module\s+["\']?([^;"\'\s]+)["\']?\s*;', dump, re.M):
        path = Path(value)
        path = path if path.is_absolute() else prefix / path
        if not path.is_file():
            raise ValueError('NGINX_MODULE_NOT_FOUND')
        result.append(path.resolve())
    return list(dict.fromkeys(result))


def request(port, path, method='GET', body=None, headers=None):
    with contextlib.closing(http.client.HTTPConnection('127.0.0.1', port, timeout=10)) as connection:
        connection.request(method, path, body=body, headers={'Host': 'keynest.store',
                           'User-Agent': 'Mozilla/5.0 KEYNEST-Local-WAF-Check', 'Accept': 'application/json', **(headers or {})})
        response = connection.getresponse()
        return response.status, dict(response.getheaders()), response.read()


def free_port():
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        return probe.getsockname()[1]


class Backend(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def respond(self):
        length = int(self.headers.get('Content-Length', 0))
        if length:
            self.rfile.read(length)
        status = 429 if self.path == '/api/test-rate' else 409 if self.path == '/api/test-conflict' else 200
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', '2')
        if status == 429:
            self.send_header('Retry-After', '3')
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(b'{}')

    do_GET = do_HEAD = do_OPTIONS = do_POST = do_PUT = do_PATCH = do_DELETE = do_PROPFIND = respond


@contextlib.contextmanager
def isolated(rules, modules, base=None, before=None, upload_limits=False):
    with tempfile.TemporaryDirectory(prefix='keynest-waf-test-') as directory, contextlib.ExitStack() as cleanup:
        work = Path(directory)
        for name in ('state', 'uploads'):
            (work / name).mkdir(mode=0o700)
        root = work / 'modsecurity.conf'
        root.write_text((f'Include "{before}"\n' if before else '') + (f'Include "{base}"\n' if base else '')
                        + 'SecRuleEngine On\nSecRequestBodyAccess On\nSecResponseBodyAccess Off\n'
                        + ('' if base else 'SecRequestBodyLimit 9437184\nSecRequestBodyNoFilesLimit 9437184\n')
                        + f'SecDataDir "{work / "state"}"\nSecUploadDir "{work / "uploads"}"\n'
                        + f'SecDebugLog "{work / "debug.log"}"\nSecDebugLogLevel 0\n'
                        + f'SecAuditEngine Off\nSecAuditLog "{work / "audit.log"}"\n'
                        + (f'Include "{rules}"\n' if rules else ''))
        backend = ThreadingHTTPServer(('127.0.0.1', 0), Backend)
        cleanup.callback(backend.server_close)
        backend.daemon_threads = True
        thread = threading.Thread(target=backend.serve_forever, daemon=True)
        thread.start()
        cleanup.callback(thread.join, timeout=2)
        cleanup.callback(backend.shutdown)
        port = free_port()
        config = work / 'nginx.conf'
        config.write_text(''.join(f'load_module "{module}";\n' for module in modules)
                          + f'pid "{work / "nginx.pid"}";\nerror_log "{work / "error.log"}";\n'
                          + f'events {{ worker_connections 64; }}\nhttp {{ access_log off; client_body_temp_path "{work / "body"}"; '
                          + f'server {{ listen 127.0.0.1:{port}; client_max_body_size 9m; client_body_buffer_size 9m; '
                          + f'modsecurity on; modsecurity_rules_file "{root}"; '
                          + f'location / {{ proxy_pass http://127.0.0.1:{backend.server_port}; '
                          + (upload_location(f'proxy_pass http://127.0.0.1:{backend.server_port};') if upload_limits else '')
                          + '} } }\n')
        command = ['nginx', '-p', str(work) + '/', '-c', str(config)]
        check = subprocess.run(command + ['-t'], capture_output=True, timeout=30, cwd=work)
        if check.returncode:
            # This candidate contains only synthetic fixtures and our own
            # rules when base is absent. Production failures stay private.
            if base is None:
                raise ValueError('ISOLATED_NGINX_CONFIG_FAILED: ' + check.stderr.decode(errors='replace'))
            raise ValueError('ISOLATED_NGINX_CONFIG_FAILED')
        process = subprocess.Popen(command + ['-g', 'daemon off; master_process off;'],
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, cwd=work)
        try:
            for _ in range(100):
                try:
                    with socket.create_connection(('127.0.0.1', port), timeout=.1):
                        break
                except OSError:
                    pass
                if process.poll() is not None:
                    raise ValueError('ISOLATED_NGINX_START_FAILED')
                time.sleep(.05)
            else:
                raise ValueError('ISOLATED_NGINX_NOT_READY')
            yield port, work / 'error.log'
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=5)


def fixtures():
    """Synthetic request contracts; no session, real keys or application rows."""
    upload = '/api/thread-chat/11111111-1111-4111-8111-111111111111/attachments/22222222-2222-4222-8222-222222222222'
    valid = [
        ('GET', '/', None, {}), ('GET', '/messages', None, {}),
        ('GET', '/assets/test.js', None, {}), ('GET', '/api/health', None, {}),
        ('GET', '/api/orders', None, {}), ('HEAD', '/api/health', None, {}),
        ('OPTIONS', '/api/orders', None, {}),
        ('POST', '/api/orders', b'{"items":[]}', {'Content-Type': 'application/json'}),
        ('PUT', '/api/cart', b'{"items":[]}', {'Content-Type': 'application/json; charset=utf-8'}),
        ('POST', '/api/auth/refresh', b'', {}),
        ('POST', '/api/studio-gate/exchange', b'{}', {'Content-Type': 'application/json'}),
        ('POST', '/api/webhooks/pay2s', b'{}', {'Content-Type': 'application/json'}),
        ('POST', '/api/webhooks/sepay', b'{}', {'Content-Type': 'application/json'}),
        ('POST', '/api/seller/inventory/test', b'{"entries":["synthetic-key-only"]}', {'Content-Type': 'application/json'}),
        ('POST', upload, b'synthetic-file', {'Content-Type': 'application/octet-stream'}),
        ('POST', upload, b'--kn-test\r\nContent-Disposition: form-data; name="file"; filename="test.txt"\r\nContent-Type: text/plain\r\n\r\nsynthetic\r\n--kn-test--\r\n',
         {'Content-Type': 'multipart/form-data; boundary=kn-test'}),
        ('POST', upload, b'--kn-test\r\nContent-Disposition: form-data; name="file"; filename="large.txt"\r\nContent-Type: text/plain\r\n\r\n'
         + b'a' * 8388608 + b'\r\n--kn-test--\r\n', {'Content-Type': 'multipart/form-data; boundary=kn-test'}),
        ('GET', upload, None, {}),
    ]
    invalid = [
        (41010, 'GET', '/server/config.js', None, {}),
        (41010, 'GET', '/%2eenv', None, {}),
        (41010, 'GET', '/.git/config', None, {}),
        (41020, 'PROPFIND', '/api/orders', None, {}),
        (41030, 'POST', '/api/orders', b'{}', {'Content-Type': 'application/json', 'Content-Encoding': 'gzip'}),
        (41041, 'POST', '/api/orders', b'{}', {}),
        (41042, 'POST', '/API/ORDERS/', b'{}', {'Content-Type': 'text/plain'}),
        (41044, 'POST', '/api/orders', b'{"data":"' + b'a' * 103000 + b'"}', {'Content-Type': 'application/json'}),
        (41045, 'POST', '/api/orders', b'{invalid', {'Content-Type': 'application/json'}),
        (41051, 'POST', upload, b'file', {}),
        (41052, 'POST', upload, b'{}', {'Content-Type': 'text/plain'}),
    ]
    if len(valid) != len(CASE_NAMES):
        raise ValueError('FIXTURE_MATRIX_MISMATCH')
    return valid, invalid


CASE_NAMES = ('HOME', 'MESSAGES', 'ASSET', 'HEALTH', 'ORDER_LIST', 'HEALTH_HEAD', 'ORDER_OPTIONS',
              'CHECKOUT_JSON', 'CART_JSON', 'SESSION_REFRESH', 'STUDIO_EXCHANGE', 'PAY2S_WEBHOOK',
              'SEPAY_WEBHOOK', 'INVENTORY_JSON', 'CHAT_RAW_UPLOAD', 'CHAT_MULTIPART_UPLOAD',
              'CHAT_MULTIPART_8MB', 'CHAT_FILE_READ')


def safe_observation(case, status, chunk, transport_error=False):
    """Only fixed fixture names, HTTP statuses, numeric IDs and fixed flags leave the host."""
    if case not in CASE_NAMES:
        raise ValueError('UNKNOWN_FIXTURE_NAME')
    text = chunk.decode(errors='replace')
    return {'case': case, 'status': status,
            'rule_ids': sorted(set(int(value) for value in re.findall(r'\[id "([0-9]{1,9})"\]', text)))[:40],
            'body_limit': bool(re.search(r'(?:too large body|body.{0,40}(?:larger than|exceeds).{0,40}limit)', text, re.I)),
            'upstream_error': bool(re.search(r'(?:upstream prematurely closed|connect\(\) failed)', text, re.I)),
            'transport_error': transport_error}


def observe(port, log, case, method, path, body, headers):
    offset = log.stat().st_size if log.exists() else 0
    transport_error = False
    try:
        status = request(port, path, method, body, headers)[0]
    except (OSError, http.client.HTTPException):
        status, transport_error = 0, True
    # All traffic here is sequential and synthetic. Only read this request's
    # bounded error segment, never production audit/error logs.
    chunk = b''
    if log.exists():
        with log.open('rb') as stream:
            stream.seek(offset)
            chunk = stream.read(262144)
    return safe_observation(case, status, chunk, transport_error)


def diagnose(rules, modules, base, before=None, upload_limits=False):
    valid, _ = fixtures()
    suites = []
    deadline = time.monotonic() + 150
    for name, active_rules, active_base in [('CUSTOM_ONLY', rules, None),
                                            ('EXISTING_CRS', None, base),
                                            ('COMBINED', rules, base)]:
        if time.monotonic() >= deadline:
            raise ValueError('DIAGNOSTIC_TIME_LIMIT')
        failures = []
        with isolated(active_rules, modules, active_base,
                      before=before if active_rules else None, upload_limits=upload_limits if active_rules else False) as (port, log):
            for case, (method, path, body, headers) in zip(CASE_NAMES, valid):
                if time.monotonic() >= deadline:
                    raise ValueError('DIAGNOSTIC_TIME_LIMIT')
                result = observe(port, log, case, method, path, body, headers)
                if result['status'] != 200:
                    failures.append(result)
        suites.append({'suite': name, 'passed': len(valid) - len(failures), 'failed': failures})
    return {'format': 1, 'read_only': True, 'credentials_included': False,
            'production_config_changed': False, 'isolated_loopback_only': True, 'suites': suites}


def verify(rules, modules, base=None, before=None, upload_limits=False):
    """All samples are synthetic. base is the existing local WAF root, if any."""
    valid, invalid = fixtures()
    with isolated(rules, modules, base, before=before, upload_limits=upload_limits) as (port, log):
        for case, (method, path, body, headers) in zip(CASE_NAMES, valid):
            result = observe(port, log, case, method, path, body, headers)
            if result['status'] != 200:
                print('KEYNEST_WAF_FIXTURE_REJECTED=' + json.dumps({
                    'suite': 'COMBINED' if base else 'CUSTOM_ONLY', **result}), flush=True)
                raise ValueError('VALID_WAF_FIXTURE_REJECTED')
        for rule, method, path, body, headers in invalid:
            denied = request(port, path, method, body, headers)[0]
            if denied not in ({400, 403, 405, 413, 415} if base else {403}):
                raise ValueError('INVALID_WAF_FIXTURE_ACCEPTED')
            if base is None and f'[id "{rule}"]' not in log.read_text(errors='replace'):
                raise ValueError('EXPECTED_CUSTOM_RULE_NOT_TRIGGERED')
        # Reverse proxy preserves upstream semantics: no rate-limit/conflict
        # gets reclassified as a ModSecurity rejection.
        status, headers, _ = request(port, '/api/test-rate')
        if status != 429 or headers.get('Retry-After') != '3':
            raise ValueError('RATE_LIMIT_RESPONSE_CHANGED')
        if request(port, '/api/test-conflict')[0] != 409:
            raise ValueError('CONFLICT_RESPONSE_CHANGED')
        if upload_limits:
            upload = '/api/thread-chat/11111111-1111-4111-8111-111111111111/attachments/22222222-2222-4222-8222-222222222222'
            for kind in ('order', 'product', 'thread'):
                if request(port, upload.replace('thread-chat', kind+'-chat'), 'POST', b'file', {'Content-Type': 'application/octet-stream'})[0] != 200:
                    raise ValueError('CHAT_UPLOAD_KIND_REJECTED')
            # Wire envelope is bounded even though each stored file has its own
            # stricter backend limit. Other APIs retain their existing limits.
            if request(port, upload, 'POST', b'a' * (UPLOAD_BYTES + 1), {'Content-Type': 'application/octet-stream'})[0] not in (403, 413):
                raise ValueError('CHAT_WIRE_LIMIT_NOT_ENFORCED')
    return {'valid': len(valid), 'rejected': len(invalid), 'rate_and_conflict_preserved': True}
