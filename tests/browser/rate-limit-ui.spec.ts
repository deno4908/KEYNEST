import { test, expect } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => localStorage.setItem('kn-academic-notice-dismissed-v1', '1'));
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/region') return route.fulfill({ json: { allowed: true } });
    if (path === '/api/config') return route.fulfill({ json: { mode: 'supabase', captcha: { enabled: false, site_key: null } } });
    if (path === '/api/me' || path === '/api/auth/refresh') return route.fulfill({ status: 401, json: { error: 'Unauthenticated' } });
    return route.fulfill({ json: [] });
  });
});

test('proxy HTML 429 during session recovery shows a countdown without retrying or reloading', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 740 });
  await page.clock.install();
  let attempts = 0;
  await page.route('**/api/auth/refresh', route => {
    attempts++;
    return route.fulfill({ status: 429, contentType: 'text/html', headers: { 'Retry-After': '3' }, body: '<h1>429 Too Many Requests</h1>' });
  });
  await page.goto('/');
  const notice = page.getByRole('complementary', { name: 'Giới hạn thao tác' });
  await expect(notice).toBeVisible();
  await expect(notice.getByRole('timer')).toContainText(/Thử lại sau [123] giây/);
  expect(await notice.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.screenshot({ path: '.data/security-changes/rate-limit-mobile.png', animations: 'disabled' });
  await page.clock.fastForward(4000);
  await expect(notice.getByRole('timer')).toContainText('Bạn có thể thử lại');
  expect(attempts).toBe(1);
  await page.clock.fastForward(4000);
  await expect(notice).toHaveCount(0);
  expect(attempts).toBe(1);
});

test('a burst of limited writes produces one notice and preserves the longer server cooldown', async ({ page }) => {
  let attempts = 0;
  let wait = 120;
  await page.route('**/api/orders', route => {
    attempts++;
    return route.fulfill({ status: 429, headers: { 'Retry-After': String(wait) }, json: { code: 'RATE_LIMITED', retry_after: 1 } });
  });
  await page.goto('/');
  await page.evaluate(async () => {
    const { post } = await import('/src/api.ts');
    await Promise.allSettled(Array.from({ length: 5 }, () => post('/orders', { idempotency: 'test-only-no-payment' })));
  });
  const notice = page.getByRole('complementary', { name: 'Giới hạn thao tác' });
  await expect(notice).toHaveCount(1);
  await expect(notice.getByRole('timer')).toContainText(/(?:2 phút|1 phút 59 giây)/);
  const firstId = await page.evaluate(async () => (await import('/src/rate-limit.ts')).getRateLimit()!.id);
  wait = 1;
  await page.evaluate(async () => { await (await import('/src/api.ts')).post('/orders', {}).catch(() => {}); });
  expect(await page.evaluate(async () => (await import('/src/rate-limit.ts')).getRateLimit()!.id)).toBe(firstId);
  await expect(notice.getByRole('timer')).toContainText(/(?:2 phút|1 phút 5\d giây)/);
  await notice.getByRole('button', { name: 'Đóng thông báo giới hạn' }).click();
  await expect(notice).toHaveCount(0);
  expect(attempts).toBe(6);
});

test('legacy unaccented proxy errors show accented Vietnamese in both the notice and login form', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.route('**/api/auth/password-key', route => route.fulfill({ status: 429,
    json: { code: 'RATE_LIMITED', error: 'Ban thao tac qua nhanh. Vui long thu lai sau.' } }));
  await page.goto('/');
  await page.getByRole('button', { name: 'Đăng nhập', exact: true }).first().click();
  const dialog = page.locator('.auth-dialog');
  await dialog.getByLabel('Email', { exact: true }).fill('rate-limit@example.test');
  await dialog.getByLabel('Mật khẩu', { exact: true }).fill('FixturePassword123!');
  await dialog.locator('button.auth-submit').click();
  const notice = page.getByRole('complementary', { name: 'Giới hạn thao tác' });
  await expect(notice).toBeVisible();
  await expect(notice).toContainText('Bạn thao tác quá nhanh');
  await expect(notice.getByRole('timer')).toHaveCount(0);
  await expect(dialog.getByRole('alert')).toContainText('Bạn thao tác quá nhanh');
  await expect(dialog.getByRole('alert')).not.toContainText('JSON');
  await expect(notice).not.toContainText('Ban thao tac');
  await expect(dialog.getByRole('alert')).not.toContainText('Vui long');
  expect(await notice.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});

test('login configuration can be retried after 429 without losing the email or reloading', async ({ page }) => {
  await page.goto('/');
  let allowed = false;
  await page.route('**/api/config', route => route.fulfill(allowed
    ? { json: { mode: 'supabase', captcha: { enabled: false, site_key: null } } }
    : { status: 429, json: { code: 'RATE_LIMITED', retry_after: 1 } }));
  await page.getByRole('button', { name: 'Đăng nhập', exact: true }).first().click();
  const dialog = page.locator('.auth-dialog');
  await dialog.getByLabel('Email', { exact: true }).fill('retry-config@example.test');
  await expect(dialog.locator('button.auth-submit')).toBeDisabled();
  await expect(dialog.getByRole('button', { name: 'Tải lại xác minh' })).toBeVisible();
  allowed = true;
  await dialog.getByRole('button', { name: 'Tải lại xác minh' }).click();
  await expect(dialog.locator('button.auth-submit')).toBeEnabled();
  await expect(dialog.getByLabel('Email', { exact: true })).toHaveValue('retry-config@example.test');
});
