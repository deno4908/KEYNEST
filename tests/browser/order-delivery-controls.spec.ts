import { test, expect } from '@playwright/test';
import type { Page, WebSocketRoute } from '@playwright/test';

async function openDeliveredOrder(page: Page) {
  expect((await (await page.request.get('/api/health')).json()).mode).toBe('demo');
  await page.addInitScript(() => localStorage.setItem('kn-academic-notice-dismissed-v1', '1'));
  const id = crypto.randomUUID(), now = new Date().toISOString();
  const keys = ['DEMO-ONLY-FIRST-KEY', 'DEMO-ONLY-SECOND-KEY', `demo-account@example.test\n${'Long-demo-delivery-value-'.repeat(8)}`];
  const profile = { id: crypto.randomUUID(), name: 'Delivery preview', role: 'customer', balance: 0 };
  const makeItem = (name: string, values: string[]) => ({ id: crypto.randomUUID(), name, variant_name: 'Standard', price: 99000,
    quantity: values.length, seller_id: crypto.randomUUID(), seller_name: 'Demo Shop', product_id: crypto.randomUUID(), variant_id: crypto.randomUUID(),
    product_kind: 'key', product_image: '', product_slug: '', delivery: 'key', keys: values, key_ids: values.map(() => crypto.randomUUID()),
    warranty_days: null, warranty_status: 'none', delivered_at: now, warranty_expires_at: null });
  const items = [makeItem('Sản phẩm thứ nhất', keys.slice(0, 2)), makeItem('Sản phẩm thứ hai', keys.slice(2))];
  await page.route('**/api/thread-chat', route => route.fulfill({json:{id:items[0].id,kind:'order'}}));
  const order = { id, number: 'KN-DELIVERY-PREVIEW', user_id: profile.id, subtotal: 297000, total: 297000, discount: 0,
    status: 'completed', method: 'wallet', customer_note: '', created_at: now, paid_at: now, completed_at: now, items, warranty_requests: [] };
  await page.route('**/api/products*', route => route.fulfill({ json: [] }));
  await page.route('**/api/categories', route => route.fulfill({ json: [] }));
  await page.route('**/api/config', route => route.fulfill({ json: { mode: 'demo' } }));
  await page.route('**/api/me', route => route.fulfill({ json: profile }));
  await page.route('**/api/auth/refresh', route => route.fulfill({ json: { ok: true } }));
  await page.route(`**/api/orders/${id}`, route => route.fulfill({ json: order }));
  const conversation = { ...items[0], order_number: order.number, order_status: order.status, order_total: order.total,
    refund_amount: 198000, can_request: true, can_message: true, viewer_role: 'customer', dispute: null, messages: [] };
  await page.route('**/api/chat/live-ticket', route => route.fulfill({ json: { ticket: 'delivery-layout-preview', initial: conversation } }));
  await page.routeWebSocket('**/api/chat/live', (socket: WebSocketRoute) => socket.send(JSON.stringify({ type: 'snapshot', data: conversation })));
  await page.goto(`/orders/${id}`);
  // The order page is lazy loaded; a cold Vite transform can exceed 5 seconds
  // on a busy Windows runner even though all API data is local and controlled.
  await expect(page.locator('.delivered-key')).toHaveCount(3, { timeout: 15000 });
  return { keys, items };
}

