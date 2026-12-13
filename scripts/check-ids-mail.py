#!/usr/bin/env python3
"""Read-only WEB diagnostics. Output aggregates only; never print raw logs/secrets."""

import argparse
import collections
import datetime as dt
import json
import ipaddress
import os
import re
import stat
import subprocess
import sys
from pathlib import Path

MAX_LOG_BYTES = 8 * 1024 * 1024

NODE_CHECK = r"""
import fs from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';
import {isIP} from 'node:net';
const stop = code => { const error = new Error(); error.safeCode = code; throw error; };
const number = value => Number.isFinite(Number(value)) ? Math.max(0, Number(value)) : 0;
const stamp = value => value && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
const label = (value, allowed) => allowed.includes(value) ? value : 'other';
const statuses = ['pending','sending','sent','failed','cancelled'];
const kinds = ['rate_limit','auth_failure','captcha_failure','permission_denied','invalid_input','exploit_probe','waf_match'];
const routes = ['/api/*','/api/admin/*','/api/auth/*','/api/seller/*','/api/webhooks/*','/nginx/api','/nginx/webhooks','/nginx/connections','/nginx/studio-check','/probe','/waf'];
const errorLabel = value => !value ? 'none' : /^provider_http_[1-5][0-9]{2}$/.test(value) ||
  ['provider_network_or_invalid_recipient','provider_network_or_timeout','worker_lease_exhausted'].includes(value) ? value : 'other';
try {
  const input = JSON.parse(fs.readFileSync(0, 'utf8'));
  if (!isIP(input.selfhost_ip)) stop('INVALID_SELFHOST_IP');
  const require = createRequire(path.join(process.cwd(), 'package.json'));
  const {parse} = require('dotenv');
  const {createClient} = require('@supabase/supabase-js');
  // Same precedence as dotenv in the running service. Values remain in memory.
  const env = {...parse(fs.readFileSync('.env')), ...input.process_env};
  if (env.APP_MODE !== 'supabase' || new URL(env.SUPABASE_URL).origin !== 'https://db.keynest.store')
    stop('WEB_NOT_USING_EXPECTED_SELFHOST');
  if (!env.SUPABASE_SERVICE_ROLE_KEY) stop('SERVICE_CONFIGURATION_MISSING');
  const client = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: {persistSession:false, autoRefreshToken:false},
    global: {fetch: (url, options = {}) => {
      // Enforce read-only access even if a later query is accidentally changed.
      if ((options.method || 'GET').toUpperCase() !== 'GET' || options.body) stop('WRITE_REQUEST_REFUSED');
      if (new URL(url).origin !== 'https://db.keynest.store') stop('UNEXPECTED_DESTINATION');
      return fetch(url, {...options, redirect:'error', signal:AbortSignal.timeout(15000)});
    }},
  });
  const now = Date.now(), since = new Date(now - 48*3600000).toISOString();
  const read = async (query, code) => {
    const {data,error} = await query;
    if (error || !Array.isArray(data)) stop(code);
    return data;
  };
  const page = async (make, code) => {
    const rows = [];
    for (let offset=0; offset<3000; offset+=500) {
      const part = await read(make().range(offset,offset+499), code);
      rows.push(...part);
      if (part.length < 500) return {rows, truncated:false};
    }
    return {rows,truncated:true};
  };
  const settings = (await read(client.from('security_settings').select('ids_email_enabled,ids_threshold,ids_window_seconds,ids_email_cooldown_minutes').limit(1), 'SETTINGS_READ_FAILED'))[0];
  const incident = (await read(client.from('ids_incident_live').select('id,score,event_count,status,last_seen,window_started,last_alert_at').eq('ip',input.selfhost_ip).limit(1), 'INCIDENT_READ_FAILED'))[0];
  let events = {rows:[],truncated:false};
  if (incident) events = await page(() => client.from('ids_events').select('id,source,kind,route,count,rule_ids,created_at').eq('incident_id',incident.id).gte('created_at',since).order('created_at',{ascending:false}).order('id'), 'EVENT_READ_FAILED');
  const groups = new Map();
  for (const row of events.rows) {
    const hour = stamp(row.created_at)?.slice(0,13) || 'unknown';
    const ids=Array.isArray(row.rule_ids)?row.rule_ids.filter(id=>Number.isSafeInteger(id)&&id>=1&&id<=9999999).slice(0,20):[];
    const values = [hour,label(row.source,['app','nginx','waf']),label(row.kind,kinds),label(row.route,routes),ids];
    const key = JSON.stringify(values);
    groups.set(key,(groups.get(key)||0)+number(row.count));
  }
  const eventGroups = [...groups].map(([key,count]) => {
    const [hour_utc,source,kind,route,rule_ids] = JSON.parse(key); return {hour_utc,source,kind,route,rule_ids,count};
  }).sort((a,b) => b.hour_utc.localeCompare(a.hour_utc) || b.count-a.count);
  const columns = 'id,status,attempts,created_at,sent_at,available_at,lease_until,last_error';
  const seconds = (a,b) => stamp(a) && stamp(b) ? Math.max(0,Math.round((Date.parse(a)-Date.parse(b))/1000)) : null;
  const job = row => ({status:label(row.status,statuses),attempts:number(row.attempts),queued_utc:stamp(row.created_at),
    accepted_by_provider_utc:stamp(row.sent_at),queue_to_provider_seconds:seconds(row.sent_at,row.created_at),error:errorLabel(row.last_error)});
  const queues = {};
  for (const table of ['security_alert_emails','order_receipts']) {
    const recent = await page(() => client.from(table).select(columns).gte('created_at',since).order('created_at',{ascending:false}).order('id'), 'QUEUE_READ_FAILED');
    const pending = await page(() => client.from(table).select(columns).in('status',['pending','sending']).order('created_at').order('id'), 'QUEUE_READ_FAILED');
    const counts = {}, errors = {};
    let ready=0, expired=0, oldest=0;
    for (const row of recent.rows) {
      const status=label(row.status,statuses), error=errorLabel(row.last_error);
      counts[status]=(counts[status]||0)+1;
      if (error!=='none') errors[error]=(errors[error]||0)+1;
    }
    for (const row of pending.rows) {
      oldest=Math.max(oldest,seconds(new Date(now).toISOString(),row.created_at)||0);
      if (row.status==='pending' && Date.parse(row.available_at)<=now) ready++;
      if (row.status==='sending' && Date.parse(row.lease_until)<=now) expired++;
    }
    const delays=recent.rows.map(row=>seconds(row.sent_at,row.created_at)).filter(value=>value!==null).sort((a,b)=>a-b);
    queues[table]={recent_48h_status:counts,recent_48h_errors:errors,recent_rows_scanned:recent.rows.length,
      recent_truncated:recent.truncated,pending_rows_scanned:pending.rows.length,pending_truncated:pending.truncated,
      ready_pending:ready,expired_sending_leases:expired,oldest_pending_seconds:oldest,
      sent_samples:delays.length,queue_to_provider_p50_seconds:delays.length?delays[Math.floor((delays.length-1)*0.5)]:null,
      queue_to_provider_max_seconds:delays.at(-1)??null,
      recent_jobs:recent.rows.slice(0,8).map(job)};
  }
  // Optionally correlate an email's idempotency header. Never
  // request recipient, payload, product keys, Auth users, or claim tokens.
  const correlation = input.email_job_id;
  if (correlation && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(correlation)) stop('INVALID_MAIL_JOB_ID');
  const match=correlation?(await read(client.from('security_alert_emails').select(columns+',incident_id').eq('id',correlation).limit(1), 'MAIL_CORRELATION_READ_FAILED'))[0]:null;
  const release=fs.existsSync('dist/release.txt')?fs.readFileSync('dist/release.txt','utf8').trim():'';
  console.log(JSON.stringify({format:1,read_only:true,credentials_included:false,checked_utc:new Date(now).toISOString(),
    release:/^[a-f0-9]{40}$/.test(release)?release:null,web_uses_expected_selfhost:true,
    config:{studio_gate_enabled:env.STUDIO_GATE_ENABLED==='true',receipts_enabled:env.ORDER_RECEIPTS_ENABLED==='true',
      security_emails_enabled:env.SECURITY_EMAILS_ENABLED==='true'||(env.SECURITY_EMAILS_ENABLED!=='false'&&Boolean(env.BREVO_API_KEY&&env.ORDER_RECEIPTS_FROM)),
      mail_credentials_present:Boolean(env.BREVO_API_KEY&&env.ORDER_RECEIPTS_FROM)},
    ids_settings:settings?{email_enabled:settings.ids_email_enabled===true,threshold:number(settings.ids_threshold),
      window_seconds:number(settings.ids_window_seconds),email_cooldown_minutes:number(settings.ids_email_cooldown_minutes)}:null,
    incident:incident?{found:true,score:number(incident.score),event_count:number(incident.event_count),
      status:label(incident.status,['watching','open','reviewed']),last_seen_utc:stamp(incident.last_seen),
      window_started_utc:stamp(incident.window_started),last_alert_utc:stamp(incident.last_alert_at)}:{found:false},
    ids_events_48h:{rows_scanned:events.rows.length,truncated:events.truncated,groups:eventGroups.slice(0,60),groups_omitted:Math.max(0,eventGroups.length-60)},
    supplied_email:{correlation_requested:Boolean(correlation),job_found:Boolean(match),matches_selfhost_incident:Boolean(match&&incident&&match.incident_id===incident.id),...(match?job(match):{})},queues}));
} catch (error) {
  console.log(JSON.stringify({stopped:true,reason:error.safeCode||'READ_ONLY_DATABASE_CHECK_FAILED'}));
  process.exitCode=1;
}
"""


