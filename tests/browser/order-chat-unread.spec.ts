import { test, expect } from '@playwright/test';
import type { Page, WebSocketRoute } from '@playwright/test';
import { SELLER_TERMS_VERSION } from '../../shared/seller-terms.js';

async function fixture(page: Page, role: 'customer' | 'seller', initialCount = 3) {
  expect((await (await page.request.get('/api/health')).json()).mode).toBe('demo');
  await page.addInitScript(() => localStorage.setItem('kn-academic-notice-dismissed-v1', '1'));
  const now = new Date().toISOString(), orderId = crypto.randomUUID();
  const profile = { id: crypto.randomUUID(), name: 'Chat preview', seller_name: 'Demo shop', role, balance: 0, seller_terms_version: SELLER_TERMS_VERSION };
  const item = { id: crypto.randomUUID(), name: 'Sản phẩm có tin nhắn', variant_name: 'Standard', price: 99000, quantity: 1, keys: [], key_ids: [],
    warranty_days: null, warranty_status: 'none', delivered_at: null, warranty_expires_at: null,
    delivery: 'manual', seller_id: crypto.randomUUID(), seller_name: 'Demo shop', product_id: crypto.randomUUID(), variant_id: crypto.randomUUID(),
    order: { number: 'KN-CHAT-UNREAD', status: 'processing', created_at: now, customer_note: '' } };
  const sibling = { ...item, id: crypto.randomUUID(), name: 'Cuộc trò chuyện khác' };
  await page.route('**/api/thread-chat', route => route.fulfill({json:{id:item.id,kind:'order'}}));
  type Message = { id: string; role: string; body: string; created_at: string };
  const incomingRole = role === 'seller' ? 'customer' : 'seller';
  const make = (index: number): Message => ({ id: crypto.randomUUID(), role: incomingRole, body: `Tin nhắn đến ${index}`, created_at: now });
  let messages = [...Array.from({ length: initialCount }, (_, index) => make(index + 1)), { ...make(4), role, body: 'Tin tôi đã gửi' }];
  const unread = new Set(messages.slice(0, initialCount).map(message => message.id));
  let countOverride: number | undefined, race = false, failReceipt = false, socket: WebSocketRoute | undefined;
  const receipts: string[][] = [], feedRequests: string[] = [];
  let receiptGate: Promise<void> | undefined, releaseReceipt = () => {};
  let holdFeeds = false;
  const heldFeeds: (() => void)[] = [];
  let waiting: Message | undefined;
  const snapshot = () => ({ ...item, order_number: item.order.number, order_status: 'processing', order_total: 198000, refund_amount: 99000,
    can_message: true, viewer_role: role, can_request: false, can_seller_refund: false, dispute: null, messages });
  await page.route('**/api/products*', route => route.fulfill({ json: [] }));
  await page.route('**/api/categories', route => route.fulfill({ json: [] }));
  await page.route('**/api/config', route => route.fulfill({ json: { mode: 'demo' } }));
  await page.route('**/api/me', route => route.fulfill({ json: profile }));
  await page.route('**/api/auth/refresh', route => route.fulfill({ json: { ok: true } }));
  const inbox = (params: URLSearchParams) => {
    const notices = [...messages, ...(waiting ? [waiting] : [])].filter(message => message.role === incomingRole).map(message => ({
      id: `seller-chat:${message.id}`, title: message.body, href: `/orders/${orderId}`, created_at: now, read_at: unread.has(message.id) ? null : now,
    })).concat([
      { id: 'seller-chat:other-1', title: 'Tin từ cuộc trò chuyện khác 1', href: '/seller?tab=sales', created_at: now, read_at: null },
      { id: 'seller-chat:other-2', title: 'Tin từ cuộc trò chuyện khác 2', href: '/seller?tab=sales', created_at: now, read_at: null },
      { id: 'order:status', title: 'Cập nhật trạng thái đơn hàng', href: `/orders/${orderId}`, created_at: now, read_at: null },
    ]).filter(notice => (!params.has('unread') || !notice.read_at) && (!params.has('read') || !!notice.read_at));
    return { items: notices, page: 1, pages: notices.length ? 1 : 0, total: notices.length, unread_count: unread.size + 3,
      order_chat_unread: { [item.id]: countOverride ?? unread.size, [sibling.id]: 2 } };
  };
  await page.route('**/api/notifications?*', async route => {
    feedRequests.push(route.request().url());
    const json = inbox(new URL(route.request().url()).searchParams);
    if (holdFeeds) await new Promise<void>(resolve => heldFeeds.push(resolve));
    await route.fulfill({ json }).catch(() => {});
  });
  await page.route(`**/api/orders/${orderId}`, route => route.fulfill({ json: {
    id: orderId, number: item.order.number, user_id: profile.id, subtotal: 198000, total: 198000, discount: 0,
    method: 'wallet', status: 'processing', created_at: now, paid_at: now, items: [item, sibling], warranty_requests: [],
  } }));
  await page.route('**/api/seller/overview', route => route.fulfill({ json: { profile, products: [], sales: [item, sibling], withdrawals: [], ledger: [], held: 0, fee_bps: 700 } }));
  await page.route('**/api/chat/live-ticket', route => route.request().postDataJSON().topic === 'inbox'
    ? route.fulfill({ status: 403, json: { error: 'Inbox excluded from the receipt fixture' } })
    : route.fulfill({ json: { ticket: 'unread-preview', initial: snapshot() } }));
  await page.routeWebSocket('**/api/chat/live', ws => { socket = ws; ws.send(JSON.stringify({ type: 'snapshot', data: snapshot() })); });
  await page.route(`**/api/order-chat/${item.id}/read`, async route => {
    const ids: string[] = route.request().postDataJSON().message_ids; receipts.push(ids);
    if (receiptGate) { const gate = receiptGate; receiptGate = undefined; await gate; }
    if (failReceipt) { failReceipt = false; return route.fulfill({ status: 503, json: { error: 'Receipt temporarily unavailable' } }); }
    if (race) { race = false; waiting = make(5); unread.add(waiting.id); }
    for (const id of ids) unread.delete(id);
    await route.fulfill({ json: { ok: true, updated: ids.length, inbox: inbox(new URLSearchParams('unread=1')) } });
  });
  await page.goto(role === 'seller' ? '/seller?tab=sales' : `/orders/${orderId}`);
  await page.bringToFront();
  const label = role === 'seller' ? 'Chat' : 'Chat với người bán';
  const button = page.getByRole('button', { name: label, exact: true }).first();
  await expect(button.locator('.order-chat-trigger-badge')).toHaveText(String(initialCount), { timeout: 15000 });
  return { button, label, receipts, feedRequests, sibling, unread,
    failNext: () => { failReceipt = true; }, raceNext: () => { race = true; },
    holdNext: () => { receiptGate = new Promise<void>(resolve => { releaseReceipt = resolve; }); },
    releaseReceipt: () => releaseReceipt(),
    holdFeeds: () => { holdFeeds = true; },
    heldFeeds,
    releaseFeeds: () => { holdFeeds = false; for (const release of heldFeeds.splice(0)) release(); },
    incoming() { const message = waiting || make(6); waiting = undefined; unread.add(message.id); messages = [...messages, message]; socket?.send(JSON.stringify({ type: 'snapshot', data: snapshot() })); return message; },
    count(value?: number) { countOverride = value; },
  };
}

