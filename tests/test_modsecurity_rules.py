"""Tests policy planning locally; require the real connector in Linux CI."""
import importlib.util
import os
from pathlib import Path
import shutil
import sys
import tempfile
import unittest
from unittest.mock import patch
from contextlib import contextmanager
import json

ROOT = Path(__file__).resolve().parents[1]
WAF = ROOT / 'deploy' / 'waf'
sys.path.insert(0, str(WAF))
from check_rules import CASE_NAMES, diagnose, isolated, observe, request, safe_observation, verify
from nginx_policy import UPLOAD_BYTES, UPLOAD_MARKER, UPLOAD_PATTERN, managed_inline, nodes, plan_uploads, replace_rules_root, upload_location


class DiagnosticReport(unittest.TestCase):
    def test_report_contains_only_allowlisted_fields_not_logs_or_secrets(self):
        chunk = b'client: 198.51.100.15 Authorization: Bearer DO_NOT_PRINT cookie=PRIVATE\n[id "920420"] [id "949110"] [id "920420"] Request body data length is larger than the configured limit'
        report = safe_observation('CHAT_RAW_UPLOAD', 403, chunk)
        self.assertEqual(report, {'case': 'CHAT_RAW_UPLOAD', 'status': 403, 'rule_ids': [920420, 949110],
                                  'body_limit': True, 'upstream_error': False, 'transport_error': False})
        output = json.dumps(report)
        for secret in ('198.51.100.15', 'Authorization', 'DO_NOT_PRINT', 'PRIVATE', 'Request body'):
            self.assertNotIn(secret, output)
        with self.assertRaises(ValueError):
            safe_observation('ARBITRARY LOG CONTENT', 403, chunk)

    def test_only_the_current_fixture_log_segment_is_reported(self):
        with tempfile.TemporaryDirectory() as directory:
            log = Path(directory) / 'errors'
            log.write_bytes(b'[id "99999"] unrelated previous request\n')
            def blocked(*_):
                with log.open('ab') as output:
                    output.write(b'[id "920420"] fixed synthetic failure\n')
                return 403, {}, b'PRIVATE RESPONSE'
            with patch('check_rules.request', side_effect=blocked):
                report = observe(1234, log, 'CHAT_RAW_UPLOAD', 'POST', '/synthetic', b'fixture', {})
            self.assertEqual(report['rule_ids'], [920420])

    def test_matrix_compares_the_same_fixtures_with_and_without_candidate(self):
        active = []
        @contextmanager
        def environment(rules, modules, base, **_):
            active.append((rules, modules, base))
            yield len(active), None
        def result(port, log, name, *_):
            return safe_observation(name, 403 if port > 1 and name == 'CART_JSON' else 200, b'[id "911100"]')
        with patch('check_rules.isolated', side_effect=environment), patch('check_rules.observe', side_effect=result):
            report = diagnose('candidate', ['module'], 'existing')
        self.assertEqual(active, [('candidate', ['module'], None), (None, ['module'], 'existing'),
                                  ('candidate', ['module'], 'existing')])
        self.assertFalse(report['production_config_changed'])
        self.assertEqual([s['suite'] for s in report['suites']], ['CUSTOM_ONLY', 'EXISTING_CRS', 'COMBINED'])
        self.assertEqual([s['passed'] for s in report['suites']], [len(CASE_NAMES), len(CASE_NAMES)-1, len(CASE_NAMES)-1])
        self.assertEqual(report['suites'][1]['failed'][0]['rule_ids'], [911100])


