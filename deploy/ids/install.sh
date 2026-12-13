#!/usr/bin/env bash
set -euo pipefail
umask 077
[[ "${EUID}" == 0 ]] || { echo 'Run this installer as root.' >&2; exit 1; }
source_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
test -s /opt/keynest/current/server/ids-ingest.js
test -r /var/log/keynest-waf/audit.log || { echo 'Install the KEYNEST WAF first.' >&2; exit 1; }
test -r /var/log/keynest-waf/nginx-error.log || { echo 'Missing KEYNEST Nginx error log.' >&2; exit 1; }
getent passwd keynest >/dev/null
[[ ! -L /opt/keynest/deploy.lock ]] || { echo 'Unexpected deployment lock symlink.' >&2; exit 1; }
exec 9>/opt/keynest/deploy.lock
flock -w 300 9
chown keynest:keynest /opt/keynest/deploy.lock
backup="$(mktemp -d /root/keynest-before-ids.XXXXXXXX)"
for name in keynest-ids.service keynest-ids.timer; do
  [[ ! -f /etc/systemd/system/$name ]] || cp -a "/etc/systemd/system/$name" "$backup/$name"
done
[[ ! -f /usr/local/lib/keynest-ids/collect_waf.py ]] || cp -a /usr/local/lib/keynest-ids/collect_waf.py "$backup/collect_waf.py"
if systemctl is-enabled --quiet keynest-ids.timer 2>/dev/null; then touch "$backup/timer-enabled"; fi
if systemctl is-active --quiet keynest-ids.timer 2>/dev/null; then touch "$backup/timer-active"; fi
install -d -m 0755 /etc/systemd/system/keynest.service.d
if [[ -e /etc/systemd/system/keynest.service.d/ids.conf ]]; then
  cp -a /etc/systemd/system/keynest.service.d/ids.conf "$backup/ids.conf"
fi
cat > "$backup/rollback.sh" <<'ROLLBACK'
#!/usr/bin/env bash
set -euo pipefail
base="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
systemctl disable --now keynest-ids.timer || true
systemctl stop keynest-ids.service || true
if [[ -f "$base/ids.conf" ]]; then
  cp -a "$base/ids.conf" /etc/systemd/system/keynest.service.d/ids.conf
else
  rm -f -- /etc/systemd/system/keynest.service.d/ids.conf
fi
for name in keynest-ids.service keynest-ids.timer; do
  if [[ -f "$base/$name" ]]; then
    cp -a "$base/$name" "/etc/systemd/system/$name"
  else
    rm -f -- "/etc/systemd/system/$name"
  fi
done
if [[ -f "$base/collect_waf.py" ]]; then
  cp -a "$base/collect_waf.py" /usr/local/lib/keynest-ids/collect_waf.py
else
  rm -f -- /usr/local/lib/keynest-ids/collect_waf.py
fi
systemctl daemon-reload
systemctl restart keynest
if [[ -f "$base/timer-enabled" ]]; then systemctl enable keynest-ids.timer; fi
if [[ -f "$base/timer-active" ]]; then systemctl start keynest-ids.timer; fi
echo KEYNEST_IDS_ROLLED_BACK
ROLLBACK
chmod 0700 "$backup/rollback.sh"
trap 'code=$?; if [[ "$code" != 0 ]]; then bash "$backup/rollback.sh"; fi; exit "$code"' EXIT
systemctl stop keynest-ids.timer keynest-ids.service 2>/dev/null || true
install -d -m 0700 /usr/local/lib/keynest-ids /var/lib/keynest-ids
install -m 0600 "$source_dir/collect_waf.py" /usr/local/lib/keynest-ids/collect_waf.py
install -m 0644 "$source_dir/keynest-ids.service" /etc/systemd/system/keynest-ids.service
install -m 0644 "$source_dir/keynest-ids.timer" /etc/systemd/system/keynest-ids.timer
cat > /etc/systemd/system/keynest.service.d/ids.conf <<'UNIT'
[Service]
RuntimeDirectory=keynest-ids
RuntimeDirectoryMode=0750
Environment=IDS_SOCKET=/run/keynest-ids/ingest.sock
UNIT
systemctl daemon-reload
systemctl restart keynest
for _ in {1..25}; do
  [[ -S /run/keynest-ids/ingest.sock ]] && break
  sleep 1
done
test -S /run/keynest-ids/ingest.sock
curl --fail --silent --show-error --retry 12 --retry-connrefused --retry-delay 1 --max-time 3 http://127.0.0.1:3001/api/health >/dev/null
# Begin at the end on first install; old demos and historical false positives
# must not create a burst of new alert emails. Later runs preserve the cursor.
python3 - <<'PY'
import json, os
from pathlib import Path
for name, log_name in [('cursor.json', 'audit.log'), ('nginx-cursor.json', 'nginx-error.log')]:
    cursor = Path('/var/lib/keynest-ids') / name
    if not cursor.exists():
        log = (Path('/var/log/keynest-waf') / log_name).stat()
        with cursor.open('x') as output:
            os.fchmod(output.fileno(), 0o600)
            json.dump({'inode': log.st_ino, 'device': log.st_dev, 'offset': log.st_size}, output)
PY
systemctl start keynest-ids.service
systemctl enable --now keynest-ids.timer
echo KEYNEST_IDS_WAF_READY
echo KEYNEST_IDS_NGINX_READY
echo 'Collector heartbeat and Nginx/WAF metadata are enabled. Requires migration 069 and the matching backend.'
printf 'Rollback: bash %s/rollback.sh\n' "$backup"
