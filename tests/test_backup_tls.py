"""Exercise TLS setup failure handling with simulated root, libpq and services.

No database, Google Drive, root privileges or live /etc configuration is used.
"""
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
BASH = ("C:/Program Files/Git/bin/bash.exe" if os.name == "nt" else shutil.which("bash"))


def unix(path):
    value = Path(path).resolve().as_posix()
    return f"/{value[0].lower()}{value[2:]}" if os.name == "nt" else value


@unittest.skipUnless(BASH and Path(BASH).is_file(), "Bash is required")
class ConfigureTlsTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="keynest-tls-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.bin = self.root / "bin"
        self.config = self.root / "config"
        self.state = self.root / "state"
        for folder in (self.bin, self.config, self.state):
            folder.mkdir()
        self.ca = self.root / "downloaded.crt"
        self.ca.write_text("PUBLIC TEST CA\n")
        self.conf = self.config / "backup.conf"
        self.conf.write_text(
            f"PG_BIN_DIR='{unix(self.bin)}'\nSTATE_DIR='{unix(self.state)}'\n"
            "AGE_RECIPIENT=age1existing\nPGSSLROOTCERT=/old/ca.crt\n"
            "export PGSSLROOTCERT=/duplicate/old.crt\n"
        )
        (self.config / "database.conf").write_text(
            "PGHOST=mock.pooler.supabase.invalid\nPGPORT=5432\nPGDATABASE=postgres\nPGUSER=postgres.mock\n"
        )
        self.pgpass = self.config / "pgpass"
        self.pgpass.write_text("PRIVATE TEST PASSWORD - NEVER PRINT\n")
        self.original = self.conf.read_bytes()
        source = (ROOT / "deploy/backup/configure-tls.sh").read_text(encoding="utf-8")
        # Remap only root/environment boundaries; exercise the production body.
        self.assertIn('[[ $EUID -eq 0 ]]', source)
        source = source.replace('[[ $EUID -eq 0 ]]', 'true')
        source = source.replace('config_dir=/etc/keynest-backup', f"config_dir='{unix(self.config)}'")
        source = source.replace('/root/keynest-before-backup-tls.', f'{unix(self.root)}/before.')
        self.script = self.root / "configure-tls.sh"
        self.script.write_text(source, encoding="utf-8", newline="\n")
        self.mock("stat", 'if [[ $2 == %u ]]; then echo 0; else echo 640; fi')
        self.mock("systemctl", 'exit 1')
        self.mock("flock", f'[[ ! -e "{unix(self.root)}/locked" ]]')
        self.mock("chown", 'exit 0')
        if os.name == 'nt':
            self.mock("python3", f'exec "{Path(sys.executable).as_posix()}" "$@"')
        self.mock("install", 'shift 4; exec /usr/bin/install "$@"')
        self.mock("openssl", f'''[[ ! -e "{unix(self.root)}/bad-ca" ]] || exit 1
if [[ "$*" == *'-text'* ]]; then echo 'CA:TRUE'; fi''')
        self.mock("runuser", '[[ "$1 $2 $3" == "-u keynest-backup --" ]] || exit 91\nshift 3\nexec "$@"')
        self.mock("psql", f'''[[ $PGSSLMODE == verify-full && -r $PGSSLROOTCERT ]] || exit 92
[[ $PGOPTIONS == '-c default_transaction_read_only=on' && -z ${{PGPASSWORD:-}} ]] || exit 93
[[ "$*" == *--no-password* && "$*" == *--no-psqlrc* && "$*" == *SELECT* ]] || exit 94
[[ ! -e "{unix(self.root)}/login-failed" ]] || {{ echo 'TLS connection rejected' >&2; exit 2; }}
# Simulate a pooler that ignores PGOPTIONS. Only an explicit read-only SQL
# transaction establishes the setting this check is intended to verify.
if [[ "$*" == *'BEGIN READ ONLY;'* && "$*" == *"current_setting('transaction_read_only')"* && "$*" == *--quiet* ]]; then
  if [[ -e "{unix(self.root)}/bad-response" ]]; then
    printf 'BEGIN\\n17.11|on\\nCOMMIT\\n'
  elif [[ -e "{unix(self.root)}/writable" ]]; then
    printf '17.11|off\\n'
  else
    printf '17.11|on\\n'
  fi
else
  printf '17.11|off\\n'
fi''')

    def mock(self, name, body):
        path = self.bin / name
        path.write_text('#!/bin/bash\nset -euo pipefail\n' + body + '\n', newline="\n")
        path.chmod(0o755)

    def run_setup(self):
        return subprocess.run(
            [BASH, '-c', 'export PATH="$1:$PATH"; bash "$2" "$3"', '--',
             unix(self.bin), unix(self.script), unix(self.ca)],
            text=True, capture_output=True, timeout=30,
        )

    def assert_unchanged(self, result):
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(self.conf.read_bytes(), self.original)
        self.assertFalse((self.config / 'supabase-ca.crt').exists())
        self.assertFalse(list(self.config.glob('.supabase-ca.*')))
        self.assertNotIn('PRIVATE TEST PASSWORD', result.stdout + result.stderr)

    def test_verified_login_installs_ca_and_preserves_credentials(self):
        result = self.run_setup()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn('KEYNEST_BACKUP_TLS_READY', result.stdout)
        self.assertEqual((self.config / 'supabase-ca.crt').read_bytes(), self.ca.read_bytes())
        content = self.conf.read_text()
        self.assertEqual(content.count('PGSSLROOTCERT='), 1)
        self.assertIn('AGE_RECIPIENT=age1existing', content)
        self.assertEqual(self.pgpass.read_text(), 'PRIVATE TEST PASSWORD - NEVER PRINT\n')
        self.assertNotIn('PRIVATE TEST PASSWORD', result.stdout + result.stderr)
        backups = list(self.root.glob('before.*/backup.conf'))
        self.assertEqual(len(backups), 1)
        self.assertEqual(backups[0].read_bytes(), self.original)

    def test_failed_connection_preserves_old_configuration(self):
        (self.root / 'login-failed').touch()
        result = self.run_setup()
        self.assert_unchanged(result)
        self.assertIn('Verified connection failed', result.stderr)

    def test_invalid_ca_preserves_old_configuration(self):
        (self.root / 'bad-ca').touch()
        result = self.run_setup()
        self.assert_unchanged(result)
        self.assertIn('Invalid CA', result.stderr)

    def test_running_backup_prevents_tls_change(self):
        (self.root / 'locked').touch()
        result = self.run_setup()
        self.assert_unchanged(result)
        self.assertIn('Another backup is running', result.stderr)

    def test_transaction_pooler_is_refused(self):
        path = self.config / 'database.conf'
        path.write_text(path.read_text().replace('PGPORT=5432', 'PGPORT=6543'))
        result = self.run_setup()
        self.assert_unchanged(result)
        self.assertIn('Session pooler on port 5432', result.stderr)

    def test_writable_transaction_is_refused(self):
        (self.root / 'writable').touch()
        result = self.run_setup()
        self.assert_unchanged(result)
        self.assertIn('Unexpected database response', result.stderr)

    def test_extra_output_is_refused(self):
        (self.root / 'bad-response').touch()
        result = self.run_setup()
        self.assert_unchanged(result)
        self.assertIn('Unexpected database response', result.stderr)


if __name__ == '__main__':
    unittest.main()
