#!/usr/bin/env python3
"""Send only sanitized WAF and Nginx rejection metadata over a Unix socket."""
import argparse
import datetime as dt
import hashlib
import http.client
import ipaddress
import json
import os
from pathlib import Path
import re
import socket
import stat
import tempfile

BOUNDARY = re.compile(rb'^(-{2,3}[A-Za-z0-9_-]+-)([A-Z])--\r?$', re.M)
RULE = re.compile(r'(?<!\\)\[id "([0-9]{1,7})"\]')
MAX_READ = 4 * 1024 * 1024
NGINX_LIMIT = re.compile(
    r'^(?P<time>\d{4}/\d{2}/\d{2} \d{2}:\d{2}:\d{2}) \[(?:warn|error)\] '
    r'\d+#\d+: \*\d+ (?:limiting requests, excess: \d+\.\d+ by zone '
    r'"(?P<request_zone>keynest_api|keynest_webhooks|keynest_studio_check)"|'
    r'limiting connections by zone "(?P<connection_zone>keynest_connections)"), '
    r'client: (?P<ip>[^,\s]+), server: keynest\.store(?:,|$)')


def parse_record(record, now=None):
    """Never return the header/body, URI, match text, cookies or bearer tokens."""
    now = now or dt.datetime.now(dt.timezone.utc)
    markers = list(BOUNDARY.finditer(record))
    if not markers or markers[0][2] != b'A' or markers[-1][2] != b'Z':
        return None
    prefix = markers[0][1]
    if any(m[1] != prefix for m in markers):
        return None
    parts = {m[2]: record[m.end():markers[i + 1].start()].decode('utf-8', 'replace')
             for i, m in enumerate(markers[:-1])}
    header = re.search(r'^\s*\[([^\]]+)\]\s+\S+\s+(\S+)\s+\d+', parts.get(b'A', ''))
    if not header:
        return None
    try:
        address = ipaddress.ip_address(header[2])
        if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped:
            address = address.ipv4_mapped
        observed = dt.datetime.strptime(header[1], '%d/%b/%Y:%H:%M:%S %z')
    except ValueError:
        return None
    if not now - dt.timedelta(days=1) <= observed <= now + dt.timedelta(minutes=5):
        return None
    rules = sorted({int(value) for value in RULE.findall(parts.get(b'H', '')) if 900000 <= int(value) <= 9999999})[:20]
    if not rules:
        return None
    # A rule match in DetectionOnly is not proof of a blocked request. Only the
    # engine's own trailer Action line confirms interception, not HTTP 403 or
    # attacker-controlled request/header text.
    trailer = parts.get(b'H','')
    intercepted = re.search(r'^Action: Intercepted\s+\(phase [1-5]\)\s*$',trailer,re.M)
    # libModSecurity v3's native writer has no Action trailer. Its own
    # disruptive-message prefix plus matching response status is equivalent
    # evidence; a bare 403 from the application is insufficient.
    denied = re.search(r'^ModSecurity: Access denied with code ([3-5][0-9]{2}) \(phase [1-5]\)\.',trailer,re.M)
    response = re.search(r'^\s*HTTP/[0-9.]+ ([1-5][0-9]{2})(?:\s|$)',parts.get(b'F',''))
    detection_only = re.search(r'^Engine-Mode:\s*"DETECTION_ONLY"\s*$',trailer,re.M)
    blocked = bool((intercepted or (denied and response and denied[1] == response[1])) and not detection_only)
    return {'id': hashlib.sha256(record).hexdigest(), 'ip': str(address), 'source': 'waf', 'kind': 'waf_match' if blocked else 'waf_observation',
            'route': '/waf', 'count': 1, 'rule_ids': rules, 'observed_at': observed.isoformat()}


class UnixConnection(http.client.HTTPConnection):
    def __init__(self, path):
        super().__init__('localhost', timeout=12)
        self.path = path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.path)


def send_events(path, events):
    if not events:
        return
    connection = UnixConnection(path)
    try:
        connection.request('POST', '/events', body=json.dumps(events), headers={'Content-Type': 'application/json'})
        response = connection.getresponse()
        result = response.read(1024)
        if response.status != 200 or json.loads(result).get('ok') is not True:
            raise RuntimeError('IDS receiver did not acknowledge; cursor kept for retry.')
    finally:
        connection.close()


