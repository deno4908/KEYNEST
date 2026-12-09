import test from 'node:test';
import assert from 'node:assert/strict';
import { createSupportEmailWorker, renderSupportEmail } from '../server/support-emails.js';

const payload = { id: '11111111-1111-4111-8111-111111111111', kind: 'warranty',
  subject: '<img src=x onerror=alert(1)>', message: 'Sản phẩm lỗi <script>private</script>',
  order_number: 'KN-TEST', recipient_kind: 'seller', email: 'seller@example.test',
  encrypted_keys: ['must-not-leak'] };
const config = { mode: 'supabase', origin: 'https://keynest.store',
  supportEmails: { enabled: true, apiKey: 'test-only-key', sender: 'store@example.test' } };

test('support/warranty email escapes customer text and links each recipient to their own workspace', () => {
  const seller = renderSupportEmail(payload, config.origin);
  assert.match(seller.htmlContent, /&lt;img/);
  assert.match(seller.htmlContent, /&lt;script&gt;/);
  assert.doesNotMatch(seller.htmlContent, /<script>|<img/);
  assert.match(seller.textContent, /\/seller\?tab=sales/);
  assert.doesNotMatch(seller.textContent, /\/admin/);
  assert.doesNotMatch(JSON.stringify(seller), /must-not-leak/);
  const admin = renderSupportEmail({ ...payload, kind: 'support', recipient_kind: 'admin' }, config.origin);
  assert.match(admin.subject, /Yêu cầu hỗ trợ mới/);
  assert.match(admin.textContent, new RegExp(`/admin\\?tab=tickets&ticket=${payload.id}`));
});

for (const outcome of ['success', 'failure', 'timeout', 'duplicate']) {
  test(`support worker ${outcome}: uses the queued recipient, stable delivery key and fenced acknowledgement`, async () => {
    let claimed = false, ack;
    const job = { id: 'job-test-id', claim_token: 'lease-test-token', payload };
    const store = { query: async value => value, client: { rpc: async (name, args) => {
      if (name === 'claim_ticket_email') { if (claimed) return []; claimed = true; return [job]; }
      assert.equal(name, 'finish_ticket_email'); ack = args; return true;
    } } };
    const worker = createSupportEmailWorker({ store, config, logger: { error() {} }, fetcher: async (url, options) => {
      assert.equal(url, 'https://api.brevo.com/v3/smtp/email');
      const body = JSON.parse(options.body);
      assert.deepEqual(body.to, [{ email: 'seller@example.test' }]);
      assert.equal(body.headers.idempotencyKey, job.id);
      assert.equal(body.sender.email, 'store@example.test');
      if (outcome === 'timeout') throw new Error('private provider details');
      return { ok: outcome === 'success', status: 503,
        json: async () => outcome === 'duplicate' ? { code: 'duplicate_parameter' } : {} };
    } });
    await worker.tick();
    assert.equal(ack.p_claim, job.claim_token);
    assert.equal(ack.p_sent, ['success', 'duplicate'].includes(outcome));
    assert.doesNotMatch(ack.p_error, /private/);
  });
}

test('disabled/demo mail never sends; empty or unavailable queues back off', async () => {
  const disabled = { store: { query() { assert.fail('Unexpected queue access'); } }, config };
  await createSupportEmailWorker({ ...disabled, config: { ...config, mode: 'demo' } }).tick();
  await createSupportEmailWorker({ ...disabled, config: { ...config, supportEmails: { enabled: false } } }).tick();
  let now = 0, claims = 0;
  const worker = createSupportEmailWorker({ config, monotonicNow: () => now, logger: { error() {} },
    store: { query: async value => value, client: { rpc: async () => {
      claims++; if (now === 30000) throw new Error('Unavailable'); return [];
    } } } });
  await worker.tick(); now = 15000; await worker.tick(); assert.equal(claims, 1);
  now = 30000; await worker.tick(); now = 45000; await worker.tick(); assert.equal(claims, 2);
  now = 90000; await worker.tick(); assert.equal(claims, 3);
});
