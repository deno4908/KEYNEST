import { test, expect } from '@playwright/test';

test.beforeEach(async ({ page, request }) => {
  await expect.poll(async () => { try { const response = await request.get('/api/health'); return (await response.json()).mode; } catch { return null; } }, { timeout: 15000 }).toBe('demo');
  await page.addInitScript(() => localStorage.setItem('kn-academic-notice-dismissed-v1', '1'));
});

test('registration waits for the email OTP, rejects a wrong code and completes only after verification', async ({ page }) => {
  const errors: string[] = []; page.on('pageerror', error => errors.push(error.message));
  await page.route('**/api/auth/register', route => route.fulfill({ json: { email: 'new@example.test', verification_required: true, challenge: 'test-signup-challenge', sent: true } }));
  let verifications = 0;
  await page.route('**/api/auth/registration/verify', route => {
    verifications++;
    const body = route.request().postDataJSON();
    return route.fulfill(body.code !== '123456' ? { status: 400, json: { error: 'Mã xác nhận không đúng.' } } : { json: { user: { id: 'test-user', name: 'Verified User', role: 'customer', balance: 0 } } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Đăng nhập', exact: true }).click();
  const auth = page.getByRole('dialog');
  await auth.getByRole('button', { name: 'Đăng ký', exact: true }).click();
  await auth.getByLabel('Tên của bạn').fill('New User');
  await auth.getByLabel('Email', { exact: true }).fill('new@example.test');
  await auth.locator('input[type="password"]').nth(0).fill('RegisterTest123!');
  await auth.locator('input[type="password"]').nth(1).fill('RegisterTest123!');
  for (const checkbox of await auth.getByRole('checkbox').all()) await checkbox.check();
  await auth.locator('button[type="submit"],button.auth-submit').click();
  await expect(page.getByRole('heading', { name: 'Xác minh email đăng ký' })).toBeVisible();
  await page.screenshot({ path: '.data/security-changes/registration.png' });
  await expect(page.getByRole('button', { name: 'Tài khoản của Verified User' })).toHaveCount(0);
  await page.getByLabel('Mã xác nhận trong email').fill('000000');
  await page.getByRole('button', { name: 'Xác minh và tiếp tục' }).click();
  await expect(page.getByRole('alert')).toContainText('không đúng');
  await page.getByLabel('Mã xác nhận trong email').fill('123456');
  await page.getByRole('button', { name: 'Xác minh và tiếp tục' }).click();
  await expect(page.getByRole('heading', { name: 'Email đã được xác minh' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Tài khoản của Verified User' })).toBeVisible();
  expect(verifications).toBe(2); expect(errors).toEqual([]);
});

for (const method of ['email', 'totp'] as const) test(`financial ${method} prompt shows transaction, submits one bound proof and supports cancellation`, async ({ page }) => {
  let executions = 0;
  await page.route('**/api/seller/withdrawals', route => {
    if (route.request().headers()['x-action-proof'] !== 'test-once-proof')
      return route.fulfill({ status: 403, json: { code: 'ACTION_VERIFICATION_REQUIRED', error: 'Xác minh lại giao dịch.' } });
    executions++; return route.fulfill({ json: { ok: true } });
  });
  await page.route('**/api/auth/action-verification/start', route => route.fulfill({ json: {
    method, challenge: 'test-transaction-challenge', title: 'Xác nhận yêu cầu rút tiền', email: 'seller@example.test',
    details: ['50.000 ₫', 'VCB · 123456789', 'Seller Test'], retry_after: method === 'email' ? 60 : 0,
  } }));
  await page.route('**/api/auth/action-verification/verify', route => route.fulfill({ json: { proof: 'test-once-proof' } }));
  await page.goto('/');
  await expect(page.locator('.product-card').first()).toBeVisible();
  // Exercise the production API wrapper and mounted dialog. Provider calls are
  // intercepted; no real money, emails or database changes are performed.
  await page.evaluate(() => {
    const win = window as unknown as { moneyResult?: unknown };
    void import('/src/api.ts').then(api => api.post('/seller/withdrawals', { amount: 50000, bank: 'VCB', account_number: '123456789', account_name: 'Seller Test', idempotency: '11111111-1111-4111-8111-111111111111' }))
      .then(result => { win.moneyResult = result; }).catch(error => { win.moneyResult = { error: error.message }; });
  });
  const dialog = page.getByRole('dialog', { name: 'Xác minh giao dịch', exact: true });
  await expect(dialog).toBeVisible(); await expect(dialog).toContainText('VCB · 123456789'); expect(executions).toBe(0);
  if (method === 'totp') await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: `.data/security-changes/transaction-${method}.png` });
  await dialog.getByRole('textbox').fill('123456');
  await dialog.getByRole('button', { name: 'Xác minh và thực hiện' }).click();
  await expect(dialog).not.toBeVisible();
  await expect.poll(() => executions).toBe(1);
  await page.getByRole('button', { name: 'Đăng nhập', exact: true }).click();
  await expect(page.getByRole('dialog', { name: 'Chào mừng trở lại.' })).toBeVisible();
  await page.evaluate(() => {
    const win = window as unknown as { cancelled?: boolean };
    void import('/src/api.ts').then(api => api.post('/seller/withdrawals', { amount: 50000, bank: 'VCB', account_number: '123456789', account_name: 'Seller Test', idempotency: '22222222-2222-4222-8222-222222222222' }))
      .catch(() => { win.cancelled = true; });
  });
  await expect(dialog).toBeVisible(); await dialog.press('Escape');
  await expect(dialog).not.toBeVisible();
  await expect.poll(() => page.evaluate(() => (window as unknown as { cancelled?: boolean }).cancelled)).toBe(true);
  await expect(page.getByRole('dialog', { name: 'Chào mừng trở lại.' })).toBeVisible();
  expect(executions).toBe(1);
});