def run(args, timeout=20):
    return subprocess.run(args, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout)


def category(target):
    target = target.split("?", 1)[0]
    if target == "/api/studio-gate/check":
        return "studio_check"
    if target == "/api/studio-gate/exchange":
        return "studio_exchange"
    if target == "/api/health":
        return "health"
    return "other_api" if target.startswith("/api/") else "other"


def read_tail(path):
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
    with os.fdopen(fd, "rb") as stream:
        metadata = os.fstat(stream.fileno())
        if not stat.S_ISREG(metadata.st_mode):
            raise ValueError("NOT_REGULAR_LOG")
        start = max(0, metadata.st_size - MAX_LOG_BYTES)
        stream.seek(start)
        if start:
            stream.readline()
        return stream.read(MAX_LOG_BYTES).decode("utf-8", "replace"), bool(start)


ACCESS = r'^(__TARGET_IP__)\s+(?:\S+\s+){0,3}\[([^\]]+)\]\s+"[A-Z]+\s+(\S+)\s+HTTP/[0-9.]+"\s+([1-5][0-9]{2})\s'
LIMIT = r'^(?P<time>\d{4}/\d{2}/\d{2} \d{2}:\d{2}:\d{2}) \[(?:warn|error)\] \d+#\d+: \*\d+ limiting (?:requests, excess: [0-9.]+ by zone "(?P<zone>keynest_api|keynest_webhooks|keynest_studio_check)"|connections by zone "(?P<connections>keynest_connections)"), client: __TARGET_IP__, server: (?:www\.)?keynest\.store,'


