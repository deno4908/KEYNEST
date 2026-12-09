#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ $EUID -eq 0 ]] || { echo 'Run with sudo.' >&2; exit 1; }
if systemctl is-active --quiet keynest-backup.service; then
  echo 'Wait for the running backup to finish before installing an update.' >&2
  exit 1
fi
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
pg_major=${1:-17}
[[ "$pg_major" =~ ^[0-9]{2}$ ]] || { echo 'Usage: install.sh [PostgreSQL major, e.g. 17]' >&2; exit 1; }
for tool in rclone age age-keygen python3 flock sha256sum tar systemctl useradd install; do
  command -v "$tool" >/dev/null || { echo "Install the required package first: $tool" >&2; exit 1; }
done
rclone_version=$(rclone version | sed -n '1p')
if ! [[ "$rclone_version" =~ ^rclone\ v([0-9]+)\.([0-9]+) ]]; then
  echo 'Could not determine the rclone version.' >&2
  exit 1
fi
if (( BASH_REMATCH[1] < 1 || (BASH_REMATCH[1] == 1 && BASH_REMATCH[2] < 60) )); then
  echo 'Upgrade rclone using https://rclone.org/install/ before setup (minimum 1.60).' >&2
  echo 'Old distribution packages use Google OAuth OOB authentication which Google blocks.' >&2
  exit 1
fi
for tool in pg_dump pg_dumpall pg_restore psql; do
  [[ -x "/usr/lib/postgresql/$pg_major/bin/$tool" ]] || { echo "Install postgresql-client-$pg_major first." >&2; exit 1; }
done
if ! id keynest-backup >/dev/null 2>&1; then
  useradd --system --user-group --home-dir /var/lib/keynest-backup --no-create-home --shell /usr/sbin/nologin keynest-backup
fi
install -d -o root -g root -m 755 /usr/local/lib/keynest-backup
install -d -o root -g keynest-backup -m 750 /etc/keynest-backup
install -d -o keynest-backup -g keynest-backup -m 700 /var/lib/keynest-backup
for script in backup.sh configure-db.sh configure-tls.sh; do
  install -o root -g root -m 755 "$script_dir/$script" "/usr/local/lib/keynest-backup/$script"
done
if [[ ! -e /etc/keynest-backup/backup.conf ]]; then
  sed "s@^PG_BIN_DIR=.*@PG_BIN_DIR=/usr/lib/postgresql/$pg_major/bin@" "$script_dir/backup.conf.example" > /etc/keynest-backup/backup.conf
  chown root:keynest-backup /etc/keynest-backup/backup.conf
  chmod 640 /etc/keynest-backup/backup.conf
fi
if [[ ! -e /var/lib/keynest-backup/rclone.conf ]]; then
  install -o keynest-backup -g keynest-backup -m 600 /dev/null /var/lib/keynest-backup/rclone.conf
fi
install -o root -g root -m 644 "$script_dir/keynest-backup.service" /etc/systemd/system/keynest-backup.service
install -o root -g root -m 644 "$script_dir/keynest-backup.timer" /etc/systemd/system/keynest-backup.timer
systemctl daemon-reload
echo 'Installed. The installer does not enable the timer or change existing credentials.'
echo 'Next: configure-db.sh, configure-tls.sh with the Supabase CA, create an age key, set AGE_RECIPIENT, configure gdrive, and run a manual backup.'
echo 'After a successful test: systemctl enable --now keynest-backup.timer'
