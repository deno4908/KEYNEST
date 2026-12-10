#!/usr/bin/env python3
"""Open a KEYNEST .age backup into a new local folder.

Simple usage: python scripts/decrypt-backup.py
Or: python scripts/decrypt-backup.py backup.tar.age --key recovery.agekey
The first command asks for the backup and key FILE paths, then exports full SQL.
Requires Python 3.9+, age and pg_restore 17+. Windows x64 can fetch the official
PostgreSQL portable tools automatically once; no database server is installed.
Guide: deploy/decrypt-selfhost-backup.md. No database connection is made.
"""

import argparse
import hashlib
import hmac
import json
import os
from pathlib import Path
import platform
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request
import zipfile


FILES = {"database.dump", "roles.sql", "contents.list", "manifest.json", "SHA256SUMS"}
DATA_FILES = FILES - {"SHA256SUMS"}
SELFHOST_FILES = FILES | {"storage.tar.gz", "configuration.tar.gz", "web.env.age"}
# Official Windows archive, pinned to the publisher's SHA-256:
# https://www.enterprisedb.com/download-postgresql-binaries
# https://get.enterprisedb.com/postgresql/postgresql-17.12-3-windows-x64-binaries.zip.sha256
PG_RELEASE = '17.12-3'
PG_URL = 'https://get.enterprisedb.com/postgresql/postgresql-' + PG_RELEASE + '-windows-x64-binaries.zip'
PG_SHA256 = '6ae2465747d38647b156ad2465b16a3e463e88e4b22bd8e154333144c7b04ef4'


def backup_file(name):
    return name in SELFHOST_FILES or re.fullmatch(r'databases/[A-Za-z_][A-Za-z0-9_-]{0,62}\.dump', name) is not None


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


def input_path(label, default=None):
    """Accept a pasted/dragged path, including Windows paths wrapped in quotes."""
    value = input(label + (f" [{default}]" if default else "") + ": ").strip()
    if not value and default is not None:
        return default
    if len(value) >= 2 and value[0] == value[-1] and value[0] in ('\"', "'"):
        value = value[1:-1]
    if not value:
        raise ValueError("A file path is required. Enter the path, not the key contents.")
    return Path(value).expanduser()


def default_output(archive):
    name = archive.name
    for suffix in ('.age', '.tar'):
        if name.lower().endswith(suffix):
            name = name[:-len(suffix)]
    base = archive.with_name((name or 'backup') + '-decrypted')
    output, number = base, 2
    while output.exists() or output.is_symlink():
        output = base.with_name(f'{base.name}-{number}')
        number += 1
    return output


def find_age():
    found = shutil.which('age')
    if found:
        return found
    script = Path(__file__).resolve()
    # Portable use: put the official age executable beside this Python file.
    # The repository's existing local binary also works without extra flags.
    filename = 'age.exe' if os.name == 'nt' else 'age'
    for candidate in (script.with_name(filename),
                      script.parent.parent / '.data/backup-test-tools/age/age' / filename):
        if candidate.is_file():
            return str(candidate)
    raise ValueError("age is missing. Put age.exe beside this script (Windows), install age on PATH, or use --age-bin. See deploy/decrypt-selfhost-backup.md.")


def pg_version(binary):
    try:
        result = subprocess.run([str(binary), '--version'], capture_output=True, text=True, timeout=15, check=True)
        match = re.search(r'\bpg_restore\s+\(PostgreSQL\)\s+(\d+)\.', result.stdout)
        return int(match[1]) if match else 0
    except (OSError, subprocess.SubprocessError):
        return 0


def pg_cache():
    local = Path(os.environ.get('LOCALAPPDATA') or Path.home() / '.cache')
    return local / 'KEYNEST' / 'backup-tools' / ('postgresql-' + PG_RELEASE)


def unpack_pg_tools(package, destination):
    if not hmac.compare_digest(sha256(package), PG_SHA256):
        raise ValueError('PostgreSQL download checksum mismatch. No downloaded program was executed.')
    with zipfile.ZipFile(package) as archive:
        members = [m for m in archive.infolist() if m.filename.startswith('pgsql/bin/') and
                   m.filename.count('/') == 2 and
                   (m.filename == 'pgsql/bin/pg_restore.exe' or m.filename.lower().endswith('.dll'))]
        names = [Path(m.filename).name for m in members]
        if 'pg_restore.exe' not in names or len(names) != len(set(names)):
            raise ValueError('Unexpected PostgreSQL tool package layout.')
        destination.mkdir(mode=0o700)
        for member, name in zip(members, names):
            with archive.open(member) as source, (destination / name).open('xb') as target:
                shutil.copyfileobj(source, target, length=1024 * 1024)


