import importlib.util
import json
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location('evidence', Path(__file__).resolve().parents[1] / 'scripts/security-evidence.py')
evidence = importlib.util.module_from_spec(spec)
spec.loader.exec_module(evidence)


class SecurityEvidenceTests(unittest.TestCase):
    def test_nginx_reports_only_allowlisted_literals(self):
        report = evidence.nginx_evidence('''
        ssl_protocols TLSv1.2 TLSv1.3;
        modsecurity on;
        proxy_set_header Authorization "PRIVATE_TOKEN";
        proxy_pass http://127.0.0.1:3001;
        proxy_pass https://user:PRIVATE_PASSWORD@example.test;
        limit_req_zone $binary_remote_addr zone=general:10m rate=5r/s;
        limit_req_status 429;
        real_ip_header CF-Connecting-IP;
        auth_basic "PRIVATE_REALM";
        auth_request /PRIVATE_INTERNAL_LOCATION;
        ''')
        self.assertEqual(report['tls_protocols'], ['TLSv1.2', 'TLSv1.3'])
        self.assertEqual(report['loopback_proxy_ports'], [3001])
        self.assertEqual(report['rate_zones'], ['5r/s'])
        self.assertEqual(report['auth_request_count'], 1)
        self.assertNotIn('PRIVATE_', json.dumps(report))
        self.assertFalse(evidence.nginx_evidence(None)['inspected'])

    def test_docker_does_not_return_credentials_or_full_inspect(self):
        result = evidence.docker_evidence([{
            'Name': '/supabase-auth', 'Config': {'Env': [
                'GOTRUE_JWT_SECRET=PRIVATE_JWT', 'GOTRUE_SMTP_PASS=PRIVATE_SMTP',
                'GOTRUE_JWT_EXP=604800', 'SOME_SECRET=PRIVATE_OTHER']},
            'State': {'Running': True, 'Health': {'Status': 'healthy'}},
            'NetworkSettings': {'Ports': {'9999/tcp': [{'HostIp': '127.0.0.1', 'HostPort': '9999'}]}},
            'Mounts': [{'Source': 'PRIVATE_MOUNT'}],
        }])
        self.assertTrue(result[0]['auth']['smtp_password_present'])
        self.assertTrue(result[0]['published_ports'][0]['loopback'])
        self.assertNotIn('PRIVATE_', json.dumps(result))

    def test_listener_scope_includes_ipv6_and_public_db(self):
        rows = evidence.listeners('LISTEN 0 128 127.0.0.1:3001 0.0.0.0:*\n'
                                  'LISTEN 0 128 [::1]:5432 [::]:*\n'
                                  'LISTEN 0 128 0.0.0.0:5432 0.0.0.0:*\n')
        self.assertEqual([r['scope'] for r in rows], ['loopback', 'loopback', 'all_interfaces'])


if __name__ == '__main__':
    unittest.main()
