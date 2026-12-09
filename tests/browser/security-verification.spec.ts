import { test, expect } from '@playwright/test';

let catalogFixture: unknown[] = [];
test.beforeAll(async ({ request }) => {
  const response = await request.get('/api/products');
  expect(response.ok()).toBe(true);
  const products = await response.json();
  expect(Array.isArray(products)).toBe(true);
  catalogFixture = products.slice(0, 4);
});

test.beforeEach(async ({ page, request }) => {
  await expect.poll(async () => { try { const response = await request.get('/api/health'); return (await response.json()).mode; } catch { return null; } }, { timeout: 15000 }).toBe('demo');
  await page.addInitScript(() => localStorage.setItem('kn-academic-notice-dismissed-v1', '1'));
  await page.route('**/api/region', route => route.fulfill({ json: { allowed: true } }));
  await page.route('**/api/config', route => route.fulfill({ json: { mode: 'demo', captcha: { enabled: false, site_key: null } } }));
  await page.route('**/api/auth/refresh', route => route.fulfill({ status: 401, json: { error: 'Unauthenticated' } }));
  await page.route('**/api/me', route => route.fulfill({ status: 401, json: { error: 'Unauthenticated' } }));
  // Keep the catalog snapshot and SSE consistent; auth/OTP are the subject of
  // these tests, while general request limits are exercised in their own suite.
  await page.route('**/api/products', route => route.fulfill({ json: catalogFixture }));
  await page.route(/\/api\/products\?live=1$/, route => route.fulfill({ contentType: 'text/event-stream', body: `retry: 600000\ndata: ${JSON.stringify(catalogFixture)}\n\n` }));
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
  await expect(page.getByRole('heading', { name: 'Xác minh email', exact: true, level: 1 })).toBeVisible();
  await page.screenshot({ path: '.data/security-changes/registration.png', animations: 'disabled' });
  await expect(page.getByRole('button', { name: 'Tài khoản của Verified User' })).toHaveCount(0);
  await page.getByLabel('Mã xác nhận trong email').fill('000000');
  await page.getByRole('button', { name: 'Xác minh và tiếp tục' }).click();
  await expect(page.getByRole('alert')).toContainText('không đúng');
  // A successful verification must open the welcome immediately, even with
  // timers paused; no intermediate success screen or artificial delay.
  await page.clock.install();
  await page.clock.pauseAt(new Date());
  await page.getByLabel('Mã xác nhận trong email').fill('123456');
  await page.getByRole('button', { name: 'Xác minh và tiếp tục' }).click();
  await expect(page.getByRole('button', { name: 'Tài khoản của Verified User' })).toBeVisible();
  const welcome = page.getByRole('dialog', { name: 'Đăng ký thành công', exact: true });
  await expect(welcome).toBeVisible();
  await expect(page.locator('.registration-verification')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Email đã được xác minh' })).toHaveCount(0);
  await expect(welcome).toContainText('Verified User');
  await page.clock.resume();
  await welcome.getByRole('button', { name: /Tiếp tục vào cửa hàng/ }).click();
  await expect(welcome).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.oauth-welcome')).toHaveCount(0);
  expect(verifications).toBe(2); expect(errors).toEqual([]);
});

test('the signup form shows the disposable email rejection without opening OTP verification', async ({ page }) => {
  await page.goto('/');
  await page.getByRole('button', { name: 'Đăng nhập', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Đăng ký', exact: true }).click();
  await dialog.getByLabel('Tên của bạn').fill('Temporary Signup');
  await dialog.getByLabel('Email', { exact: true }).fill('temporary@euploading.com');
  await dialog.locator('input[type="password"]').nth(0).fill('ExamplePass123!');
  await dialog.locator('input[type="password"]').nth(1).fill('ExamplePass123!');
  for (const checkbox of await dialog.getByRole('checkbox').all()) await checkbox.check();
  const rejected = page.waitForResponse(response => response.url().endsWith('/api/auth/register') && response.request().method() === 'POST');
  await dialog.locator('button.auth-submit').click();
  const response = await rejected;
  expect(response.status()).toBe(400); expect((await response.json()).code).toBe('DISPOSABLE_EMAIL');
  await expect(dialog.getByRole('alert')).toContainText('Email tạm thời không được hỗ trợ');
  await expect(dialog.getByLabel('Email', { exact: true })).toHaveValue('temporary@euploading.com');
  await expect(page.getByRole('heading', { name: 'Xác minh email', exact: true, level: 1 })).toHaveCount(0);
});

for (const width of [1280, 390, 320]) test(`registration fits with CAPTCHA and still requires a fresh token after a wrong OTP (${width}px)`, async ({ page }) => {
  await page.setViewportSize({ width, height: width === 1280 ? 900 : width === 320 ? 568 : 844 });
  await page.addInitScript(() => {
    let generation = 0;
    window.grecaptcha = {
      ready: callback => callback(), reset() {},
      render: (element: HTMLElement, options: Record<string, unknown>) => {
        const compact = options.size === 'compact';
        const button = document.createElement('button'); button.type = 'button';
        button.setAttribute('aria-label', 'Xác nhận CAPTCHA thử nghiệm');
        button.textContent = '☐  Tôi không phải là người máy';
        button.style.cssText = `display:block;width:${compact ? 164 : 304}px;height:${compact ? 144 : 78}px;padding:12px;border:1px solid #555;border-radius:3px;background:#222;color:#eee;font:14px Arial;text-decoration:none;opacity:1;white-space:normal`;
        button.onclick = () => { (options.callback as (token: string) => void)(`fixture-${++generation}`); button.textContent = '✓  Đã xác nhận thử nghiệm'; button.disabled = true; };
        element.append(button); return generation;
      },
    };
  });
  await page.route('https://www.google.com/recaptcha/api.js*', route => route.fulfill({ contentType: 'application/javascript', body: '// Local CAPTCHA fixture; no provider or email is contacted.' }));
  await page.route('**/api/config', async route => {
    await route.fulfill({ json: { mode: 'supabase', captcha: { enabled: true, site_key: 'fixture' } } });
  });
  const email = 'long.registration.address+preview@example.test';
  await page.route('**/api/auth/login', route => route.fulfill({ status: 403, json: { code: 'EMAIL_VERIFICATION_REQUIRED' } }));
  let sends = 0, checks = 0;
  await page.route('**/api/auth/registration/resend', route => {
    expect(route.request().headers()['x-captcha-token']).toMatch(/^fixture-/); sends++;
    return route.fulfill({ json: { email, challenge: 'registration-fixture', sent: true, retry_after: 60 } });
  });
  await page.route('**/api/auth/registration/verify', route => {
    expect(route.request().headers()['x-captcha-token']).toMatch(/^fixture-/); checks++;
    return route.fulfill(route.request().postDataJSON().code !== '123456'
      ? { status: 400, json: { error: 'Mã xác nhận không đúng.' } }
      : { json: { user: { id: 'fixture-user', name: 'Verified User', role: 'customer', balance: 0 } } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: 'Đăng nhập', exact: true }).click();
  await page.getByLabel('Email', { exact: true }).fill(email);
  await page.getByLabel('Mật khẩu', { exact: true }).fill('FixturePassword123!');
  await page.getByRole('button', { name: 'Xác nhận CAPTCHA thử nghiệm' }).click();
  await page.locator('button.auth-submit').click();
  const dialog = page.getByRole('dialog', { name: 'Xác minh email', exact: true });
  const captcha = dialog.getByRole('button', { name: 'Xác nhận CAPTCHA thử nghiệm' });
  await expect(dialog.getByRole('button', { name: 'Gửi mã xác nhận', exact: true })).toBeDisabled();
  await captcha.click();
  await dialog.getByRole('button', { name: 'Gửi mã xác nhận', exact: true }).click();
  const code = dialog.getByLabel('Mã xác nhận trong email');
  await code.fill('1234567890');
  await expect(dialog.getByRole('button', { name: /Gửi lại sau/ })).toBeDisabled();
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(await code.evaluate((el: HTMLInputElement) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await captcha.scrollIntoViewIfNeeded();
  const widgetBounds = await captcha.boundingBox(), panelBounds = await dialog.boundingBox();
  expect(widgetBounds!.x).toBeGreaterThanOrEqual(panelBounds!.x);
  expect(widgetBounds!.x + widgetBounds!.width).toBeLessThanOrEqual(panelBounds!.x + panelBounds!.width);
  if (width !== 320) await dialog.evaluate(el => { el.scrollTop = 0; });
  await page.screenshot({ path: `.data/security-changes/registration-captcha-${width}.png`, animations: 'disabled' });
  await code.fill('000000'); await captcha.click();
  await dialog.getByRole('button', { name: 'Xác minh và tiếp tục' }).click();
  await expect(dialog.getByRole('alert')).toContainText('không đúng');
  await expect(code).toHaveAttribute('aria-invalid', 'true');
  await code.fill('123456');
  await expect(dialog.getByRole('button', { name: 'Xác minh và tiếp tục' })).toBeDisabled();
  await captcha.click();
  await dialog.getByRole('button', { name: 'Xác minh và tiếp tục' }).click();
  await expect(page.getByRole('button', { name: 'Tài khoản của Verified User' })).toBeVisible();
  expect(sends).toBe(1); expect(checks).toBe(2);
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
