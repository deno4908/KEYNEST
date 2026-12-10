#!/usr/bin/env python3
"""Exercise the actual Nginx access rules with isolated local stub services."""
import http.client
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
import importlib.util
import json
from pathlib import Path
import re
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
  if public and self.path.endswith('/denied'):
   self.send_response(403);self.end_headers();self.wfile.write(b'ORIGINAL_API_DENIAL');return
  self.send_response(200);self.end_headers();self.wfile.write(b'PUBLIC_API' if public else b'PRIVATE_STUDIO')


class Gate(BaseHTTPRequestHandler):
 observed=[]
 def log_message(self,*args):pass
 def do_GET(self):
  self.observed.append((self.headers.get('User-Agent'),self.headers.get('Origin'),self.headers.get('Authorization')))
  self.send_response(503 if self.headers.get('Cookie')=='gate=offline' else 204 if self.headers.get('Cookie')=='gate=valid' else 403)
  self.end_headers()


def web_probe_test():
 class Edge(BaseHTTPRequestHandler):
  def log_message(self,*args):pass
  def do_GET(self):
   self.send_response(404 if self.path=='/disabled' else 200 if self.path=='/wrong-status' else 403)
   # A regular Studio navigation has a browser agent and no Origin header.
   if self.headers.get('User-Agent')==installer.PROBE_USER_AGENT and self.path!='/blocked' and (self.path!='/origin-only' or self.headers.get('Origin')=='https://db.keynest.store'):
    self.send_header('X-Keynest-Studio-Gate','1')
   self.end_headers()
 edge=ThreadingHTTPServer(('127.0.0.1',0),Edge)
 Thread(target=edge.serve_forever,daemon=True).start()
 base=f'http://127.0.0.1:{edge.server_port}'
 try:
  code,headers,_=installer.http(base+'/ready',{'User-Agent':'Python-urllib/3'})
  assert code==403 and not headers.get('X-Keynest-Studio-Gate')
  installer.require_web_gate(base+'/ready')
  for path in ('/blocked','/disabled','/wrong-status','/origin-only'):
   try:installer.require_web_gate(base+path)
   except ValueError as error:
    assert str(error)==('WEB_GATE_ORIGIN_POLICY_REQUIRES_REVIEW' if path=='/origin-only' else 'WEB_GATE_NOT_READY')
   else:raise AssertionError('Unverified edge response accepted: '+path)
  print('KEYNEST_STUDIO_WEB_PROBE_TEST_PASSED')
 finally:edge.shutdown();edge.server_close()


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
 upstream=installer.snippet()
 for required in ('proxy_ssl_verify on;','proxy_ssl_verify_depth 5;','proxy_ssl_name keynest.store;',
                  'proxy_ssl_trusted_certificate /etc/ssl/certs/ca-certificates.crt;',
                  'proxy_set_header User-Agent $http_user_agent;'):
  assert required in upstream
 assert 'proxy_ssl_verify off' not in upstream


def discovery_test():
 with tempfile.TemporaryDirectory(prefix='keynest-nginx-discovery.') as directory:
  root=Path(directory);conf=root/'conf.d';conf.mkdir();disabled=root/'sites-available';disabled.mkdir()
  text='server {listen [::]:443 ssl; server_name db.keynest.store; location / {proxy_pass\t http://127.0.0.1:8000;}}'
  main=root/'nginx.conf';main.write_text('http {include conf.d/*.conf;} # db.keynest.store is in an include\n')
  site=conf/'supabase.conf';site.write_text(text)
  inactive=disabled/'old.conf';inactive.write_text(text)
  # Only active paths count; repeated inclusion/aliases do not invent two sites.
  dump=''.join(f'# configuration file {p}:\n{p.read_text()}\n' for p in (main,site,site))
  path,original,updated=installer.active_site(dump,root)
  assert path==site.resolve() and original.decode()==text
  assert installer.MARKER in updated.decode()
  assert site.read_text()==text and inactive.read_text()==text,'Discovery modified a file'
  for bad in ('# configuration file '+str(main)+':\n',dump+f'# configuration file {inactive}:\n'):
   try:installer.active_site(bad,root)
   except ValueError as error:assert str(error)=='ONE_SITE_REQUIRED'
   else:raise AssertionError('Missing or ambiguous live site accepted')
  assert not installer.target_servers(text.replace(':443',':1443'))
  assert not installer.target_servers(text.replace('db.keynest.store','other.example'))
  print('KEYNEST_STUDIO_ACTIVE_SITE_DISCOVERY_TEST_PASSED')


