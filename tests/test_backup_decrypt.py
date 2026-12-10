"""Offline tests with real age encryption; uses generated test keys/data only.

Run: python -m unittest discover -s tests -p test_backup_decrypt.py
Set KEYNEST_TEST_AGE_BIN if age is not on PATH (age-keygen must be beside it).
"""
import argparse
import contextlib
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import unittest
from unittest.mock import patch
import zipfile


spec = importlib.util.spec_from_file_location("decrypt_backup", Path(__file__).resolve().parents[1] / "scripts/decrypt-backup.py")
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)


class BackupDecryptTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix="keynest-backup-test-")
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)
        self.age = shutil.which(os.environ.get("KEYNEST_TEST_AGE_BIN", "age"))
        if not self.age:
            self.fail("Install age or set KEYNEST_TEST_AGE_BIN to run these tests.")
        self.keygen = str(Path(self.age).with_name("age-keygen.exe" if os.name == "nt" else "age-keygen"))
        self.key = self.root / "test.agekey"
        subprocess.run([self.keygen, "-o", str(self.key)], check=True, capture_output=True)
        self.recipient = subprocess.check_output([self.keygen, "-y", str(self.key)], text=True).strip()
        self.contents = {name: f"TEST DATA ONLY: {name}\n".encode() for name in helper.DATA_FILES}
        self.contents["SHA256SUMS"] = "".join(
            f"{hashlib.sha256(value).hexdigest()}  {name}\n" for name, value in self.contents.items()
        ).encode()
        self.args = argparse.Namespace(archive=self.root / "backup.tar.age", key=self.key,
            output=self.root / "output", age_bin=self.age, sql=False, pg_restore="pg_restore", complete=None)

    def backup(self, extra=None, marker=True):
        plain = self.root / "test.tar"
        with tarfile.open(plain, "w") as bundle:
            for name, value in self.contents.items():
                entry = tarfile.TarInfo(name)
                entry.size = len(value)
                bundle.addfile(entry, io.BytesIO(value))
            if extra is not None:
                bundle.addfile(extra, io.BytesIO(b""))
        self.args.archive.unlink(missing_ok=True)
        subprocess.run([self.age, "-r", self.recipient, "-o", str(self.args.archive), str(plain)], check=True)
        if marker:
            (self.root / "COMPLETE.json").write_text(json.dumps({"sha256": helper.sha256(self.args.archive)}), encoding="utf-8")

    def decrypt(self):
        with contextlib.redirect_stdout(io.StringIO()):
            helper.decrypt(self.args)

    @contextlib.contextmanager
    def sql_tool(self, fail_at=None):
        real_run, commands = subprocess.run, []
        def run(command, **kwargs):
            if command[0] != 'mock-pg-restore':
                return real_run(command, **kwargs)
            commands.append(command)
            self.assertEqual(command[1], '--file')
            self.assertEqual(len(command), 4)
            Path(command[2]).write_text('-- test structure and data SQL\n', encoding='utf-8')
            if len(commands) == fail_at:
                raise subprocess.CalledProcessError(1, command)
            return subprocess.CompletedProcess(command, 0)
        with patch.object(helper, 'find_pg_restore', return_value='mock-pg-restore'), \
                patch.object(helper.subprocess, 'run', side_effect=run):
            yield commands

    def assert_no_plain_output(self):
        self.assertFalse(self.args.output.exists())
        self.assertEqual(list(self.root.glob(".keynest-decrypt-*")), [])

    def test_roundtrip_with_marker(self):
        self.backup()
        self.decrypt()
        self.assertEqual({p.name for p in self.args.output.iterdir()}, helper.FILES)
        self.assertEqual((self.args.output / "database.dump").read_bytes(), self.contents["database.dump"])

    def test_roundtrip_without_marker(self):
        self.backup(marker=False)
        self.decrypt()
        self.assertTrue((self.args.output / "database.dump").is_file())

    def test_one_file_command_creates_output_without_output_flag(self):
        self.backup()
        with self.sql_tool(), contextlib.redirect_stdout(io.StringIO()):
            result = helper.main([str(self.args.archive), '--key', str(self.key), '--age-bin', self.age])
        self.assertEqual(result, 0)
        self.assertEqual((self.root / 'backup-decrypted/database.dump').read_bytes(), self.contents['database.dump'])
        self.assertTrue((self.root / 'backup-decrypted/database-readable.sql').is_file())

    def test_interactive_paths_with_spaces_and_quotes_do_not_print_key_contents(self):
        self.args.archive = self.root / 'my backup.tar.age'
        self.backup()
        output = io.StringIO()
        with patch('builtins.input', side_effect=[f'"{self.args.archive}"', f'"{self.key}"']), \
                patch.object(helper, 'find_age', return_value=self.age), self.sql_tool(), contextlib.redirect_stdout(output):
            result = helper.main([])
        self.assertEqual(result, 0)
        self.assertTrue((self.root / 'my backup-decrypted/database.dump').is_file())
        self.assertNotIn('AGE-SECRET-KEY-', output.getvalue())

    def test_automatic_output_uses_a_new_folder_and_preserves_previous_files(self):
        self.backup()
        previous = self.root / 'backup-decrypted'
        previous.mkdir()
        (previous / 'keep.txt').write_text('preserve')
        # Press Enter to use the original key stored beside the backup.
        shutil.copyfile(self.key, self.root / 'recovery.agekey')
        with patch('builtins.input', return_value=''), self.sql_tool(), contextlib.redirect_stdout(io.StringIO()):
            result = helper.main([str(self.args.archive), '--age-bin', self.age])
        self.assertEqual(result, 0)
        self.assertEqual((previous / 'keep.txt').read_text(), 'preserve')
        self.assertTrue((self.root / 'backup-decrypted-2/database.dump').is_file())

    def selfhost_contents(self):
        self.contents = {name: ('PRIVATE FIXTURE '+name).encode() for name in helper.SELFHOST_FILES - {'SHA256SUMS'}}
        self.contents['databases/_supabase.dump'] = b'PRIVATE EXTRA DATABASE'
        self.contents['manifest.json'] = json.dumps({'format': 2, 'purpose': 'keynest_selfhost_recovery', 'databases': ['postgres', '_supabase']}).encode()
        self.contents['SHA256SUMS'] = ''.join(f'{hashlib.sha256(value).hexdigest()}  {name}\n' for name,value in self.contents.items()).encode()

    def test_selfhost_v2_preserves_all_databases_storage_and_configuration(self):
        self.selfhost_contents();self.backup();self.decrypt()
        for name,value in self.contents.items():self.assertEqual((self.args.output/name).read_bytes(),value)
        self.assertFalse((self.args.output/'web.env').exists())
        self.assertFalse((self.args.output/'storage').exists())

    def test_selfhost_v2_missing_database_hash_or_unsafe_extra_is_rejected(self):
        self.selfhost_contents();del self.contents['databases/_supabase.dump'];self.backup()
        with self.assertRaisesRegex(ValueError,'database list'):self.decrypt()
        self.assert_no_plain_output()
        self.selfhost_contents();self.contents['SHA256SUMS']=b'';self.backup()
        with self.assertRaisesRegex(ValueError,'cover all'):self.decrypt()
        self.assert_no_plain_output()
        self.selfhost_contents();entry=tarfile.TarInfo('databases/../../outside.dump');self.backup(extra=entry)
        with self.assertRaisesRegex(ValueError,'unsafe entry'):self.decrypt()
        self.assert_no_plain_output()

    def test_selfhost_v2_optionally_decrypts_nested_web_config_with_original_key(self):
        self.selfhost_contents()
        source=self.root/'web.env';source.write_text('FIXTURE_NOT_A_REAL_SECRET=1\n')
        encrypted=self.root/'web.env.age'
        subprocess.run([self.age,'-r',self.recipient,'-o',str(encrypted),str(source)],check=True)
        self.contents['web.env.age']=encrypted.read_bytes()
        self.contents['SHA256SUMS']=''.join(f'{hashlib.sha256(v).hexdigest()}  {k}\n' for k,v in self.contents.items() if k!='SHA256SUMS').encode()
        self.args.decrypt_web_env=True;self.backup();self.decrypt()
        self.assertEqual((self.args.output/'web.env').read_text(),source.read_text())

    def test_wrong_key_cleans_partial_plaintext(self):
        self.backup()
        wrong = self.root / "wrong.agekey"
        subprocess.run([self.keygen, "-o", str(wrong)], check=True, capture_output=True)
        self.args.key = wrong
        with self.assertRaises(subprocess.CalledProcessError):
            self.decrypt()
        self.assert_no_plain_output()

    def test_download_checksum_rejects_damage(self):
        self.backup()
        with self.args.archive.open("ab") as archive:
            archive.write(b"damaged")
        with self.assertRaisesRegex(ValueError, "checksum mismatch"):
            self.decrypt()
        self.assert_no_plain_output()

    def test_internal_checksum_rejects_damage(self):
        self.contents["database.dump"] = b"changed after checksum"
        self.backup()
        with self.assertRaisesRegex(ValueError, "checksum mismatch"):
            self.decrypt()
        self.assert_no_plain_output()

    def test_archive_rejects_paths_links_and_duplicates(self):
        for kind in ("path", "link", "duplicate"):
            with self.subTest(kind=kind):
                entry = tarfile.TarInfo("../escaped" if kind == "path" else "database.dump")
                if kind == "link":
                    entry.type = tarfile.SYMTYPE
                    entry.linkname = "../escaped"
                self.backup(extra=entry)
                with self.assertRaisesRegex(ValueError, "unsafe entry"):
                    self.decrypt()
                self.assert_no_plain_output()
                self.assertFalse((self.root / "escaped").exists())

    def test_archive_requires_all_files_and_hashes(self):
        del self.contents["roles.sql"]
        self.backup()
        with self.assertRaisesRegex(ValueError, "required files"):
            self.decrypt()
        self.assert_no_plain_output()

    def test_existing_output_is_preserved(self):
        self.backup()
        self.args.output.mkdir()
        saved = self.args.output / "keep.txt"
        saved.write_text("keep", encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "Output already exists"):
            self.decrypt()
        self.assertEqual(saved.read_text(encoding="utf-8"), "keep")

    def test_sql_export_uses_file_only_and_preserves_successful_output(self):
        self.backup()
        self.args.sql = True
        with self.sql_tool() as commands:
            self.decrypt()
        self.assertEqual(len(commands), 1)
        self.assertTrue((self.args.output / "database-readable.sql").is_file())

    def test_default_command_exports_main_and_extra_databases(self):
        self.selfhost_contents();self.backup()
        with self.sql_tool() as commands, contextlib.redirect_stdout(io.StringIO()):
            result = helper.main([str(self.args.archive), '--key', str(self.key), '--age-bin', self.age])
        self.assertEqual(result, 0)
        folder = self.root / 'backup-decrypted'
        self.assertTrue((folder / 'database-readable.sql').is_file())
        self.assertTrue((folder / 'databases/_supabase-readable.sql').is_file())
        self.assertEqual([Path(cmd[-1]).name for cmd in commands], ['database.dump', '_supabase.dump'])
        self.assertFalse((folder / 'web.env').exists())

    def test_no_sql_flag_skips_tool_discovery_and_keeps_original_archive_files(self):
        self.backup()
        with patch.object(helper, 'find_pg_restore', side_effect=AssertionError('Unexpected SQL tool lookup')), \
                contextlib.redirect_stdout(io.StringIO()):
            result = helper.main([str(self.args.archive), '--key', str(self.key), '--age-bin', self.age, '--no-sql'])
        self.assertEqual(result, 0)
        self.assertFalse((self.root / 'backup-decrypted/database-readable.sql').exists())

    def test_failed_extra_database_conversion_cleans_partial_outputs(self):
        self.selfhost_contents();self.backup();self.args.sql=True
        with self.sql_tool(fail_at=2), self.assertRaises(subprocess.CalledProcessError):
            self.decrypt()
        self.assert_no_plain_output()


class PostgresToolsTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory(prefix='keynest-tools-test-')
        self.addCleanup(self.directory.cleanup)
        self.root = Path(self.directory.name)

    def test_official_package_checksum_is_required_before_unpacking(self):
        package = self.root / 'untrusted.zip'
        package.write_bytes(b'NOT THE OFFICIAL PACKAGE')
        with self.assertRaisesRegex(ValueError, 'checksum mismatch'):
            helper.unpack_pg_tools(package, self.root / 'tools')
        self.assertFalse((self.root / 'tools').exists())

    def test_only_restore_program_and_adjacent_dlls_are_kept(self):
        package = self.root / 'fixture.zip'
        with zipfile.ZipFile(package, 'w') as archive:
            for name in ('pgsql/bin/pg_restore.exe', 'pgsql/bin/libpq.dll', 'pgsql/bin/postgres.exe',
                         'pgsql/bin/nested/unsafe.dll', 'pgsql/data/secret', '../escape.dll'):
                archive.writestr(name, b'FIXTURE ONLY')
        target = self.root / 'tools'
        with patch.object(helper, 'PG_SHA256', helper.sha256(package)):
            helper.unpack_pg_tools(package, target)
        self.assertEqual({p.name for p in target.iterdir()}, {'pg_restore.exe', 'libpq.dll'})
        self.assertFalse((self.root / 'escape.dll').exists())

    def test_cached_working_tool_is_reused_without_a_download(self):
        cache = self.root / 'cache'
        cache.mkdir()
        binary = cache / ('pg_restore.exe' if os.name == 'nt' else 'pg_restore')
        binary.write_bytes(b'FIXTURE ONLY')
        with patch.object(helper, 'pg_cache', return_value=cache), \
                patch.object(helper.shutil, 'which', return_value=None), \
                patch.object(helper, 'pg_version', side_effect=lambda p: 17 if Path(p) == binary else 0), \
                patch.object(helper, 'install_pg_tools', side_effect=AssertionError('Unexpected download')):
            self.assertEqual(helper.find_pg_restore(), str(binary))

    def test_explicit_old_tool_is_rejected_without_a_download(self):
        with patch.object(helper, 'executable', return_value='old-pg-restore'), \
                patch.object(helper, 'pg_version', return_value=16), \
                patch.object(helper, 'install_pg_tools', side_effect=AssertionError('Unexpected download')):
            with self.assertRaisesRegex(ValueError, '17\\+'):
                helper.find_pg_restore('old-pg-restore')

    @unittest.skipUnless(os.name == 'nt', 'Windows portable bootstrap only')
    def test_first_run_prepares_verified_tool_in_cache(self):
        package = self.root / 'package.zip'
        with zipfile.ZipFile(package, 'w') as archive:
            archive.writestr('pgsql/bin/pg_restore.exe', b'FIXTURE ONLY')
            archive.writestr('pgsql/bin/libpq.dll', b'FIXTURE DLL')
            archive.writestr('pgsql/bin/postgres.exe', b'UNUSED SERVER')
        target = self.root / 'cache' / 'postgresql-test'
        with patch.object(helper, 'pg_cache', return_value=target), \
                patch.object(helper.platform, 'machine', return_value='AMD64'), \
                patch.object(helper, 'PG_SHA256', helper.sha256(package)), \
                patch.object(helper.urllib.request, 'urlopen', return_value=io.BytesIO(package.read_bytes())) as download, \
                patch.object(helper, 'pg_version', return_value=17), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(helper.install_pg_tools(), str(target / 'pg_restore.exe'))
        self.assertEqual(download.call_args.args[0].full_url, helper.PG_URL)
        self.assertEqual({p.name for p in target.iterdir()}, {'pg_restore.exe', 'libpq.dll'})
        self.assertFalse(list(target.parent.glob('.keynest-pg-*')))

    @unittest.skipUnless(os.name == 'nt', 'Windows portable bootstrap only')
    def test_changed_download_is_rejected_before_running_a_program(self):
        target = self.root / 'cache' / 'postgresql-test'
        with patch.object(helper, 'pg_cache', return_value=target), \
                patch.object(helper.platform, 'machine', return_value='AMD64'), \
                patch.object(helper.urllib.request, 'urlopen', return_value=io.BytesIO(b'CHANGED DOWNLOAD')), \
                patch.object(helper, 'pg_version', side_effect=AssertionError('Unverified program executed')), \
                contextlib.redirect_stdout(io.StringIO()):
            with self.assertRaisesRegex(ValueError, 'checksum mismatch'):
                helper.install_pg_tools()
        self.assertFalse(target.exists())
        self.assertFalse(list(target.parent.glob('.keynest-pg-*')))


if __name__ == "__main__":
    unittest.main()
