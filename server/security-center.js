import { Router } from 'express';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AppError } from './security.js';
import { idsPoints, idsWindow, idsIncidentState } from '../shared/ids-policy.js';
import { canonicalIp,isIdsExempt } from './ids-identity.js';
export { canonicalIp } from './ids-identity.js';

export const securitySettingsInput = z.object({
  password_expiry_enabled: z.boolean(), password_max_age_days: z.number().int().min(0).max(365),
  ids_email_enabled: z.boolean(), ids_threshold: z.number().int().min(5).max(200),
  ids_window_seconds: z.number().int().min(60).max(3600), ids_email_cooldown_minutes: z.number().int().min(15).max(1440),
}).strict();
const kinds = Object.keys(idsPoints);
export const idsEventInput = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/), ip: z.string().transform(canonicalIp).refine(Boolean),
  source: z.enum(['app', 'waf', 'nginx']), kind: z.enum(kinds),
  route: z.string().max(100).regex(/^\/[a-zA-Z0-9_/*.-]*$/), count: z.number().int().min(1).max(10000),
  rule_ids: z.array(z.number().int().min(1).max(9999999)).max(20).default([]),
  observed_at: z.iso.datetime({ offset: true }),
}).strict();
const setupError = () => Object.assign(new AppError('Trung tâm bảo mật cần cập nhật migration 069_ids_accuracy.sql.', 503), { code: 'SECURITY_SETUP_REQUIRED' });
const requestPath = req => {
  let path = (req.originalUrl || '').split('?')[0].toLowerCase();
  try { path = decodeURIComponent(path); } catch { /* Never store raw invalid input. */ }
  return path.toLowerCase().replace(/\/+$/, '') || '/';
};
export function classifyIdsResponse(req, status) {
  if (req.ipBanned) return null;
  const path = requestPath(req);
  if (req.idsSignal && kinds.includes(req.idsSignal)) return req.idsSignal;
  if (/(?:^|\/)(?:\.env|\.git|wp-admin|wp-login\.php|etc\/passwd)(?:\/|$)/.test(path)) return 'exploit_probe';
  if (status === 429) return 'rate_limit';
  if (path === '/api/auth/login' && status === 401) return 'auth_failure';
  // Session expiry, MFA, password expiry and admin OTP are ordinary gates.
  if (/^\/api\/admin(?:\/|$)/.test(path) && status === 403 && req.user && req.user.role !== 'admin') return 'permission_denied';
  return null;
}

