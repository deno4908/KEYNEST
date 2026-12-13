import datetime as dt
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch
import io
import contextlib

spec = importlib.util.spec_from_file_location('ids_collector', Path(__file__).parents[1] / 'deploy/ids/collect_waf.py')
collector = importlib.util.module_from_spec(spec)
spec.loader.exec_module(collector)
NOW = dt.datetime(2026, 12, 9, 10, tzinfo=dt.timezone.utc)


def record(boundary='--fixture-', address='192.0.2.8', message='private-product-key', rule=930120, blocked=True):
    return (f'{boundary}A--\n[09/Dec/2026:10:00:00 +0000] transaction {address} 1234 127.0.0.1 443\n'
            f'{boundary}B--\nAuthorization: Bearer DO-NOT-COPY\n'
            f'{boundary}H--\nMessage: Warning. [id "{rule}"] [data "{message}"] [uri "/api/private?token=secret"]\n'
            + ('Action: Intercepted (phase 2)\n' if blocked else '') +
            f'{boundary}Z--').encode()


def nginx_line(message='limiting requests, excess: 60.123 by zone "keynest_api"', address='192.0.2.8'):
    return (f'2026/12/09 10:00:00 [warn] 123#123: *42 {message}, client: {address}, server: keynest.store, '
            'request: "GET /api/private?token=DO-NOT-COPY HTTP/2.0", host: "private.example"\n').encode()


