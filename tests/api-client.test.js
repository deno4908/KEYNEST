import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

async function client() {
  const source = await readFile(new URL('../src/api.ts', import.meta.url), 'utf8');
  const options = { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } };
  const region = ts.transpileModule(await readFile(new URL('../src/region.ts', import.meta.url), 'utf8'), options).outputText;
  const regionUrl = `data:text/javascript;base64,${Buffer.from(region).toString('base64')}#${Math.random()}`;
  const dataChanges = ts.transpileModule(await readFile(new URL('../src/dataChanges.ts', import.meta.url), 'utf8'), options).outputText;
  const dataChangesUrl = `data:text/javascript;base64,${Buffer.from(dataChanges).toString('base64')}#${Math.random()}`;
  const proof = ts.transpileModule(await readFile(new URL('../src/action-proof.ts', import.meta.url), 'utf8'), options).outputText;
  const proofUrl = `data:text/javascript;base64,${Buffer.from(proof).toString('base64')}#${Math.random()}`;
  const js = ts.transpileModule(source, options).outputText
    .replace("'./region'", JSON.stringify(regionUrl))
    .replace("'./dataChanges'", JSON.stringify(dataChangesUrl))
    .replace("'./action-proof'", JSON.stringify(proofUrl));
  const broker = await import(proofUrl);
  return { ...await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}#${Math.random()}`), registerActionProofDialog: broker.registerActionProofDialog };
}
const response = (body, status = 200, token) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Access-Token': token } : {}) },
});

test('financial verification retry preserves the exact payload, attaches its proof once and never loops', async t => {
  let calls = 0, verified = 0, rejectProof = false;
  const payload = { amount: 50000, bank: 'VCB', account_number: '123456789', idempotency: 'same-request' };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === '/api/auth/refresh') return response({ ok: true }, 200, 'authenticated');
    assert.equal(url, '/api/seller/withdrawals'); assert.equal(options.body, JSON.stringify(payload));
    calls++;
    if (!options.headers.has('X-Action-Proof') || rejectProof) return response({ code: 'ACTION_VERIFICATION_REQUIRED' },403);
    assert.equal(options.headers.get('X-Action-Proof'),'one-bound-proof'); return response({ok:true});
  });
  const api = await client();
  const dispose = api.registerActionProofDialog(request => {
    assert.equal(request.path, '/seller/withdrawals'); assert.deepEqual(request.body, payload);
    verified++; request.resolve('one-bound-proof');
  });
  try {
    assert.deepEqual(await api.post('/seller/withdrawals',payload),{ok:true});
    assert.equal(calls,2); assert.equal(verified,1);
    rejectProof = true;
    await assert.rejects(api.post('/seller/withdrawals',payload), error => error.code === 'ACTION_VERIFICATION_REQUIRED');
    assert.equal(calls,4); assert.equal(verified,2);
  } finally { dispose(); }
});

test('single-use recovery requests bypass refresh and are never replayed on 401', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url) => {
    calls.push(url);
    return response({ error: 'Expired', code: 'AUTH_REQUIRED' }, 401);
  });
  const { post } = await client();
  await assert.rejects(post('/auth/reset/verify', { token_hash: 'test' }), /Expired/);
  assert.deepEqual(calls, ['/api/auth/reset/verify']);
});

test('login recovery errors retain their code/cooldown, do not refresh/replay, and never accept tokens in the URL', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push(url); assert.equal(options.headers.has('Authorization'), false);
    return response({ error: 'Locked', code: 'RECOVERY_OTP_LOCKED', retry_after: 31536000 }, 429);
  });
  const { post, ApiError } = await client();
  await assert.rejects(post('/auth/login-recovery/verify', { challenge: 'secret', code: '123456' }),
    error => error instanceof ApiError && error.code === 'RECOVERY_OTP_LOCKED' && error.retryAfter === 31536000);
  assert.deepEqual(calls, ['/api/auth/login-recovery/verify']);
});

