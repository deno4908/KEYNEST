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
        # Real age, mocked pg_restore: verify file-only invocation without a DB.
        real_run = subprocess.run
        commands = []
        def run(command, **kwargs):
            if "--decrypt" in command:
                return real_run(command, **kwargs)
            commands.append(command)
            self.assertEqual(command[1], "--file")
            self.assertEqual(len(command), 4)
            Path(command[2]).write_text("-- test SQL\n", encoding="utf-8")
            return subprocess.CompletedProcess(command, 0)
        with patch.object(helper, "executable", side_effect=lambda value: self.age if value == self.age else "mock-pg-restore"), patch.object(helper.subprocess, "run", side_effect=run):
            self.decrypt()
        self.assertEqual(len(commands), 1)
        self.assertTrue((self.args.output / "database-readable.sql").is_file())


if __name__ == "__main__":
    unittest.main()
