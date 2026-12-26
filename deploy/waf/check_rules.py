#!/usr/bin/env python3
"""Exercise the actual Nginx ModSecurity connector on loopback, never production."""
import contextlib
import http.client
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
import re
import socket
import subprocess
import tempfile
import threading
import time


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
def isolated(rules, modules, base=None):
    with tempfile.TemporaryDirectory(prefix='keynest-waf-test-') as directory:
        work = Path(directory)
        root = work / 'modsecurity.conf'
        root.write_text((f'Include "{base}"\n' if base else '')
                        + 'SecRuleEngine On\nSecRequestBodyAccess On\nSecResponseBodyAccess Off\n'
                        + ('' if base else 'SecRequestBodyLimit 9437184\nSecRequestBodyNoFilesLimit 9437184\n')
                        + f'SecAuditEngine Off\nInclude "{rules}"\n')
        backend = ThreadingHTTPServer(('127.0.0.1', 0), Backend)
        backend.daemon_threads = True
        thread = threading.Thread(target=backend.serve_forever, daemon=True)
        thread.start()
        port = free_port()
        config = work / 'nginx.conf'
        config.write_text(''.join(f'load_module "{module}";\n' for module in modules)
                          + f'pid "{work / "nginx.pid"}";\nerror_log "{work / "error.log"}";\n'
                          + f'events {{ worker_connections 64; }}\nhttp {{ access_log off; client_body_temp_path "{work / "body"}"; '
                          + f'server {{ listen 127.0.0.1:{port}; client_max_body_size 9m; '
                          + f'modsecurity on; modsecurity_rules_file "{root}"; '
                          + f'location / {{ proxy_pass http://127.0.0.1:{backend.server_port}; }} }} }}\n')
        command = ['nginx', '-p', str(work) + '/', '-c', str(config)]
        check = subprocess.run(command + ['-t'], capture_output=True, timeout=30)
        if check.returncode:
            # This candidate contains only synthetic fixtures and our own
            # rules when base is absent. Production failures stay private.
            if base is None:
                raise ValueError('ISOLATED_NGINX_CONFIG_FAILED: ' + check.stderr.decode(errors='replace'))
            raise ValueError('ISOLATED_NGINX_CONFIG_FAILED')
        process = subprocess.Popen(command + ['-g', 'daemon off; master_process off;'],
                                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            for _ in range(100):
                try:
                    if request(port, '/api/health')[0] == 200:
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
            backend.shutdown()
            backend.server_close()
            thread.join(timeout=2)


def verify(rules, modules, base=None):
    """All samples are synthetic. base is the existing local WAF root, if any."""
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
    with isolated(rules, modules, base) as (port, log):
        for method, path, body, headers in valid:
            if request(port, path, method, body, headers)[0] != 200:
                raise ValueError('VALID_WAF_FIXTURE_REJECTED')
        for rule, method, path, body, headers in invalid:
            if request(port, path, method, body, headers)[0] != 403:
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
    return {'valid': len(valid), 'rejected': len(invalid), 'rate_and_conflict_preserved': True}
