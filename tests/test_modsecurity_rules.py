"""Tests policy planning locally; require the real connector in Linux CI."""
import importlib.util
import os
from pathlib import Path
import shutil
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
WAF = ROOT / 'deploy' / 'waf'
sys.path.insert(0, str(WAF))
from check_rules import verify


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
    def test_real_nginx_modsecurity_rules(self):
        module = Path('/usr/lib/nginx/modules/ngx_http_modsecurity_module.so')
        if not shutil.which('nginx') or not module.is_file():
            if os.environ.get('KEYNEST_WAF_REQUIRED') == '1':
                self.fail('Nginx ModSecurity connector is required in CI')
            self.skipTest('Nginx ModSecurity runs on Linux CI and the WEB installer')
        result = verify(WAF / 'keynest-rules.conf', [module])
        self.assertGreaterEqual(result['rejected'], 11)
        self.assertTrue(result['rate_and_conflict_preserved'])


if __name__ == '__main__':
    unittest.main()