def transport_test():
 """Exercise the real WEB TLS chain before any production Nginx mutation."""
 if not shutil.which('nginx'):raise ValueError('NGINX_REQUIRED_FOR_REAL_TRANSPORT_CHECK')
 dump=installer.command(['nginx','-T']).decode('utf-8')
 main=dump.split('# configuration file ',1)[1].split('\n',1)[1].split('\n# configuration file ',1)[0]
 worker=next((n['args'][1] for n in installer.nodes(main) if n['args'][:1]==['user']),'nobody')
 if not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_-]*',worker):raise ValueError('INVALID_NGINX_WORKER')
 with tempfile.TemporaryDirectory(prefix='keynest-studio-tls-',dir='/tmp') as directory:
  root=Path(directory);root.chmod(0o755);assets=root/'assets';assets.mkdir(mode=0o755);assets.chmod(0o755)
  for name in ('access.html','access.css','access.js'):
   dest=assets/name;dest.write_bytes((ROOT/name).read_bytes());dest.chmod(0o644)
  sock=socket.socket();sock.bind(('127.0.0.1',0));port=sock.getsockname()[1];sock.close()
  # Expose the check only on this ephemeral loopback fixture, never production.
  snippet=installer.snippet().replace('/var/www/keynest-studio',str(assets)).replace('    internal;\n','')
  config=root/'nginx.conf'
  config.write_text(f'''user {worker}; daemon off; master_process off;
pid {root}/nginx.pid; error_log {root}/error.log;
events {{worker_connections 32;}}
http {{access_log off; client_body_temp_path {root}/body;
server {{listen 127.0.0.1:{port}; server_name db.keynest.store;
auth_request /_keynest/check; error_page 403 =403 /_keynest/access;
{snippet}
location / {{root {assets}; try_files /access.html =404;}}
}}}}''',encoding='utf-8')
  process=subprocess.Popen(['nginx','-p',str(root)+'/', '-c',str(config)],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
  try:
   for _ in range(40):
    if process.poll() is not None:raise ValueError('TRANSPORT_NGINX_START_FAILED')
    try:conn=socket.create_connection(('127.0.0.1',port),timeout=.2);conn.close();break
    except OSError:time.sleep(.1)
   for name,route,status,marker in [('portal','/_keynest/access',200,'portal'),('backend','/_keynest/check',403,'backend'),('protected','/project/default/auth/users',403,'portal')]:
    code,headers,body=installer.http(f'http://127.0.0.1:{port}'+route)
    result={'check':name,'status':code,'portal':b'KEYNEST / DATABASE CONSOLE' in body,'backend':headers.get('X-Keynest-Studio-Gate')=='1'}
    print('KEYNEST_STUDIO_REAL_TLS_CHECK='+json.dumps(result),flush=True)
    if code!=status or not result[marker]:raise ValueError('REAL_NGINX_WEB_TRANSPORT_NOT_VERIFIED')
   print('KEYNEST_STUDIO_REAL_TLS_TRANSPORT_PASSED',flush=True)
  finally:
   log=root/'error.log';text=log.read_text(errors='replace') if log.is_file() else ''
   print('KEYNEST_STUDIO_TLS_DIAGNOSTIC='+json.dumps({'verify_error_numbers':sorted(set(re.findall(r'certificate verify error:\s*\((\d+):',text))),
    'ipv6_unreachable':'network is unreachable' in text.lower(),'unexpected_auth_status':sorted(set(re.findall(r'auth request unexpected status: (\d{3})',text)))}),flush=True)
   process.terminate()
   try:process.wait(timeout=5)
   except subprocess.TimeoutExpired:process.kill();process.wait()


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
server {{ listen 127.0.0.1:{port}; server_name db.keynest.store; proxy_intercept_errors on;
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
   code,_,body=get('/project/default/auth/users',{'Cookie':'gate=valid','Authorization':'Basic VALID_FIXTURE','User-Agent':'OriginalStudioBrowser'})
   assert code==200 and body==b'PRIVATE_STUDIO'
   assert Gate.observed[-1]==('OriginalStudioBrowser',None,None),'Browser identity or Basic credentials were rewritten/leaked'
   for prefix in ('auth','rest','storage','realtime','functions','graphql'):
    code,_,body=get('/'+prefix+'/v1/example');assert code==200 and body==b'PUBLIC_API',prefix
    code,_,body=get('/'+prefix+'/v1/denied');assert code==403 and body==b'ORIGINAL_API_DENIAL',prefix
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
 try:
  if '--transport' in sys.argv:transport_test()
  else:web_probe_test();parser_test();discovery_test();live_test()
 except Exception as error:
  label=str(error) if isinstance(error,ValueError) and re.fullmatch('[A-Z_]{1,80}',str(error)) else 'ISOLATED_ACCESS_RULES_DID_NOT_VERIFY'
  print('STUDIO_NGINX_TEST_FAILED: '+label+'.',file=sys.stderr);sys.exit(1)
