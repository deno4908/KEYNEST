#!/usr/bin/env bash
# Install a CA downloaded from Supabase, only after a verified read-only login.
set -Eeuo pipefail
umask 077
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
[[ $EUID -eq 0 ]] || die 'Run as root.'
[[ $# -eq 1 && -f "$1" && ! -L "$1" ]] || die 'Usage: configure-tls.sh /path/to/CA-downloaded-from-Supabase.crt'
ca_source=$1
config_dir=/etc/keynest-backup
config_file="$config_dir/backup.conf"
ca_destination="$config_dir/supabase-ca.crt"
for file in "$config_file" "$config_dir/database.conf" "$config_dir/pgpass"; do
  [[ -f "$file" && ! -L "$file" ]] || die "Missing regular file: $file"
done
for file in "$config_file" "$config_dir/database.conf"; do
  [[ $(stat -c %u -- "$file") == 0 ]] || die 'Configuration must be owned by root.'
  case "$(stat -c %a -- "$file")" in 400|440|444|600|640|644) ;; *) die 'Configuration must not be writable by group/others.' ;; esac
done
if systemctl is-active --quiet keynest-backup.service; then
  die 'Wait for the current backup to finish before changing its TLS settings.'
fi
for tool in openssl runuser python3 install mktemp; do
  command -v "$tool" >/dev/null || die "Missing command: $tool"
done
# These are administrator-owned Bash configuration files from install.sh.
# shellcheck source=/dev/null
source "$config_file"
# shellcheck source=/dev/null
source "$config_dir/database.conf"
[[ ${STATE_DIR:-} = /* && "$STATE_DIR" != / && -d "$STATE_DIR" && ! -L "$STATE_DIR" ]] || die 'Invalid backup state directory.'
exec 9>"$STATE_DIR/backup.lock"
flock -n 9 || die 'Another backup is running. Retry after it finishes.'
[[ ${PGHOST:-} =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]+$ ]] || die 'Invalid database hostname.'
[[ ${PGPORT:-} == 5432 ]] || die 'Use the direct connection or Session pooler on port 5432 for this backup.'
[[ ${PGDATABASE:-} =~ ^[a-zA-Z_][a-zA-Z0-9_\$-]*$ && ${PGUSER:-} =~ ^[a-zA-Z0-9_.-]+$ ]] || die 'Invalid database/user.'
pg_bin=${PG_BIN_DIR:-/usr/lib/postgresql/17/bin}
[[ "$pg_bin" = /* && -x "$pg_bin/psql" ]] || die 'Install the configured PostgreSQL client first.'
openssl x509 -in "$ca_source" -noout -checkend 86400 >/dev/null || die 'Invalid CA, expired certificate, or certificate expiring within one day.'
openssl x509 -in "$ca_source" -noout -text | grep -q 'CA:TRUE' || die 'This is not a CA certificate. Download the CA from Supabase Database Settings.'
staged_ca=$(mktemp "$config_dir/.supabase-ca.XXXXXXXX")
staged_config=''
cleanup() {
  [[ -z "$staged_ca" ]] || rm -f -- "$staged_ca"
  [[ -z "$staged_config" ]] || rm -f -- "$staged_config"
}
trap cleanup EXIT
install -o root -g keynest-backup -m 640 "$ca_source" "$staged_ca"
printf 'Checking the existing database login with certificate AND hostname verification...\n'
# A clean environment prevents inherited libpq variables from overriding this test.
# No password in the command line; libpq reads the existing private pgpass file.
result=$(runuser -u keynest-backup -- env -i \
  PATH=/usr/bin:/bin HOME=/var/lib/keynest-backup \
  PGHOST="$PGHOST" PGPORT="$PGPORT" PGDATABASE="$PGDATABASE" PGUSER="$PGUSER" \
  PGPASSFILE="$config_dir/pgpass" PGSSLMODE=verify-full PGSSLROOTCERT="$staged_ca" \
  PGCONNECT_TIMEOUT=20 PGAPPNAME=keynest-backup-tls-check \
  PGOPTIONS='-c default_transaction_read_only=on' \
  "$pg_bin/psql" --no-psqlrc --no-password --quiet --tuples-only --no-align \
  --set=ON_ERROR_STOP=1 \
  --command="BEGIN READ ONLY; SELECT current_setting('server_version'), current_setting('transaction_read_only'); COMMIT;") \
  || die 'Verified connection failed. Existing backup configuration was kept.'
[[ "$result" == *'|on' && "$result" != *$'\n'* ]] || die 'Unexpected database response. Existing configuration was kept.'
staged_config=$(mktemp "$config_dir/.backup-conf.XXXXXXXX")
python3 - "$config_file" "$staged_config" "$ca_destination" <<'PY'
from pathlib import Path
import re, sys
source, destination, ca = map(Path, sys.argv[1:])
lines = source.read_text(encoding='utf-8').splitlines()
lines = [line for line in lines if not re.match(r'^\s*(?:export\s+)?PGSSLROOTCERT\s*=', line)]
lines.append(f'PGSSLROOTCERT={ca}')
destination.write_text('\n'.join(lines) + '\n', encoding='utf-8')
PY
chown root:keynest-backup "$staged_config"
chmod 640 "$staged_config"
before=$(mktemp -d "/root/keynest-before-backup-tls.XXXXXXXX")
cp -p -- "$config_file" "$before/backup.conf"
if [[ -f "$ca_destination" ]]; then cp -p -- "$ca_destination" "$before/supabase-ca.crt"; fi
mv -- "$staged_ca" "$ca_destination"
staged_ca=''
mv -- "$staged_config" "$config_file"
staged_config=''
printf 'KEYNEST_BACKUP_TLS_READY\nPostgreSQL: %s\nTLS: verify-full\nPrevious configuration: %s\n' "${result%|on}" "$before"
printf 'No dump, upload, schedule change or database write was performed.\n'
