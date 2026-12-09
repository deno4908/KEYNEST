#!/usr/bin/env bash
# Offline regression tests: fake PostgreSQL and Drive, real tar/age/SHA-256.
set -euo pipefail
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
for tool in age age-keygen python3; do
  command -v "$tool" >/dev/null || { echo "Test dependency is missing: $tool" >&2; exit 1; }
done
test_root=$(mktemp -d)
trap 'rm -rf -- "$test_root"' EXIT
mkdir -p "$test_root/bin" "$test_root/config" "$test_root/state" "$test_root/drive"
export MOCK_DRIVE_ROOT="$test_root/drive" MOCK_FAILURE=''
age-keygen -o "$test_root/identity" 2>/dev/null
recipient=$(age-keygen -y "$test_root/identity")
cat > "$test_root/config/backup.conf" <<CONF
AGE_RECIPIENT=$recipient
RCLONE_DEST='gdrive:KEYNEST-Backups/database'
STATE_DIR='$test_root/state'
RCLONE_CONFIG='$test_root/config/rclone.conf'
PG_BIN_DIR=''
PGSSLROOTCERT='$test_root/config/root.crt'
LOCAL_RETENTION_DAYS=7
MIN_FREE_MB=1
CONF
cat > "$test_root/config/database.conf" <<'CONF'
PGHOST=mock.pooler.supabase.invalid
PGPORT=5432
PGDATABASE=postgres
PGUSER=postgres.mock
CONF
printf 'mock:5432:postgres:postgres.mock:not-a-real-password\n' > "$test_root/config/pgpass"
printf 'offline test CA; no network connection\n' > "$test_root/config/root.crt"
printf '[gdrive]\ntype = drive\n' > "$test_root/config/rclone.conf"
chmod 600 "$test_root/config/pgpass" "$test_root/config/rclone.conf"
cat > "$test_root/bin/mock-command" <<'MOCK'
#!/usr/bin/env bash
set -euo pipefail
tool=$(basename -- "$0")
[[ "$PGSSLMODE" == verify-full && -r "$PGSSLROOTCERT" ]] || exit 88
case "$tool" in
  psql) printf '170006\n' ;;
  pg_dump)
    if [[ ${1:-} == --version ]]; then
      if [[ "$MOCK_FAILURE" == old-client ]]; then printf 'pg_dump (PostgreSQL) 16.4\n'; else printf 'pg_dump (PostgreSQL) 17.6\n'; fi
      exit 0
    fi
    for argument in "$@"; do
      [[ "$argument" != --schema* && "$argument" != --table* && "$argument" != --exclude* ]] || exit 81
      if [[ "$argument" == --file=* ]]; then printf 'PGDMP mock full database\n' > "${argument#--file=}"; fi
    done
    [[ "$MOCK_FAILURE" != dump ]] || exit 9
    ;;
  pg_dumpall)
    [[ "$MOCK_FAILURE" != roles ]] || exit 10
    for argument in "$@"; do
      if [[ "$argument" == --file=* ]]; then printf 'CREATE ROLE mock_role;\n' > "${argument#--file=}"; fi
    done
    ;;
  pg_restore)
    if [[ ${1:-} == --list ]]; then
      printf '1; 0 0 TABLE DATA auth users postgres\n2; 0 0 TABLE DATA public profiles postgres\n3; 0 0 TABLE DATA public orders postgres\n'
      [[ "$MOCK_FAILURE" == missing-table ]] || printf '4; 0 0 TABLE DATA public inventory postgres\n'
    else
      [[ "$MOCK_FAILURE" != invalid-archive ]] || exit 11
    fi
    ;;
  rclone)
    operation=$1
    source=$2
    [[ "$MOCK_FAILURE" != upload || "$operation" != copyto ]] || exit 12
    if [[ "$operation" == copyto ]]; then
      destination=$3
      [[ "$MOCK_FAILURE" != marker || "$destination" != */COMPLETE.json ]] || exit 13
      destination="$MOCK_DRIVE_ROOT/${destination#*:}"
      mkdir -p -- "$(dirname -- "$destination")"
      cp -- "$source" "$destination"
    elif [[ "$operation" == cat ]]; then
      [[ "$MOCK_FAILURE" != download ]] || exit 14
      if [[ "$MOCK_FAILURE" == checksum ]]; then printf 'corrupt bytes'; else cat -- "$MOCK_DRIVE_ROOT/${source#*:}"; fi
    else
      exit 82
    fi
    ;;
  stat) printf '600\n' ;; # Windows ACLs do not map to Unix mode bits.
  flock) [[ "$MOCK_FAILURE" != locked ]] || exit 1 ;;
