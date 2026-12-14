import http.client
from http.server import ThreadingHTTPServer
import importlib.util
from pathlib import Path
import shutil
import socket
import ssl
import subprocess
import tempfile
from threading import Thread
import time
import unittest
import warnings

ROOT=Path(__file__).resolve().parents[1]


def module(name,path):
    spec=importlib.util.spec_from_file_location(name,path)
    result=importlib.util.module_from_spec(spec);spec.loader.exec_module(result);return result


harden=module('studio_harden',ROOT/'deploy/studio/harden-nginx.py')
fixture=module('studio_fixture',ROOT/'tests/test_studio_nginx.py')
BASE='''server {listen 443 ssl;server_name db.keynest.store;
auth_request /_keynest/check;error_page 403 =403 /_keynest/access;
include /etc/nginx/snippets/keynest-studio-gate-locations.conf;
location / {proxy_pass http://127.0.0.1:8000;proxy_set_header X-Forwarded-Proto $scheme;}}
'''


class HardeningTests(unittest.TestCase):
    def test_headers_cover_scopes_with_existing_add_header_and_keep_api_rules(self):
        patched=harden.harden_site(BASE)
        self.assertEqual(harden.harden_site(patched),patched)
        self.assertIn('listen 127.0.0.1:9080;',patched)
        self.assertIn('proxy_set_header X-Forwarded-Proto https;',patched)
        self.assertIn('proxy_hide_header Cache-Control;',patched)
        self.assertIn('add_header Cache-Control "private, no-store" always;',patched)
        locations=harden.harden_locations(harden.gate.snippet())
        self.assertEqual(harden.harden_locations(locations),locations)
        self.assertEqual(locations.count('auth_request off;'),17)
        for scope in harden.gate.walk(harden.gate.nodes(patched+locations)):
            headers=[c['args'][1] for c in scope['children'] if c['args'][0]=='add_header']
            if headers: self.assertIn('Strict-Transport-Security',headers)
        for prefix in ['auth','rest','storage','realtime','functions','graphql']:
            self.assertIn('location ^~ /'+prefix+'/v1/',locations)
        self.assertIn('proxy_ssl_verify on;',locations)

    def test_discovery_updates_default_tls_without_guessing_or_touching_another_tls_site(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder).resolve();(root/'snippets').mkdir()
            main=root/'nginx.conf';main.write_text('http {ssl_protocols TLSv1 TLSv1.1 TLSv1.2;include site.conf;}')
            site=root/'site.conf';site.write_text(BASE)
            snippet=root/'snippets/keynest-studio-gate-locations.conf';snippet.write_text(harden.gate.snippet())
            dump=''.join('# configuration file '+str(p)+':\n'+p.read_text()+'\n' for p in [main,site,snippet])
            original,changes=harden.discover(dump,root)
            self.assertIn(b'ssl_protocols TLSv1.2 TLSv1.3;',changes[main])
            self.assertIn(b'127.0.0.1:9080',changes[site])
            self.assertEqual(main.read_bytes(),original[main])
            site.write_text(BASE+'server {listen 443 ssl;server_name unrelated.example;}')
            with self.assertRaisesRegex(ValueError,'OTHER_TLS_SITE'): harden.discover(dump,root)

    def test_unreviewed_policies_and_missing_gate_fail_closed(self):
        for text in [BASE.replace('auth_request /_keynest/check;',''),BASE.replace('location / {','return 301 https://example.invalid;location / {'),
                     BASE.replace('location / {','location / {proxy_cache existing;'),BASE.replace('listen 443 ssl;','listen 443 ssl;listen 127.0.0.1:9080;')]:
            with self.assertRaises(ValueError): harden.harden_site(text)

    def test_loaded_external_modules_are_read_only_and_only_known_certbot_tls_include_can_change(self):
        with tempfile.TemporaryDirectory() as folder:
            parent=Path(folder).resolve();root=parent/'nginx';(root/'snippets').mkdir(parents=True)
            site=root/'site.conf';site.write_text(BASE)
            snippet=root/'snippets/keynest-studio-gate-locations.conf';snippet.write_text(harden.gate.snippet())
            external=parent/'module.conf';external.write_text('load_module /usr/lib/nginx/modules/fixture.so;')
            certbot=parent/'options-ssl-nginx.conf';certbot.write_text('ssl_protocols TLSv1 TLSv1.1 TLSv1.2;')
            dump=''.join('# configuration file '+str(p)+':\n' for p in [site,snippet,external,certbot])
            before,changes=harden.discover(dump,root,certbot)
            self.assertNotIn(external,changes)
            self.assertEqual(changes[certbot],b'ssl_protocols TLSv1.2 TLSv1.3;')
            self.assertEqual(external.read_bytes(),before[external])
            external.write_text('ssl_protocols TLSv1;')
            with self.assertRaisesRegex(ValueError,'EXTERNAL_TLS_INCLUDE_REQUIRES_REVIEW'):harden.discover(dump,root,certbot)

    @unittest.skipUnless(shutil.which('nginx') and shutil.which('openssl'),'Nginx/OpenSSL required for actual isolated transport checks')
    def test_real_nginx_preserves_both_gates_and_public_api_errors_with_private_cache_and_tls(self):
        class Gateway(fixture.Gateway):
            proto=None
            def do_GET(self):
                Gateway.proto=self.headers.get('X-Forwarded-Proto')
                super().do_GET()
            def end_headers(self):
                self.send_header('Cache-Control','public, max-age=86400')
                super().end_headers()
        gateway=ThreadingHTTPServer(('127.0.0.1',0),Gateway)
        gate=ThreadingHTTPServer(('127.0.0.1',0),fixture.Gate)
        for server in [gateway,gate]:Thread(target=server.serve_forever,daemon=True).start()
        try:
            with tempfile.TemporaryDirectory(prefix='keynest-hardening-test.') as folder:
                root=Path(folder);assets=root/'assets';assets.mkdir()
                for name in ['access.html','access.css','access.js']:shutil.copyfile(ROOT/'deploy/studio'/name,assets/name)
                reserved=[]
                for _ in range(2):
                    sock=socket.socket();sock.bind(('127.0.0.1',0));reserved.append(sock)
                public,local=[sock.getsockname()[1] for sock in reserved]
                for sock in reserved:sock.close()
                cert=root/'fixture.crt';key=root/'fixture.key'
                subprocess.run(['openssl','req','-x509','-newkey','rsa:2048','-nodes','-keyout',str(key),'-out',str(cert),'-days','1',
                    '-subj','/CN=db.keynest.store','-addext','subjectAltName=DNS:db.keynest.store'],check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
                site=harden.harden_site(BASE).replace('listen 443 ssl;',f'listen 127.0.0.1:{public} ssl;')
                site=site.replace('listen 127.0.0.1:9080;',f'listen 127.0.0.1:{local};').replace('$server_port != 9080',f'$server_port != {local}')
                site=site.replace('include /etc/nginx/snippets/keynest-studio-gate-locations.conf;',harden.harden_locations(harden.gate.snippet()))
                site=site.replace('http://127.0.0.1:8000',f'http://127.0.0.1:{gateway.server_port}').replace('https://keynest.store',f'http://127.0.0.1:{gate.server_port}')
                site=site.replace('/var/www/keynest-studio',str(assets))
                site=site.replace('server {',f'server {{ssl_certificate {cert};ssl_certificate_key {key};',1)
                config=root/'nginx.conf'
                config.write_text(f'user root;daemon off;master_process off;pid {root}/pid;error_log {root}/error.log;events {{worker_connections 64;}}\nhttp {{access_log off;client_body_temp_path {root}/body;ssl_protocols TLSv1.2 TLSv1.3;{site}}}')
                process=subprocess.Popen(['nginx','-p',str(root)+'/', '-c',str(config)],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
                try:
                    for _ in range(50):
                        if process.poll() is not None: self.fail((root/'error.log').read_text())
                        try:
                            with socket.create_connection(('127.0.0.1',local),timeout=.2):break
                        except OSError:time.sleep(.1)
                    else:self.fail('Isolated origin did not listen')
                    def get(path,headers=None,port=local):
                        connection=http.client.HTTPConnection('127.0.0.1',port,timeout=5)
                        connection.request('GET',path,headers={'Host':harden.DOMAIN,**(headers or {})})
                        response=connection.getresponse();result=response.status,response.getheaders(),response.read();connection.close();return result
                    for path in ['/','/project/default/sql','/api/platform/pg-meta/default/tables','/_next/static/fixture.js']:
                        code,headers,body=get(path,{'Authorization':'Basic VALID_FIXTURE'})
                        self.assertEqual(code,403);self.assertNotIn(b'PRIVATE_STUDIO',body)
                        self.assertIn('strict-transport-security',{name.lower() for name,_ in headers})
                    self.assertEqual(get('/',{'Cookie':'gate=valid'})[0],401)
                    for path in ['/','/_next/static/fixture.js']:
                        code,headers,body=get(path,{'Cookie':'gate=valid','Authorization':'Basic VALID_FIXTURE'})
                        self.assertEqual((code,body),(200,b'PRIVATE_STUDIO'))
                        self.assertEqual([value for name,value in headers if name.lower()=='cache-control'],['private, no-store'])
                        self.assertEqual(Gateway.proto,'https')
                    for prefix in ['auth','rest','storage','realtime','functions','graphql']:
                        code,headers,body=get('/'+prefix+'/v1/denied')
                        self.assertEqual((code,body),(403,b'ORIGINAL_API_DENIAL'))
                        self.assertIn('Strict-Transport-Security',dict(headers))
                    self.assertEqual(get(harden.READY_PATH)[2],harden.READY_BODY.encode())
                    context=ssl.create_default_context(cafile=str(cert))
                    with context.wrap_socket(socket.create_connection(('127.0.0.1',public)),server_hostname=harden.DOMAIN) as channel:
                        self.assertIn(channel.version(),['TLSv1.2','TLSv1.3'])
                        channel.sendall(('GET '+harden.READY_PATH+' HTTP/1.1\r\nHost: '+harden.DOMAIN+'\r\nConnection: close\r\n\r\n').encode())
                        self.assertIn(b'404',channel.recv(8192).split(b'\r\n')[0])
                    for version in [ssl.TLSVersion.TLSv1,ssl.TLSVersion.TLSv1_1]:
                        with warnings.catch_warnings():
                            warnings.simplefilter('ignore',DeprecationWarning)
                            legacy=ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT);legacy.check_hostname=False;legacy.verify_mode=ssl.CERT_NONE
                            legacy.minimum_version=legacy.maximum_version=version
                            legacy.set_ciphers('ALL:@SECLEVEL=0')
                        with self.assertRaises(ssl.SSLError):
                            with legacy.wrap_socket(socket.create_connection(('127.0.0.1',public)),server_hostname=harden.DOMAIN):pass
                finally:
                    process.terminate()
                    try:process.wait(timeout=5)
                    except subprocess.TimeoutExpired:process.kill();process.wait()
        finally:
            for server in [gateway,gate]:server.shutdown();server.server_close()


if __name__=='__main__':unittest.main()
