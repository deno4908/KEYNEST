#!/usr/bin/env bash
set -Eeuo pipefail
umask 077

log() { printf '[%s] %s\n' "$(date -u +%FT%TZ)" "$*" >&2; }
die() { log "ERROR: $*"; exit 1; }

config_file=${1:-/etc/keynest-backup/backup.conf}
[[ $# -le 1 && -r "$config_file" ]] || die 'Usage: backup.sh [path/to/backup.conf]'
config_dir=$(cd -- "$(dirname -- "$config_file")" && pwd -P)
# Only the administrator may edit these shell configuration files.
# shellcheck source=/dev/null
source "$config_file"
[[ -r "$config_dir/database.conf" ]] || die 'Run configure-db.sh before the first backup.'
# shellcheck source=/dev/null
source "$config_dir/database.conf"

: "${PGHOST:?Missing PGHOST}" "${PGPORT:?Missing PGPORT}" "${PGDATABASE:?Missing PGDATABASE}" "${PGUSER:?Missing PGUSER}"
: "${AGE_RECIPIENT:?Missing AGE_RECIPIENT}" "${RCLONE_DEST:?Missing RCLONE_DEST}"
: "${STATE_DIR:?Missing STATE_DIR}" "${RCLONE_CONFIG:?Missing RCLONE_CONFIG}"
LOCAL_RETENTION_DAYS=${LOCAL_RETENTION_DAYS:-7}
MIN_FREE_MB=${MIN_FREE_MB:-512}
[[ "$PGHOST" =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]+$ ]] || die 'PGHOST must be the Supabase database/pooler hostname.'
if ! [[ "$PGPORT" =~ ^[0-9]{1,5}$ ]] || (( 10#$PGPORT < 1 || 10#$PGPORT > 65535 )); then die 'Invalid PGPORT.'; fi
[[ "$PGDATABASE" =~ ^[a-zA-Z_][a-zA-Z0-9_\$-]*$ ]] || die 'Invalid database name.'
[[ "$PGUSER" =~ ^[a-zA-Z0-9_.-]+$ ]] || die 'Invalid database user.'
[[ "$AGE_RECIPIENT" =~ ^age1[a-z0-9]+$ ]] || die 'Set a native age public recipient in backup.conf.'
[[ "$RCLONE_DEST" =~ ^[a-zA-Z0-9_-]+:.+ && "$RCLONE_DEST" != *$'\n'* && "$RCLONE_DEST" != *$'\r'* ]] || die 'Use a remote folder such as gdrive:KEYNEST-Backups/database.'
[[ "$LOCAL_RETENTION_DAYS" =~ ^[1-9][0-9]{0,3}$ ]] || die 'LOCAL_RETENTION_DAYS must be between 1 and 9999.'
[[ "$MIN_FREE_MB" =~ ^[1-9][0-9]{0,6}$ ]] || die 'Invalid MIN_FREE_MB.'
[[ "$STATE_DIR" = /* && "$STATE_DIR" != / && -d "$STATE_DIR" && ! -L "$STATE_DIR" ]] || die 'STATE_DIR must be an existing private absolute directory.'
STATE_DIR=$(cd -- "$STATE_DIR" && pwd -P)
if [[ -n ${PG_BIN_DIR:-} ]]; then export PATH="$PG_BIN_DIR:$PATH"; fi
for tool in psql pg_dump pg_dumpall pg_restore age rclone flock sha256sum tar python3 find df awk stat; do
  command -v "$tool" >/dev/null || die "Required command is missing: $tool"
done

export PGHOST PGPORT PGDATABASE PGUSER
export PGPASSFILE="$config_dir/pgpass"
# Verify both the certificate chain and the actual database/pooler hostname.
PGSSLROOTCERT=${PGSSLROOTCERT:-/etc/ssl/certs/ca-certificates.crt}
[[ -f "$PGSSLROOTCERT" && -r "$PGSSLROOTCERT" ]] || die 'Missing readable database CA certificate bundle.'
export PGSSLMODE=verify-full PGSSLROOTCERT PGCONNECT_TIMEOUT=20 PGAPPNAME=keynest-backup
export PGOPTIONS='-c default_transaction_read_only=on'
unset PGPASSWORD PGSERVICE PGSERVICEFILE PGHOSTADDR
for private_file in "$PGPASSFILE" "$RCLONE_CONFIG"; do
  [[ -f "$private_file" && ! -L "$private_file" && -r "$private_file" ]] || die "Missing private file: $private_file"
  case "$(stat -c %a -- "$private_file")" in 400|600) ;; *) die "Set permissions 0600 on $private_file" ;; esac
done

# flock also protects manual invocations against the scheduled run.
exec 9>"$STATE_DIR/backup.lock"
flock -n 9 || { log 'Another backup is already running.'; exit 75; }
archive_dir="$STATE_DIR/archives"
work_parent="$STATE_DIR/work"
for directory in "$archive_dir" "$work_parent"; do
  [[ ! -L "$directory" ]] || die "Refusing a symlink directory: $directory"
  mkdir -p -- "$directory"
  chmod 700 -- "$directory"
done
phase=preflight
work_dir=''
partial=''
finish() {
  local result=$?
  trap - EXIT
  if (( result != 0 )); then
    log "FAILED: stage=$phase exit=$result. Previous successful backups were kept."
    printf '{"finished_at":"%s","stage":"%s","exit_code":%d}\n' \
      "$(date -u +%FT%TZ)" "$phase" "$result" > "$STATE_DIR/last-failure.json" || true
  fi
  if [[ -n "$partial" && "$partial" == "$archive_dir/"*.partial ]]; then rm -f -- "$partial"; fi
  if [[ -n "$work_dir" && "$work_dir" == "$work_parent/run."* && ! -L "$work_dir" ]]; then rm -rf -- "$work_dir"; fi
  exit "$result"
}
trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# After a power loss/SIGKILL, no EXIT trap can run. Under the exclusive lock,
# remove only this script's abandoned private work directories and partial files.
for stale_work in "$work_parent"/run.*; do
  if [[ -d "$stale_work" && ! -L "$stale_work" ]]; then rm -rf -- "$stale_work"; fi
done
find "$archive_dir" -maxdepth 1 -type f -name 'keynest-db-*.tar.age.partial' -delete

free_kb=$(df -Pk -- "$STATE_DIR" | awk 'NR==2 {print $4}')
if ! [[ "$free_kb" =~ ^[0-9]+$ ]] || (( free_kb < MIN_FREE_MB * 1024 )); then die 'Not enough free space for a new backup.'; fi
server_version=$(psql --no-psqlrc --no-password --tuples-only --no-align --command 'SHOW server_version_num')
[[ "$server_version" =~ ^[0-9]+$ ]] || die 'Could not determine the PostgreSQL server version.'
client_version=$(pg_dump --version)
client_major=$(sed -nE 's/.*PostgreSQL\) ([0-9]+).*/\1/p' <<< "$client_version")
[[ "$client_major" =~ ^[0-9]+$ ]] || die 'Could not determine the pg_dump version.'
server_major=$((server_version / 10000))
(( client_major >= server_major )) || die "pg_dump $client_major is older than server $server_major. Install the matching PostgreSQL client."

started_at=$(date -u +%FT%TZ)
run_id="keynest-db-$(date -u +%Y%m%dT%H%M%SZ)-$$"
work_dir=$(mktemp -d "$work_parent/run.XXXXXXXX")
archive="$archive_dir/$run_id.tar.age"
partial="$archive.partial"
remote_dir="${RCLONE_DEST%/}/$run_id"
log "Starting $run_id (PostgreSQL $server_major)."

phase=database-dump
# Deliberately no --schema, --table or exclusion flags: permission failures abort.
pg_dump --no-password --format=custom --lock-wait-timeout=60s --file="$work_dir/database.dump"
[[ -s "$work_dir/database.dump" ]] || die 'The database dump is empty.'
phase=roles-dump
# Global roles are separate from a single-database dump. Passwords are not exported.
pg_dumpall --no-password --database="$PGDATABASE" --roles-only --no-role-passwords --file="$work_dir/roles.sql"
[[ -s "$work_dir/roles.sql" ]] || die 'The roles dump is empty.'

phase='archive-validation'
pg_restore --list "$work_dir/database.dump" > "$work_dir/contents.list"
# Reading every archived block catches a truncated/corrupt dump; this executes no SQL.
pg_restore --file=/dev/null "$work_dir/database.dump"
for table in 'auth users' 'public profiles' 'public orders' 'public inventory'; do
  grep -F " TABLE DATA $table " "$work_dir/contents.list" >/dev/null || die "Required KEYNEST table data is absent: $table"
done
python3 - "$work_dir/manifest.json" "$started_at" "$PGHOST" "$PGDATABASE" "$server_version" "$client_version" <<'PY'
import json, sys
path, started, host, database, server, client = sys.argv[1:]
with open(path, 'w', encoding='utf-8') as output:
    json.dump({'format': 1, 'started_at': started, 'source_host': host, 'database': database,
               'server_version_num': int(server), 'pg_dump_version': client,
               'scope': 'PostgreSQL database, no schema/table filters; roles without passwords',
               'storage_file_bytes_included': False, 'application_encryption_key_included': False,
               'restore_test_performed': False}, output, indent=2)
    output.write('\n')
PY
(
  cd -- "$work_dir"
  sha256sum database.dump roles.sql contents.list manifest.json > SHA256SUMS
)

phase=encryption
tar -C "$work_dir" -cf - database.dump roles.sql contents.list manifest.json SHA256SUMS \
  | age --encrypt --recipient "$AGE_RECIPIENT" --output "$partial"
[[ -s "$partial" ]] || die 'The encrypted archive is empty.'
mv -- "$partial" "$archive"
partial=''
archive_sha=$(sha256sum -- "$archive" | awk '{print $1}')

rclone_args=(--config "$RCLONE_CONFIG" --retries 3 --low-level-retries 10 --contimeout 30s --timeout 5m --stats 0 --log-level ERROR)
phase=drive-upload
rclone copyto "$archive" "$remote_dir/backup.tar.age" "${rclone_args[@]}" --checksum
phase=drive-verification
# Verify the actual bytes downloaded from Drive, not just an upload exit code.
remote_sha=$(rclone cat "$remote_dir/backup.tar.age" "${rclone_args[@]}" | sha256sum | awk '{print $1}')
[[ "$remote_sha" = "$archive_sha" ]] || die 'Google Drive SHA-256 verification failed.'

finished_at=$(date -u +%FT%TZ)
python3 - "$work_dir/COMPLETE.json" "$started_at" "$finished_at" "$remote_dir" "$archive_sha" <<'PY'
import json, sys
path, started, finished, remote, checksum = sys.argv[1:]
with open(path, 'w', encoding='utf-8') as output:
    json.dump({'format': 1, 'started_at': started, 'finished_at': finished,
               'remote_directory': remote, 'file': 'backup.tar.age', 'sha256': checksum,
               'download_verified': True, 'restore_test_performed': False}, output, indent=2)
    output.write('\n')
PY
phase=completion-marker
# Folders without this marker are incomplete and must not be chosen for recovery.
rclone copyto "$work_dir/COMPLETE.json" "$remote_dir/COMPLETE.json" "${rclone_args[@]}" --checksum
cp -- "$work_dir/COMPLETE.json" "$STATE_DIR/last-success.json.tmp"
mv -- "$STATE_DIR/last-success.json.tmp" "$STATE_DIR/last-success.json"

phase=local-retention
# Only old encrypted local archives are removed, and only after verified upload.
find "$archive_dir" -maxdepth 1 -type f -name 'keynest-db-*.tar.age' \
  ! -name "$run_id.tar.age" -mtime "+$LOCAL_RETENTION_DAYS" -delete
phase=complete
log "SUCCESS: $remote_dir (SHA-256 $archive_sha)."
