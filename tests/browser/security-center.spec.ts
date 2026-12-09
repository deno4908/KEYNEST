import { test, expect } from '@playwright/test';

async function fixture(page: import('@playwright/test').Page, admin = false) {
  await page.addInitScript(() => localStorage.setItem('kn-academic-notice-dismissed-v1', '1'));
  const user = { id: 'security-user', name: 'Security Member', email: 'security@example.test', role: admin ? 'admin' : 'customer', balance: 0,
    password_expired: !admin, password_expires_at: null };
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/auth/password-key') return route.fallback();
    if (path === '/api/region') return route.fulfill({ json: { allowed: true } });
    if (path === '/api/config') return route.fulfill({ json: { mode: 'demo', captcha: { enabled: false } } });
    if (path === '/api/auth/refresh') return route.fulfill({ json: {} });
    if (path === '/api/me') return route.fulfill({ json: user });
    if (path === '/api/cart') return route.fulfill({ json: { user_id: user.id, items: [] } });
    if (path === '/api/wallet') return route.fulfill({ json: { balance: 0, ledger: [] } });
    if (path === '/api/notifications') return route.fulfill({ json: { items: [], unread: 0 } });
    if (path === '/api/admin/overview') return route.fulfill({ json: { products: [], users: [], orders: [], tickets: [], payments: [], audit: [], events: [], coupons: [] } });
    return route.fulfill({ json: [] });
  });
  return user;
}

test('expired password requires change before restoring account pages, retains input on failure and submits only once', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const user = await fixture(page);
  let changes = 0;
  await page.route('**/api/me/password', route => {
    changes++;
    if (changes === 1) return route.fulfill({ status: 400, json: { error: 'Mật khẩu hiện tại không đúng.' } });
    user.password_expired = false;
    return route.fulfill({ json: { message: 'Đã cập nhật mật khẩu.' } });
  });
  await page.goto('/orders');
  await expect(page.getByRole('heading', { name: 'Đã đến lúc đổi mật khẩu' })).toBeVisible();
  const form = page.getByRole('form', { name: 'Đổi mật khẩu' });
  await form.getByLabel('Mật khẩu hiện tại', { exact: true }).fill('CurrentPassword123!');
  await form.getByLabel('Mật khẩu mới', { exact: true }).fill('ChangedPassword123!');
  await form.getByLabel('Nhập lại mật khẩu mới', { exact: true }).fill('ChangedPassword123!');
  await form.getByRole('button', { name: 'Cập nhật mật khẩu' }).click();
  await expect(form.getByRole('alert')).toContainText('Mật khẩu hiện tại không đúng.');
  await expect(form.getByLabel('Mật khẩu mới', { exact: true })).toHaveValue('ChangedPassword123!');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: '.data/security-changes/password-expired-mobile.png', animations: 'disabled' });
  await form.getByRole('button', { name: 'Cập nhật mật khẩu' }).click();
  await expect(form).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Đã đến lúc đổi mật khẩu' })).toHaveCount(0);
  expect(changes).toBe(2);
});

test('admin dashboard shows reasons and mail status, saves age settings and reviews an IP on mobile', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fixture(page, true);
  const incident = { id: '11111111-1111-4111-8111-111111111111', ip: '192.0.2.44', status: 'open', score: 24, event_count: 6,
    signals: { auth_failure: 6 }, rule_ids: [930120], first_seen: '2026-12-09T00:00:00Z', last_seen: '2026-12-09T00:01:00Z', window_started: '2026-12-09T00:00:00Z' };
  const settings = { password_expiry_enabled: true, password_max_age_days: 1, ids_email_enabled: true,
    ids_threshold: 20, ids_window_seconds: 300, ids_email_cooldown_minutes: 60 };
  let saved = 0, reviewed = 0;
  await page.route('**/api/admin/security**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/settings')) {
      Object.assign(settings, route.request().postDataJSON()); saved++;
      return route.fulfill({ json: { ok: true } });
    }
    if (path.endsWith('/review')) {
      incident.status = 'reviewed'; reviewed++;
      return route.fulfill({ json: { ok: true } });
    }
    return route.fulfill({ json: { settings, incidents: [incident], total: 1, page: 1, mail_configured: true, demo: false,
      collector: { pending: 0, dropped: 0, last_flush: incident.last_seen, unavailable: false, waf_connected: true, socket_enabled: true },
      alerts: [{ id: 'mail', incident_id: incident.id, status: 'sent', attempts: 1, last_error: null, created_at: incident.last_seen }],
      events: [{ id: 'event', incident_id: incident.id, source: 'app', kind: 'auth_failure', route: '/api/auth/*', count: 6, rule_ids: [], created_at: incident.last_seen }] } });
  });
  await page.goto('/admin?tab=security');
  await expect(page.getByRole('heading', { name: 'Trung tâm bảo mật' })).toBeVisible();
  await expect(page.getByText('192.0.2.44', { exact: true })).toBeVisible();
  await expect(page.getByText('Đăng nhập sai: 6', { exact: true })).toBeVisible();
  await expect(page.getByText('Đã gửi', { exact: true })).toBeVisible();
  await page.getByLabel('Hạn mật khẩu (ngày)').fill('3');
  await page.getByRole('button', { name: 'Lưu chính sách' }).click();
  expect(saved).toBe(1); expect(settings.password_max_age_days).toBe(3);
  await page.getByRole('button', { name: 'Đã kiểm tra', exact: true }).click();
  expect(reviewed).toBe(1);
  await expect(page.locator('.ids-state.reviewed')).toHaveText('Đã xem');
  await page.screenshot({ path: '.data/security-changes/ids-dashboard-mobile.png', fullPage: true, animations: 'disabled' });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
