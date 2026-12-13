import importlib.util
from pathlib import Path
import unittest

SPEC=importlib.util.spec_from_file_location('ids_exemption_setup',Path(__file__).resolve().parents[1]/'deploy/ids/apply-exemption.py')
MODULE=importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class ExemptionEnvironmentTests(unittest.TestCase):
    def test_preserves_other_bytes_comments_and_credentials(self):
        original=b'# private\r\nSMTP_PASSWORD="fixture$value"\r\nIDS_EXEMPT_IPS="2001:0db8::1"\r\nOTHER=keep\r\n'
        changed,count=MODULE.rewrite_env(original,'::ffff:192.0.2.87')
        self.assertEqual(changed,b'# private\r\nSMTP_PASSWORD="fixture$value"\r\nIDS_EXEMPT_IPS=2001:db8::1,192.0.2.87\r\nOTHER=keep\r\n')
        self.assertEqual(count,2)
        self.assertEqual(MODULE.rewrite_env(changed,'192.0.2.87'),(changed,2))

    def test_new_setting_and_empty_file(self):
        self.assertEqual(MODULE.rewrite_env(b'OTHER=keep','192.0.2.87'),(b'OTHER=keep\nIDS_EXEMPT_IPS=192.0.2.87\n',1))
        self.assertEqual(MODULE.rewrite_env(b'','2001:db8::1'),(b'IDS_EXEMPT_IPS=2001:db8::1\n',1))

    def test_refuses_broad_masks_scopes_duplicate_and_invalid_definitions(self):
        for address in ['0.0.0.0/0','192.0.2.0/24','fe80::1%eth0','not-an-ip']:
            with self.assertRaises(ValueError): MODULE.rewrite_env(b'',address)
        for source in [b'IDS_EXEMPT_IPS=192.0.2.1\nIDS_EXEMPT_IPS=192.0.2.2\n',b'IDS_EXEMPT_IPS="missing-quote\n',b'IDS_EXEMPT_IPS=0.0.0.0/0\n']:
            with self.assertRaises(ValueError): MODULE.rewrite_env(source,'192.0.2.87')


if __name__=='__main__': unittest.main()