test('public storefront loads without waiting for a slow session refresh', async t => {
  let release;
  let privateRequests = 0;
  const gate = new Promise(resolve => { release = resolve; });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === '/api/auth/refresh') { await gate; return response({ ok: true }, 200, 'session'); }
    if (url === '/api/me') {
      privateRequests++;
      assert.equal(options.headers.get('Authorization'), 'Bearer session');
    }
    return response({ ok: true });
  });
  const { api } = await client();
  const me = api('/me');
  try {
    await Promise.all(['/config', '/products', '/categories', '/catalog?q=test'].map(path => api(path)));
    assert.equal(privateRequests, 0);
  } finally { release(); }
  await me;
  assert.equal(privateRequests, 1);
});

test('frontend shares bootstrap refresh and attaches Bearer to parallel API requests', async t => {
  let refreshes = 0, calls = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === '/api/auth/refresh') {
      refreshes++;
      assert.equal(options.method, 'POST');
      assert.equal(options.credentials, 'same-origin');
      assert.equal(options.headers['X-App-Request'], 'keynest');
      return response({ ok: true }, 200, 'token-one');
    }
    calls++;
    assert.equal(options.headers.get('Authorization'), 'Bearer token-one');
    return response({ ok: true });
  });
  const { api } = await client();
  await Promise.all(Array.from({ length: 10 }, () => api('/me')));
  assert.equal(refreshes, 1);
  assert.equal(calls, 10);
});

test('frontend renews expired access once and preserves request body/idempotency key', async t => {
  let refreshes = 0, writes = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === '/api/auth/refresh') return response({ ok: true }, 200, ++refreshes === 1 ? 'expired' : 'renewed');
    assert.equal(options.body, '{"quantity":1}');
    assert.equal(options.headers.get('Idempotency-Key'), 'same-key');
    writes++;
    if (options.headers.get('Authorization') === 'Bearer expired') return response({ code: 'AUTH_REQUIRED' }, 401);
    assert.equal(options.headers.get('Authorization'), 'Bearer renewed');
    return response({ ok: true });
  });
  const { post } = await client();
  await post('/orders', { quantity: 1 }, { 'Idempotency-Key': 'same-key' });
  assert.equal(writes, 2);
  assert.equal(refreshes, 2);
});

test('frontend accepts elevated token, clears it on logout and does not retry business errors', async t => {
  let refreshes = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === '/api/auth/refresh') { refreshes++; return response({ ok: true }, 200, 'initial'); }
    if (url === '/api/auth/mfa/verify') return response({ success: true }, 200, 'elevated');
    if (url === '/api/me/password') return response({ error: 'Wrong password' }, 401);
    if (url === '/api/auth/logout') {
      assert.equal(options.headers.get('Authorization'), 'Bearer elevated');
      return response({ ok: true });
    }
    assert.equal(options.headers.has('Authorization'), false);
    return response({ ok: true });
  });
  const { api, post } = await client();
  await post('/auth/mfa/verify');
  await assert.rejects(post('/me/password'), /Wrong password/);
  await post('/auth/logout');
  await api('/config');
  assert.equal(refreshes, 1);
});

test('frontend does not loop on rejected access tokens', async t => {
  let attempts = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    attempts++;
    return url === '/api/auth/refresh' ? response({ ok: true }, 200, 'rejected') : response({ error: 'Denied', code: 'AUTH_REQUIRED' }, 401);
  });
  const { api } = await client();
  await assert.rejects(api('/me'), /Denied/);
  assert.equal(attempts, 4);
});

test('session refresh retries prepare a fresh encrypted request body', async t => {
  let refreshes = 0, prepared = 0;
  const bodies = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === '/api/auth/refresh') return response({}, 200, ++refreshes === 1 ? 'expired' : 'renewed');
    bodies.push(options.body);
    if (options.headers.get('Authorization') === 'Bearer expired') return response({ code: 'AUTH_REQUIRED' }, 401);
    return response({ ok: true });
  });
  const { api } = await client();
  await api('/me/password', { method: 'POST' }, async () => JSON.stringify({ encrypted_credentials: `request-${++prepared}` }));
  assert.equal(refreshes, 2);
  assert.deepEqual(bodies, ['{"encrypted_credentials":"request-1"}', '{"encrypted_credentials":"request-2"}']);
});
