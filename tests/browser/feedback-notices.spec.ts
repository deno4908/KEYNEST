import { test, expect } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('kn-academic-notice-dismissed-v1', '1'));
  const user = { id: 'toast-user', name: 'Test Member', email: 'member@example.test', role: 'customer', balance: 0 };
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/region') return route.fulfill({ json: { allowed: true } });
    if (path === '/api/config') return route.fulfill({ json: { mode: 'demo', captcha: { enabled: false, site_key: null } } });
    if (path === '/api/auth/refresh') return route.fulfill({ json: {} });
    if (path === '/api/me') return route.fulfill({ json: route.request().method() === 'PATCH'
      ? { ...user, name: route.request().postDataJSON().name } : user });
    if (path === '/api/wallet') return route.fulfill({ json: { balance: 0, ledger: [] } });
    if (path === '/api/cart') return route.fulfill({ json: { user_id: user.id, items: [] } });
    if (path === '/api/notifications') return route.fulfill({ json: { items: [], unread: 0 } });
    return route.fulfill({ json: [] });
  });
});

for (const width of [1280, 390]) test(`profile and rate limit notices slide together without overlap (${width}px)`, async ({ page }) => {
  await page.setViewportSize({ width, height: 844 });
  await page.clock.install({ time: new Date('2026-12-09T00:00:00Z') });
  await page.goto('/account?section=profile');
  await page.getByLabel('Họ tên', { exact: true }).fill('Updated Member');
  await page.clock.pauseAt(new Date('2026-12-09T00:01:00Z'));
  await page.getByRole('button', { name: 'Lưu thay đổi', exact: true }).dispatchEvent('click');
  const profile = page.locator('.toast:not(.rate-limit-notice)');
  await expect(profile).toContainText('Đã cập nhật thông tin.');
  await expect(profile).toHaveCSS('animation-name', width > 600 ? 'toast-slide-in' : 'toast-slide-up');
  await page.evaluate(async () => {
    const { reportRateLimit } = await import('/src/rate-limit.ts');
    reportRateLimit(new Response('', { status: 429, headers: { 'Retry-After': '3' } }), {}, '/orders');
  });
  const rate = page.locator('.rate-limit-notice');
  await expect(rate).toContainText('Bạn thao tác quá nhanh');
  await page.clock.runFor(350);
  // CSS runs on the browser's animation timeline independently of the JS clock.
  await page.locator('.toast').evaluateAll(nodes => nodes.forEach(node => node.getAnimations().forEach(animation => animation.finish())));
  const a = (await profile.boundingBox())!, b = (await rate.boundingBox())!;
  expect(a.y + a.height + 8).toBeLessThanOrEqual(b.y);
  expect(b.x + b.width).toBeLessThanOrEqual(width - 15);
  expect(b.y + b.height).toBeLessThanOrEqual(844 - 15);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: `.data/security-changes/notices-${width}.png` });
  await profile.getByRole('button', { name: 'Đóng thông báo', exact: true }).dispatchEvent('click');
  await expect(profile).toHaveClass(/is-leaving/);
  await expect(profile).toHaveCSS('animation-name', width > 600 ? 'toast-slide-out' : 'toast-slide-down');
  await page.clock.runFor(210);
  await expect(profile).toHaveCount(0);
  await expect(rate).toHaveCount(1);
  await page.clock.runFor(7500);
  await expect(rate).toHaveCount(0);
});

test('a newer limit survives the exit timer of a dismissed notice', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-12-09T00:00:00Z') });
  await page.goto('/');
  await page.clock.pauseAt(new Date('2026-12-09T00:01:00Z'));
  await page.evaluate(async () => {
    const { reportRateLimit } = await import('/src/rate-limit.ts');
    reportRateLimit(new Response('', { status: 429 }), {}, '/old-request');
  });
  const rate = page.locator('.rate-limit-notice');
  await expect(rate).toHaveCount(1);
  await rate.getByRole('button').dispatchEvent('click');
  await expect(rate).toHaveClass(/is-leaving/);
  await page.evaluate(async () => {
    const { reportRateLimit } = await import('/src/rate-limit.ts');
    reportRateLimit(new Response('', { status: 429, headers: { 'Retry-After': '90' } }), {}, '/new-request');
  });
  await expect(rate).not.toHaveClass(/is-leaving/);
  await page.clock.runFor(300);
  await expect(rate).toHaveCount(1);
  await expect(rate.getByRole('timer')).toContainText('1 phút');
});
