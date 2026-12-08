#!/usr/bin/env bash
# One-time privileged installation; future app releases need only existing
# systemctl restart rights. This does not print or replace app credentials.
set -euo pipefail
umask 077
[[ "${EUID}" == 0 ]] || { echo 'Run this installer with sudo/root.' >&2; exit 1; }
base=/opt/keynest
source_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
test -s "$base/.env"
test -s "$base/current/server/token-bucket.js" || { echo 'Deploy the token bucket release first.' >&2; exit 1; }
getent passwd keynest > /dev/null
[[ ! -L "$base/deploy.lock" ]] || { echo 'Unexpected deployment lock symlink.' >&2; exit 1; }
exec 9>"$base/deploy.lock"
flock -w 300 9
# Root performs this installation; later GitHub releases acquire the same lock
# as keynest. Preserve the inode while making it writable by that account.
chown keynest:keynest "$base/deploy.lock"
chmod 0600 "$base/deploy.lock"
export DEBIAN_FRONTEND=noninteractive
redis_preexisting=false
if dpkg-query -W -f='${Status}' redis-server 2>/dev/null | grep -qx 'install ok installed'; then redis_preexisting=true; fi
apt-get update -qq
apt-get install -y --no-install-recommends redis-server redis-tools
# A fresh package may auto-start its default TCP instance. This installation
# uses only the dedicated socket service. Preserve any pre-existing instance.
if [[ "$redis_preexisting" == false ]]; then systemctl disable --now redis-server.service; fi
install -d -m 0755 /etc/keynest-redis
install -m 0644 "$source_dir/redis.conf" /etc/keynest-redis/redis.conf
install -m 0644 "$source_dir/keynest-redis.service" /etc/systemd/system/keynest-redis.service
install -d -m 0755 /etc/systemd/system/keynest.service.d
cat > /etc/systemd/system/keynest.service.d/redis.conf <<'UNIT'
[Unit]
Wants=keynest-redis.service
After=keynest-redis.service
UNIT
systemctl daemon-reload
systemctl enable --now keynest-redis.service
for _ in {1..20}; do
  if [[ "$(redis-cli -s /run/keynest-redis/redis.sock ping 2>/dev/null)" == PONG ]]; then break; fi
  sleep 1
done
[[ "$(redis-cli -s /run/keynest-redis/redis.sock ping)" == PONG ]]
backup="$(mktemp "$base/.env.before-redis-XXXXXXXX")"
cp -p -- "$base/.env" "$backup"
# shellcheck disable=SC2329
rollback() {
  local result=$?
  if [[ "$result" != 0 ]]; then
    cp -p -- "$backup" "$base/.env"
    systemctl restart keynest || true
    echo 'Redis activation failed; previous app environment restored.' >&2
  fi
  exit "$result"
}
trap rollback EXIT
python3 - "$base/.env" <<'PY'
import os, re, stat, sys, tempfile
path = sys.argv[1]
metadata = os.stat(path)
with open(path, encoding='utf-8') as stream:
    text = stream.read()
values = {'REDIS_ENABLED': 'true', 'REDIS_SOCKET': '/run/keynest-redis/redis.sock',
          'REDIS_CACHE_ENABLED': 'true'}
for key, value in values.items():
    pattern = r'(?m)^\s*(?:export\s+)?' + key + r'\s*=.*$'
    text = re.sub(pattern, key + '=' + value, text) if re.search(pattern, text) else text.rstrip() + '\n' + key + '=' + value + '\n'
fd, temporary = tempfile.mkstemp(prefix='.env-redis-', dir=os.path.dirname(path))
try:
    os.fchmod(fd, stat.S_IMODE(metadata.st_mode))
    os.fchown(fd, metadata.st_uid, metadata.st_gid)
    with os.fdopen(fd, 'w', encoding='utf-8', newline='\n') as stream:
        stream.write(text)
        stream.flush()
        os.fsync(stream.fileno())
    os.replace(temporary, path)
finally:
    if os.path.exists(temporary): os.unlink(temporary)
PY
systemctl restart keynest
for _ in {1..25}; do
  if curl --fail --silent --max-time 3 http://127.0.0.1:3001/api/health > /dev/null; then
    trap - EXIT
    echo 'Redis active: Unix socket only, maxmemory 32 MB, process ceiling 96 MB.'
    echo 'Redis token buckets and bounded public data cache enabled.'
    echo 'KEYNEST API healthy. Previous environment saved in /opt/keynest/.env.before-redis-*.'
    exit 0
  fi
  sleep 2
done
echo 'API health check failed after enabling Redis.' >&2
exit 1
