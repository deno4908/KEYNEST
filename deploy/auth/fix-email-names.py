#!/usr/bin/env python3
"""Set KEYNEST mail subjects on the existing self-host Auth service only."""
import argparse
from copy import deepcopy
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile

# Supported by supabase/gotrue:v2.199.0 EmailContentConfiguration:
# https://github.com/supabase/auth/blob/v2.199.0/internal/conf/configuration.go
# Magic Link also sends the OTP for admin, password recovery and transactions.
SUBJECTS = {
    'INVITE': 'KEYNEST · Lời mời tạo tài khoản',
    'CONFIRMATION': 'KEYNEST · Xác nhận đăng ký tài khoản',
    'RECOVERY': 'KEYNEST · Đặt lại mật khẩu',
    'EMAIL_CHANGE': 'KEYNEST · Xác nhận thay đổi email',
    'MAGIC_LINK': 'KEYNEST · Mã xác thực tài khoản',
    'REAUTHENTICATION': 'KEYNEST · Mã xác minh bảo mật',
    'PASSWORD_CHANGED_NOTIFICATION': 'KEYNEST · Mật khẩu đã được thay đổi',
    'EMAIL_CHANGED_NOTIFICATION': 'KEYNEST · Địa chỉ email đã được thay đổi',
    'PHONE_CHANGED_NOTIFICATION': 'KEYNEST · Số điện thoại đã được thay đổi',
    'IDENTITY_LINKED_NOTIFICATION': 'KEYNEST · Đã liên kết phương thức đăng nhập',
    'IDENTITY_UNLINKED_NOTIFICATION': 'KEYNEST · Đã gỡ liên kết phương thức đăng nhập',
    'MFA_FACTOR_ENROLLED_NOTIFICATION': 'KEYNEST · Đã thêm phương thức xác thực hai bước',
    'MFA_FACTOR_UNENROLLED_NOTIFICATION': 'KEYNEST · Đã gỡ phương thức xác thực hai bước',
}
WANTED = {'GOTRUE_MAILER_SUBJECTS_' + key: value for key, value in SUBJECTS.items()}
WANTED['GOTRUE_SMTP_SENDER_NAME'] = 'KEYNEST'


class SetupError(Exception):
    pass


def run(arguments, *, cwd=None, timeout=45):
    try:
        result = subprocess.run(arguments, cwd=cwd, capture_output=True, text=True,
                                encoding='utf-8', timeout=timeout, check=False)
    except (OSError, subprocess.TimeoutExpired):
        raise SetupError('LOCAL_COMMAND_INCOMPLETE') from None
    if result.returncode:
        # Docker config and errors can contain credentials. Never echo them.
        raise SetupError('LOCAL_COMMAND_FAILED')
    return result.stdout


def atomic_write(path, content, mode=0o600):
    descriptor, temporary = tempfile.mkstemp(prefix='.keynest-mail-', dir=path.parent)
    try:
        with os.fdopen(descriptor, 'wb') as output:
            if os.name == 'posix':
                os.fchmod(output.fileno(), mode)
            else:  # Permit the isolated fixture tests on Windows.
                os.chmod(temporary, mode)
            output.write(content)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def environment(container):
    return dict(value.split('=', 1) for value in container['Config']['Env'] if '=' in value)


def verify_compose(previous, candidate):
    expected = deepcopy(previous)
    expected['services']['auth'].setdefault('environment', {}).update(WANTED)
    if candidate != expected:
        raise SetupError('UNEXPECTED_COMPOSE_CHANGE')


def verify_runtime(previous, current):
    expected = environment(previous)
    expected.update(WANTED)
    if environment(current) != expected or current['Image'] != previous['Image']:
        raise SetupError('AUTH_RUNTIME_CHANGED_OUTSIDE_MAIL_NAMES')
    if not current['State'].get('Running') or current['State'].get('Health', {}).get('Status') != 'healthy':
        raise SetupError('AUTH_NOT_HEALTHY')


def verify_other_services(previous, current):
    def identity(items):
        return {item['Name']: (item['Id'], item['State']['StartedAt'], item['State']['Running'])
                for item in items if item['Name'] != '/supabase-auth'}
    if identity(previous) != identity(current):
        raise SetupError('OTHER_SERVICE_STATE_CHANGED')


