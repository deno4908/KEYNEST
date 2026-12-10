#!/usr/bin/env python3
"""Exercise safe Auth configuration changes and rollback without a live VPS."""
from contextlib import redirect_stdout
from copy import deepcopy
import importlib.util
import io
import json
from pathlib import Path
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('auth_email_names', ROOT / 'deploy/auth/fix-email-names.py')
names = importlib.util.module_from_spec(spec)
spec.loader.exec_module(names)


class DockerFixture:
    def __init__(self, project):
        self.project = project
        self.override = project / 'docker-compose.keynest-auth.yml'
        self.env = {
            'GOTRUE_SITE_URL': 'https://keynest.store', 'GOTRUE_JWT_EXP': '604800',
            'GOTRUE_JWT_SECRET': 'PRIVATE_FIXTURE_JWT', 'GOTRUE_SMTP_PASS': 'PRIVATE_FIXTURE_$SMTP',
            'GOTRUE_SMTP_SENDER_NAME': 'Supabase', 'GOTRUE_MAILER_SUBJECTS_MAGIC_LINK': 'Your sign-in link',
            'GOTRUE_EXTERNAL_GOOGLE_ENABLED': 'true', 'GOTRUE_EXTERNAL_GOOGLE_SECRET': 'PRIVATE_FIXTURE_OAUTH',
            'GOTRUE_MAILER_NOTIFICATIONS_PASSWORD_CHANGED_ENABLED': 'false',
            'GOTRUE_MAILER_TEMPLATES_RECOVERY': 'http://keynest-auth-templates:8080/recovery.html',
        }
        (project / 'docker-compose.yml').write_text('services: {}', encoding='utf-8')
        (project / '.env').write_bytes(b'JWT_SECRET=PRIVATE_FIXTURE_JWT\n')
        # Existing literal dollars must remain escaped for Compose.
        document = {'services': {'auth': {'environment': {key: value.replace('$', '$$') for key, value in self.env.items()}},
                                 'keynest-auth-templates': {'image': 'STUDIO_FIXTURE', 'ports': []}}}
        self.override.write_text(json.dumps(document), encoding='utf-8')
        self.auth = {
            'Name': '/supabase-auth', 'Id': 'auth-old', 'Image': 'sha256:AUTH_FIXTURE',
            'Config': {'Image': 'supabase/gotrue:v2.199.0',
                       'Labels': {'com.docker.compose.project.config_files': ','.join(str(project / name) for name in ('docker-compose.yml', self.override.name))}},
            'State': {'Running': True, 'Health': {'Status': 'healthy'}, 'StartedAt': 'BEFORE'},
        }
        self.set_environment(self.env)
        self.others = [{'Name': '/' + name, 'Id': name, 'State': {'Running': True, 'StartedAt': 'BEFORE'}}
                       for name in ('supabase-db', 'supabase-storage', 'keynest-auth-templates')]
        self.up_calls = 0
        self.fail_first_up = False
        self.fail_validation = False
        self.config_mutation = None

    def set_environment(self, values):
        self.auth['Config']['Env'] = [key + '=' + value for key, value in (dict(values, PATH='/bin')).items()]

    def config(self):
        document = json.loads(self.override.read_text(encoding='utf-8'))
        values = {key: value.replace('$$', '$') for key, value in document['services']['auth']['environment'].items()}
        result = {'name': 'supabase', 'services': {'auth': {'image': 'supabase/gotrue:v2.199.0', 'environment': values},
                                                  'db': {'ports': ['127.0.0.1:5432:5432']},
                                                  'keynest-auth-templates': document['services']['keynest-auth-templates']}}
        if self.config_mutation and 'GOTRUE_MAILER_SUBJECTS_CONFIRMATION' in values:
            self.config_mutation(result)
        return result

    def run(self, arguments, **kwargs):
        if arguments[:2] == ['docker', 'inspect']:
            return json.dumps([deepcopy(self.auth)] if arguments[2:] == ['supabase-auth'] else [deepcopy(self.auth), *self.others])
        if arguments[:2] == ['docker', 'exec']:
            return json.dumps({'external': {'google': True, 'discord': True}, 'mailer_autoconfirm': False})
        if arguments[:2] != ['docker', 'compose']:
            raise AssertionError('Unexpected command')
        if arguments[-3:] == ['config', '--format', 'json']:
            return json.dumps(self.config())
        if arguments[-3:] == ['ps', '--all', '--quiet']:
            return 'auth-id\ndb-id\nstorage-id\ntemplates-id\n'
        if 'up' in arguments:
            assert arguments[-1] == 'auth' and '--no-deps' in arguments and '--wait' in arguments
            self.up_calls += 1
            self.set_environment(self.config()['services']['auth']['environment'])
            self.auth['Id'] = 'auth-' + str(self.up_calls)
            self.auth['State']['StartedAt'] = 'AFTER'
            if self.up_calls == 1 and self.fail_first_up:
                raise names.SetupError('LOCAL_COMMAND_FAILED')
            if self.up_calls == 1 and self.fail_validation:
                self.set_environment(dict(names.environment(self.auth), GOTRUE_JWT_EXP='3600'))
            return ''
        raise AssertionError('Unexpected Compose command')


class EmailNamesTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.project = Path(self.temporary.name).resolve()
        self.docker = DockerFixture(self.project)
        self.original = self.docker.override.read_bytes()
        self.output = io.StringIO()

    def apply(self, **kwargs):
        with redirect_stdout(self.output):
            names.configure(self.project, runner=self.docker.run, backup_root=self.project, **kwargs)

    def test_apply_preserves_secrets_notifications_templates_and_other_services(self):
        self.apply(apply=True)
        current = names.environment(self.docker.auth)
        self.assertEqual(current['GOTRUE_MAILER_SUBJECTS_MAGIC_LINK'], 'KEYNEST · Mã xác thực tài khoản')
        self.assertEqual(current['GOTRUE_SMTP_SENDER_NAME'], 'KEYNEST')
        for key, value in self.docker.env.items():
            if key not in names.WANTED:
                self.assertEqual(current[key], value)
        self.assertEqual(self.docker.up_calls, 1)
        backups = list(self.project.glob('keynest-auth-mail-before.*/auth-override.previous'))
        self.assertEqual(len(backups), 1)
        self.assertEqual(backups[0].read_bytes(), self.original)
        self.assertNotIn('PRIVATE_FIXTURE', self.output.getvalue())
        self.assertIn('KEYNEST_AUTH_EMAIL_NAMES_READY subjects=13', self.output.getvalue())

    def test_read_only_check_does_not_write_or_restart(self):
        self.apply()
        self.assertEqual(self.docker.override.read_bytes(), self.original)
        self.assertEqual(self.docker.up_calls, 0)
        self.assertFalse(list(self.project.glob('keynest-auth-mail-before.*')))

    def test_repeated_apply_does_not_restart(self):
        self.apply(apply=True)
        self.apply(apply=True)
        self.assertEqual(self.docker.up_calls, 1)
        self.assertIn('already_configured=true', self.output.getvalue())

    def test_config_side_effects_rejected_before_restart(self):
        self.docker.config_mutation = lambda value: value['services']['db'].update(ports=['0.0.0.0:5432:5432'])
        with self.assertRaisesRegex(names.SetupError, 'PREVIOUS_CONFIG_RESTORED'):
            self.apply(apply=True)
        self.assertEqual(self.docker.override.read_bytes(), self.original)
        self.assertEqual(self.docker.up_calls, 0)

    def test_failed_recreation_rolls_back_even_if_container_was_recreated(self):
        self.docker.fail_first_up = True
        with self.assertRaisesRegex(names.SetupError, 'PREVIOUS_CONFIG_RESTORED'):
            self.apply(apply=True)
        self.assertEqual(self.docker.override.read_bytes(), self.original)
        self.assertEqual(self.docker.up_calls, 2)
        self.assertEqual(names.environment(self.docker.auth)['GOTRUE_MAILER_SUBJECTS_MAGIC_LINK'], 'Your sign-in link')
        self.assertIn('KEYNEST_AUTH_MAIL_NAMES_ROLLED_BACK', self.output.getvalue())

    def test_runtime_secret_or_expiry_change_rolls_back(self):
        self.docker.fail_validation = True
        with self.assertRaisesRegex(names.SetupError, 'PREVIOUS_CONFIG_RESTORED'):
            self.apply(apply=True)
        self.assertEqual(self.docker.override.read_bytes(), self.original)
        self.assertEqual(names.environment(self.docker.auth)['GOTRUE_JWT_EXP'], '604800')
        self.assertEqual(self.docker.up_calls, 2)

    def test_running_config_drift_prevents_changes(self):
        self.docker.set_environment(dict(self.docker.env, GOTRUE_JWT_SECRET='PRIVATE_NEW_KEY'))
        with self.assertRaisesRegex(names.SetupError, 'RUNNING_AUTH_DIFFERS_FROM_FILES'):
            self.apply(apply=True)
        self.assertEqual(self.docker.override.read_bytes(), self.original)
        self.assertEqual(self.docker.up_calls, 0)

    def test_unexpected_auth_version_is_read_only_failure(self):
        self.docker.auth['Config']['Image'] = 'supabase/gotrue:vNEXT'
        with self.assertRaisesRegex(names.SetupError, 'AUTH_VERSION_REQUIRES_REVIEW'):
            self.apply(apply=True)
        self.assertEqual(self.docker.override.read_bytes(), self.original)


if __name__ == '__main__':
    unittest.main()
