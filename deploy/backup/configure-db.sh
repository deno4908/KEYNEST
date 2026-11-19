#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ $EUID -eq 0 ]] || { echo 'Run with sudo.' >&2; exit 1; }
config_dir=/etc/keynest-backup
[[ -d "$config_dir" ]] || { echo 'Run install.sh first.' >&2; exit 1; }
if systemctl is-active --quiet keynest-backup.service; then
  echo 'Wait for the running backup to finish before changing credentials.' >&2
  exit 1
fi
read -r -p 'Supabase Session pooler host (no https://): ' database_host
read -r -p 'Port [5432]: ' database_port
database_port=${database_port:-5432}
read -r -p 'Database [postgres]: ' database_name
database_name=${database_name:-postgres}
read -r -p 'User (for example postgres.PROJECT_REF): ' database_user
read -r -s -p 'Database password: ' database_password
printf '\n'
[[ "$database_host" =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]+$ ]] || { echo 'Invalid host.' >&2; exit 1; }
if ! [[ "$database_port" =~ ^[0-9]{1,5}$ ]] || (( 10#$database_port < 1 || 10#$database_port > 65535 )); then
  echo 'Invalid port.' >&2
  exit 1
fi
[[ "$database_name" =~ ^[a-zA-Z_][a-zA-Z0-9_\$-]*$ && "$database_user" =~ ^[a-zA-Z0-9_.-]+$ ]] || { echo 'Invalid database/user.' >&2; exit 1; }
[[ -n "$database_password" && "$database_password" != *$'\r'* ]] || { echo 'Invalid password.' >&2; exit 1; }
password_escaped=${database_password//\\/\\\\}
password_escaped=${password_escaped//:/\\:}
printf '%s:%s:%s:%s:%s\n' "$database_host" "$database_port" "$database_name" "$database_user" "$password_escaped" > "$config_dir/pgpass.new"
chown keynest-backup:keynest-backup "$config_dir/pgpass.new"
chmod 600 "$config_dir/pgpass.new"
mv -- "$config_dir/pgpass.new" "$config_dir/pgpass"
{
  printf 'PGHOST=%q\n' "$database_host"
  printf 'PGPORT=%q\n' "$database_port"
  printf 'PGDATABASE=%q\n' "$database_name"
  printf 'PGUSER=%q\n' "$database_user"
} > "$config_dir/database.conf.new"
chown root:keynest-backup "$config_dir/database.conf.new"
chmod 640 "$config_dir/database.conf.new"
mv -- "$config_dir/database.conf.new" "$config_dir/database.conf"
unset database_password password_escaped
echo 'Saved database settings and private pgpass. Password was not printed.'