def send_heartbeat(path, report):
    connection = UnixConnection(path)
    try:
        connection.request('POST','/heartbeat',body=json.dumps(report),headers={'Content-Type':'application/json'})
        response = connection.getresponse()
        result = response.read(1024)
        if response.status == 404:
            return False  # Previous backend during a coordinated rollout.
        if response.status != 200 or json.loads(result).get('ok') is not True:
            raise RuntimeError('IDS heartbeat was not acknowledged.')
        return True
    finally:
        connection.close()


def collect_sources(args, send=send_events, beat=send_heartbeat):
    report = {'version':2}
    for name, action, log, cursor in (
        ('waf',collect,Path(args.log),Path(args.cursor)),
        ('nginx',collect_nginx,Path(args.nginx_log),Path(args.nginx_cursor)),
    ):
        try:
            count = action(log,cursor,lambda events: send(args.socket,events))
            saved = json.loads(cursor.read_text())
            current = log.stat()
            caught_up = (saved.get('device'),saved.get('inode')) == (current.st_dev,current.st_ino) and saved.get('offset',0) >= current.st_size
            report[name] = 'ok' if caught_up else 'backlog'
            print('KEYNEST_IDS_'+name.upper()+'_COLLECTED='+str(count))
        except Exception:
            report[name] = 'error'
    if not beat(args.socket,report):
        print('KEYNEST_IDS_HEARTBEAT_BACKEND_UPDATE_REQUIRED')
    else:
        print('KEYNEST_IDS_HEARTBEAT_READY')
    if 'error' in report.values():
        raise RuntimeError('IDS source unavailable; the other source was still processed.')
    return report


def save_cursor(path, value):
    fd, temporary = tempfile.mkstemp(prefix='.cursor-', dir=path.parent)
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as output:
            if hasattr(os, 'fchmod'):
                os.fchmod(output.fileno(), 0o600)
            else:
                os.chmod(temporary, 0o600)
            json.dump(value, output)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def read_log(log, cursor_file):
    cursor = json.loads(cursor_file.read_text()) if cursor_file.exists() else {}
    current = log.stat()
    target = log
    # Drain the uncompressed file from logrotate before switching to the new one.
    if cursor.get('inode') and (cursor.get('device'), cursor['inode']) != (current.st_dev, current.st_ino):
        for candidate in log.parent.glob(log.name + '.*'):
            if candidate.is_symlink() or candidate.suffix == '.gz':
                continue
            metadata = candidate.stat()
            if (metadata.st_dev, metadata.st_ino) == (cursor.get('device'), cursor['inode']) and metadata.st_size > cursor.get('offset', 0):
                target = candidate
                break
    fd = os.open(target, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0))
    with os.fdopen(fd, 'rb') as stream:
        metadata = os.fstat(stream.fileno())
        if not stat.S_ISREG(metadata.st_mode):
            raise RuntimeError('IDS input must be a regular file.')
        same = (metadata.st_dev, metadata.st_ino) == (cursor.get('device'), cursor.get('inode'))
        offset = cursor.get('offset', 0) if same else 0
        if offset > metadata.st_size:
            offset = 0  # copytruncate rotation
        stream.seek(offset)
        content = stream.read(MAX_READ)
    return content, metadata, offset


def collect(log, cursor_file, send, now=None):
    content, metadata, offset = read_log(log, cursor_file)
    events, checkpoint, start, sent = [], offset, None, 0
    for marker in BOUNDARY.finditer(content):
        if marker[2] == b'A':
            start = marker.start()
        elif marker[2] == b'Z':
            if start is not None:
                event = parse_record(content[start:marker.end()], now)
                if event:
                    events.append(event)
                start = None
            checkpoint = offset + marker.end()
            if len(events) == 100:
                send(events)
                sent += len(events)
                save_cursor(cursor_file, {'inode': metadata.st_ino, 'device': metadata.st_dev, 'offset': checkpoint})
                events = []
    send(events)
    sent += len(events)
    # Native audit records end with a newline after Z. It is not a pending
    # transaction; consume the whitespace so an idle source reports caught up.
    if start is None and not content[checkpoint-offset:].strip():
        checkpoint = offset + len(content)
    # Preserve incomplete tail by reading it again; no sensitive tail is copied
    # into the state file. An oversized incomplete transaction is skipped safely.
    if checkpoint == offset and len(content) == MAX_READ:
        checkpoint = offset + len(content)
    save_cursor(cursor_file, {'inode': metadata.st_ino, 'device': metadata.st_dev, 'offset': checkpoint})
    return sent


