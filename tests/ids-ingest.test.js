import test from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { startIdsIngest, externalIdsEventInput, idsHeartbeatInput } from '../server/ids-ingest.js';

test('local IDS schema accepts WAF and Nginx rejections but cannot manufacture application or WAF scores', () => {
  const event = { id: 'b'.repeat(64), ip: '192.0.2.9', source: 'nginx', kind: 'rate_limit', route: '/nginx/api',
    count: 20, rule_ids: [], observed_at: new Date().toISOString() };
  assert.equal(externalIdsEventInput.safeParse(event).success, true);
  assert.equal(externalIdsEventInput.safeParse({...event,route:'/nginx/studio-check'}).success,true);
  assert.equal(externalIdsEventInput.safeParse({...event,source:'waf',kind:'waf_observation',route:'/waf'}).success,true);
  for (const patch of [{ source: 'app' }, { kind: 'waf_match' }, { route: '/api/admin' }, { rule_ids: [930120] }, { cookie: 'private' }])
    assert.equal(externalIdsEventInput.safeParse({ ...event, ...patch }).success, false);
});

test('heartbeat accepts only fixed source health, with no caller-supplied clock or secrets', () => {
  const heartbeat={version:2,waf:'ok',nginx:'backlog'};
  assert.equal(idsHeartbeatInput.safeParse(heartbeat).success,true);
  for (const patch of [{timestamp:'2000-01-01'},{token:'private'},{waf:'untrusted'},{version:1}])
    assert.equal(idsHeartbeatInput.safeParse({...heartbeat,...patch}).success,false);
});

test('IDS Unix receiver accepts sanitized WAF/Nginx batches only and keeps storage errors private', { skip: process.platform === 'win32' }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keynest-ids-test-'));
  const path = join(directory, 'ingest.sock');
  let saved = 0, offline = false, heartbeats=0;
  const receiver = await startIdsIngest({ path, directory, heartbeat: async report => {
    assert.equal(report.version,2);heartbeats++;
  },logger: { error() {} }, record: async () => {
    if (offline) throw new Error('private database credentials must not leak');
    saved++;
  } });
  const post = (body,endpoint='/events') => new Promise((resolve, reject) => {
    const req = request({ socketPath: path, path: endpoint, method: 'POST', headers: { 'Content-Type': 'application/json' } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject); req.end(JSON.stringify(body));
  });
  try {
    assert.equal((await stat(path)).mode & 0o777, 0o660);
    const event = { id: 'a'.repeat(64), ip: '192.0.2.9', source: 'waf', kind: 'waf_match', route: '/waf',
      count: 1, rule_ids: [930120], observed_at: new Date().toISOString() };
    assert.equal((await post([event])).status, 200); assert.equal(saved, 1);
    assert.equal((await post([{ ...event, source: 'nginx', kind: 'rate_limit', route: '/nginx/api', rule_ids: [] }])).status, 200);
    assert.equal(saved, 2);
    assert.equal((await post([{...event,source:'nginx',kind:'rate_limit',route:'/nginx/studio-check',rule_ids:[]}])).status,200);
    assert.equal(saved,3);
    for (const patch of [{ source: 'app' }, { ip: 'not-an-ip' }, { token: 'private' }, { kind: 'auth_failure' }])
      assert.equal((await post([{ ...event, ...patch }])).status, 400);
    assert.equal(saved, 3);
    assert.equal((await post({version:2,waf:'ok',nginx:'error'},'/heartbeat')).status,200);
    assert.equal(heartbeats,1);
    assert.equal((await post({version:2,waf:'ok',nginx:'ok',token:'secret'},'/heartbeat')).status,400);
    assert.equal(heartbeats,1);
    offline = true;
    const failure = await post([event]); assert.equal(failure.status, 503); assert.doesNotMatch(failure.body, /credentials/);
  } finally { await receiver.close(); await rm(directory, { recursive: true, force: true }); }
});
