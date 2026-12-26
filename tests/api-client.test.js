import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

async function client() {
  const source = await readFile(new URL('../src/api.ts', import.meta.url), 'utf8');
  const options = { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } };
  const ipAccess = ts.transpileModule(await readFile(new URL('../src/ip-access.ts', import.meta.url), 'utf8'), options).outputText;
  const ipAccessUrl = `data:text/javascript;base64,${Buffer.from(ipAccess).toString('base64')}#${Math.random()}`;
  const rateLimit = ts.transpileModule(await readFile(new URL('../src/rate-limit.ts', import.meta.url), 'utf8'), options).outputText;
  const rateLimitUrl = `data:text/javascript;base64,${Buffer.from(rateLimit).toString('base64')}#${Math.random()}`;
  const region = ts.transpileModule(await readFile(new URL('../src/region.ts', import.meta.url), 'utf8'), options).outputText
    .replace("'./rate-limit'", JSON.stringify(rateLimitUrl))
    .replace("'./ip-access'", JSON.stringify(ipAccessUrl));
  const regionUrl = `data:text/javascript;base64,${Buffer.from(region).toString('base64')}#${Math.random()}`;
  const dataChanges = ts.transpileModule(await readFile(new URL('../src/dataChanges.ts', import.meta.url), 'utf8'), options).outputText;
  const dataChangesUrl = `data:text/javascript;base64,${Buffer.from(dataChanges).toString('base64')}#${Math.random()}`;
  const proof = ts.transpileModule(await readFile(new URL('../src/action-proof.ts', import.meta.url), 'utf8'), options).outputText;
  const proofUrl = `data:text/javascript;base64,${Buffer.from(proof).toString('base64')}#${Math.random()}`;
  const js = ts.transpileModule(source, options).outputText
    .replace("'./ip-access'", JSON.stringify(ipAccessUrl))
    .replace("'./region'", JSON.stringify(regionUrl))
    .replace("'./rate-limit'", JSON.stringify(rateLimitUrl))
    .replace("'./dataChanges'", JSON.stringify(dataChangesUrl))
    .replace("'./action-proof'", JSON.stringify(proofUrl));
  const broker = await import(proofUrl);
  return { ...await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}#${Math.random()}`),
    ...await import(ipAccessUrl),
    ...await import(rateLimitUrl), registerActionProofDialog: broker.registerActionProofDialog };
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
    error => error instanceof ApiError && error.code === 'RECOVERY_OTP_LOCKED' && error.retryAfter === 31536000
      && error.message === 'Luồng OTP đang tạm khóa do quá nhiều lần thử. Vui lòng chờ hết thời gian hoặc liên hệ hỗ trợ.');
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

test('multipart uploads leave the boundary to fetch and preserve the same file through access refresh', async t => {
  let refreshes = 0, uploads = 0;
  const form = new FormData(); form.append('file', new Blob(['test file']), 'Ảnh.txt');
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === '/api/auth/refresh') return response({}, 200, ++refreshes === 1 ? 'expired' : 'renewed');
    assert.equal(options.headers.has('Content-Type'), false);
    assert.equal(options.headers.get('X-App-Request'), 'keynest');
    assert.equal(options.body, form);
    assert.equal(await options.body.get('file').text(), 'test file');
    uploads++;
    return options.headers.get('Authorization') === 'Bearer expired' ? response({ code: 'AUTH_REQUIRED' }, 401) : response({ ok: true });
  });
  const { api } = await client();
  assert.deepEqual(await api('/order-chat/item/attachments/file', { method: 'POST', body: form }), { ok: true });
  assert.equal(uploads, 2); assert.equal(refreshes, 2);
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

test('HTML 429 from a proxy reports its Retry-After and never replays a write', async t => {
  let writes = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    if (url === '/api/auth/refresh') return response({}, 401);
    writes++;
    return new Response('<html><h1>429 Too Many Requests</h1></html>', {
      status: 429, headers: { 'Content-Type': 'text/html', 'Retry-After': '12' },
    });
  });
  const { post, ApiError, getRateLimit } = await client();
  await assert.rejects(post('/orders', { idempotency: 'unchanged' }), error => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.status, 429); assert.equal(error.code, 'RATE_LIMITED');
    assert.equal(error.retryAfter, 12); assert.match(error.message, /thao tác quá nhanh/);
    return true;
  });
  assert.equal(writes, 1);
  assert.equal(getRateLimit().path, '/orders');
  assert.equal(getRateLimit().retryAfter, 12);
});

test('saving admin/seller variants accepts their JSON UUID response and other valid JSON values', async t => {
  let result = '11111111-1111-4111-8111-111111111111', writes = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url === '/api/auth/refresh') return response({}, 401);
    if (options.method === 'POST') writes++;
    return response(result);
  });
  const { post, api } = await client();
  for (const scope of ['admin', 'seller']) {
    assert.equal(await post(`/${scope}/products/product-id/variants`, { name: 'New variant' }), result);
  }
  assert.equal(writes, 2);
  for (const value of [true, 42, null, [], {}]) {
    result = value;
    assert.deepEqual(await api('/config'), value);
  }
});