esac
MOCK
for command in psql pg_dump pg_dumpall pg_restore rclone stat flock; do
  cp -- "$test_root/bin/mock-command" "$test_root/bin/$command"
  chmod +x "$test_root/bin/$command"
done
export PATH="$test_root/bin:$PATH"
run_backup() { bash "$script_dir/backup.sh" "$test_root/config/backup.conf" > "$test_root/output" 2>&1; }
assert_clean() { [[ -z "$(find "$test_root/state/work" -mindepth 1 -print -quit)" ]]; }
mkdir -p "$test_root/state/work/run.abandoned" "$test_root/state/archives"
printf 'orphan plaintext' > "$test_root/state/work/run.abandoned/database.dump"
printf 'orphan partial' > "$test_root/state/archives/keynest-db-abandoned.tar.age.partial"
run_backup || { cat "$test_root/output"; exit 1; }
assert_clean
[[ ! -e "$test_root/state/archives/keynest-db-abandoned.tar.age.partial" ]]
[[ -s "$test_root/state/last-success.json" ]]
first_success=$(sha256sum "$test_root/state/last-success.json")
first_archive=$(find "$test_root/state/archives" -type f -name '*.tar.age' -print -quit)
mkdir "$test_root/restored"
age --decrypt --identity "$test_root/identity" "$first_archive" | tar -xf - -C "$test_root/restored"
(cd "$test_root/restored" && sha256sum -c SHA256SUMS)
[[ -s "$test_root/restored/database.dump" && -s "$test_root/restored/roles.sql" ]]
[[ $(find "$test_root/drive" -name COMPLETE.json | wc -l) -eq 1 ]]
printf 'ok: full dump is encrypted, downloaded, verified, marked complete, and decrypts correctly\n'

# Retention must run only after a successful verified upload.
printf 'previous encrypted backup' > "$test_root/state/archives/keynest-db-old.tar.age"
touch -t 200001010000 "$test_root/state/archives/keynest-db-old.tar.age"
for failure in old-client dump roles missing-table invalid-archive upload download checksum marker; do
  export MOCK_FAILURE=$failure
  if run_backup; then echo "Expected failure: $failure"; exit 1; fi
  assert_clean
  [[ -s "$test_root/state/last-failure.json" ]]
  [[ -f "$test_root/state/archives/keynest-db-old.tar.age" ]]
  [[ "$(sha256sum "$test_root/state/last-success.json")" == "$first_success" ]]
  [[ $(find "$test_root/drive" -name COMPLETE.json | wc -l) -eq 1 ]]
  [[ -z "$(find "$test_root/state/archives" -name '*.partial' -print -quit)" ]]
  printf 'ok: %s failure keeps previous success and removes temporary plaintext\n' "$failure"
done
export MOCK_FAILURE=locked
if run_backup; then echo 'Expected lock failure'; exit 1; fi
[[ "$(sha256sum "$test_root/state/last-success.json")" == "$first_success" ]]
printf 'ok: concurrent invocation is refused\n'

export MOCK_FAILURE=''
run_backup || { cat "$test_root/output"; exit 1; }
assert_clean
[[ ! -e "$test_root/state/archives/keynest-db-old.tar.age" ]]
[[ $(find "$test_root/drive" -name COMPLETE.json | wc -l) -eq 2 ]]
printf 'ok: successful upload prunes only expired local encrypted backups\n'
grep -Fx 'OnCalendar=*-*-* 03:00:00 Asia/Ho_Chi_Minh' "$script_dir/keynest-backup.timer"
grep -Fx 'Persistent=true' "$script_dir/keynest-backup.timer"
printf 'Backup regression checks passed. No live PostgreSQL or Google Drive was contacted.\n'