class CollectorTests(unittest.TestCase):
    def test_complete_audit_record_trailing_newlines_do_not_report_false_backlog(self):
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory)
            log,cursor=root/'audit.log',root/'waf.cursor'
            log.write_bytes(record()+b'\n\n')
            sent=[]
            self.assertEqual(collector.collect(log,cursor,sent.extend,NOW),1)
            self.assertEqual(json.loads(cursor.read_text())['offset'],log.stat().st_size)
            nginx=root/'nginx.log';nginx.write_bytes(b'')
            args=SimpleNamespace(log=str(log),cursor=str(cursor),nginx_log=str(nginx),
                nginx_cursor=str(root/'nginx.cursor'),socket='fixture')
            beats=[]
            with contextlib.redirect_stdout(io.StringIO()):
                collector.collect_sources(args,lambda sock,events:sent.extend(events),lambda sock,report:beats.append(report) or True)
            self.assertEqual(beats,[{'version':2,'waf':'ok','nginx':'ok'}])

    def test_failure_of_one_log_does_not_block_other_source_or_hide_heartbeat_error(self):
        with tempfile.TemporaryDirectory() as directory:
            root=Path(directory);nginx=root/'nginx.log';nginx.write_bytes(b'fixture\n')
            args=SimpleNamespace(log=str(root/'missing.log'),cursor=str(root/'waf.cursor'),
                nginx_log=str(nginx),nginx_cursor=str(root/'nginx.cursor'),socket='fixture')
            sent=[];beats=[]
            def success(log,cursor,send):
                metadata=log.stat()
                cursor.write_text(json.dumps({'device':metadata.st_dev,'inode':metadata.st_ino,'offset':metadata.st_size}))
                send([{'source':'nginx'}]);return 1
            with patch.object(collector,'collect',side_effect=RuntimeError('PRIVATE')),patch.object(collector,'collect_nginx',side_effect=success):
                output=io.StringIO()
                with contextlib.redirect_stdout(output),self.assertRaises(RuntimeError):
                    collector.collect_sources(args,lambda sock,events:sent.extend(events),lambda sock,report:beats.append(report) or True)
            self.assertEqual(sent,[{'source':'nginx'}])
            self.assertEqual(beats,[{'version':2,'waf':'error','nginx':'ok'}])
            self.assertNotIn('PRIVATE',output.getvalue())

    def test_waf_observation_is_distinct_from_confirmed_interception(self):
        self.assertEqual(collector.parse_record(record(blocked=True),NOW)['kind'],'waf_match')
        observed=collector.parse_record(record(blocked=False),NOW)
        self.assertEqual(observed['kind'],'waf_observation')
        fake=record(blocked=False).replace(b'Authorization: Bearer DO-NOT-COPY',b'Action: Intercepted (phase 2)')
        self.assertEqual(collector.parse_record(fake,NOW)['kind'],'waf_observation')
        v3=record(blocked=False).replace(b'--fixture-H--',b'--fixture-F--\nHTTP/2.0 403\n\n--fixture-H--').replace(b'Message: Warning.',b'ModSecurity: Access denied with code 403 (phase 2).')
        self.assertEqual(collector.parse_record(v3,NOW)['kind'],'waf_match')
        self.assertEqual(collector.parse_record(v3.replace(b'HTTP/2.0 403',b'HTTP/2.0 200'),NOW)['kind'],'waf_observation')
        self.assertEqual(collector.parse_record(v3.replace(b'ModSecurity: Access denied with code 403 (phase 2).',b'ModSecurity: Warning.'),NOW)['kind'],'waf_observation')
        detection=record().replace(b'Action: Intercepted (phase 2)',b'Action: Intercepted (phase 2)\nEngine-Mode: "DETECTION_ONLY"')
        self.assertEqual(collector.parse_record(detection,NOW)['kind'],'waf_observation')

    def test_separate_studio_limit_is_reported_without_whitelisting_server_ip(self):
        line = nginx_line('limiting requests, excess: 600.123 by zone "keynest_studio_check"', '180.93.113.87')
        event = collector.parse_nginx_line(line, 'file:0', NOW, dt.timezone.utc)
        self.assertEqual(event['route'], '/nginx/studio-check')
        self.assertEqual(event['ip'], '180.93.113.87')
        self.assertEqual(event['kind'], 'rate_limit')
        self.assertNotIn('DO-NOT-COPY',json.dumps(event))

    def test_nginx_rejections_are_separate_safe_metadata_not_raw_429_or_dry_run(self):
        line = nginx_line()
        event = collector.parse_nginx_line(line, 'file:0', NOW, dt.timezone.utc)
        self.assertEqual(event['source'], 'nginx')
        self.assertEqual(event['kind'], 'rate_limit')
        self.assertEqual(event['route'], '/nginx/api')
        self.assertEqual(event['rule_ids'], [])
        self.assertEqual(event['count'], 1)
        self.assertNotIn('DO-NOT-COPY', json.dumps(event))
        self.assertNotIn('/api/private', json.dumps(event))
        self.assertNotEqual(event['id'], collector.parse_nginx_line(line, 'file:1', NOW, dt.timezone.utc)['id'])
        self.assertEqual(event['id'], collector.parse_nginx_line(line, 'file:0', NOW, dt.timezone.utc)['id'])
        for message in ['limiting requests, dry run, excess: 60.123 by zone "keynest_api"',
                        'delaying request, excess: 1.123, by zone "keynest_api"',
                        'limiting requests, excess: 60.123 by zone "another_site"',
                        'limiting connections, dry run, by zone "keynest_connections"',
                        'ModSecurity: Access denied with code 429']:
            self.assertIsNone(collector.parse_nginx_line(nginx_line(message), 'file:0', NOW, dt.timezone.utc))
        self.assertIsNone(collector.parse_nginx_line(b'fake request text ' + line, 'file:0', NOW, dt.timezone.utc))
        self.assertIsNone(collector.parse_nginx_line(line.replace(b'server: keynest.store', b'server: other.example'), 'file:0', NOW, dt.timezone.utc))
        self.assertIsNone(collector.parse_nginx_line(line, 'file:0', NOW + dt.timedelta(days=2), dt.timezone.utc))
        self.assertIsNone(collector.parse_nginx_line(nginx_line(address='not-an-ip'), 'file:0', NOW, dt.timezone.utc))
        connection = collector.parse_nginx_line(nginx_line('limiting connections by zone "keynest_connections"', '2001:db8::1'), 'file:0', NOW, dt.timezone.utc)
        self.assertEqual(connection['route'], '/nginx/connections')
        self.assertEqual(connection['ip'], '2001:db8::1')
        vietnam = collector.parse_nginx_line(line.replace(b'10:00:00', b'17:00:00'), 'file:0', NOW, dt.timezone(dt.timedelta(hours=7)))
        self.assertEqual(dt.datetime.fromisoformat(vietnam['observed_at']), NOW)

    def test_nginx_cursor_retries_duplicate_lines_partial_tail_and_rotation(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            log, cursor = root / 'nginx-error.log', root / 'nginx-cursor.json'
            line = nginx_line()
            log.write_bytes(line + line + line[:-10])
            received = []
            def send(events):
                received.extend(events)
                raise RuntimeError('ack lost')
            with self.assertRaises(RuntimeError):
                collector.collect_nginx(log, cursor, send, NOW, dt.timezone.utc)
            self.assertFalse(cursor.exists())
            retry = []
            self.assertEqual(collector.collect_nginx(log, cursor, retry.extend, NOW, dt.timezone.utc), 2)
            self.assertEqual([event['id'] for event in received], [event['id'] for event in retry])
            self.assertEqual(len({event['id'] for event in retry}), 2)
            with log.open('ab') as output:
                output.write(line[-10:])
            self.assertEqual(collector.collect_nginx(log, cursor, retry.extend, NOW, dt.timezone.utc), 1)
            with log.open('ab') as output:
                output.write(line)
            log.rename(root / 'nginx-error.log.1')
            log.write_bytes(line)
            self.assertEqual(collector.collect_nginx(log, cursor, retry.extend, NOW, dt.timezone.utc), 1)
            self.assertEqual(collector.collect_nginx(log, cursor, retry.extend, NOW, dt.timezone.utc), 1)
            self.assertEqual(collector.collect_nginx(log, cursor, retry.extend, NOW, dt.timezone.utc), 0)
            self.assertEqual(len({event['id'] for event in retry}), 5)
            self.assertEqual(set(json.loads(cursor.read_text())), {'inode', 'device', 'offset'})

    def test_nginx_batch_ack_keeps_committed_prefix_when_next_batch_fails(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            log, cursor = root / 'nginx-error.log', root / 'nginx-cursor.json'
            log.write_bytes(nginx_line() * 101)
            received = []
            def send(events):
                received.append(events)
                if len(received) == 2:
                    raise RuntimeError('second ack lost')
            with self.assertRaises(RuntimeError):
                collector.collect_nginx(log, cursor, send, NOW, dt.timezone.utc)
            self.assertEqual(len(received[0]), 100)
            retry = []
            self.assertEqual(collector.collect_nginx(log, cursor, retry.extend, NOW, dt.timezone.utc), 1)
            self.assertEqual(retry[0]['id'], received[1][0]['id'])

    def test_native_formats_privacy_and_one_event_per_transaction(self):
        for boundary in ['--abc123-', '---long-native-boundary---']:
            event = collector.parse_record(record(boundary), NOW)
            self.assertEqual(event['ip'], '192.0.2.8')
            self.assertEqual(event['rule_ids'], [930120])
            self.assertEqual(event['count'], 1)
            text = json.dumps(event)
            for secret in ['private-product-key', 'DO-NOT-COPY', '?token', 'Authorization']:
                self.assertNotIn(secret, text)
        self.assertIsNone(collector.parse_record(record(address='invalid-address'), NOW))
        self.assertIsNone(collector.parse_record(record(), NOW + dt.timedelta(days=2)))
        self.assertIsNone(collector.parse_record(record(rule=100012), NOW))

    def test_retry_dedup_partial_tail_and_rotation(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            log, cursor = root / 'audit.log', root / 'cursor.json'
            full, partial = record(), record('--partial-')
            log.write_bytes(full + b'\n' + partial[:-8])
            received = []
            def fail(events):
                received.extend(events)
                raise RuntimeError('ack lost')
            with self.assertRaises(RuntimeError):
                collector.collect(log, cursor, fail, NOW)
            self.assertFalse(cursor.exists())
            second = []
            self.assertEqual(collector.collect(log, cursor, second.extend, NOW), 1)
            self.assertEqual(received[0]['id'], second[0]['id'])
            with log.open('ab') as stream:
                stream.write(partial[-8:])
            self.assertEqual(collector.collect(log, cursor, second.extend, NOW), 1)
            self.assertEqual(collector.collect(log, cursor, second.extend, NOW), 0)
            with log.open('ab') as stream:
                stream.write(b'\n' + record('--old-before-rotate-'))
            log.rename(root / 'audit.log.1')
            log.write_bytes(record('--new-after-rotate-'))
            self.assertEqual(collector.collect(log, cursor, second.extend, NOW), 1)
            self.assertEqual(collector.collect(log, cursor, second.extend, NOW), 1)
            self.assertEqual(len({e['id'] for e in second}), 4)
            self.assertNotIn('private-product-key', cursor.read_text())


if __name__ == '__main__':
    unittest.main()
