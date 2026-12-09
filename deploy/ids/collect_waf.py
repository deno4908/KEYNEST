#!/usr/bin/env python3
"""Send only IP/time/rule IDs from Native ModSecurity AHZ logs over a Unix socket."""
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
    # A stable record hash makes replay after a crash harmless to the database.
    return {'id': hashlib.sha256(record).hexdigest(), 'ip': str(address), 'source': 'waf', 'kind': 'waf_match',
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


def collect(log, cursor_file, send, now=None):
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
            raise RuntimeError('WAF log must be a regular file.')
        same = (metadata.st_dev, metadata.st_ino) == (cursor.get('device'), cursor.get('inode'))
        offset = cursor.get('offset', 0) if same else 0
        if offset > metadata.st_size:
            offset = 0  # copytruncate rotation
        stream.seek(offset)
        content = stream.read(MAX_READ)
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
    # Preserve incomplete tail by reading it again; no sensitive tail is copied
    # into the state file. An oversized incomplete transaction is skipped safely.
    if checkpoint == offset and len(content) == MAX_READ:
        checkpoint = offset + len(content)
    save_cursor(cursor_file, {'inode': metadata.st_ino, 'device': metadata.st_dev, 'offset': checkpoint})
    return sent


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--log', default='/var/log/keynest-waf/audit.log')
    parser.add_argument('--socket', default='/run/keynest-ids/ingest.sock')
    parser.add_argument('--cursor', default='/var/lib/keynest-ids/cursor.json')
    args = parser.parse_args()
    count = collect(Path(args.log), Path(args.cursor), lambda events: send_events(args.socket, events))
    print('KEYNEST_IDS_COLLECTED=' + str(count))


if __name__ == '__main__':
    try:
        main()
    except Exception:
        # A traceback or provider response must never print audit log contents.
        raise SystemExit('IDS collector deferred. Check the local receiver, migration 061 and log permissions; cursor was kept.')
