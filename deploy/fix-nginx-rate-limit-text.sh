#!/usr/bin/env bash
# Correct only the legacy response text; keep all existing limiter settings.
set -Eeuo pipefail
umask 077
[[ $EUID -eq 0 ]] || { echo 'Run as root.' >&2; exit 1; }
snippet=/etc/nginx/snippets/keynest-limits.conf
[[ -f "$snippet" && ! -L "$snippet" ]] || { echo 'Missing regular KEYNEST limits snippet.' >&2; exit 1; }
exec 9>/run/lock/keynest-web-security.lock
flock -n 9 || { echo 'Another web security operation is running.' >&2; exit 1; }
nginx -t
systemctl is-active --quiet nginx
backup=$(mktemp -d /root/keynest-before-rate-limit-text.XXXXXXXX)
cp -p -- "$snippet" "$backup/snippet.conf"
python3 - "$snippet" "$backup/snippet.new.conf" <<'PY'
from pathlib import Path
import sys
source, output = map(Path, sys.argv[1:])
text = source.read_text(encoding='utf-8')
old = 'Ban thao tac qua nhanh. Vui long thu lai sau.'
new = 'Bạn thao tác quá nhanh. Vui lòng thử lại sau.'
if text.count(old) == 1:
    text = text.replace(old, new, 1)
elif old in text or new not in text:
    raise SystemExit('Unexpected rate-limit response. No configuration changed.')
output.write_text(text, encoding='utf-8')
PY
restore() {
  local result=$?
  trap - ERR
  cp -p -- "$backup/snippet.conf" "$snippet"
  if nginx -t; then systemctl reload nginx; fi
  echo "Update failed. Previous snippet restored. Backup: $backup" >&2
  exit "$result"
}
trap restore ERR
install -o root -g root -m 644 "$backup/snippet.new.conf" "$snippet"
nginx -t
systemctl reload nginx
trap - ERR
printf 'KEYNEST_RATE_LIMIT_TEXT_READY\nPrevious snippet: %s/snippet.conf\n' "$backup"