def install_pg_tools():
    if os.name != 'nt' or platform.machine().lower() not in ('amd64', 'x86_64'):
        raise ValueError('pg_restore 17+ is missing. Install PostgreSQL client tools or use --pg-restore PATH. '
                         'Use --no-sql if you only need the original backup files.')
    target = pg_cache()
    if target.exists() or target.is_symlink():
        raise ValueError(f'Cached PostgreSQL tools did not pass the version check: {target}. '
                         'Use --pg-restore with a working PostgreSQL 17+ executable.')
    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    print('Preparing pg_restore: downloading the official PostgreSQL Windows package (~370 MiB), once only.', flush=True)
    print('Only pg_restore and its DLLs are kept in your local tool cache. No database server is installed.', flush=True)
    with tempfile.TemporaryDirectory(prefix='.keynest-pg-', dir=target.parent) as temporary:
        work = Path(temporary)
        package = work / 'postgresql.zip'
        request = urllib.request.Request(PG_URL, headers={'User-Agent': 'KEYNEST-Backup-Tools'})
        count, last_progress = 0, time.monotonic()
        with urllib.request.urlopen(request, timeout=60) as response, package.open('xb') as output:
            while True:
                block = response.read(1024 * 1024)
                if not block:
                    break
                count += len(block)
                if count > 512 * 1024 * 1024:
                    raise ValueError('PostgreSQL download exceeds the expected package size.')
                output.write(block)
                if time.monotonic() - last_progress >= 10:
                    print(f'PostgreSQL download: {count // (1024 * 1024)} MiB...', flush=True)
                    last_progress = time.monotonic()
        portable = work / 'tools'
        unpack_pg_tools(package, portable)
        if pg_version(portable / 'pg_restore.exe') < 17:
            raise ValueError('The verified PostgreSQL tools could not start. Install PostgreSQL Command Line Tools and retry.')
        portable.rename(target)
    print('PostgreSQL tool checksum and version: OK. Future runs reuse the cached tool.', flush=True)
    return str(target / 'pg_restore.exe')


def find_pg_restore(requested=None):
    if requested:
        binary = executable(requested)
        if pg_version(binary) < 17:
            raise ValueError('The selected pg_restore must be a working PostgreSQL 17+ version.')
        return binary
    script = Path(__file__).resolve()
    filename = 'pg_restore.exe' if os.name == 'nt' else 'pg_restore'
    candidates = [shutil.which('pg_restore'), script.with_name(filename),
                  script.parent / 'postgresql' / 'bin' / filename, pg_cache() / filename]
    if os.name == 'nt':
        installed = Path(os.environ.get('ProgramFiles', 'C:/Program Files')) / 'PostgreSQL'
        candidates += sorted(installed.glob('*/bin/pg_restore.exe'),
                             key=lambda p: tuple(map(int, re.findall(r'\d+', p.parent.parent.name))) or (0,), reverse=True)
    else:
        candidates += sorted(Path('/usr/lib/postgresql').glob('*/bin/pg_restore'),
                             key=lambda p: tuple(map(int, re.findall(r'\d+', p.parent.parent.name))) or (0,), reverse=True)
    for candidate in candidates:
        if candidate and Path(candidate).is_file() and pg_version(candidate) >= 17:
            return str(candidate)
    return install_pg_tools()


def export_sql(pg_restore, folder):
    print('Exporting full database structure and data to SQL locally...', flush=True)
    subprocess.run([pg_restore, '--file', str(folder / 'database-readable.sql'),
                    str(folder / 'database.dump')], check=True)
    for extra in sorted((folder / 'databases').glob('*.dump')):
        subprocess.run([pg_restore, '--file', str(extra.with_name(extra.stem + '-readable.sql')), str(extra)], check=True)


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
    # Allow both the legacy five-file Cloud archive and the version-2 self-host
    # archive. Nested configuration/Storage tars remain packed; never extract
    # arbitrary paths, links/devices or apply their ownership to the live host.
    seen = set()
    with tarfile.open(archive, mode="r|") as bundle:
        for member in bundle:
            if not backup_file(member.name) or not member.isfile() or member.name in seen or len(seen) >= 512:
                raise ValueError("Unexpected, duplicate or unsafe entry in the backup archive.")
            seen.add(member.name)
            source = bundle.extractfile(member)
            if source is None:
                raise ValueError("Cannot read backup archive entry.")
            destination = output / member.name
            destination.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            with source, destination.open("xb") as target:
                shutil.copyfileobj(source, target, length=1024 * 1024)
    if seen == FILES:
        return 1
    if not SELFHOST_FILES.issubset(seen):
        raise ValueError("Incomplete KEYNEST archive: required files are missing.")
    manifest = json.loads((output / 'manifest.json').read_text(encoding='utf-8'))
    databases = manifest.get('databases')
    if manifest.get('format') != 2 or manifest.get('purpose') != 'keynest_selfhost_recovery' or not isinstance(databases, list):
        raise ValueError('Invalid self-host recovery manifest.')
    if not databases or any(not isinstance(name, str) or re.fullmatch(r'[A-Za-z_][A-Za-z0-9_-]{0,62}', name) is None for name in databases) or len(set(databases)) != len(databases) or 'postgres' not in databases:
        raise ValueError('Invalid self-host database list.')
    expected = SELFHOST_FILES | {f'databases/{name}.dump' for name in databases if name != 'postgres'}
    if seen != expected:
        raise ValueError('Incomplete self-host archive: database list does not match its files.')
    return 2


