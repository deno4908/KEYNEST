"""Exercise the installed Nginx limiter and collect its actual rejection logs."""
import datetime as dt
import importlib.util
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import time
import unittest
import urllib.error
import urllib.request

spec = importlib.util.spec_from_file_location('ids_collector', Path(__file__).parents[1] / 'deploy/ids/collect_waf.py')
collector = importlib.util.module_from_spec(spec)
spec.loader.exec_module(collector)


@unittest.skipUnless(shutil.which('nginx'), 'Nginx is installed in CI for this integration test')
class LiveNginxTests(unittest.TestCase):
    def test_real_rejections_reach_twenty_without_copying_request_text(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            (root / 'html/api').mkdir(parents=True)
            (root / 'html/api/products').write_text('public fixture')
            with socket.socket() as sock:
                sock.bind(('127.0.0.1', 0))
                port = sock.getsockname()[1]
            log = root / 'nginx-error.log'
            config = root / 'nginx.conf'
            config.write_text(f'''daemon off;
pid {root}/nginx.pid;
error_log {log} warn;
events {{ worker_connections 64; }}
http {{
  access_log off;
  client_body_temp_path {root}/body;
  proxy_temp_path {root}/proxy;
  fastcgi_temp_path {root}/fastcgi;
  uwsgi_temp_path {root}/uwsgi;
  scgi_temp_path {root}/scgi;
  limit_req_zone $binary_remote_addr zone=keynest_api:1m rate=1r/m;
  server {{
    listen 127.0.0.1:{port};
    server_name keynest.store;
    root {root}/html;
    location /api/ {{
      limit_req zone=keynest_api burst=1 nodelay;
      limit_req_status 429;
      limit_req_log_level warn;
    }}
  }}
}}
''')
            process = subprocess.Popen([shutil.which('nginx'), '-p', str(root), '-c', str(config)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            try:
                for _ in range(100):
                    if process.poll() is not None:
                        self.fail('Nginx exited before the isolated test was ready')
                    try:
                        with socket.create_connection(('127.0.0.1', port), timeout=.1):
                            break
                    except OSError:
                        time.sleep(.02)
                codes = []
                opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
                for _ in range(22):
                    request = urllib.request.Request(f'http://127.0.0.1:{port}/api/products?token=do-not-copy',
                                                     headers={'Host': 'keynest.store', 'X-Forwarded-For': '192.0.2.88'})
                    try:
                        with opener.open(request, timeout=3) as response:
                            codes.append(response.status)
                    except urllib.error.HTTPError as error:
                        codes.append(error.code)
                        error.close()
                self.assertEqual(codes[:2], [200, 200])
                self.assertEqual(codes[2:], [429] * 20)
                events = []
                cursor = root / 'cursor.json'
                self.assertEqual(collector.collect_nginx(log, cursor, events.extend, dt.datetime.now(dt.timezone.utc)), 20)
                self.assertEqual(sum(event['count'] for event in events), 20)
                self.assertEqual({event['ip'] for event in events}, {'127.0.0.1'})
                self.assertEqual({event['source'] for event in events}, {'nginx'})
                self.assertEqual({event['kind'] for event in events}, {'rate_limit'})
                self.assertNotIn('do-not-copy', str(events))
                self.assertNotIn('192.0.2.88', str(events))
                self.assertEqual(collector.collect_nginx(log, cursor, events.extend), 0)
            finally:
                process.terminate()
                try:
                    process.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=5)


if __name__ == '__main__':
    unittest.main()