test('delivery codes toggle individually and copy the complete value while masked, then reset on reload', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const { keys, items } = await openDeliveredOrder(page);
  const codes = page.locator('.delivered-key code');
  for (let index = 0; index < keys.length; index++) {
    await expect(codes.nth(index)).toHaveText(/^•+$/);
    expect(await page.locator('.order-delivery').evaluate(el => el.outerHTML)).not.toContain(keys[index]);
  }
  const show = page.getByRole('button', { name: `Hiện mã 1 của ${items[0].name}`, exact: true });
  await expect(show).toHaveAttribute('aria-pressed', 'false');
  expect(await show.getAttribute('aria-controls')).toBe(await codes.first().getAttribute('id'));
  await show.click();
  await expect(codes.first()).toHaveText(keys[0]);
  expect(await codes.first().locator('.secret-value').evaluate(el => el.getAnimations().some(animation => Number(animation.effect?.getTiming().duration) > 0))).toBe(true);
  await expect(codes.nth(1)).toHaveText(/^•+$/);
  await expect(codes.nth(2)).toHaveText(/^•+$/);
  const hide = page.getByRole('button', { name: `Ẩn mã 1 của ${items[0].name}`, exact: true });
  await expect(hide).toHaveAttribute('aria-pressed', 'true');
  await hide.press('Enter');
  await expect(codes.first()).toHaveText(/^•+$/);
  expect(await codes.first().locator('.secret-value').evaluate(el => el.getAnimations().some(animation => Number(animation.effect?.getTiming().duration) > 0))).toBe(true);
  expect(await page.locator('.order-delivery').evaluate(el => el.outerHTML)).not.toContain(keys[0]);
  for (const [index, item] of [[0, items[0]], [2, items[1]]] as const) {
    await page.getByRole('button', { name: `Sao chép mã 1 của ${item.name}`, exact: true }).click();
    // Windows clipboard represents line endings as CRLF, preserving content.
    expect((await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n')).toBe(keys[index]);
    await expect(codes.nth(index)).toHaveText(/^•+$/);
  }
  await show.click();
  await page.reload();
  await expect(codes).toHaveCount(3);
  for (let index = 0; index < keys.length; index++) await expect(codes.nth(index)).toHaveText(/^•+$/);
});

test('reduced motion disables key transitions without changing reveal, masking or plaintext removal', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const { items, keys } = await openDeliveredOrder(page);
  const value = page.locator('.delivered-key code').first();
  await page.getByRole('button', { name: `Hiện mã 1 của ${items[0].name}`, exact: true }).click();
  await expect(value).toHaveText(keys[0]);
  await expect(value.locator('.secret-value')).toHaveCSS('animation-name', 'none');
  await page.getByRole('button', { name: `Ẩn mã 1 của ${items[0].name}`, exact: true }).click();
  await expect(value).toHaveText(/^•+$/);
  await expect(value.locator('.secret-value')).toHaveCSS('animation-name', 'none');
  expect(await page.locator('.order-delivery').evaluate(el => el.outerHTML)).not.toContain(keys[0]);
});

test('delivery controls fit phones and desktop, wrap long revealed values and still open seller chat', async ({ page }, info) => {
  const { items, keys } = await openDeliveredOrder(page);
  for (const [width, height] of [[320, 740], [390, 844], [768, 1024], [1440, 900]]) {
    await page.setViewportSize({ width, height });
    const chat = page.getByRole('button', { name: 'Chat với người bán', exact: true }).first();
    const item = page.locator('.order-delivery-item').last();
    const toggle = item.getByRole('button', { name: `Hiện mã 1 của ${items[1].name}`, exact: true });
    await toggle.click();
    await expect(item.locator('code')).toHaveText(keys[2]);
    const row = item.locator('.delivered-key');
    expect(await row.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    for (const button of [row.getByRole('button').first(), row.getByRole('button').last(), chat]) {
      const box = (await button.boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(44); expect(box.width).toBeGreaterThanOrEqual(44);
      await button.click({ trial: true });
    }
    await item.getByRole('button', { name: `Ẩn mã 1 của ${items[1].name}`, exact: true }).click();
    await page.locator('.order-delivery').screenshot({ path: info.outputPath(`delivery-controls-${width}.png`) });
  }
  const chat = page.getByRole('button', { name: 'Chat với người bán', exact: true }).first();
  await expect(chat).toHaveAttribute('aria-haspopup', 'dialog');
  await chat.focus();
  await chat.press('Enter');
  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(chat).toHaveAttribute('aria-expanded', 'true');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(chat).toHaveAttribute('aria-expanded', 'false');
});
