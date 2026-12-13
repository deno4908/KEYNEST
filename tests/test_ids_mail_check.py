import datetime as dt
import importlib.util
import json
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("ids_mail_check", ROOT / "scripts/check-ids-mail.py")
checker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(checker)


class IdsMailDiagnosticsTests(unittest.TestCase):
    def test_access_summary_separates_studio_429_and_removes_private_fields(self):
        logs = '\n'.join([
            '192.0.2.87 - - [13/Dec/2026:11:39:00 +0700] "GET /api/studio-gate/check?secret=PRIVATE HTTP/1.1" 429 20 "-" "PRIVATE-UA"',
            '192.0.2.87 - - [13/Dec/2026:11:39:01 +0700] "GET /api/studio-gate/check HTTP/2.0" 403 20 "-" "PRIVATE-UA"',
            '192.0.2.87 - - [13/Dec/2026:11:39:02 +0700] "POST /api/orders/PRIVATE-ID HTTP/1.1" 200 20 "-" "PRIVATE-UA"',
            '198.51.100.10 - - [13/Dec/2026:11:39:03 +0700] "GET /api/studio-gate/check HTTP/1.1" 429 20 "-" "PRIVATE-UA"',
            '192.0.2.87.attacker.invalid - - [13/Dec/2026:11:39:03 +0700] "GET /api/studio-gate/check HTTP/1.1" 429 20 "-" "PRIVATE-UA"',
            '192.0.2.87 - - [01/Dec/2026:11:39:03 +0700] "GET /api/studio-gate/check HTTP/1.1" 429 20 "-" "PRIVATE-UA"',
        ])
        report = checker.summarize_logs([logs], [], dt.datetime(2026, 12, 13, 5, tzinfo=dt.timezone.utc),target_ip='192.0.2.87')
        self.assertEqual(sum(row['count'] for row in report['access_groups']), 3)
        self.assertIn({'hour_utc': '2026-12-13T04', 'route_group': 'studio_check', 'status': 429, 'count': 1}, report['access_groups'])
        self.assertNotIn('PRIVATE', json.dumps(report))
        self.assertNotIn('198.51.100.10', json.dumps(report))

    def test_nginx_limit_requires_real_prefix_and_target_client(self):
        prefix = '2026/12/13 11:39:00 [error] 42#42: *100 '
        good = prefix + 'limiting requests, excess: 10.200 by zone "keynest_api", client: 192.0.2.87, server: keynest.store, request: "GET /api/studio-gate/check?PRIVATE HTTP/2.0", host: "keynest.store"'
        fake = prefix + 'unrelated error, client: 198.51.100.10, server: keynest.store, request: "GET /?limiting requests, excess: 10.200 by zone \"keynest_api\", client: 192.0.2.87 HTTP/1.1"'
        delayed = good.replace('limiting requests, excess:', 'delaying request, excess:')
        now=dt.datetime(2026,12,13,5,tzinfo=dt.timezone.utc)
        vn=dt.timezone(dt.timedelta(hours=7))
        report = checker.summarize_logs([], ['\n'.join([good, fake, delayed])], now, timezone=vn,target_ip='192.0.2.87')
        self.assertEqual(len(report['limit_groups']), 1)
        self.assertEqual(report['limit_groups'][0]['count'], 1)
        self.assertEqual(report['limit_groups'][0]['route_group'], 'studio_check')
        self.assertEqual(report['limit_groups'][0]['hour_utc'], '2026-12-13T04')
        utc_report=checker.summarize_logs([], [good.replace('11:39:00','04:39:00')], now, timezone=dt.timezone.utc,target_ip='192.0.2.87')
        self.assertEqual(utc_report['limit_groups'],report['limit_groups'])
        self.assertNotIn('PRIVATE', json.dumps(report))

    def test_compact_access_format_with_one_identity_field(self):
        line = '192.0.2.87 - [13/Dec/2026:11:39:00 +0700] "GET /api/studio-gate/check HTTP/2.0" 403 20 "PRIVATE"'
        report = checker.summarize_logs([line], [], dt.datetime(2026,12,13,5,tzinfo=dt.timezone.utc),target_ip='192.0.2.87')
        self.assertEqual(report['unparsed_target_access_lines'],0)
        self.assertEqual(report['access_groups'][0]['route_group'],'studio_check')
        self.assertEqual(report['access_groups'][0]['status'],403)

    def test_tail_is_bounded_and_rejects_directory(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / 'access.log'
            path.write_bytes(b'x' * (checker.MAX_LOG_BYTES + 5) + b'\nlast line\n')
            content, truncated = checker.read_tail(path)
            self.assertTrue(truncated)
            self.assertLessEqual(len(content), checker.MAX_LOG_BYTES)
            self.assertTrue(content.endswith('last line\n'))
            with self.assertRaises((ValueError, OSError)):
                checker.read_tail(Path(directory))

    def node_check(self, *, fail=False, process_env=None):
        (ROOT / '.data').mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(dir=ROOT / '.data') as directory:
            runtime = Path(directory)
            (runtime / 'package.json').write_text('{"type":"module"}', encoding='utf-8')
            (runtime / '.env').write_text('APP_MODE=supabase\nSUPABASE_URL=https://db.keynest.store\nSUPABASE_SERVICE_ROLE_KEY=PRIVATE-KEY\nBREVO_API_KEY=PRIVATE-MAIL-KEY\nORDER_RECEIPTS_FROM=PRIVATE@example.test\nORDER_RECEIPTS_ENABLED=true\nSTUDIO_GATE_ENABLED=true\n', encoding='utf-8')
            prefix = 'const fail=' + json.dumps(fail) + ';\n' + r'''
globalThis.fetch = async (address, options={}) => {
  const url = new URL(address);
  if ((options.method||'GET')!=='GET' || options.body || !url.pathname.startsWith('/rest/v1/')) throw new Error('Non-read-only request');
  const selection=url.searchParams.get('select')||'';
  if (selection.includes('*') || /payload|recipient|claim_token|password/.test(selection)) throw new Error('Private fields requested');
  if (fail) return Response.json({message:'PRIVATE-DATABASE-ERROR'},{status:500});
  const now=Date.now();
  const stamp=delta=>new Date(now-delta*1000).toISOString();
  const table=url.pathname.split('/').at(-1);
  let data;
  if (table==='security_settings') data=[{ids_email_enabled:true,ids_threshold:20,ids_window_seconds:300,ids_email_cooldown_minutes:60}];
  else if (table==='ids_incident_live') data=[{id:'PRIVATE-INCIDENT',score:185,event_count:185,status:'open',last_seen:stamp(0),window_started:stamp(30)}];
  else if (table==='ids_events') data=[{id:'PRIVATE-EVENT',source:'nginx',kind:'rate_limit',route:'/nginx/api',count:185,created_at:stamp(5)},
    {id:'PRIVATE-EVENT2',source:'PRIVATE-SOURCE',kind:'PRIVATE-KIND',route:'/api/PRIVATE-PATH',count:2,created_at:stamp(5)}];
  else if (table==='security_alert_emails' && url.searchParams.has('id')) data=[{id:'PRIVATE-JOB',incident_id:'PRIVATE-INCIDENT',status:'sent',attempts:1,created_at:stamp(40),sent_at:stamp(35)}];
  else if (['security_alert_emails','order_receipts'].includes(table)) {
    data=url.searchParams.has('status') ? [{id:'PRIVATE-PENDING',status:'pending',attempts:3,created_at:stamp(600),available_at:stamp(10)}]
      : [{id:'PRIVATE-JOB',status:'sent',attempts:2,created_at:stamp(100),sent_at:stamp(20)},
         {id:'PRIVATE-JOB2',status:'failed',attempts:8,created_at:stamp(200),last_error:'PRIVATE-INTERNAL-ERROR'},
         {id:'PRIVATE-JOB3',status:'pending',attempts:2,created_at:stamp(300),last_error:'provider_http_429'}];
  } else throw new Error('Unexpected request');
  return Response.json(data);
};
'''
            result = subprocess.run(['node', '--input-type=module', '-e', prefix+checker.NODE_CHECK], cwd=runtime,
                input=json.dumps({'process_env': process_env or {},'email_job_id':'11111111-1111-4111-8111-111111111111','selfhost_ip':'192.0.2.87'}), capture_output=True, text=True, encoding='utf-8', timeout=30)
            self.assertNotIn('PRIVATE', result.stdout)
            self.assertNotIn('PRIVATE', result.stderr)
            return result.returncode, json.loads(result.stdout)

    def test_metadata_reads_match_job_and_measure_queue_without_private_output(self):
        code, report = self.node_check()
        self.assertEqual(code, 0)
        self.assertTrue(report['read_only'])
        self.assertFalse(report['credentials_included'])
        self.assertEqual(report['incident']['score'], 185)
        self.assertTrue(report['supplied_email']['matches_selfhost_incident'])
        self.assertEqual(report['supplied_email']['queue_to_provider_seconds'], 5)
        queue = report['queues']['order_receipts']
        self.assertEqual(queue['ready_pending'], 1)
        self.assertEqual(queue['queue_to_provider_max_seconds'], 80)
        self.assertEqual(queue['recent_48h_errors'], {'other': 1, 'provider_http_429': 1})

    def test_database_failure_is_fixed_label(self):
        code, report = self.node_check(fail=True)
        self.assertEqual(code, 1)
        self.assertEqual(report['reason'], 'SETTINGS_READ_FAILED')

    def test_active_process_environment_takes_precedence_and_wrong_db_is_rejected(self):
        code, report = self.node_check(process_env={'SUPABASE_URL': 'https://example.invalid'})
        self.assertEqual(code, 1)
        self.assertEqual(report['reason'], 'WEB_NOT_USING_EXPECTED_SELFHOST')


if __name__ == '__main__':
    unittest.main()
