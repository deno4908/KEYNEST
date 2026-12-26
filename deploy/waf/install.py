#!/usr/bin/env python3
"""Install only the local KEYNEST rule include. Existing CRS stays intact."""
import glob
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import ssl
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

from check_rules import diagnose, modules_from_dump, verify
from nginx_policy import managed_inline, plan_uploads, replace_rules_root, require_upload_context

DESTINATION = Path('/etc/nginx/keynest-waf/keynest-rules.conf')
BEFORE = DESTINATION.with_name('keynest-before.conf')
MARKER = '# KEYNEST local web policy v2'
INCLUDE = f'Include "{DESTINATION}"'


def run(args):
    result = subprocess.run(args, capture_output=True, timeout=40)
    if result.returncode:
        Path('/root/keynest-waf-private-errors.log').write_bytes(result.stdout + result.stderr)
        raise ValueError('LOCAL_COMMAND_FAILED')
    return result.stdout.decode(errors='replace')


def directives(text):
    # Only parse directives/includes; never print the configuration or values.
    for line in re.sub(r'\\\r?\n', ' ', text).splitlines():
        parts = shlex.split(line, comments=True)
        if parts:
            yield parts


def rule_graph(root, stack=()):
    root = root.resolve(strict=True)
    if root in stack or len(stack) > 25:
        raise ValueError('MODSEC_INCLUDE_CYCLE')
    text = root.read_text()
    files = {root: text}
    engines = []
    for parts in directives(text):
        if parts[0].lower() == 'secruleengine':
            engines.append(parts[1].lower())
        if parts[0].lower() in ('include', 'includeoptional'):
            if len(parts) != 2 or not Path(parts[1]).is_absolute():
                raise ValueError('ABSOLUTE_MODSEC_INCLUDE_REQUIRED')
            matches = sorted(glob.glob(parts[1]))
            if not matches and parts[0].lower() == 'include' and not glob.has_magic(parts[1]):
                raise ValueError('MODSEC_INCLUDE_MISSING')
            for name in matches:
                child_files, child_engines = rule_graph(Path(name), stack + (root,))
                files.update(child_files)
                engines.extend(child_engines)
    return files, engines


def discover(dump):
    roots = re.findall(r'^\s*modsecurity_rules_file\s+["\']?([^\s;"\']+)["\']?\s*;', dump, re.M)
    roots = set(roots)
    if len(roots) != 1 or not re.search(r'^\s*modsecurity\s+on\s*;', dump, re.M):
        raise ValueError('ONE_ACTIVE_MODSEC_ROOT_REQUIRED')
    managed_inline(dump)
    root = Path(next(iter(roots))).resolve(strict=True)
    if not any(root.is_relative_to(Path(parent)) for parent in ('/etc/nginx', '/etc/modsecurity')):
        raise ValueError('MODSEC_ROOT_OUTSIDE_CONFIG')
    if not re.search(r'^\s*server_name\s+[^;]*\bkeynest\.store\b', dump, re.M):
        raise ValueError('WEB_NGINX_REQUIRED')
    return root


def atomic(path, content, mode):
    fd, name = tempfile.mkstemp(prefix='.keynest-waf-', dir=path.parent)
    try:
        with os.fdopen(fd, 'wb') as target:
            target.write(content)
            target.flush()
            os.fsync(target.fileno())
            os.fchmod(target.fileno(), mode)
        os.replace(name, path)
    finally:
        if Path(name).exists():
            Path(name).unlink()


def local_status(path, body=None, headers=None):
    # Loopback only. The production origin certificate can use a private CA;
    # this is a local health probe, not a certificate/TLS validation claim.
    context = ssl._create_unverified_context()
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPSHandler(context=context))
    request = urllib.request.Request('https://127.0.0.1' + path, data=body,
                                    headers={'Host': 'keynest.store', 'User-Agent': 'Mozilla/5.0 KEYNEST-Local-WAF-Check', **(headers or {})})
    try:
        with opener.open(request, timeout=10) as response:
            response.read(4096)
            return response.status
    except urllib.error.HTTPError as response:
        response.close()
        return response.code


