#!/usr/bin/env python3
"""Decrypt a KEYNEST .tar.age backup locally; never connects to a database.

Python 3.9+, age, and (only with --sql) pg_restore are required.
Example:
  python3 scripts/decrypt-backup.py backup.tar.age --key recovery.agekey --output backup-view --sql
"""

import argparse
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile


FILES = {"database.dump", "roles.sql", "contents.list", "manifest.json", "SHA256SUMS"}
DATA_FILES = FILES - {"SHA256SUMS"}


def sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for block in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def executable(value):
    found = shutil.which(value)
    if not found:
        raise ValueError(f"Tool not found: {value}. Install it or supply its full path.")
    return found


def check_download(archive, marker):
    if not marker.is_file():
        raise ValueError(f"Completion marker not found: {marker}")
    metadata = json.loads(marker.read_text(encoding="utf-8"))
    expected = metadata.get("sha256", "")
    if not isinstance(expected, str) or not re.fullmatch(r"[0-9a-fA-F]{64}", expected):
        raise ValueError("COMPLETE.json has no valid SHA-256 checksum.")
    if not hmac.compare_digest(sha256(archive), expected.lower()):
        raise ValueError("Encrypted backup checksum mismatch. Download the backup again.")


def extract_backup(archive, output):
    # These backups contain exactly five flat regular files. Never extract paths,
    # links, devices, duplicates or unexpected files from an arbitrary tar archive.
    seen = set()
    with tarfile.open(archive, mode="r|") as bundle:
        for member in bundle:
            if member.name not in FILES or not member.isfile() or member.name in seen:
                raise ValueError("Unexpected, duplicate or unsafe entry in the backup archive.")
            seen.add(member.name)
            source = bundle.extractfile(member)
            if source is None:
                raise ValueError("Cannot read backup archive entry.")
            with source, (output / member.name).open("xb") as target:
                shutil.copyfileobj(source, target, length=1024 * 1024)
    if seen != FILES:
        raise ValueError("Incomplete KEYNEST archive: required files are missing.")


def check_contents(output):
    checked = set()
    for line in (output / "SHA256SUMS").read_text(encoding="ascii").splitlines():
        match = re.fullmatch(r"([0-9a-fA-F]{64}) [ *](.+)", line)
        if not match:
            raise ValueError("Invalid SHA256SUMS entry.")
        expected, name = match.groups()
        if name not in DATA_FILES or name in checked:
            raise ValueError("Unexpected or duplicate SHA256SUMS entry.")
        if not hmac.compare_digest(sha256(output / name), expected.lower()):
            raise ValueError(f"Decrypted file checksum mismatch: {name}")
        checked.add(name)
    if checked != DATA_FILES:
        raise ValueError("SHA256SUMS does not cover all required files.")


def decrypt(args):
    archive = args.archive.expanduser().resolve(strict=True)
    key = args.key.expanduser().resolve(strict=True)
    output = args.output.expanduser().absolute()
    if not archive.is_file() or not key.is_file():
        raise ValueError("Archive and identity key must be files.")
    if output.exists() or output.is_symlink():
        raise ValueError("Output already exists. Choose a NEW output directory.")
    if not output.parent.is_dir():
        raise ValueError("The parent of the output directory must already exist.")
    age = executable(args.age_bin)
    pg_restore = executable(args.pg_restore) if args.sql else None
    marker = args.complete.expanduser().resolve() if args.complete else archive.with_name("COMPLETE.json")
    if args.complete or marker.exists():
        check_download(archive, marker)
        print("Encrypted backup SHA-256: OK", flush=True)
    else:
        print("No COMPLETE.json found: download checksum skipped; age and internal checks still apply.", flush=True)

    # Staging lives beside the requested destination. Its permissions are private
    # on Unix; on Windows choose a folder private to your Windows account.
    with tempfile.TemporaryDirectory(prefix=".keynest-decrypt-", dir=output.parent) as temporary:
        work = Path(temporary)
        plain = work / "backup.tar"
        extracted = work / "extracted"
        extracted.mkdir(mode=0o700)
        print("Decrypting with age...", flush=True)
        # No shell, secrets in arguments, or database connection options.
        # Do not process unauthenticated partial plaintext if age fails.
        subprocess.run([age, "--decrypt", "--identity", str(key), "--output", str(plain), str(archive)], check=True)
        extract_backup(plain, extracted)
        check_contents(extracted)
        print("Decrypted file checksums: OK", flush=True)
        if pg_restore:
            print("Exporting SQL locally (no database connection)...", flush=True)
            subprocess.run([pg_restore, "--file", str(extracted / "database-readable.sql"),
                            str(extracted / "database.dump")], check=True)
        # Reserve a new destination, then move only our verified files into it.
        output.mkdir(mode=0o700)
        for item in extracted.iterdir():
            item.rename(output / item.name)
    print(f"Done: {output}")
    print("SQL: database-readable.sql" if args.sql else "Database: database.dump (use --sql to also export readable SQL).")


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("archive", type=Path, help="Downloaded .tar.age backup")
    parser.add_argument("--key", type=Path, required=True, help="Original private recovery.agekey identity")
    parser.add_argument("--output", type=Path, required=True, help="NEW private directory for decrypted files")
    parser.add_argument("--complete", type=Path, help="Completion JSON; default: COMPLETE.json beside the archive, if present")
    parser.add_argument("--sql", action="store_true", help="Also export database-readable.sql using pg_restore")
    parser.add_argument("--age-bin", default="age", help="age executable name or full path")
    parser.add_argument("--pg-restore", default="pg_restore", help="pg_restore executable name or full path")
    args = parser.parse_args()
    os.umask(0o077)
    try:
        decrypt(args)
    except (OSError, ValueError, tarfile.TarError, subprocess.CalledProcessError) as error:
        print(f"Failed: {error}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("Cancelled.", file=sys.stderr)
        return 130
    return 0


if __name__ == "__main__":
    sys.exit(main())