export function createSecurityCenter({ store, config, ipAccess, clock = Date.now, logger = console }) {
  const demo = !!store.db, pending = new Map();
  const exempt = ip => isIdsExempt(ip,config.idsExemptIps);
  const excludeIps = (request,column='ip') => config.idsExemptIps?.length
    ? request.not(column,'in',`(${config.idsExemptIps.join(',')})`) : request;
  let flushing = false, dropped = 0, nextFlushAt = 0, nextPruneAt = 0, lastFlush = null, unavailable = false;
  let lastHeartbeat = null;
  const heartbeat = report => { lastHeartbeat = { ...report, received_at: new Date(clock()).toISOString() }; };
  const collectorHealth = () => ({ heartbeat_at: lastHeartbeat?.received_at || null,
    connected: !!lastHeartbeat && clock() - Date.parse(lastHeartbeat.received_at) <= 150000,
    sources: lastHeartbeat ? { waf: lastHeartbeat.waf, nginx: lastHeartbeat.nginx } : null });
  if (demo) {
    const start = new Date(clock()).toISOString();
    store.db.security_settings ||= { password_expiry_enabled: true, password_max_age_days: 1,
      password_activated_at: start, ids_email_enabled: true, ids_threshold: 20, ids_window_seconds: 300,
      ids_email_cooldown_minutes: 60, updated_at: start };
    for (const user of store.db.users) user.password_changed_at ||= start;
    store.db.ids_incidents ||= []; store.db.ids_events ||= [];
    store.save();
  }
  async function query(request) {
    const result = await request;
    if (result.error) {
      if (['42P01', '42883', 'PGRST202', 'PGRST205'].includes(result.error.code)) throw setupError();
      throw new AppError('Không đọc được dữ liệu bảo mật. Vui lòng thử lại.', 503);
    }
    return result.data;
  }
  async function settings() {
    return demo ? store.db.security_settings
      : query(store.client.from('security_settings').select('*').eq('singleton', true).single());
  }
  async function record(events) {
    const batch = z.array(idsEventInput).max(100).parse(events).filter(event=>!exempt(event.ip));
    // Acknowledge filtered collector batches without retrying or writing evidence.
    if (!batch.length) return 0;
    if (!demo) return query(store.client.rpc('record_ids_events', { p_events: batch }));
    const policy = await settings();
    for (const event of batch) if (Date.parse(event.observed_at)>clock()+300000 || Date.parse(event.observed_at)<clock()-86400000)
      throw new AppError('Thời điểm IDS không hợp lệ.',400);
    for (const event of batch) {
      if (store.db.ids_events.some(row => row.id === event.id)) continue;
      let incident = store.db.ids_incidents.find(row => row.ip === event.ip);
      const now = new Date(clock()).toISOString();
      if (!incident) {
        const seen = new Date(Math.min(Date.parse(event.observed_at),clock())).toISOString();
        incident = { id: randomUUID(), ip: event.ip, first_seen: seen, last_seen: seen, window_started: now,
          score: 0, event_count: 0, signals: {}, rule_ids: [], status: 'watching', last_alert_at: null };
        store.db.ids_incidents.push(incident);
      }
      const observed = Date.parse(event.observed_at);
      incident.last_seen = new Date(Math.max(Date.parse(incident.last_seen),Math.min(observed,clock()))).toISOString();
      incident.first_seen = new Date(Math.min(Date.parse(incident.first_seen),Math.min(observed,clock()))).toISOString();
      store.db.ids_events.push({ ...event, observed_at: new Date(Math.min(observed,clock())).toISOString(), incident_id: incident.id, created_at: new Date(Math.min(observed,clock())).toISOString(), received_at: now });
      const window = idsWindow(store.db.ids_events.filter(row => row.incident_id === incident.id),clock(),policy.ids_window_seconds);
      Object.assign(incident, window, { status: idsIncidentState(incident,window,policy.ids_threshold) });
    }
    // Demo is bounded too; production retention is handled in PostgreSQL.
    store.db.ids_events = store.db.ids_events.slice(-10000);
    store.db.ids_incidents = store.db.ids_incidents.sort((a, b) => b.last_seen.localeCompare(a.last_seen)).slice(0, 2000);
    store.save(); return batch.length;
  }
  function enqueue(req, kind) {
    const ip = canonicalIp(req.ip || req.socket?.remoteAddress);
    if (!ip || exempt(ip) || !kinds.includes(kind)) return;
    const path = requestPath(req);
    const route = path === '/api/studio-gate/check' ? path : /^\/api\/admin(?:\/|$)/.test(path) ? '/api/admin/*'
      : /^\/api\/auth(?:\/|$)/.test(path) ? '/api/auth/*' : /^\/api\/seller(?:\/|$)/.test(path) ? '/api/seller/*'
      : /^\/api\/webhooks(?:\/|$)/.test(path) ? '/api/webhooks/*' : path.startsWith('/api/') ? '/api/*' : '/probe';
    const key = `${ip}|${kind}|${route}|${Math.floor(clock()/5000)}`;
    const existing = pending.get(key);
    if (existing) {
      if (existing.count < 10000) existing.count++;
      else dropped++;
      return;
    }
    if (pending.size >= 2000) { dropped++; return; }
    pending.set(key, { id: createHash('sha256').update(randomUUID()).digest('hex'), ip, kind, route, source: 'app',
      count: 1, rule_ids: [], observed_at: new Date(clock()).toISOString() });
  }
  async function flush() {
    if (flushing || clock() < nextFlushAt) return;
    flushing = true;
    for (const [key, value] of pending) {
      if (Date.parse(value.observed_at) < clock() - 86400000) { pending.delete(key); dropped += value.count; }
    }
    const batch = [...pending.entries()].slice(0, 100);
    // Remove only this snapshot. New requests get new IDs while a batch is in flight.
    batch.forEach(([key]) => pending.delete(key));
    try {
      if (batch.length) await record(batch.map(([, row]) => row));
      if (!demo && clock() >= nextPruneAt) {
        await query(store.client.rpc('prune_ids_events')); nextPruneAt = clock() + 3600000;
      }
      lastFlush = new Date(clock()).toISOString(); unavailable = false;
    } catch {
      // Keep IDs on retry, so a lost acknowledgement cannot double-count events.
      for (const [key, row] of batch) {
        if (pending.size >= 2000) { dropped += row.count; continue; }
        pending.set(`${key}|retry|${row.id}`, row);
      }
      nextFlushAt = clock() + 60000;
      if (!unavailable) logger.error('IDS storage unavailable; collection will retry.');
      unavailable = true;
    } finally { flushing = false; }
  }
  function observe(req, res, next) {
    res.once('finish', () => {
      const kind = classifyIdsResponse(req,res.statusCode);
      if (kind) enqueue(req, kind);
    });
    next();
  }
  const router = Router();
  router.get('/admin/security', async (req, res) => {
    const policy = await settings();
    const page = z.coerce.number().int().min(1).max(1000).default(1).parse(req.query.page);
    const status = z.enum(['all', 'open', 'reviewed', 'watching']).default('all').parse(req.query.status);
    let incidents, total, alerts, events, wafSeen;
    if (demo) {
      const rows = store.db.ids_incidents.map(row => {
        const window = idsWindow(store.db.ids_events.filter(event => event.incident_id === row.id),clock(),policy.ids_window_seconds);
        return { ...row,...window,status:idsIncidentState(row,window,policy.ids_threshold) };
      }).filter(row => row.score>0 && !exempt(row.ip) && (status === 'all' || row.status === status));
      incidents = rows.slice((page - 1) * 25, page * 25); total = rows.length;
      alerts = []; events = store.db.ids_events.filter(row=>!exempt(row.ip || store.db.ids_incidents.find(i=>i.id===row.incident_id)?.ip)).slice(-30).reverse();
      wafSeen = store.db.ids_events.some(row => row.source === 'waf');
    } else {
      let list = excludeIps(store.client.from('ids_incident_live').select('*', { count: 'exact' }).gt('score',0)).order('last_seen', { ascending: false });
      if (status !== 'all') list = list.eq('status', status);
      const result = await list.range((page - 1) * 25, page * 25 - 1);
      if (result.error) throw ['42P01','PGRST205'].includes(result.error.code) ? setupError() : new AppError('Không tải được các IP nghi vấn.', 503);
      incidents = result.data; total = result.count;
      alerts = (await query(excludeIps(store.client.from('security_alert_emails').select('id,incident_id,status,attempts,last_error,created_at,sent_at,incident:ids_incidents!inner(ip)'),'incident.ip')
        .order('created_at', { ascending: false }).limit(30))).map(({incident,...alert})=>alert);
      events = (await query(excludeIps(store.client.from('ids_events').select('id,incident_id,source,kind,route,count,rule_ids,created_at,received_at,incident:ids_incidents!inner(ip)'),'incident.ip')
        .order('created_at', { ascending: false }).limit(30)))
        .map(({incident,...event}) => ({...event,ip:canonicalIp(incident?.ip)}));
      wafSeen = (await query(store.client.from('ids_events').select('id').eq('source', 'waf').limit(1))).length > 0;
    }
    res.json({ settings: policy, incidents: incidents.map(row => ({...row,ban:ipAccess?.lookup(row.ip) || null})),
      total, page, alerts, events,
      ip_access: ipAccess?.status(req.ip),
      collector: { pending: pending.size, dropped, last_flush: lastFlush, unavailable, ...collectorHealth(),
        waf_connected: collectorHealth().connected && lastHeartbeat?.waf === 'ok', waf_ever_seen: wafSeen, socket_enabled: !!config.idsSocket },
      mail_configured: !!config.securityEmails?.enabled, demo });
  });
  router.put('/admin/security/settings', async (req, res) => {
    const input = securitySettingsInput.parse(req.body);
    if (demo) {
      const previous = await settings();
      if (input.password_expiry_enabled && (!previous.password_expiry_enabled ||
          (previous.password_max_age_days !== 0 && input.password_max_age_days === 0)))
        previous.password_activated_at = new Date(clock()).toISOString();
      Object.assign(previous, input, { updated_at: new Date(clock()).toISOString() });
      await store.audit(req.user.id, 'security_settings_updated', JSON.stringify(input));
    } else await query(store.client.rpc('update_security_settings', { p_actor: req.user.id, p_settings: input }));
    res.json({ ok: true });
  });
  router.post('/admin/security/incidents/:id/review', async (req, res) => {
    const id = z.uuid().parse(req.params.id);
    if (demo) {
      const row = store.db.ids_incidents.find(item => item.id === id);
      if (!row) throw new AppError('Không tìm thấy cảnh báo.', 404);
      Object.assign(row, { status: 'reviewed', reviewed_at: new Date(clock()).toISOString(), reviewed_by: req.user.id });
    } else await query(store.client.from('ids_incidents').update({ status: 'reviewed', reviewed_at: new Date(clock()).toISOString(), reviewed_by: req.user.id }).eq('id', id));
    await store.audit(req.user.id, 'ids_incident_reviewed', id);
    res.json({ ok: true });
  });
  return { router, observe, enqueue, flush, record, settings, heartbeat, collectorHealth };
}