def configure(project, *, apply=False, runner=run, backup_root=Path('/root')):
    project = project.resolve()
    env_path = project / '.env'
    override = project / 'docker-compose.keynest-auth.yml'
    if any(path.is_symlink() or not path.is_file() for path in (env_path, override)):
        raise SetupError('EXISTING_SELFHOST_AUTH_CONFIG_REQUIRED')
    auth = json.loads(runner(['docker', 'inspect', 'supabase-auth']))[0]
    if auth['Config']['Image'] != 'supabase/gotrue:v2.199.0':
        raise SetupError('AUTH_VERSION_REQUIRES_REVIEW')
    labels = auth['Config'].get('Labels') or {}
    files = [Path(name).resolve() for name in labels.get('com.docker.compose.project.config_files', '').split(',') if name]
    if (override not in files or len(set(files)) != len(files) or
            any(not path.is_file() or not path.is_relative_to(project) for path in files)):
        raise SetupError('ACTIVE_COMPOSE_FILES_REQUIRE_REVIEW')
    command = ['docker', 'compose', '--project-directory', str(project), '--env-file', str(env_path)]
    if labels.get('com.docker.compose.project'):
        command += ['--project-name', labels['com.docker.compose.project']]
    command += [part for path in files for part in ('-f', str(path))]

    def compose(*arguments, timeout=45):
        return runner(command + list(arguments), cwd=project, timeout=timeout)

    def containers():
        ids = compose('ps', '--all', '--quiet').split()
        if not ids:
            raise SetupError('COMPOSE_CONTAINERS_NOT_FOUND')
        return json.loads(runner(['docker', 'inspect', *ids]))

    previous = json.loads(compose('config', '--format', 'json'))
    actual = environment(auth)
    if any(actual.get(name) != str(value) for name, value in previous['services']['auth'].get('environment', {}).items()):
        raise SetupError('RUNNING_AUTH_DIFFERS_FROM_FILES')
    if actual.get('GOTRUE_SITE_URL') != 'https://keynest.store' or actual.get('GOTRUE_JWT_EXP') != '604800':
        raise SetupError('EXPECTED_KEYNEST_AUTH_SETTINGS_REQUIRED')
    report = {name: actual.get('GOTRUE_MAILER_SUBJECTS_' + name) == value for name, value in SUBJECTS.items()}
    print('KEYNEST_AUTH_MAIL_NAMES=' + json.dumps(report, sort_keys=True))
    if not apply:
        print('KEYNEST_AUTH_MAIL_NAMES_CHECKED_READ_ONLY')
        return
    if all(actual.get(name) == value for name, value in WANTED.items()):
        verify_runtime(auth, auth)
        print('KEYNEST_AUTH_EMAIL_NAMES_READY already_configured=true')
        return

    original = override.read_bytes()
    original_env = env_path.read_bytes()
    mode = stat.S_IMODE(override.stat().st_mode)
    document = json.loads(original)
    values = document['services']['auth'].setdefault('environment', {})
    if not isinstance(values, dict):
        raise SetupError('AUTH_OVERRIDE_FORMAT_REQUIRES_REVIEW')
    values.update(WANTED)
    previous_containers = containers()
    settings_command = ['docker', 'exec', 'supabase-auth', 'wget', '-qO-', 'http://127.0.0.1:9999/settings']
    previous_settings = json.loads(runner(settings_command))
    backup = Path(tempfile.mkdtemp(prefix='keynest-auth-mail-before.', dir=backup_root))
    backup.chmod(0o700)
    atomic_write(backup / 'auth-override.previous', original)
    print('Private previous configuration: ' + str(backup))
    activated = False
    try:
        atomic_write(override, (json.dumps(document, ensure_ascii=False, indent=2) + '\n').encode('utf-8'), mode)
        verify_compose(previous, json.loads(compose('config', '--format', 'json')))
        if env_path.read_bytes() != original_env:
            raise SetupError('ENVIRONMENT_FILE_CHANGED_CONCURRENTLY')
        activated = True  # up may recreate Auth before returning a failure.
        compose('up', '-d', '--no-deps', '--wait', '--wait-timeout', '90', 'auth', timeout=120)
        current = json.loads(runner(['docker', 'inspect', 'supabase-auth']))[0]
        verify_runtime(auth, current)
        verify_other_services(previous_containers, containers())
        if json.loads(runner(settings_command)) != previous_settings:
            raise SetupError('AUTH_PUBLIC_SETTINGS_CHANGED')
        if env_path.read_bytes() != original_env:
            raise SetupError('ENVIRONMENT_FILE_CHANGED_CONCURRENTLY')
    except (Exception, KeyboardInterrupt) as failure:
        cause = str(failure) if isinstance(failure, SetupError) else 'LOCAL_CHECK_FAILED'
        atomic_write(override, original, mode)
        if activated:
            try:
                compose('up', '-d', '--no-deps', '--wait', '--wait-timeout', '90', 'auth', timeout=120)
                restored = json.loads(runner(['docker', 'inspect', 'supabase-auth']))[0]
                if environment(restored) != actual or restored['Image'] != auth['Image']:
                    raise SetupError('ROLLBACK_CONFIGURATION_MISMATCH')
                if restored['State'].get('Health', {}).get('Status') != 'healthy':
                    raise SetupError('ROLLBACK_HEALTH_NOT_CONFIRMED')
                print('KEYNEST_AUTH_MAIL_NAMES_ROLLED_BACK')
            except Exception:
                raise SetupError('ROLLBACK_NEEDS_LOCAL_ATTENTION_BACKUP_PRINTED_ABOVE') from None
        raise SetupError(cause + '_PREVIOUS_CONFIG_RESTORED') from None
    print('KEYNEST_AUTH_EMAIL_NAMES_READY subjects=13 sender=KEYNEST')
    print('Auth environment and health verified. JWT 604800s, OAuth, SMTP credentials, templates and notification flags preserved.')
    print('Other service containers unchanged. Request a NEW email in the browser to check the delivered subject.')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply', action='store_true', help='Back up configuration and recreate only Auth to apply names.')
    parser.add_argument('--project-dir', type=Path, default=Path('/opt/supabase'))
    arguments = parser.parse_args()
    if os.name != 'posix' or os.geteuid() != 0:
        raise SetupError('RUN_ON_SUPABASE_VPS_AS_ROOT')
    os.umask(0o077)
    configure(arguments.project_dir, apply=arguments.apply)


if __name__ == '__main__':
    try:
        main()
    except SetupError as error:
        print('AUTH_EMAIL_NAMES_STOPPED: ' + str(error), file=sys.stderr)
        sys.exit(1)
    except (Exception, KeyboardInterrupt):
        print('AUTH_EMAIL_NAMES_STOPPED: LOCAL_CHECK_INCOMPLETE. Keep raw config/logs private.', file=sys.stderr)
        sys.exit(1)
