import importlib.util
import json
from pathlib import Path
import unittest

ROOT=Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location('tunnel_diagnostic',ROOT/'scripts/check-studio-tunnel.py')
diagnostic=importlib.util.module_from_spec(spec);spec.loader.exec_module(diagnostic)


class TunnelDiagnosticTests(unittest.TestCase):
    def test_diagnostic_never_emits_journal_values_or_credentials(self):
        report=diagnostic.summarize(['PRIVATE_TOKEN=eyJPRIVATE',
            'Failed at step CREDENTIALS spawning /PRIVATE/path: Permission denied',
            'Failed to dial a quic connection: timeout: PRIVATE_IP',
            'Provided Tunnel token is not valid. PRIVATE_TOKEN'])
        self.assertEqual(report['categories']['credential_setup'],1)
        self.assertEqual(report['categories']['permission_denied'],1)
        self.assertEqual(report['categories']['transport_timeout'],1)
        self.assertEqual(report['categories']['quic_failure'],1)
        self.assertEqual(report['categories']['token_rejected'],1)
        self.assertEqual(report['latest_matching_categories'],['token_rejected'])
        self.assertNotIn('PRIVATE',json.dumps(report))


if __name__=='__main__':unittest.main()
