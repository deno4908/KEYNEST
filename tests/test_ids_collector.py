import datetime as dt
import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('ids_collector', Path(__file__).parents[1] / 'deploy/ids/collect_waf.py')
collector = importlib.util.module_from_spec(spec)
spec.loader.exec_module(collector)
NOW = dt.datetime(2026, 12, 9, 10, tzinfo=dt.timezone.utc)


def record(boundary='--fixture-', address='192.0.2.8', message='private-product-key', rule=930120):
    return (f'{boundary}A--\n[09/Dec/2026:10:00:00 +0000] transaction {address} 1234 127.0.0.1 443\n'
            f'{boundary}B--\nAuthorization: Bearer DO-NOT-COPY\n'
            f'{boundary}H--\nMessage: Warning. [id "{rule}"] [data "{message}"] [uri "/api/private?token=secret"]\n'
            f'{boundary}Z--').encode()


class CollectorTests(unittest.TestCase):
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
