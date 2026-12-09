import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createApiLimits } from '../server/rate-limits.js';
import { createMemoryTokenBucket } from '../server/token-bucket.js';
import { createSecurityCenter } from '../server/security-center.js';

test('20 actual application rate-limit rejections open one IDS incident for the shared IP', async t => {
  const store = { db: { users: [] }, save() {} };
  const center = createSecurityCenter({ store, config: {} });
  const limits = createApiLimits({ consume: createMemoryTokenBucket({ clock: () => 0 }) });
  const app = express();
  app.use(center.observe);
  app.use('/api', limits.early);
  app.get('/api/products', (req, res) => res.json({ ok: true }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/api/products`;
  for (let index = 0; index < 60; index++) assert.equal((await fetch(url)).status, 200);
  await center.flush();
  assert.equal(store.db.ids_incidents.length, 0);
  for (let index = 0; index < 20; index++) {
    const response = await fetch(url, { headers: { 'X-Forwarded-For': `192.0.2.${index}`, 'X-User-ID': `account-${index}` } });
    assert.equal(response.status, 429);
  }
  await center.flush();
  assert.equal(store.db.ids_incidents.length, 1);
  const incident = store.db.ids_incidents[0];
  assert.equal(incident.score, 20); assert.equal(incident.status, 'open');
  assert.equal(incident.signals.rate_limit, 20); assert.equal(incident.ip, '127.0.0.1');
});
