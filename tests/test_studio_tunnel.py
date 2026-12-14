import base64
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest

ROOT=Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location('studio_tunnel',ROOT/'deploy/studio/connect-tunnel.py')
tunnel=importlib.util.module_from_spec(spec);spec.loader.exec_module(tunnel)


class TunnelSetupTests(unittest.TestCase):
    def test_token_is_validated_in_memory_and_service_uses_a_private_credential_file(self):
        identity='11111111-1111-4111-8111-111111111111'
        value=base64.b64encode(json.dumps({'a':'a'*32,'t':identity,'s':'PRIVATE-FIXTURE-SECRET'*3}).encode()).decode()
        self.assertEqual(tunnel.token_identity(value),identity)
        for invalid in [value+'\n','not-a-token',value[:90],base64.b64encode(json.dumps({'a':'a'*32,'t':'not-a-uuid','s':'PRIVATE'*6}).encode()).decode()]:
            with self.assertRaisesRegex(ValueError,'INVALID_TUNNEL_TOKEN'):tunnel.token_identity(invalid)
        self.assertIn('LoadCredential=tunnel-token:',tunnel.UNIT_TEXT)
        self.assertIn('--token-file ${CREDENTIALS_DIRECTORY}/tunnel-token',tunnel.UNIT_TEXT)
        self.assertNotIn(' --token ',tunnel.UNIT_TEXT)
        self.assertIn('DynamicUser=yes',tunnel.UNIT_TEXT)
        self.assertNotIn(value,tunnel.UNIT_TEXT)
        self.assertIn('--metrics 127.0.0.1:',tunnel.UNIT_TEXT)
        self.assertIn('run --protocol http2 --token-file',tunnel.UNIT_TEXT)

    def test_only_expected_official_release_and_exact_digest_are_accepted(self):
        asset={'name':'cloudflared-linux-amd64','browser_download_url':'https://github.com/cloudflare/cloudflared/releases/download/2026.12.0/cloudflared-linux-amd64',
               'digest':'sha256:'+'a'*64,'size':40000000}
        release={'tag_name':'2026.12.0','draft':False,'prerelease':False,'assets':[asset]}
        self.assertEqual(tunnel.release_asset(release,'x86_64')[1],'a'*64)
        for patch in [{'digest':None},{'digest':'sha256:incorrect'},{'browser_download_url':'https://example.invalid/cloudflared-linux-amd64'},{'size':10}]:
            with self.assertRaises(ValueError):tunnel.release_asset({**release,'assets':[{**asset,**patch}]},'x86_64')
        for patch in [{'draft':True},{'prerelease':True},{'tag_name':'../unexpected'},{'assets':[asset,asset]}]:
            with self.assertRaises(ValueError):tunnel.release_asset({**release,**patch},'x86_64')
        with self.assertRaises(ValueError):tunnel.release_asset(release,'unsupported')

    def test_atomic_credentials_are_private_and_replace_without_temporary_residue(self):
        with tempfile.TemporaryDirectory() as folder:
            path=Path(folder)/'token'
            tunnel.atomic(path,b'first',0o600)
            tunnel.atomic(path,b'second',0o600)
            self.assertEqual(path.read_bytes(),b'second')
            self.assertEqual(list(Path(folder).iterdir()),[path])
            if os.name=='posix':self.assertEqual(path.stat().st_mode&0o777,0o600)


if __name__=='__main__':unittest.main()