def upload_auth_guard():
    # No credentials: the backend must reject before buffering/reserving files.
    path = '/api/thread-chat/11111111-1111-4111-8111-111111111111/attachments/22222222-2222-4222-8222-222222222222'
    return local_status(path, b'synthetic-file', {'Origin': 'https://keynest.store', 'X-App-Request': 'keynest',
                        'Content-Type': 'application/octet-stream', 'X-File-Name': 'fixture.txt'}) == 401


def install(diagnostic=False):
    import fcntl
    os.umask(0o077)
    if os.geteuid() != 0 or not Path('/opt/keynest/current/server/index.js').is_file():
        raise ValueError('ROOT_ON_WEB_VPS_REQUIRED')
    with open('/run/lock/keynest-web-security.lock', 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        run(['nginx', '-t'])
        run(['systemctl', 'is-active', '--quiet', 'nginx'])
        dump = run(['nginx', '-T'])
        root = discover(dump)
        files, engines = rule_graph(root)
        if not engines or engines[-1] != 'on':
            raise ValueError('MODSEC_ENFORCEMENT_REQUIRED')
        if not any('OWASP_CRS' in text or 'OWASP CRS' in text for text in files.values()):
            raise ValueError('EXISTING_CRS_REQUIRED')
        build = subprocess.run(['nginx', '-V'], capture_output=True, timeout=10)
        prefix = re.search(r'--prefix=([^\s]+)', build.stderr.decode(errors='replace'))
        modules = modules_from_dump(dump, Path(prefix.group(1)) if prefix else Path('/usr/share/nginx'))
        candidate = Path(__file__).with_name('keynest-rules.conf').resolve()
        before_candidate = candidate.with_name('keynest-before.conf')
        if diagnostic:
            if DESTINATION in files:
                raise ValueError('CUSTOM_POLICY_ALREADY_LOADED_REQUIRES_REVIEW')
            print('KEYNEST_WAF_DIAGNOSTIC=' + json.dumps(diagnose(candidate, modules, root, before_candidate, True)), flush=True)
            print('KEYNEST_CUSTOM_WAF_DIAGNOSTIC_READY', flush=True)
            return
        if root.stat().st_uid != 0 or root.stat().st_mode & 0o022:
            raise ValueError('PRIVATE_ROOT_OWNERSHIP_REQUIRED')
        source = Path(__file__).with_name('keynest-rules.conf').read_bytes()
        before_source = before_candidate.read_bytes()
        parent = DESTINATION.parent
        if DESTINATION.is_symlink() or BEFORE.is_symlink() or parent.is_symlink() or (parent.exists() and
                (not parent.is_dir() or parent.stat().st_uid != 0 or parent.stat().st_mode & 0o022)):
            raise ValueError('UNEXPECTED_RULE_DESTINATION')
        original = root.read_bytes()
        if MARKER.encode() in original or DESTINATION in files:
            if original.count(MARKER.encode()) == 1 and INCLUDE.encode() in original and DESTINATION.read_bytes() == source and BEFORE.read_bytes() == before_source:
                require_upload_context(dump)
                if local_status('/api/health') != 200 or local_status('/server/keynest-waf-probe.txt') != 403 or not upload_auth_guard():
                    raise ValueError('WEB_HEALTH_NOT_READY')
                print('KEYNEST_CUSTOM_WAF_ALREADY_READY', flush=True)
                return
            raise ValueError('EXISTING_CUSTOM_POLICY_REQUIRES_REVIEW')
        if DESTINATION.exists() or BEFORE.exists():
            raise ValueError('UNMANAGED_RULE_DESTINATION')
        ids = set(re.findall(rb'\bid:(\d+)\b', before_source + source))
        if any(ids.intersection(re.findall(rb'\bid:[\s\x27\x22]*(\d+)\b', text.encode())) for text in files.values()):
            raise ValueError('CUSTOM_RULE_ID_CONFLICT')
        names = re.findall(r'^# configuration file (.+):\s*$', dump, re.M)
        if not names:
            raise ValueError('NGINX_LOADED_FILES_NOT_FOUND')
        main = Path(names[0]).resolve(strict=True)
        if main.parent != Path('/etc/nginx'):
            raise ValueError('NGINX_PREFIX_REQUIRES_REVIEW')
        nginx_files = {Path(name).resolve(strict=True): Path(name).read_text() for name in names}
        changed, full_candidate = plan_uploads(nginx_files, main)
        isolated = verify(candidate, modules, before=before_candidate, upload_limits=True)
        # Test valid requests and block cases with the actual existing CRS too.
        verify(candidate, modules, root, before_candidate, True)
        with tempfile.TemporaryDirectory(prefix='keynest-waf-preflight.') as directory:
            work = Path(directory)
            test_root = work / 'policy.conf'
            test_root.write_text(f'Include "{before_candidate}"\nInclude "{root}"\nInclude "{candidate}"\n')
            test_nginx = work / 'nginx.conf'
            test_nginx.write_text(replace_rules_root(full_candidate, root, test_root))
            run(['nginx', '-t', '-c', str(test_nginx)])
        print('KEYNEST_CUSTOM_WAF_ISOLATED_PASSED=' + json.dumps(isolated), flush=True)
        if local_status('/api/health') != 200:
            raise ValueError('WEB_HEALTH_NOT_READY')
        backup = Path(tempfile.mkdtemp(prefix='keynest-before-custom-waf.', dir='/root'))
        shutil.copy2(root, backup / 'rules-root.conf')
        rollback = '#!/bin/sh\nset -eu\ncp -p -- ' + shlex.quote(str(backup / 'rules-root.conf')) + ' ' + shlex.quote(str(root))
        for index, path in enumerate(changed):
            if path.read_text() != nginx_files[path]:
                raise ValueError('NGINX_CHANGED_DURING_PREFLIGHT')
            shutil.copy2(path, backup / f'nginx-{index}.conf')
            rollback += '\ncp -p -- ' + shlex.quote(str(backup / f'nginx-{index}.conf')) + ' ' + shlex.quote(str(path))
        rollback += '\nrm -f -- ' + shlex.quote(str(DESTINATION)) + ' ' + shlex.quote(str(BEFORE)) + '\nnginx -t\nsystemctl reload nginx\n'
        (backup / 'rollback.sh').write_text(rollback)
        (backup / 'rollback.sh').chmod(0o700)
        modified = False
        try:
            parent.mkdir(mode=0o755, exist_ok=True)
            if root.read_bytes() != original:
                raise ValueError('WAF_CHANGED_DURING_PREFLIGHT')
            for path in changed:
                if path.read_text() != nginx_files[path]:
                    raise ValueError('NGINX_CHANGED_DURING_PREFLIGHT')
            modified = True
            atomic(BEFORE, before_source, 0o644)
            atomic(DESTINATION, source, 0o644)
            atomic(root, MARKER.encode() + f'\nInclude "{BEFORE}"\n'.encode() + original.rstrip() + b'\n' + INCLUDE.encode() + b'\n', root.stat().st_mode & 0o777)
            for path, text in changed.items():
                atomic(path, text.encode(), path.stat().st_mode & 0o777)
            run(['nginx', '-t'])
            run(['systemctl', 'reload', 'nginx'])
            for _ in range(10):
                if local_status('/api/health') == 200 and local_status('/server/keynest-waf-probe.txt') == 403 and upload_auth_guard():
                    break
                time.sleep(.2)
            else:
                raise ValueError('POST_RELOAD_CHECK_FAILED')
            print('KEYNEST_CUSTOM_WAF_READY=' + json.dumps({'rules': len(ids), 'engine': 'On', 'crs_preserved': True,
                'sha256': hashlib.sha256(source).hexdigest(), 'upload_auth_guard_preserved': True}), flush=True)
            print('Private rollback: bash ' + str(backup / 'rollback.sh'), flush=True)
        except Exception:
            if modified:
                run(['bash', str(backup / 'rollback.sh')])
                print('KEYNEST_CUSTOM_WAF_ROLLED_BACK', flush=True)
            raise


if __name__ == '__main__':
    try:
        diagnostic = sys.argv[1:] == ['--diagnose']
        if sys.argv[1:] and not diagnostic:
            raise ValueError('UNKNOWN_ARGUMENT')
        install(diagnostic)
        if not diagnostic:
            print('KEYNEST_CUSTOM_WAF_SETUP_COMPLETED', flush=True)
    except Exception as error:
        label = str(error) if isinstance(error, ValueError) and re.fullmatch('[A-Z_]{1,80}', str(error)) else 'INSTALLATION_NOT_CONFIRMED'
        print('CUSTOM_WAF_STOPPED: ' + label, flush=True)
        raise SystemExit(1)