test('malformed successful proxy responses still produce a readable error', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('<h1>Proxy error</h1>', { status: 200 }));
  const { api } = await client();
  await assert.rejects(api('/config'), error => error.status === 502 && /Máy chủ chưa phản hồi đúng/.test(error.message));
});

test('HTML proxy denials retain HTTP 403 and are never retried as writes', async t => {
  let writes = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    if (url === '/api/auth/refresh') return response({}, 401);
    writes++;
    return new Response('<h1>403 Forbidden</h1>', { status: 403 });
  });
  const { post } = await client();
  await assert.rejects(post('/admin/inventory/test-variant', { entries: ['synthetic-test-only'] }), error =>
    error.status === 403 && error.code === 'PROXY_FORBIDDEN' && error.message.includes('HTTP 403'));
  assert.equal(writes, 1);
});

test('rate-limited refresh is reported before sending the private request', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, '/api/auth/refresh'); calls++;
    return response({ error: 'Slow down', code: 'RATE_LIMITED', retry_after: 5 }, 429);
  });
  const { api, getRateLimit } = await client();
  await assert.rejects(api('/me'), error => error.status === 429 && error.retryAfter === 5);
  assert.equal(calls, 1); assert.equal(getRateLimit().path, '/auth/refresh');
});

test('IP ban on refresh or a mutation publishes only safe screen metadata and never retries the blocked request', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(url);
    return response({ code: 'IP_BANNED', expires_at: '2027-01-01T00:00:00Z', reason: 'PRIVATE_REASON' }, 403);
  });
  const { api, post, currentIpBlock } = await client();
  await assert.rejects(post('/orders', { idempotency: 'same' }), error => error.status === 403 && error.code === 'IP_BANNED');
  assert.deepEqual(calls, ['/api/auth/refresh']);
  assert.deepEqual(currentIpBlock(), { expires_at: '2027-01-01T00:00:00Z' });
  await assert.rejects(api('/products'), error => error.code === 'IP_BANNED');
  assert.deepEqual(calls, ['/api/auth/refresh', '/api/products']);
});

test('Retry-After supports HTTP dates, preserves business codes and uses the longer valid wait', async t => {
  const now = Date.parse('2026-12-09T06:00:00Z');
  t.mock.method(Date, 'now', () => now);
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({
    error: 'Tam khoa gui OTP.', code: 'RECOVERY_OTP_LOCKED', retry_after: 20,
  }), { status: 429, headers: { 'Retry-After': new Date(now + 30000).toUTCString() } }));
  const { post, getRateLimit } = await client();
  await assert.rejects(post('/auth/login-recovery/send', {}), error =>
    error.code === 'RECOVERY_OTP_LOCKED' && error.retryAfter === 30
      && error.message === 'Luồng OTP đang tạm khóa do quá nhiều lần thử. Vui lòng chờ hết thời gian hoặc liên hệ hỗ trợ.');
  assert.equal(getRateLimit().retryAt, now + 30000);
});

test('invalid Retry-After does not invent a countdown and a stale dismissal cannot hide a newer notice', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response('Rate limited', {
    status: 429, headers: { 'Retry-After': '-10' },
  }));
  const { api, getRateLimit, dismissRateLimit } = await client();
  await assert.rejects(api('/products'), error => error.status === 429 && error.retryAfter === undefined);
  const first = getRateLimit();
  assert.equal(first.retryAt, undefined);
  await assert.rejects(api('/config'));
  dismissRateLimit(first.id);
  assert.ok(getRateLimit());
  dismissRateLimit(getRateLimit().id);
  assert.equal(getRateLimit(), null);
});

test('concurrent 429 responses for one action keep one notice and cannot shorten its cooldown', async t => {
  let seconds = 120;
  t.mock.method(globalThis, 'fetch', async () => response({ code: 'RATE_LIMITED', retry_after: seconds }, 429));
  const { api, getRateLimit } = await client();
  await assert.rejects(api('/config'));
  const first = getRateLimit();
  seconds = 1;
  await assert.rejects(api('/config'), error => error.status === 429 && error.retryAfter === 1);
  assert.equal(getRateLimit().id, first.id);
  assert.equal(getRateLimit().retryAt, first.retryAt);
  await assert.rejects(api('/products'));
  assert.equal(getRateLimit().id, first.id);
  assert.equal(getRateLimit().retryAt, first.retryAt);
  seconds = 180;
  await assert.rejects(api('/config'));
  assert.equal(getRateLimit().id, first.id);
  assert.ok(getRateLimit().retryAt > first.retryAt);
});

test('business conflicts and WAF rejections never become rate limits or replay a write', async t => {
  let status = 409, writes = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    if (url === '/api/auth/refresh') return response({}, 401);
    writes++;
    return response({ error: status === 409 ? 'Sản phẩm đã được xử lý.' : 'Yêu cầu bị từ chối.', code: status === 409 ? 'CONFLICT' : 'WAF_REJECTED' }, status);
  });
  const { post, getRateLimit } = await client();
  await assert.rejects(post('/orders', {}), error => error.status === 409 && error.code === 'CONFLICT');
  status = 403;
  await assert.rejects(post('/orders', {}), error => error.status === 403 && error.code === 'WAF_REJECTED');
  assert.equal(writes, 2);
  assert.equal(getRateLimit(), null);
});
