import contextlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request

HERE = Path(__file__).resolve().parent
TOOLS = HERE if (HERE/'fix-web-limits.py').is_file() else HERE.parent/'deploy/studio'
spec = importlib.util.spec_from_file_location('studio_web_limits', TOOLS/'fix-web-limits.py')
fixer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixer)


class StudioWebLimitsTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name).resolve()
        self.main = self.root/'nginx.conf'
        self.site = self.root/'web.conf'
        self.main.write_text('http { limit_req_zone $binary_remote_addr zone=keynest_api:10m rate=1r/m; include "'+str(self.site).replace('\\','/')+'"; }',encoding='utf-8')
        self.site.write_text('''server {
 listen 443; server_name keynest.store;
 add_header X-Fixture-Security "preserved" always;
 location /api/ {
  limit_req zone=keynest_api burst=59 nodelay; limit_req_status 429;
  proxy_pass http://127.0.0.1:3001;
  proxy_set_header X-Verified-Fixture "preserved";
  proxy_set_header X-Forwarded-For $remote_addr;
  proxy_set_header Cookie $http_cookie;
 }
}''',encoding='utf-8')

    def files(self):
        return {path:path.read_text(encoding='utf-8') for path in (self.main,self.site)}

    def test_plan_changes_only_http_zone_and_exact_check_and_preserves_original_proxy(self):
        files = self.files()
        changed, candidate = fixer.plan(files,self.main,self.root)
        self.assertIn(fixer.ZONE_LINE,candidate)
        self.assertIn(files[self.site], changed[self.site].replace(fixer.location_patch(files[self.site]),''))
        self.assertIn('limit_req_zone $binary_remote_addr zone=keynest_api:10m rate=1r/m;',candidate)
        self.assertEqual(candidate.count('limit_req zone=keynest_api burst=59 nodelay;'),1)
        self.assertEqual(candidate.count('location = /api/studio-gate/check'),1)
        self.assertEqual(candidate.count('proxy_set_header X-Forwarded-For $remote_addr;'),2)
        self.assertEqual(candidate.count('proxy_set_header Cookie $http_cookie;'),2)
        self.assertNotIn('180.93.113.87',candidate)
        self.assertEqual(self.files(),files,'Planning wrote a production-like file')

    def test_inherited_other_limits_and_security_directives_are_preserved(self):
        files=self.files()
        files[self.site]=files[self.site].replace(' location /api/', ' limit_req zone=keynest_api burst=59 nodelay;\n limit_req zone=per_server burst=5;\n location /api/').replace('  limit_req zone=keynest_api burst=59 nodelay;','')
        addition=fixer.location_patch(files[self.site])
        self.assertIn('limit_req zone=per_server burst=5;',addition)
        self.assertNotIn('zone=keynest_api ',addition)
        self.assertIn('proxy_set_header X-Verified-Fixture "preserved";',addition)

    def test_unsupported_proxy_uri_regex_and_existing_exact_routes_stop(self):
        original=self.files()[self.site]
        for body in (
            original.replace(':3001;',':3001/;'),
            original.replace(' location /api/', ' location ~* studio-gate {deny all;} location /api/'),
            original.replace(' location /api/', ' location = /api/studio-gate/check {deny all;} location /api/'),
            original.replace('  proxy_pass', '  rewrite ^ /private last; proxy_pass'),
        ):
            with self.assertRaises(ValueError):
                fixer.location_patch(body)

    def test_nested_includes_expand_and_duplicate_install_is_stopped(self):
        header=self.root/'headers.conf'
        header.write_text('proxy_set_header X-Fixture "private; {quoted}"; # comment }\n',encoding='utf-8')
        files=self.files()
        files[self.site]=files[self.site].replace('  proxy_set_header Cookie', '  include "'+str(header).replace('\\','/')+'";\n  proxy_set_header Cookie')
        files[header]=header.read_text(encoding='utf-8')
        changed,candidate=fixer.plan(files,self.main,self.root)
        self.assertEqual(candidate.count('proxy_set_header X-Fixture "private; {quoted}";'),2)
        with self.assertRaisesRegex(ValueError,'ALREADY_CONFIGURED'):
            fixer.plan({**files,**changed},self.main,self.root)

    def test_collector_upgrade_keeps_genuine_studio_abuse_visible(self):
        source=(HERE.parent/'deploy/ids/collect_waf.py') if (HERE.parent/'deploy/ids/collect_waf.py').is_file() else HERE/'collector-fixture.py'
        current=source.read_text(encoding='utf-8')
        previous=current.replace('keynest_api|keynest_webhooks|keynest_studio_check)','keynest_api|keynest_webhooks)').replace("else\n        '/nginx/studio-check' if match['request_zone'] == 'keynest_studio_check' else '/nginx/api')", "else '/nginx/api')")
        self.assertEqual(fixer.collector_patch(previous),current)
        self.assertEqual(fixer.collector_patch(current),current)
        with self.assertRaises(ValueError):
            fixer.collector_patch('unrecognized version')

    @unittest.skipUnless(shutil.which('nginx'),'Real Nginx test runs on Linux/WEB before installation')
    def test_real_nginx_separates_studio_and_general_and_still_enforces_limits(self):
        class Backend(BaseHTTPRequestHandler):
            observed=[]
            def log_message(self,*args): pass
            def do_GET(self):
                self.observed.append(self.headers.get('X-Verified-Fixture'))
                self.send_response(403 if self.path==fixer.ROUTE else 200)
                self.send_header('X-Keynest-Studio-Gate','1')
                self.end_headers()
        backend=ThreadingHTTPServer(('127.0.0.1',0),Backend)
        threading.Thread(target=backend.serve_forever,daemon=True).start()
        self.addCleanup(backend.server_close)
        self.addCleanup(backend.shutdown)
        opener=urllib.request.build_opener(urllib.request.ProxyHandler({}))
        def request(port,path):
            req=urllib.request.Request(f'http://127.0.0.1:{port}'+path, headers={'X-Forwarded-For':'192.0.2.88','Cookie':'invalid-fixture'})
            try: response=opener.open(req,timeout=3)
            except urllib.error.HTTPError as response:
                with response: return response.code, response.headers
            with response: return response.status,response.headers
        _,candidate=fixer.plan(self.files(),self.main,self.root)
        @contextlib.contextmanager
        def start(config):
            with socket.socket() as sock:
                sock.bind(('127.0.0.1',0)); port=sock.getsockname()[1]
            config=config.replace('listen 443;',f'listen 127.0.0.1:{port};').replace('http://127.0.0.1:3001',f'http://127.0.0.1:{backend.server_port}')
            root=self.root.as_posix()
            path=self.root/'live.conf'
            path.write_text(f'''daemon off; pid {root}/nginx.pid; error_log {root}/error.log warn;
events {{worker_connections 128;}}
'''+config.replace('http {',f'''http {{ access_log off;
client_body_temp_path {root}/body; proxy_temp_path {root}/proxy;
fastcgi_temp_path {root}/fastcgi; uwsgi_temp_path {root}/uwsgi; scgi_temp_path {root}/scgi;
'''),encoding='utf-8')
            process=subprocess.Popen([shutil.which('nginx'),'-p',root+'/', '-c',str(path)],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
            try:
                for _ in range(100):
                    self.assertIsNone(process.poll(),'Isolated Nginx stopped')
                    try:
                        with socket.create_connection(('127.0.0.1',port),timeout=.1): break
                    except OSError: time.sleep(.02)
                yield port
            finally:
                process.terminate()
                try: process.wait(timeout=5)
                except subprocess.TimeoutExpired: process.kill();process.wait(timeout=5)
        with start(candidate) as port:
            for _ in range(80):
                code,headers=request(port,fixer.ROUTE)
                self.assertEqual(code,403,'Anonymous check was not passed to authorization')
                self.assertEqual(headers.get('X-Fixture-Security'),'preserved')
            for _ in range(60): self.assertEqual(request(port,'/api/products')[0],200)
            for _ in range(3): self.assertEqual(request(port,'/api/products')[0],429)
            self.assertEqual(request(port,fixer.ROUTE)[0],403,'General exhaustion blocked the Studio budget')
        self.assertEqual(set(Backend.observed),{'preserved'})
        # Exhaust the same generated policy at a small fixture-only capacity;
        # production constants 10r/s and 599 are asserted in the planning tests.
        small=candidate.replace('zone=keynest_studio_check:10m rate=10r/s','zone=keynest_studio_check:10m rate=1r/m').replace('zone=keynest_studio_check burst=599','zone=keynest_studio_check burst=2')
        with start(small) as port:
            self.assertEqual([request(port,fixer.ROUTE)[0] for _ in range(5)],[403,403,403,429,429])


if __name__=='__main__':
    unittest.main()
