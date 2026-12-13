import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('kn-academic-notice-dismissed-v1', '1'));
});

for (const mobile of [false, true]) test(`Studio access portal is readable and does not overflow (${mobile ? 'mobile' : 'desktop'})`, async ({ page }) => {
  await page.setViewportSize(mobile ? { width: 390, height: 844 } : { width: 1440, height: 1000 });
  await page.route('https://db.keynest.store/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/_keynest/exchange') return route.fulfill({ status: 403, json: { error: 'expired' } });
    const name = path.endsWith('.css') ? 'access.css' : path.endsWith('.js') ? 'access.js' : 'access.html';
    return route.fulfill({ body: readFileSync('deploy/studio/' + name), contentType: name.endsWith('.css') ? 'text/css' : name.endsWith('.js') ? 'application/javascript' : 'text/html' });
  });
  await page.goto('https://db.keynest.store/_keynest/access#grant=expired-fixture');
  await expect(page.getByRole('heading', { name: 'Xác minh để tiếp tục.' })).toBeVisible();
  await expect(page.getByRole('status')).toContainText('Quyền truy cập đã hết hạn');
  expect(new URL(page.url()).hash).toBe('');
  await expect(page.getByRole('link', { name: /Xác minh với KEYNEST/ })).toHaveAttribute('href', 'https://keynest.store/admin/studio');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: `test-results/studio-access-${mobile ? 'mobile' : 'desktop'}.png`, fullPage: true });
});

test('Studio page refuses a grant response that redirects outside the configured DB host', async ({ page }) => {
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/region') return route.fulfill({ json: { allowed: true } });
    if (path === '/api/config') return route.fulfill({ json: { mode: 'supabase', captcha: { enabled: false } } });
    if (path === '/api/auth/refresh') return route.fulfill({ json: { ok: true } });
    if (path === '/api/me') return route.fulfill({ json: { id: 'fixture-admin', name: 'Admin', role: 'admin', email: 'admin@example.test' } });
    if (path === '/api/cart') return route.fulfill({ json: { items: [] } });
    if (path === '/api/notifications') return route.fulfill({ json: { items: [], unread_count: 0, total: 0, pages: 1, page: 1 } });
    if (path === '/api/admin/studio/access') return route.fulfill({ json: { url: 'https://evil.example/_keynest/access#grant=fixture' } });
    return route.fulfill({ json: [] });
  });
  await page.goto('/admin/studio');
  await page.getByRole('button', { name: /Xác minh & mở Studio/ }).click();
  await expect(page.getByRole('alert')).toHaveText('Địa chỉ Studio không hợp lệ.');
  await expect(page).toHaveURL('/admin/studio');
});

test('Studio portal explains direct or expired-tab access and distinguishes an IP ban from an expired grant',async({page})=>{
  let exchanges=0;
  await page.route('https://db.keynest.store/**',route=>{
    const path=new URL(route.request().url()).pathname;
    if(path==='/_keynest/exchange') {exchanges++;return route.fulfill({status:403,json:{code:'IP_BANNED',error:'PRIVATE'}});}
    const name=path.endsWith('.css')?'access.css':path.endsWith('.js')?'access.js':'access.html';
    return route.fulfill({body:readFileSync('deploy/studio/'+name),contentType:name.endsWith('.css')?'text/css':name.endsWith('.js')?'application/javascript':'text/html'});
  });
  await page.goto('https://db.keynest.store/project/default/sql');
  await expect(page.getByRole('status')).toContainText('chưa được xác minh hoặc đã hết hạn sau 15 phút');
  expect(exchanges).toBe(0);
  await page.goto('https://db.keynest.store/_keynest/access#grant=fixture');
  await expect(page.getByRole('status')).toContainText('đang bị chặn IP');
  await expect(page.getByRole('status')).not.toContainText('PRIVATE');
  expect(new URL(page.url()).hash).toBe('');
});
