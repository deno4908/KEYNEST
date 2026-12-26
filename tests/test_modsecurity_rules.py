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
from check_rules import CASE_NAMES, diagnose, observe, safe_observation, verify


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
        def environment(rules, modules, base):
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
        result = verify(WAF / 'keynest-rules.conf', [module])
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


if __name__ == '__main__':
    unittest.main()