test('buyer and seller chat actions turn red, count their own unread messages and acknowledge only visible incoming IDs', async ({ browser }, info) => {
  test.setTimeout(90000); // Both roles include full reload and notification-history navigation.
  for (const role of ['customer', 'seller'] as const) {
    const page = await browser.newPage({ viewport: { width: role === 'seller' ? 1440 : 390, height: 950 } });
    try {
      const f = await fixture(page, role, 2);
      await expect(f.button).toHaveClass(/is-unread/);
      await expect(f.button).toHaveAccessibleDescription('2 tin nhắn chưa đọc');
      expect(await f.button.locator('.order-chat-unread-description').evaluate(element => getComputedStyle(element).clipPath)).toBe('inset(50%)');
      const accountBadge = page.locator('.header-avatar-wrap .header-chat-badge');
      await expect(accountBadge).toHaveAccessibleName('5 thông báo chưa đọc');
      const other = page.getByRole('button', { name: f.label, exact: true }).nth(1);
      await expect(other.locator('.order-chat-trigger-badge')).toHaveText('2');
      expect(f.receipts).toHaveLength(0);
      await page.screenshot({ path: info.outputPath(`chat-unread-${role}.png`), fullPage: true });
      f.raceNext(); await f.button.click();
      const dialog = page.getByRole('dialog');
      await expect(dialog.getByRole('log')).toContainText('Tin tôi đã gửi');
      await expect.poll(() => f.receipts.length).toBeGreaterThan(0);
      expect(f.receipts[0]).toHaveLength(2);
      await expect(f.button.locator('.order-chat-trigger-badge')).toHaveText('1', { timeout: 15000 });
      await expect(accountBadge).toHaveAccessibleName('4 thông báo chưa đọc');
      await expect(other.locator('.order-chat-trigger-badge')).toHaveText('2');
      const latest = f.incoming();
      await expect(dialog.getByRole('log')).toContainText(latest.body);
      await expect.poll(() => f.receipts.some(ids => ids.includes(latest.id))).toBe(true);
      await expect(f.button.locator('.order-chat-trigger-badge')).toHaveCount(0, { timeout: 15000 });
      await expect(f.button).not.toHaveClass(/is-unread/);
      await expect(accountBadge).toHaveAccessibleName('3 thông báo chưa đọc');
      await page.keyboard.press('Escape'); await expect(dialog).toHaveCount(0);
      await page.reload();
      const restored = page.getByRole('button', { name: f.label, exact: true }).first();
      await expect(restored).toBeVisible({ timeout: 15000 }); // The seller route is loaded lazily.
      await expect(restored).not.toHaveClass(/is-unread/);
      expect(f.feedRequests.every(url => new URL(url).searchParams.get('chat_counts') === '1')).toBe(true);
      await page.goto('/notifications');
      await expect(page.locator('.inbox-item')).toHaveCount(3);
      await expect(page.locator('.inbox-item').filter({ hasText: 'Cập nhật trạng thái đơn hàng' })).toHaveClass(/is-unread/);
      await expect(page.locator('.inbox-item').filter({ hasText: 'Tin từ cuộc trò chuyện khác' })).toHaveCount(2);
      await page.getByRole('button', { name: 'Đã đọc', exact: true }).click();
      await expect(page.locator('.inbox-item')).toHaveCount(3);
      await expect(page.locator('.inbox-item').filter({ hasText: 'Tin nhắn đến 1' })).not.toHaveClass(/is-unread/);
      await expect(page.locator('.inbox-item').filter({ hasText: 'Tin nhắn đến 2' })).not.toHaveClass(/is-unread/);
      await expect(accountBadge).toHaveAccessibleName('3 thông báo chưa đọc');
    } finally { await page.close(); }
  }
});

