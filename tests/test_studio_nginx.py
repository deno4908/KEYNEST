#!/usr/bin/env python3
"""Exercise the actual Nginx access rules with isolated local stub services."""
import http.client
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
import importlib.util
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
from threading import Thread
import time

candidate=Path(__file__).resolve().parent
ROOT=candidate if (candidate/'install-gate.py').is_file() else candidate.parent/'deploy/studio'
spec=importlib.util.spec_from_file_location('studio_installer',ROOT/'install-gate.py')
installer=importlib.util.module_from_spec(spec);spec.loader.exec_module(installer)


class Gateway(BaseHTTPRequestHandler):
 def log_message(self,*args):pass
 def do_GET(self):
  public=any(self.path.startswith('/'+p+'/v1') for p in ('auth','rest','storage','realtime','functions','graphql'))
  if not public and self.headers.get('Authorization')!='Basic VALID_FIXTURE':
   self.send_response(401);self.send_header('WWW-Authenticate','Basic realm="Studio"');self.end_headers();return
  self.send_response(200);self.end_headers();self.wfile.write(b'PUBLIC_API' if public else b'PRIVATE_STUDIO')


class Gate(BaseHTTPRequestHandler):
 def log_message(self,*args):pass
 def do_GET(self):
  self.send_response(503 if self.headers.get('Cookie')=='gate=offline' else 204 if self.headers.get('Cookie')=='gate=valid' else 403)
  self.end_headers()


def parser_test():
 text='''# a comment { }
server { listen 80; server_name db.keynest.store; return 301 https://$host$request_uri; }
server {listen 443 ssl;server_name db.keynest.store;ssl_certificate_key "/private/path.key";location / { proxy_pass http://127.0.0.1:8000; }}'''
 patched=installer.patch_site(text)
 assert patched.count(installer.MARKER)==1
 assert 'auth_request /_keynest/check;' in patched
 assert 'listen 80; server_name db.keynest.store; return 301' in patched
 try:installer.patch_site(text.replace('location / {','location / {satisfy any;'))
 except ValueError:pass
 else:raise AssertionError('Existing access bypass was not rejected')
 assert len(installer.nodes(patched))==2


def live_test():
 if not shutil.which('nginx'):
  print('STUDIO_NGINX_PARSER_TEST_PASSED; live Nginx check requires the VPS nginx binary.');return
 gateway=ThreadingHTTPServer(('127.0.0.1',0),Gateway);gate=ThreadingHTTPServer(('127.0.0.1',0),Gate)
 for server in (gateway,gate):Thread(target=server.serve_forever,daemon=True).start()
 with tempfile.TemporaryDirectory(prefix='keynest-studio-test.') as directory:
  root=Path(directory);assets=root/'assets';assets.mkdir();
  for name in ('access.html','access.css','access.js'):shutil.copyfile(ROOT/name,assets/name)
  s=socket.socket();s.bind(('127.0.0.1',0));port=s.getsockname()[1];s.close()
  snippet=installer.snippet().replace('http://127.0.0.1:8000',f'http://127.0.0.1:{gateway.server_port}')
  snippet=snippet.replace('https://keynest.store',f'http://127.0.0.1:{gate.server_port}').replace('/var/www/keynest-studio',str(assets))
  # A standalone master on loopback; production Nginx configuration is untouched.
  config=root/'nginx.conf'
  config.write_text(f'''user root; daemon off; master_process off;
pid {root}/nginx.pid; error_log {root}/error.log;
events {{ worker_connections 64; }}
http {{ access_log off; client_body_temp_path {root}/body;
server {{ listen 127.0.0.1:{port}; server_name db.keynest.store;
auth_request /_keynest/check; error_page 403 =403 /_keynest/access;
{snippet}
location / {{ proxy_pass http://127.0.0.1:{gateway.server_port}; }}
}} }}''',encoding='utf-8')
  process=subprocess.Popen(['nginx','-p',str(root)+'/', '-c',str(config)],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
  try:
   for _ in range(40):
    if process.poll() is not None:raise AssertionError('Isolated Nginx did not start')
    try:
     connection=socket.create_connection(('127.0.0.1',port),timeout=.2);connection.close();break
    except OSError:time.sleep(.1)
   else:raise AssertionError('Isolated Nginx did not listen')
   def get(path,headers=None):
    c=http.client.HTTPConnection('127.0.0.1',port,timeout=5);c.request('GET',path,headers=headers or {})
    r=c.getresponse();result=(r.status,dict(r.getheaders()),r.read());c.close();return result
   for path in ('/','/project/default/auth/users','/api/platform/profile','/pg/tables','/_next/static/a.js','/auth/v1/../../project/default/auth/users','/%70roject/default/auth/users'):
    for headers in ({},{'Authorization':'Basic VALID_FIXTURE'}):
     code,_,body=get(path,headers);assert code==403,(path,code);assert b'PRIVATE_STUDIO' not in body;assert b'KEYNEST / DATABASE CONSOLE' in body
   code,headers,_=get('/project/default/auth/users',{'Cookie':'gate=valid'})
   assert code==401 and headers.get('WWW-Authenticate')=='Basic realm="Studio"'
   code,_,body=get('/project/default/auth/users',{'Cookie':'gate=valid','Authorization':'Basic VALID_FIXTURE'})
   assert code==200 and body==b'PRIVATE_STUDIO'
   for prefix in ('auth','rest','storage','realtime','functions','graphql'):
    code,_,body=get('/'+prefix+'/v1/example');assert code==200 and body==b'PUBLIC_API',prefix
   code,_,body=get('/',{'Cookie':'gate=offline','Authorization':'Basic VALID_FIXTURE'})
   assert code==500 and b'PRIVATE_STUDIO' not in body
   assert get('/_keynest/check')[0]==404
   print('KEYNEST_STUDIO_NGINX_ISOLATED_TEST_PASSED')
  finally:
   process.terminate()
   try:process.wait(timeout=5)
   except subprocess.TimeoutExpired:process.kill();process.wait()
 for server in (gateway,gate):server.shutdown();server.server_close()


if __name__=='__main__':
 try:parser_test();live_test()
 except Exception:
  print('STUDIO_NGINX_TEST_FAILED: isolated access rules did not verify.',file=sys.stderr);sys.exit(1)
