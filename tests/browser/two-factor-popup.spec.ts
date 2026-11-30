import { test, expect } from '@playwright/test';

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('kn-academic-notice-dismissed-v1', '1'));
});

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }, { width: 320, height: 568 }]) {
test(`2FA popup focuses, handles rejection and dismissal at ${viewport.width}px`, async ({ page }) => {
  let loggedOut = false;
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    let status = 200;
    let body: unknown = [];
    if (path === '/api/config') body = { mode: 'supabase', captcha: { enabled: false } };
    if (path === '/api/auth/refresh' || path === '/api/me') { status = 401; body = { error: 'Unauthenticated' }; }
    if (path === '/api/auth/mfa/status') body = { required: true, factors: [{ id: 'test-factor', name: 'Authenticator' }] };
    if (path === '/api/auth/mfa/verify') {
      expect(route.request().postDataJSON()).toEqual({ factor_id: 'test-factor', code: '123456', remove: false });
      status = 400;
      body = { error: 'Mã không hợp lệ' };
    }
    if (path === '/api/auth/logout') { loggedOut = true; body = { ok: true }; }
    await route.fulfill({ status, json: body });
  });
  await page.setViewportSize(viewport);
  await page.goto('/two-factor');
  const dialog = page.getByRole('dialog', { name: 'Xác thực hai bước', exact: true });
  await expect(dialog).toBeVisible();
  const code = dialog.getByLabel('Mã xác thực', { exact: true });
  await expect(code).toBeFocused();
  await page.screenshot({ path: `test-results/mfa-popup-${viewport.width}.png`, fullPage: true, animations: 'disabled' });
  const bounds = await dialog.boundingBox();
  expect(bounds!.width).toBeLessThanOrEqual(480);
  expect(bounds!.width).toBeLessThan(viewport.width);
  expect(bounds!.height).toBeLessThan(viewport.height);
  await expect(dialog.locator('.verification-emblem-icon svg')).toHaveCount(1);
  await expect.poll(() => dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await code.fill('123456');
  await dialog.getByRole('button', { name: 'Xác minh và tiếp tục' }).click();
  await expect(dialog.getByRole('alert')).toHaveText('Mã không hợp lệ');
  await expect(code).toBeFocused();
  await dialog.getByText('Không lấy được mã xác thực?', { exact: true }).click();
  await expect.poll(() => dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(page).toHaveURL('/');
  expect(loggedOut).toBe(true);
});
}

for (const reducedMotion of [false, true]) {
  test(`2FA redirects after server confirmation without a separate success animation (${reducedMotion ? 'reduced motion' : 'animated'})`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ reducedMotion: reducedMotion ? 'reduce' : 'no-preference' });
    let finishVerification!: () => void;
    const verification = new Promise<void>(resolve => { finishVerification = resolve; });
    let attempts = 0;
    await page.route('**/api/**', async route => {
      const path = new URL(route.request().url()).pathname;
      let status = 200;
      let body: unknown = [];
      if (path === '/api/config') body = { mode: 'supabase', captcha: { enabled: false } };
      if (path === '/api/auth/refresh' || path === '/api/me') { status = 401; body = { error: 'Unauthenticated' }; }
      if (path === '/api/auth/mfa/status') body = { required: true, factors: [{ id: 'test-factor', name: 'Authenticator' }] };
      if (path === '/api/auth/mfa/verify') {
        expect(route.request().postDataJSON()).toEqual({ factor_id: 'test-factor', code: '123456', remove: false });
        attempts++;
        await verification;
        body = { ok: true };
      }
      await route.fulfill({ status, json: body });
    });
    await page.route('**/account', route => route.fulfill({ contentType: 'text/html', body: '<h1>Account destination</h1>' }));
    await page.goto('/two-factor');
    const dialog = page.getByRole('dialog', { name: 'Xác thực hai bước', exact: true });
    const panel = dialog.locator('.verification-layout');
    await dialog.getByLabel('Mã xác thực', { exact: true }).fill('123456');
    await dialog.getByRole('button', { name: 'Xác minh và tiếp tục' }).click();
    await expect(panel).toHaveAttribute('data-stage', 'verifying');
    await expect(page.getByRole('heading', { name: 'Bạn đã được xác minh' })).toHaveCount(0);
    await expect(page).toHaveURL('/two-factor');
    await page.clock.install({ time: new Date('2026-11-30T12:00:00Z') });
    await page.clock.pauseAt(new Date('2026-11-30T12:01:00Z'));
    finishVerification();
    // With timers paused, a delayed success screen would never navigate.
    await expect(page).toHaveURL('/account');
    expect(attempts).toBe(1);
  });
}

test('2FA hands off to the existing login welcome only after the server verifies the code', async ({ page }) => {
  let verified = false;
  const user = { id: '11111111-1111-4111-8111-111111111111', name: 'MFA User', email: 'mfa@example.test', role: 'customer', balance: 0 };
  await page.addInitScript(() => {
    if (location.pathname === '/two-factor')
      sessionStorage.setItem('kn-oauth-welcome', JSON.stringify({ provider: 'email', expires: Date.now() + 600000 }));
    new MutationObserver(() => {
      if (document.querySelector('.verification-layout[data-stage="success"]')) sessionStorage.setItem('separate-success-seen', '1');
    }).observe(document, { attributes: true, childList: true, subtree: true });
  });
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    let status = 200, body: unknown = [];
    if (path === '/api/config') body = { mode: 'supabase', captcha: { enabled: false } };
    if (path === '/api/region') body = { allowed: true };
    if (path === '/api/auth/refresh' || path === '/api/me') {
      status = verified ? 200 : 401; body = verified ? user : { error: 'Unauthenticated' };
    }
    if (path === '/api/auth/mfa/status') body = { required: !verified, factors: [{ id: 'test-factor', name: 'Authenticator' }] };
    if (path === '/api/auth/mfa/verify') { verified = true; body = { ok: true }; }
    if (path === '/api/wallet') body = { balance: 0, ledger: [], payments: [] };
    if (path === '/api/cart') body = { user_id: user.id, items: [] };
    if (path === '/api/me/password-policy') body = { locked: false };
    if (path === '/api/steam-art') body = { items: [] };
    await route.fulfill({ status, json: body });
  });
  await page.goto('/two-factor');
  await expect(page.locator('.oauth-welcome')).toHaveCount(0);
  await page.getByLabel('Mã xác thực', { exact: true }).fill('123456');
  await page.getByRole('button', { name: 'Xác minh và tiếp tục' }).click();
  await expect(page).toHaveURL('/account');
  await expect(page.getByRole('dialog', { name: 'Đăng nhập thành công', exact: true })).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem('separate-success-seen'))).toBeNull();
});