class UploadPlan(unittest.TestCase):
    def configuration(self, directory, prefix='', extra=''):
        main = Path(directory).resolve() / 'nginx.conf'
        site = Path(directory).resolve() / 'web.conf'
        main.write_text(f'events {{}} http {{ include "{site}"; }}')
        site.write_text('server { listen 443 ssl; server_name keynest.store; '
                        'limit_req zone=keynest_api burst=59 nodelay; '
                        'modsecurity on; modsecurity_rules_file /etc/nginx/modsec/main.conf; '
                        f'location {prefix}/ {{ proxy_pass http://127.0.0.1:3001; '
                        'proxy_set_header X-Forwarded-For $remote_addr; '
                        'proxy_set_header Host $host; }' + extra + '}')
        return main, site, {main: main.read_text(), site: site.read_text()}

    def test_nested_upload_context_preserves_proxy_headers_limits_and_other_routes(self):
        with tempfile.TemporaryDirectory() as directory:
            main, site, files = self.configuration(directory)
            changed, flat = plan_uploads(files, main)
            self.assertEqual(set(changed), {site})
            self.assertEqual(files[main], main.read_text())
            self.assertEqual(flat.count('limit_req zone=keynest_api burst=59 nodelay;'), 1)
            self.assertEqual(flat.count('proxy_set_header X-Forwarded-For $remote_addr;'), 1)
            self.assertEqual(flat.count(UPLOAD_MARKER), 1)
            self.assertIn(f'client_max_body_size {UPLOAD_BYTES};', flat)
            self.assertNotIn('modsecurity off', flat)
            managed_inline(flat)
            again, _ = plan_uploads({**files, **changed}, main)
            self.assertEqual(again, {})
            replaced = replace_rules_root(flat, '/etc/nginx/modsec/main.conf', '/temporary/policy')
            self.assertIn('modsecurity_rules_file "/temporary/policy";', replaced)
            self.assertIn('modsecurity_rules_file /etc/nginx/modsec/main.conf;', flat)

    def test_do_not_compete_with_existing_regex_or_split_proxies(self):
        for extra in ('location ~* "^/api/.*chat/" { proxy_pass http://127.0.0.1:3001; }',
                      'location /api/thread-chat/ { proxy_pass http://127.0.0.1:3001; }'):
            with tempfile.TemporaryDirectory() as directory:
                main, _, files = self.configuration(directory, extra=extra)
                with self.assertRaisesRegex(ValueError, 'REQUIRES_REVIEW'):
                    plan_uploads(files, main)

    def test_unmanaged_inline_rules_are_rejected(self):
        for text in ("modsecurity_rules 'SecRuleEngine Off';",
                     "location / { modsecurity_rules 'SecRequestBodyLimit 99999999'; }"):
            with self.assertRaises(ValueError):
                managed_inline(text)

    def test_only_upload_paths_match_the_context(self):
        import re
        path = '/api/thread-chat/11111111-1111-4111-8111-111111111111/attachments/22222222-2222-4222-8222-222222222222'
        for kind in ('order', 'product', 'thread'):
            self.assertIsNotNone(re.fullmatch(UPLOAD_PATTERN, path.replace('thread-chat', kind+'-chat')))
        for other in ('/api/orders', '/api/thread-chat', path+'/reveal', '/api/studio-gate/check'):
            self.assertIsNone(re.fullmatch(UPLOAD_PATTERN, other))