test('badge caps visually at 99+, failed receipts keep counts, and background chat cannot acknowledge new messages', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } }), page = await context.newPage();
  try {
    const f = await fixture(page, 'customer');
    f.count(123); await page.reload();
    await expect(f.button.locator('.order-chat-trigger-badge')).toHaveText('99+');
    await expect(f.button).toHaveAccessibleDescription('123 tin nhắn chưa đọc');
    f.count(3); f.failNext(); await f.button.click();
    await expect.poll(() => f.receipts.length).toBe(1);
    // Resolving the shared thread refreshes the authoritative count (3); a
    // failed receipt must retain those unread messages rather than clear them.
    await expect(f.button.locator('.order-chat-trigger-badge')).toHaveText('3');
    // The hook must retain unread status until a server-confirmed receipt.
    f.count();
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect.poll(() => f.receipts.length).toBe(2);
    await expect(f.button.locator('.order-chat-trigger-badge')).toHaveCount(0, { timeout: 15000 });
    // Headless Edge keeps every page foreground; exercise the actual visibility
    // event path with controlled browser visibility/focus state instead.
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => false });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    const before = f.receipts.length, message = f.incoming();
    await page.waitForTimeout(700);
    expect(f.receipts.length).toBe(before);
    await page.evaluate(() => {
      delete (document as any).hidden; delete (document as any).hasFocus;
      document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('focus'));
    });
    await expect.poll(() => f.receipts.some(ids => ids.includes(message.id))).toBe(true);
  } finally { await context.close(); }
});

test('committed receipts update both badges while inbox requests are stalled and stale polls cannot restore old counts', async ({ page }) => {
  const f = await fixture(page, 'customer', 2);
  try {
    f.holdFeeds();
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect.poll(() => f.heldFeeds.length).toBeGreaterThan(0);
    f.raceNext(); await f.button.click();
    await expect(f.button.locator('.order-chat-trigger-badge')).toHaveText('1');
    await expect(page.locator('.header-avatar-wrap .header-chat-badge')).toHaveAccessibleName('4 thông báo chưa đọc');
    f.releaseFeeds();
    await page.waitForTimeout(350);
    await expect(f.button.locator('.order-chat-trigger-badge')).toHaveText('1');
    await expect(page.locator('.header-avatar-wrap .header-chat-badge')).toHaveAccessibleName('4 thông báo chưa đọc');
  } finally { f.releaseFeeds(); }
});

test('scrolling during a pending receipt acknowledges the new visible messages and leaves offscreen ones unread', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const f = await fixture(page, 'customer', 40);
  f.holdNext();
  await f.button.click();
  const log = page.getByRole('dialog').getByRole('log');
  await expect.poll(() => f.receipts.length).toBeGreaterThan(0);
  expect(f.unread.size).toBeGreaterThan(0);
  expect(f.unread.size).toBe(40);
  const first = log.locator('[data-chat-incoming="true"]').first();
  const firstId = (await first.getAttribute('data-message-id'))!;
  expect(f.unread.has(firstId)).toBe(true);
  await log.evaluate(element => { element.scrollTop = 0; });
  await page.waitForTimeout(600); // Let the scroll debounce fire while the first receipt is still pending.
  expect(f.receipts).toHaveLength(1);
  f.releaseReceipt();
  await expect.poll(() => f.unread.has(firstId)).toBe(false);
  expect(f.unread.size).toBeGreaterThan(0);
  await expect(page.locator('.header-avatar-wrap .header-chat-badge')).toHaveAccessibleName(`${f.unread.size + 3} thông báo chưa đọc`);
});
