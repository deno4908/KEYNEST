import { test, expect } from '@playwright/test';

const order = {
  id: 'fixture-order', number: 'KN-FIXTURE', user_id: 'captcha-user', total: 1000, subtotal: 1000,
  discount: 0, status: 'completed', method: 'wallet', customer_note: '', created_at: '2026-12-09T00:00:00Z',
  completed_at: '2026-12-09T00:00:00Z', warranty_requests: [],
  items: [{ id: 'fixture-item', product_id: 'fixture-product', variant_id: 'fixture-variant', name: 'Test Product',
    variant_name: 'Test Variant', quantity: 1, price: 1000, delivery: 'key', keys: ['SYNTHETIC-KEY'], key_ids: ['fixture-key'],
    product_image: '', product_slug: 'test-product', warranty_days: 30, warranty_status: 'active',
    delivered_at: '2026-12-09T00:00:00Z', warranty_expires_at: '2027-01-08T00:00:00Z' }],
};

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('kn-academic-notice-dismissed-v1', '1');
    let generation = 0;
    window.grecaptcha = {
      ready: callback => callback(), reset() {},
      render: (element: HTMLElement, options: Record<string, unknown>) => {
        const button = document.createElement('button'); button.type = 'button';
        button.textContent = 'Xác nhận CAPTCHA thử nghiệm';
        button.style.cssText = 'width:304px;height:78px;background:#222;color:#eee;border:1px solid #555';
        button.onclick = () => { (options.callback as (token: string) => void)(`fixture-${++generation}`); button.disabled = true; };
        element.append(button); return generation;
      },
    };
  });
  await page.route('https://www.google.com/recaptcha/api.js*', route => route.fulfill({ contentType: 'application/javascript', body: '// Isolated CAPTCHA fixture.' }));
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/region') return route.fulfill({ json: { allowed: true } });
    if (path === '/api/config') return route.fulfill({ json: { mode: 'demo', captcha: { enabled: true, site_key: 'fixture' } } });
    if (path === '/api/auth/refresh') return route.fulfill({ json: {} });
    if (path === '/api/me') return route.fulfill({ json: { id: 'captcha-user', name: 'Test Member', email: 'member@example.test', role: 'customer', balance: 0 } });
    if (path === '/api/cart') return route.fulfill({ json: { user_id: 'captcha-user', items: [] } });
    if (path === '/api/notifications') return route.fulfill({ json: { items: [], unread: 0 } });
    if (path === '/api/chat/live-ticket') return route.fulfill({ json: { ticket: 'fixture', initial: [] } });
    if (path === '/api/orders/fixture-order') return route.fulfill({ json: order });
    return route.fulfill({ json: [] });
  });
});

for (const kind of ['support', 'warranty']) test(`${kind} requires CAPTCHA and consumes the token even when the server rejects submission`, async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  const warranty = kind === 'warranty';
  const endpoint = warranty ? '/orders/fixture-order/warranty' : '/tickets';
  let attempts = 0;
  const tokens = new Set<string>();
  await page.route(`**/api${endpoint}`, route => {
    if (route.request().method() !== 'POST') return route.fallback();
    attempts++;
    const token = route.request().headers()['x-captcha-token'];
    expect(token).toMatch(/^fixture-/); expect(tokens.has(token)).toBe(false); tokens.add(token);
    return route.fulfill({ status: 400, json: { error: 'Yêu cầu chưa được tạo. Vui lòng thử lại.' } });
  });
  await page.goto(warranty ? '/orders/fixture-order' : '/support');
  const form = warranty ? page.locator('.warranty-section') : page.locator('.support-layout form');
  if (!warranty) await form.getByLabel('Tiêu đề', { exact: true }).fill('Support test');
  const message = form.getByRole('textbox', { name: warranty ? 'Mô tả vấn đề' : 'Nội dung', exact: true });
  await message.fill('Please help with this synthetic test order.');
  const submit = form.getByRole('button', { name: warranty ? 'Gửi yêu cầu bảo hành' : 'Gửi yêu cầu', exact: true });
  const captcha = form.getByRole('button', { name: 'Xác nhận CAPTCHA thử nghiệm' });
  await expect(captcha).toBeVisible(); await expect(submit).toBeDisabled();
  expect(attempts).toBe(0);
  for (let n = 1; n <= 2; n++) {
    await captcha.click(); await expect(submit).toBeEnabled(); await submit.click();
    await expect(submit).toBeDisabled(); await expect(captcha).toBeEnabled();
    await expect(message).toHaveValue('Please help with this synthetic test order.');
    expect(attempts).toBe(n);
  }
  await captcha.scrollIntoViewIfNeeded();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: `.data/security-changes/${kind}-captcha-mobile.png`, animations: 'disabled' });
});

test('failed CAPTCHA configuration stays closed and retries without losing the support draft', async ({ page }) => {
  await page.goto('/account?section=profile');
  await expect(page.getByLabel('Họ tên', { exact: true })).toBeVisible();
  let available = false;
  await page.route('**/api/config', route => route.fulfill(available
    ? { json: { mode: 'demo', captcha: { enabled: true, site_key: 'fixture' } } }
    : { status: 503, json: { error: 'Xác minh chưa sẵn sàng.' } }));
  await page.getByRole('link', { name: 'Hỗ trợ đơn hàng', exact: true }).click();
  const form = page.locator('.support-layout form');
  await form.getByLabel('Tiêu đề', { exact: true }).fill('Preserve this draft');
  await expect(form.getByRole('button', { name: 'Gửi yêu cầu', exact: true })).toBeDisabled();
  await expect(form.getByRole('alert')).toContainText('Xác minh chưa sẵn sàng.');
  available = true;
  await form.getByRole('button', { name: 'Tải lại xác minh' }).click();
  await expect(form.getByRole('button', { name: 'Xác nhận CAPTCHA thử nghiệm' })).toBeVisible();
  await expect(form.getByLabel('Tiêu đề', { exact: true })).toHaveValue('Preserve this draft');
  await expect(form.getByRole('button', { name: 'Gửi yêu cầu', exact: true })).toBeDisabled();
});