def summarize_logs(access_texts, error_texts, now=None, timezone=None, *, target_ip):
    address = ipaddress.ip_address(target_ip)
    target = ('(?:::ffff:)?' if address.version==4 else '')+re.escape(str(address))
    access_pattern = re.compile(ACCESS.replace('__TARGET_IP__',target))
    limit_pattern = re.compile(LIMIT.replace('__TARGET_IP__',target))
    now = now or dt.datetime.now(dt.timezone.utc)
    cutoff = now - dt.timedelta(hours=48)
    access, limits = collections.Counter(), collections.Counter()
    unmatched = 0
    for text in access_texts:
        for line in text.splitlines():
            match = access_pattern.match(line)
            if not match:
                if re.match('^'+target+r'\s', line):
                    unmatched += 1
                continue
            try:
                when = dt.datetime.strptime(match[2], "%d/%b/%Y:%H:%M:%S %z").astimezone(dt.timezone.utc)
            except ValueError:
                unmatched += 1
                continue
            if cutoff <= when <= now + dt.timedelta(minutes=5):
                access[(when.strftime("%Y-%m-%dT%H"), category(match[3]), int(match[4]))] += 1
    for text in error_texts:
        for line in text.splitlines():
            match = limit_pattern.match(line)
            if not match:
                continue
            try:
                when = dt.datetime.strptime(match["time"], "%Y/%m/%d %H:%M:%S")
                # Nginx error logs use the server's local timezone; fixtures
                # can state it explicitly instead of inheriting the CI host's.
                when = (when.replace(tzinfo=timezone) if timezone else when.astimezone()).astimezone(dt.timezone.utc)
            except ValueError:
                continue
            if cutoff <= when <= now + dt.timedelta(minutes=5):
                request = re.search(r' request: "[A-Z]+ (\S+) HTTP/', line[match.end():])
                limits[(when.strftime("%Y-%m-%dT%H"), match["zone"] or match["connections"], category(request[1]) if request else "unknown")] += 1
    access_groups = [{"hour_utc": h, "route_group": c, "status": s, "count": n} for (h, c, s), n in access.items()]
    limit_groups = [{"hour_utc": h, "zone": z, "route_group": c, "count": n} for (h, z, c), n in limits.items()]
    for groups in (access_groups, limit_groups):
        groups.sort(key=lambda row: (row["hour_utc"], row["count"]), reverse=True)
    return {"scope": "selfhost_ip_only", "access_groups": access_groups[:60], "limit_groups": limit_groups[:60],
            "groups_omitted": max(0, len(access_groups)-60)+max(0, len(limit_groups)-60), "unparsed_target_access_lines": unmatched}