def parse_nginx_line(line, identity, now=None, timezone=None):
    """Match only Nginx's own rejection prefix, never request/header contents.

    Nginx logs rate_limit before proxying to Node, so these events have not been
    observed by the application. Dry-run, delay and WAF messages are excluded.
    The file identity + byte offset distinguish identical lines on keep-alive.
    """
    match = NGINX_LIMIT.match(line.decode('utf-8', 'replace'))
    if not match:
        return None
    now = now or dt.datetime.now(dt.timezone.utc)
    try:
        address = ipaddress.ip_address(match['ip'])
        if isinstance(address, ipaddress.IPv6Address) and address.ipv4_mapped:
            address = address.ipv4_mapped
        if '%' in str(address):
            return None
        observed = dt.datetime.strptime(match['time'], '%Y/%m/%d %H:%M:%S')
        # Error logs use the server's local timezone, unlike the AHZ timestamp.
        observed = observed.replace(tzinfo=timezone) if timezone else observed.astimezone()
    except ValueError:
        return None
    if not now - dt.timedelta(days=1) <= observed <= now + dt.timedelta(minutes=5):
        return None
    route = '/nginx/connections' if match['connection_zone'] else (
        '/nginx/webhooks' if match['request_zone'] == 'keynest_webhooks' else
        '/nginx/studio-check' if match['request_zone'] == 'keynest_studio_check' else '/nginx/api')
    event_id = hashlib.sha256(('nginx:' + identity + ':').encode() + line).hexdigest()
    return {'id': event_id, 'ip': str(address), 'source': 'nginx', 'kind': 'rate_limit',
            'route': route, 'count': 1, 'rule_ids': [], 'observed_at': observed.isoformat()}


def collect_nginx(log, cursor_file, send, now=None, timezone=None):
    content, metadata, offset = read_log(log, cursor_file)
    events, checkpoint, position, sent = [], offset, offset, 0
    for line in content.splitlines(keepends=True):
        if not line.endswith(b'\n'):
            break  # Re-read an incomplete line; never save the raw tail.
        identity = f'{metadata.st_dev}:{metadata.st_ino}:{position}'
        event = parse_nginx_line(line, identity, now, timezone)
        position += len(line)
        checkpoint = position
        if event:
            events.append(event)
        if len(events) == 100:
            send(events)
            sent += len(events)
            save_cursor(cursor_file, {'inode': metadata.st_ino, 'device': metadata.st_dev, 'offset': checkpoint})
            events = []
    send(events)
    sent += len(events)
    if checkpoint == offset and len(content) == MAX_READ:
        checkpoint = offset + len(content)
    save_cursor(cursor_file, {'inode': metadata.st_ino, 'device': metadata.st_dev, 'offset': checkpoint})
    return sent


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--log', default='/var/log/keynest-waf/audit.log')
    parser.add_argument('--socket', default='/run/keynest-ids/ingest.sock')
    parser.add_argument('--cursor', default='/var/lib/keynest-ids/cursor.json')
    parser.add_argument('--nginx-log', default='/var/log/keynest-waf/nginx-error.log')
    parser.add_argument('--nginx-cursor', default='/var/lib/keynest-ids/nginx-cursor.json')
    args = parser.parse_args()
    collect_sources(args)


if __name__ == '__main__':
    try:
        main()
    except Exception:
        # A traceback or provider response must never print audit log contents.
        raise SystemExit('IDS collector deferred. Check the local receiver, migration 069 and log permissions; cursor was kept for unacknowledged events.')