class InstallPlan(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        spec = importlib.util.spec_from_file_location('waf_install', WAF / 'install.py')
        cls.installer = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(cls.installer)

    def test_discover_loaded_root_and_refuse_ambiguous_or_inline_rules(self):
        with tempfile.TemporaryDirectory() as directory:
            # No need to create a file under /etc/nginx: outside roots must stop.
            root = Path(directory) / 'rules.conf'
            root.write_text('SecRuleEngine On\n')
            for dump in [f'modsecurity on;\nmodsecurity_rules_file "{root}";\nserver_name keynest.store;',
                         'modsecurity on;\nmodsecurity_rules_file /one;\nmodsecurity_rules_file /two;',
                         'modsecurity on;\nmodsecurity_rules "SecRuleEngine Off";']:
                with self.assertRaises(ValueError):
                    self.installer.discover(dump)

    def test_include_graph_preserves_order_and_detects_cycles(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory) / 'root.conf'
            child = Path(directory) / 'child.conf'
            root.write_text(f'SecRuleEngine DetectionOnly\nInclude "{child}"\nSecRuleEngine On\n')
            child.write_text('SecRuleEngine Off\n')
            files, engines = self.installer.rule_graph(root)
            self.assertEqual(len(files), 2)
            self.assertEqual(engines, ['detectiononly', 'off', 'on'])
            child.write_text(f'Include "{root}"\n')
            with self.assertRaisesRegex(ValueError, 'CYCLE'):
                self.installer.rule_graph(root)


class Connector(unittest.TestCase):
    def require_module(self):
        module = Path('/usr/lib/nginx/modules/ngx_http_modsecurity_module.so')
        if not shutil.which('nginx') or not module.is_file():
            if os.environ.get('KEYNEST_WAF_REQUIRED') == '1':
                self.fail('Nginx ModSecurity connector is required in CI')
            self.skipTest('Nginx ModSecurity runs on Linux CI and the WEB installer')
        return module

    def test_real_nginx_modsecurity_rules(self):
        module = self.require_module()
        result = verify(WAF / 'keynest-rules.conf', [module], before=WAF/'keynest-before.conf', upload_limits=True)
        self.assertGreaterEqual(result['rejected'], 11)
        self.assertTrue(result['rate_and_conflict_preserved'])

    def test_real_connector_identifies_an_existing_policy_rejection(self):
        module = self.require_module()
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory) / 'existing.conf'
            base.write_text('SecRequestBodyLimit 9437184\nSecRequestBodyNoFilesLimit 9437184\n'
                            'SecRule REQUEST_METHOD "@streq PUT" "id:88001,phase:1,t:none,deny,status:403,log,msg:\'synthetic existing policy\'"\n')
            report = diagnose(WAF / 'keynest-rules.conf', [module], base)
            self.assertEqual(report['suites'][0]['failed'], [])
            for suite in report['suites'][1:]:
                self.assertEqual(len(suite['failed']), 1)
                self.assertEqual(suite['failed'][0]['case'], 'CART_JSON')
                self.assertEqual(suite['failed'][0]['rule_ids'], [88001])
            self.assertFalse(report['production_config_changed'])

    def test_real_crs_and_custom_rules_both_enforce_with_scoped_upload_limits(self):
        module = self.require_module()
        setup = Path('/etc/modsecurity/crs/crs-setup.conf')
        rules = Path('/usr/share/modsecurity-crs/rules')
        if not setup.is_file() or not rules.is_dir():
            if os.environ.get('KEYNEST_WAF_REQUIRED') == '1':
                self.fail('The actual packaged OWASP CRS is required in CI')
            self.skipTest('OWASP CRS package is not installed')
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory) / 'crs.conf'
            base.write_text('SecRequestBodyLimit 1048576\nSecRequestBodyNoFilesLimit 131072\n'
                            'SecRequestBodyLimitAction Reject\n'
                            f'Include "{setup}"\n'
                            'SecAction "id:88000,phase:1,pass,nolog,setvar:\'tx.allowed_methods=GET HEAD POST PUT PATCH DELETE OPTIONS\'"\n'
                            f'Include "{rules}/*.conf"\n')
            # Existing CRS rejects these transports first; the candidate must
            # resolve them while still enforcing the real CRS and local policy.
            report = diagnose(WAF/'keynest-rules.conf', [module], base, WAF/'keynest-before.conf', True)
            self.assertEqual(report['suites'][0]['failed'], [])
            self.assertIn('CHAT_RAW_UPLOAD', [row['case'] for row in report['suites'][1]['failed']])
            self.assertIn('CHAT_MULTIPART_8MB', [row['case'] for row in report['suites'][1]['failed']])
            self.assertEqual(report['suites'][2]['failed'], [])
            verify(WAF/'keynest-rules.conf', [module], base, WAF/'keynest-before.conf', True)
            with isolated(WAF/'keynest-rules.conf', [module], base, WAF/'keynest-before.conf', True) as (port, _):
                upload = '/api/thread-chat/11111111-1111-4111-8111-111111111111/attachments/22222222-2222-4222-8222-222222222222'
                sql = upload + '?probe=1%27%20OR%20%271%27%3D%271'
                self.assertEqual(request(port, sql)[0], 403, 'CRS SQL injection inspection must remain active in the child context')
                self.assertEqual(request(port, upload, 'POST', b'bad', {'Content-Type': 'text/plain'})[0], 403, 'KEYNEST MIME guard must remain active')
                self.assertEqual(request(port, '/api/other', 'POST', b'file', {'Content-Type': 'application/octet-stream'})[0], 403)
                large = b'--kn-test\r\nContent-Disposition: form-data; name="file"; filename="test.txt"\r\n\r\n' + b'a'*2097152 + b'\r\n--kn-test--\r\n'
                self.assertIn(request(port, '/api/other', 'POST', large, {'Content-Type': 'multipart/form-data; boundary=kn-test'})[0], (403, 413), 'Other APIs must retain their body limit')


if __name__ == '__main__':
    unittest.main()
