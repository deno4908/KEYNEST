import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { SELLER_TERMS_VERSION } from '../../shared/seller-terms.js';

async function openStock(page: Page, scope: 'admin' | 'seller') {
  expect((await (await page.request.get('/api/health')).json()).mode).toBe('demo');
  await page.addInitScript(() => localStorage.setItem('kn-academic-notice-dismissed-v1', '1'));
  const profile = { id: crypto.randomUUID(), role: scope, name: 'Stock manager', seller_name: 'Demo shop', balance: 0, seller_terms_version: SELLER_TERMS_VERSION };
  const variant = { id: crypto.randomUUID(), name: 'Tài khoản nhiều dòng', delivery: 'key', price: 99000, stock: 26, active: true, unlimited: false };
  const shared = { ...variant, id: crypto.randomUUID(), name: 'Gói mã dùng chung', unlimited: true };
  const product = { id: crypto.randomUUID(), name: 'Sản phẩm xem kho', slug: 'inventory-preview', platform: 'Steam', category: 'game',
    description: '', subtitle: '', image: '', active: true, seller_id: profile.id, review_status: 'approved', variants: [variant, shared] };
  const rows = Array.from({ length: 26 }, () => ({ id: crypto.randomUUID(), state: 'available' }));
  const value = `DEMO-INVENTORY-ACCOUNT\npassword: ${'long-demo-value-'.repeat(10)}`;
  const reveals: string[] = [], lists: string[] = [], imports: { entries: string[] }[] = [];
  let failImport = false;
  await page.route('**/api/products*', route => route.fulfill({ json: [] }));
  await page.route('**/api/categories', route => route.fulfill({ json: [{ id: 'game', name: 'Game key' }] }));
  await page.route('**/api/config', route => route.fulfill({ json: { mode: 'demo' } }));
  await page.route('**/api/me', route => route.fulfill({ json: profile }));
  await page.route('**/api/auth/refresh', route => route.fulfill({ json: { ok: true } }));
  await page.route(`**/api/${scope}/overview`, route => route.fulfill({ json: { profile, products: [product], orders: [], tickets: [], users: [], payments: [], events: [], audit: [], coupons: [],
    sales: [], withdrawals: [], ledger: [], held: 0, fee_bps: 700 } }));
  await page.route(new RegExp(`/api/${scope}/variants/[^/]+/inventory(?:\\?.*)?$`), route => {
    const url = new URL(route.request().url()); lists.push(url.search);
    const currentPage = Number(url.searchParams.get('page')), isShared = url.pathname.includes(shared.id), assigned = url.searchParams.get('state') === 'assigned';
    return route.fulfill({ json: { shared: isShared, total: isShared || assigned ? 1 : rows.length, page: currentPage, page_size: 25,
      items: isShared ? [{ id: 'shared', state: 'shared' }] : assigned ? [{ ...rows[0], state: 'assigned' }] : rows.slice((currentPage - 1) * 25, currentPage * 25) } });
  });
  await page.route('**/inventory/*/reveal', route => { reveals.push(route.request().url()); return route.fulfill({ json: { value } }); });
  await page.route(`**/api/${scope}/inventory/${variant.id}`, async route => {
    const input = route.request().postDataJSON(); imports.push(input);
    if (failImport) { failImport = false; return route.fulfill({ status: 409, json: { error: 'Kho đang được cập nhật, vui lòng thử lại.' } }); }
    rows.push(...input.entries.map(() => ({ id: crypto.randomUUID(), state: 'available' })));
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto(`/${scope}?tab=products`);
  if (scope === 'admin') await page.getByRole('row').filter({ hasText: product.name }).getByRole('button', { name: 'Quản lý', exact: true }).click();
  else await page.getByRole('button', { name: `Gói bán & tồn kho ${product.name}`, exact: true }).click();
  await page.getByRole('button', { name: `Xem kho · ${variant.name}`, exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Kho mã & tài khoản', exact: true });
  await expect(dialog.locator('.inventory-view-entry')).toHaveCount(25);
  return { dialog, value, variant, shared, reveals, lists, imports, failNextImport: () => { failImport = true; } };
}

test('admin and seller can inspect masked stock, copy full accounts, paginate and switch status', async ({ browser }, info) => {
  for (const scope of ['admin', 'seller'] as const) {
    const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'], viewport: { width: 1440, height: 1000 } });
    const page = await context.newPage();
    try {
      const { dialog, value, variant, shared, reveals } = await openStock(page, scope);
      expect(reveals).toHaveLength(0); expect(await dialog.evaluate(el => el.outerHTML)).not.toContain('DEMO-INVENTORY-ACCOUNT');
      await dialog.getByRole('button', { name: 'Hiện mã 1', exact: true }).click();
      await expect(dialog.locator('code').first()).toHaveText(value);
      expect(await dialog.locator('code .secret-value').first().evaluate(el => el.getAnimations().some(animation => Number(animation.effect?.getTiming().duration) > 0))).toBe(true);
      await expect(dialog.locator('code').nth(1)).toHaveText(/^[• ]+$/);
      await dialog.getByRole('button', { name: 'Ẩn mã 1', exact: true }).click();
      expect(await dialog.evaluate(el => el.outerHTML)).not.toContain('DEMO-INVENTORY-ACCOUNT');
      await dialog.getByRole('button', { name: 'Sao chép mã 1', exact: true }).click();
      await expect(dialog.getByRole('status')).toHaveText('Đã sao chép');
      expect((await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n')).toBe(value);
      await expect(dialog.locator('code').first()).toHaveText(/^[• ]+$/);
      await dialog.getByRole('button', { name: 'Trang kho sau', exact: true }).click();
      await expect(dialog.locator('.inventory-view-entry')).toHaveCount(1);
      await expect(dialog).toContainText('Trang 2 / 2'); await expect(dialog.locator('code')).toHaveText(/^[• ]+$/);
      await dialog.getByRole('button', { name: 'Đã gán đơn', exact: true }).click();
      await expect(dialog.locator('.inventory-entry-status')).toHaveText('Đã gán đơn');
      await dialog.getByRole('button', { name: 'Hiện mã 1', exact: true }).click();
      for (const width of [320, 390, 1440]) {
        await page.setViewportSize({ width, height: 900 });
        expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
        for (const control of await dialog.locator('.inventory-entry-actions button').all()) {
          const box = (await control.boundingBox())!; expect(box.width).toBeGreaterThanOrEqual(44); expect(box.height).toBeGreaterThanOrEqual(44);
        }
        await page.screenshot({ path: info.outputPath(`inventory-${scope}-${width}.png`) });
      }
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      if (scope === 'admin') {
        await expect(page.getByRole('dialog')).toHaveCount(1);
        // The underlying product editor must regain focus and remain usable.
        expect(await page.getByRole('dialog').evaluate(el => el.contains(document.activeElement))).toBe(true);
      }
      await page.getByRole('button', { name: `Xem kho · ${variant.name}`, exact: true }).click();
      await expect(dialog.locator('code').first()).toHaveText(/^[• ]+$/);
      await page.keyboard.press('Escape');
      await page.getByRole('button', { name: `Xem kho · ${shared.name}`, exact: true }).click();
      await expect(dialog.locator('.inventory-entry-status')).toHaveText('Mã dùng chung');
      await expect(dialog.getByRole('group', { name: 'Trạng thái kho' })).toHaveCount(0);
    } finally { await context.close(); }
  }
});

test('stock dialog imports lists of keys and multiline accounts, preserves failed drafts and refreshes stock', async ({ browser }, info) => {
  for (const scope of ['admin', 'seller'] as const) {
    const page = await browser.newPage({ viewport: { width: scope === 'seller' ? 390 : 1440, height: 900 } });
    try {
      const { dialog, imports, failNextImport } = await openStock(page, scope);
      await dialog.getByRole('button', { name: 'Nhập mã mới', exact: true }).click();
      const save = dialog.getByRole('button', { name: 'Lưu vào kho', exact: true });
      await expect(save).toBeDisabled();
      const keys = dialog.getByRole('textbox', { name: 'Danh sách mã', exact: true });
      await keys.fill(Array(101).fill('DEMO-KEY').join('\n'));
      await expect(dialog.getByRole('alert')).toHaveText('Mỗi lần chỉ nhập tối đa 100 mã.');
      await expect(save).toBeDisabled();
      await keys.fill(Array(100).fill('K'.repeat(1500)).join('\n'));
      await expect(dialog.getByRole('alert')).toHaveText('Tổng nội dung vượt 100 KB. Hãy chia thành nhiều lần nhập.');
      await expect(save).toBeDisabled(); expect(imports).toHaveLength(0);
      await keys.fill('  DEMO-FIRST-KEY\n\nDEMO-SECOND-KEY  ');
      failNextImport(); await save.click();
      await expect(dialog.getByRole('alert')).toHaveText('Kho đang được cập nhật, vui lòng thử lại.');
      await expect(keys).toHaveValue('  DEMO-FIRST-KEY\n\nDEMO-SECOND-KEY  ');
      await save.click();
      await expect(dialog.locator('.inventory-view-success')).toHaveText('Đã nhập 2 mã / tài khoản vào kho.');
      expect(imports.slice(0, 2)).toEqual([{ entries: ['DEMO-FIRST-KEY', 'DEMO-SECOND-KEY'] }, { entries: ['DEMO-FIRST-KEY', 'DEMO-SECOND-KEY'] }]);
      await expect(dialog.locator('.inventory-view-summary strong')).toContainText('28');
      expect(await dialog.locator('.inventory-view-list').evaluate(el => el.outerHTML)).not.toContain('DEMO-FIRST-KEY');
      await dialog.getByRole('button', { name: 'Nhập mã mới', exact: true }).click();
      await dialog.getByRole('button', { name: 'Tài khoản', exact: false }).click();
      const account = 'Email: demo@example.test\nMật khẩu: DEMO-ONLY-PASSWORD\nGhi chú: Kích hoạt theo hướng dẫn';
      await dialog.getByRole('textbox', { name: 'Tài khoản 1', exact: true }).fill(account);
      await dialog.getByRole('button', { name: 'Thêm tài khoản', exact: true }).click();
      await expect(save).toBeDisabled();
      await dialog.getByRole('textbox', { name: 'Tài khoản 2', exact: true }).fill('DEMO-SECOND-ACCOUNT\nDEMO-PASSWORD');
      await expect(save).toBeEnabled();
      expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      await page.screenshot({ path: info.outputPath(`inventory-import-${scope}.png`) });
      await save.click();
      expect(imports.at(-1)).toEqual({ entries: [account, 'DEMO-SECOND-ACCOUNT\nDEMO-PASSWORD'] });
      await expect(dialog.locator('.inventory-view-summary strong')).toContainText('30');
      await expect(dialog.getByRole('textbox')).toHaveCount(0);
    } finally { await page.close(); }
  }
});