def nginx_diagnostics(target_ip):
    result = run(["nginx", "-T"])
    if result.returncode:
        return {"available": False}
    dump = result.stdout + result.stderr
    paths = {"access": set(), "error": set()}
    for kind, raw in re.findall(r'^\s*(access|error)_log\s+([^;\s]+)', dump, re.M):
        path = Path(raw)
        if path.is_absolute() and "/var/log/" in str(path) and ".." not in path.parts:
            paths[kind].add(path)
    paths["access"].update([Path("/var/log/nginx/keynest-access.log"), Path("/var/log/nginx/access.log")])
    paths["error"].update([Path("/var/log/keynest-waf/nginx-error.log"), Path("/var/log/nginx/error.log")])
    texts, counts, bounded = {"access": [], "error": []}, {}, False
    for kind in paths:
        counts[kind] = 0
        # Current + plain previous rotation, bounded to 4 files per log type.
        candidates = sorted(paths[kind], key=lambda p: ("keynest" not in str(p), str(p)))
        candidates = [p for pair in ((p, Path(str(p)+".1")) for p in candidates) for p in pair]
        seen = set()
        for path in candidates:
            if counts[kind] >= 4:
                break
            try:
                metadata = path.stat()
                identity = (metadata.st_dev, metadata.st_ino)
                if identity in seen:
                    continue
                content, partial = read_tail(path)
                seen.add(identity)
                texts[kind].append(content)
                bounded |= partial
                counts[kind] += 1
            except (OSError, ValueError):
                continue
    report = summarize_logs(texts["access"], texts["error"],target_ip=target_ip)
    # Only selected numeric declarations; do not echo raw Nginx configuration.
    rates = [{"zone": z, "rate": r} for z, r in re.findall(r'limit_req_zone\s+[^;]+?zone=(keynest_api|keynest_webhooks|keynest_studio_check):[^;]+?rate=(\d+r/[sm])\s*;', dump)]
    uses = [{"zone": z, "burst": int(b or 0), "nodelay": bool(n)} for z, b, n in re.findall(r'\blimit_req\s+zone=(keynest_api|keynest_webhooks|keynest_studio_check)(?:\s+burst=(\d+))?(?:\s+(nodelay))?\s*;', dump)]
    report.update(available=True, files_read=counts, bounded_tail_only=True, at_least_one_tail_truncated=bounded,
                  configured_rates=rates, configured_limits=uses)
    return report