def check_contents(output):
    data_files = {p.relative_to(output).as_posix() for p in output.rglob('*') if p.is_file() and p.name != 'SHA256SUMS'}
    checked = set()
    for line in (output / "SHA256SUMS").read_text(encoding="ascii").splitlines():
        match = re.fullmatch(r"([0-9a-fA-F]{64}) [ *](.+)", line)
        if not match:
            raise ValueError("Invalid SHA256SUMS entry.")
        expected, name = match.groups()
        if name not in data_files or not backup_file(name) or name in checked:
            raise ValueError("Unexpected or duplicate SHA256SUMS entry.")
        if not hmac.compare_digest(sha256(output / name), expected.lower()):
            raise ValueError(f"Decrypted file checksum mismatch: {name}")
        checked.add(name)
    if checked != data_files:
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
    pg_restore = find_pg_restore(args.pg_restore) if args.sql else None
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
        version = extract_backup(plain, extracted)
        check_contents(extracted)
        print("Decrypted file checksums: OK", flush=True)
        print('Backup format: ' + ('self-host v2 (database + Storage + configuration)' if version == 2 else 'Cloud v1'), flush=True)
        if pg_restore:
            export_sql(pg_restore, extracted)
        if getattr(args, 'decrypt_web_env', False):
            if version != 2:
                raise ValueError('--decrypt-web-env requires a self-host v2 backup.')
            subprocess.run([age, '--decrypt', '--identity', str(key), '--output', str(extracted / 'web.env'),
                            str(extracted / 'web.env.age')], check=True)
        # Reserve a new destination, then move only our verified files into it.
        output.mkdir(mode=0o700)
        for item in extracted.iterdir():
            item.rename(output / item.name)
    print(f"Done: {output}")
    print("Full database SQL: database-readable.sql" if args.sql else "Database: database.dump (--no-sql selected).")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("archive", nargs='?', type=Path, help="Backup .age file; asks if omitted")
    parser.add_argument("--key", type=Path, help="Original private .agekey file; asks if omitted")
    parser.add_argument("--output", type=Path, help="Optional NEW output folder; default: <backup>-decrypted")
    parser.add_argument("--complete", type=Path, help="Completion JSON; default: COMPLETE.json beside the archive, if present")
    sql_options = parser.add_mutually_exclusive_group()
    sql_options.add_argument('--sql', dest='sql', action='store_true', default=True,
                             help='Export full readable SQL (default; kept for older commands)')
    sql_options.add_argument('--no-sql', dest='sql', action='store_false', help='Only decrypt the original backup files')
    parser.add_argument('--decrypt-web-env', action='store_true', help='Also decrypt the nested web.env.age into web.env (contains secrets; self-host v2 only)')
    parser.add_argument("--age-bin", help="Optional age executable path; otherwise detected automatically")
    parser.add_argument("--pg-restore", help="Optional PostgreSQL 17+ pg_restore path; otherwise detected/prepared automatically")
    args = parser.parse_args(argv)
    os.umask(0o077)
    try:
        if args.archive is None:
            args.archive = input_path('File backup .age')
        if args.key is None:
            candidates = (args.archive.expanduser().parent / 'recovery.agekey',
                          Path.home() / 'KEYNEST-Recovery-Private/recovery.agekey')
            default = next((p for p in candidates if p.is_file()), None)
            args.key = input_path('File khoa goc .agekey (khong dan noi dung key)', default)
        args.output = args.output or default_output(args.archive.expanduser())
        args.age_bin = args.age_bin or find_age()
        decrypt(args)
    except (OSError, ValueError, EOFError, tarfile.TarError, zipfile.BadZipFile, subprocess.CalledProcessError) as error:
        print(f"Failed: {error}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("Cancelled.", file=sys.stderr)
        return 130
    return 0


if __name__ == "__main__":
    sys.exit(main())
