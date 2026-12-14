import http.client
import importlib.util
from pathlib import Path
import shutil
import socket
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch,MagicMock

ROOT=Path(__file__).resolve().parents[1]
spec=importlib.util.spec_from_file_location('studio_origin_seal',ROOT/'deploy/studio/seal-origin.py')
seal=importlib.util.module_from_spec(spec);spec.loader.exec_module(seal)


class StudioOriginTests(unittest.TestCase):
    def test_both_address_families_close_and_gate_api_and_tunnel_config_stay_intact(self):
        config='''server {listen 80;listen [::]:80;server_name db.keynest.store;return 301 https://$host$request_uri;}
server {listen 443 ssl;listen [::]:443 ssl ipv6only=on;listen 127.0.0.1:9080;
server_name db.keynest.store;auth_request /_keynest/check;
include /etc/nginx/snippets/keynest-studio-gate-locations.conf;
location / {proxy_pass http://127.0.0.1:8000;}}
'''
        candidate=seal.loopback_listeners(config)
        self.assertEqual(candidate.count('listen 127.0.0.1:80;'),1)
        self.assertEqual(candidate.count('listen 127.0.0.1:443 ssl;'),1)
        self.assertIn('listen 127.0.0.1:9080;',candidate)
        self.assertIn('auth_request /_keynest/check;',candidate)
        self.assertIn('include /etc/nginx/snippets/keynest-studio-gate-locations.conf;',candidate)
        self.assertIn('proxy_pass http://127.0.0.1:8000;',candidate)
        self.assertEqual(seal.loopback_listeners(candidate),candidate)
        for invalid in ['server {server_name db.keynest.store;}',
            'server {listen 443 ssl;listen [::]:443 ssl default_server;}',
            'server {listen 8080;server_name db.keynest.store;}',
            'server {listen 443 ssl;server_name other.example;}',
            'server {listen private.example:443 ssl;server_name db.keynest.store;}']:
            with self.assertRaises(ValueError):seal.loopback_listeners(invalid)

    def test_listener_verification_detects_wildcards_and_ipv6_without_exposing_addresses(self):
        self.assertEqual(seal.public_web_listeners('''LISTEN 0 511 0.0.0.0:80 0.0.0.0:*
LISTEN 0 511 [::]:443 [::]:*
LISTEN 0 511 127.0.0.1:9080 0.0.0.0:*
LISTEN 0 511 [::1]:443 [::]:*
LISTEN 0 511 127.0.0.1:80 0.0.0.0:*
LISTEN 0 511 *:22 *:*
'''),[80,443])
        self.assertEqual(seal.public_container_web_ports([{'8000/tcp':[
            {'HostPort':'443','HostIp':'::'},{'HostPort':'80','HostIp':'0.0.0.0'},
            {'HostPort':'443','HostIp':'127.0.0.1'},{'HostPort':'80','HostIp':'::1'}]}]),[80,443])
        seal.require_nginx_web_port_owners('LISTEN 0 511 0.0.0.0:443 0.0.0.0:* users:(("nginx",pid=2,fd=8),("nginx",pid=1,fd=8))')
        for owner in ['caddy','docker-proxy','']:
            with self.assertRaisesRegex(ValueError,'PUBLIC_WEB_PORT_OWNERS_REQUIRE_REVIEW'):
                seal.require_nginx_web_port_owners('LISTEN 0 511 0.0.0.0:443 0.0.0.0:* '+('users:(("'+owner+'",pid=1,fd=8))' if owner else ''))

    def test_gate_still_working_is_insufficient_to_seal_without_main_hostname_tunnel_evidence(self):
        response=MagicMock();response.status=200
        connection=MagicMock();connection.getresponse.return_value=response
        ready=seal.harden.READY_BODY.encode()
        with patch.object(seal.http.client,'HTTPConnection',return_value=connection):
            for edge in [(404,{'CF-Ray':'fixture'},b''),(200,{},ready),(200,{'CF-Ray':'fixture'},b'WRONG')]:
                with patch.object(seal.gate,'http',side_effect=[(200,{},ready),edge]):
                    with self.assertRaisesRegex(ValueError,'MAIN_HOSTNAME_NOT_VERIFIED_THROUGH_TUNNEL'):seal.tunnel_ready()
            with patch.object(seal.gate,'http',side_effect=[(200,{},ready),(200,{'CF-Ray':'fixture'},ready),(200,{},b'{"ok":true}')]),patch.object(seal.harden,'verify_public') as verify:
                seal.tunnel_ready();verify.assert_called_once()

    @unittest.skipUnless(shutil.which('nginx'),'Nginx required for isolated listener closure check')
    def test_actual_nginx_rejects_new_interface_connections_while_loopback_keeps_serving(self):
        with socket.socket(socket.AF_INET,socket.SOCK_DGRAM) as route:
            try:route.connect(('192.0.2.1',9));interface=route.getsockname()[0]
            except OSError:self.skipTest('No interface route in isolated test environment')
        if interface.startswith('127.'):self.skipTest('No non-loopback interface')
        with socket.socket() as reserved:
            reserved.bind(('0.0.0.0',0));port=reserved.getsockname()[1]
        with tempfile.TemporaryDirectory(prefix='keynest-origin-listener-test.') as folder:
            root=Path(folder);config=root/'nginx.conf'
            source=f'''daemon off;master_process on;worker_processes 1;pid {root}/pid;error_log {root}/error.log;
events {{worker_connections 32;}}http {{access_log off;server {{listen 0.0.0.0:{port};server_name db.keynest.store;return 200 "FIXTURE";}}}}'''
            def get(address):
                connection=http.client.HTTPConnection(address,port,timeout=2)
                try:
                    connection.request('GET','/',headers={'Host':'db.keynest.store'})
                    response=connection.getresponse();return response.status,response.read()
                finally:connection.close()
            for candidate,sealed in [(source,False),(seal.loopback_listeners(source,ports=(port,)),True)]:
                config.write_text(candidate)
                process=subprocess.Popen(['nginx','-p',str(root)+'/', '-c',str(config)],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
                try:
                    for _ in range(50):
                        if process.poll() is not None:self.fail((root/'error.log').read_text())
                        try:
                            if get('127.0.0.1')==(200,b'FIXTURE'):break
                        except OSError:time.sleep(.1)
                    else:self.fail('Local fixture did not become ready')
                    if sealed:
                        with self.assertRaises(OSError):get(interface)
                    else:
                        self.assertEqual(get(interface),(200,b'FIXTURE'))
                        # Reproduce the real transition: syntax validation
                        # and a successful reload command do not replace a
                        # wildcard socket with a conflicting loopback bind.
                        config.write_text(seal.loopback_listeners(source,ports=(port,)))
                        for action in ['-t','-s']:
                            command=['nginx','-p',str(root)+'/', '-c',str(config),action]
                            if action=='-s':command.append('reload')
                            subprocess.run(command,check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
                        for _ in range(60):
                            if 'Address already in use' in (root/'error.log').read_text():break
                            time.sleep(.1)
                        else:self.fail('Fixture did not reproduce the reload socket conflict')
                        self.assertEqual(get(interface),(200,b'FIXTURE'))
                finally:
                    process.terminate()
                    try:process.wait(timeout=5)
                    except subprocess.TimeoutExpired:process.kill();process.wait()


if __name__=='__main__':unittest.main()