def worker_diagnostics():
    result = run(["journalctl", "-u", "keynest.service", "--since", "48 hours ago", "-n", "3000", "--no-pager", "-o", "cat"])
    patterns = {
        "ids_queue_unavailable": r'IDS email queue unavailable; (?:check migration 061\.|delivery will retry\.)',
        "receipts_queue_unavailable": r'Order receipt queue unavailable; will retry\.',
        "ids_provider_deferred": r'IDS email delivery deferred: (?:provider_http_[1-5][0-9]{2}|provider_network_or_invalid_recipient)',
        "receipts_provider_deferred": r'Order receipt delivery deferred: (?:provider_http_[1-5][0-9]{2}|provider_network_or_timeout)',
    }
    return {"available": result.returncode == 0, "last_3000_lines_only": True,
            **{name: sum(bool(re.fullmatch(pattern, line)) for line in result.stdout.splitlines()) for name, pattern in patterns.items()}}


def main():
    options = argparse.ArgumentParser(description=__doc__)
    options.add_argument('--selfhost-ip', required=True, type=lambda value:str(ipaddress.ip_address(value)),help='Exact host IP from private administration configuration; never printed.')
    options.add_argument('--email-job-id', help='Optional idempotency UUID from the email source; not printed in reports.')
    args = options.parse_args()
    if args.email_job_id and not re.fullmatch(r'[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}',args.email_job_id):
        raise RuntimeError('INVALID_MAIL_JOB_ID')
    result = run(["systemctl", "show", "keynest.service", "-p", "MainPID", "--value"])
    pid = result.stdout.strip()
    if result.returncode or not re.fullmatch(r'[1-9][0-9]*', pid):
        raise RuntimeError("WEB_NOT_RUNNING")
    runtime = Path(f"/proc/{pid}/cwd").resolve(strict=True)
    if not (runtime/"server/security-alerts.js").is_file() or not (runtime/"package.json").is_file():
        raise RuntimeError("WEB_RUNTIME_NOT_FOUND")
    process_env = dict(item.split("=", 1) for item in Path(f"/proc/{pid}/environ").read_bytes().decode("utf-8").split("\0") if "=" in item)
    result = subprocess.run(["node", "--input-type=module", "-e", NODE_CHECK], cwd=runtime,
        input=json.dumps({"process_env": process_env,"email_job_id":args.email_job_id,"selfhost_ip":args.selfhost_ip}), capture_output=True, text=True, encoding="utf-8", timeout=240)
    report = json.loads(result.stdout)
    if result.returncode or report.get("read_only") is not True:
        raise RuntimeError(report.get("reason", "DATABASE_CHECK_FAILED"))
    for name, check in (("nginx", lambda:nginx_diagnostics(args.selfhost_ip)), ("worker_logs", worker_diagnostics)):
        try:
            report[name] = check()
        except (OSError, subprocess.SubprocessError, ValueError):
            report[name] = {"available": False}
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        reason = str(error) if isinstance(error, RuntimeError) else "READ_ONLY_CHECK_FAILED"
        if not re.fullmatch(r'[A-Z_]{1,64}', reason):
            reason = "READ_ONLY_CHECK_FAILED"
        print("IDS_MAIL_CHECK_STOPPED: " + reason, file=sys.stderr)
        sys.exit(1)
