import { test, expect } from '@playwright/test';
import type { WebSocketRoute } from '@playwright/test';
import sharp from 'sharp';

test('support cards stay compact, attribute the seller refund and real replies, and preserve unique history', async ({ page }, info) => {
  test.setTimeout(90000);
  const now = new Date().toISOString(), buyerId = crypto.randomUUID();
  const buyer = { id: buyerId, name: 'Minh Anh', role: 'customer', balance: 50000, avatar_url: '/api/media/buyer.webp' };
  const seller = { name: 'Deno Shop', role: 'seller', avatar_url: '/api/media/seller.webp' };
  const admin = { name: 'Deno Admin', role: 'admin', avatar_url: '/api/media/admin.webp' };
  let ticket = { id: crypto.randomUUID(), user_id: buyerId, order_id: crypto.randomUUID(), refund_item_id: crypto.randomUUID(),
    subject: 'Người bán hoàn tiền · Random Steam Game Code · KN-DBA378F2D57C', message: 'Shop không thể giao sản phẩm và xác nhận hoàn tiền.',
    reply: 'Shop không thể giao sản phẩm và xác nhận hoàn tiền.', created_at: now, status: 'closed', initial_author: seller,
    messages: [] as { id: string; author_id: string; role: string; body: string; created_at: string; author: typeof buyer | typeof seller | typeof admin }[] };
  await page.addInitScript(() => localStorage.setItem('kn-academic-notice-dismissed-v1', '1'));
  await page.route('**/api/products*', route => route.fulfill({ json: [] }));
  await page.route('**/api/categories', route => route.fulfill({ json: [] }));
  await page.route('**/api/config', route => route.fulfill({ json: { mode: 'demo', captcha: { enabled: false } } }));
  await page.route('**/api/me', route => route.fulfill({ json: buyer }));
  await page.route('**/api/auth/refresh', route => route.fulfill({ json: { ok: true } }));
  await page.route('**/api/tickets', route => route.fulfill({ json: [ticket] }));
  await page.route('**/api/chat/live-ticket', route => route.request().postDataJSON().topic === 'inbox'
    ? route.fulfill({ status: 403, json: { error: 'Inbox excluded from the controlled support fixture' } })
    : route.fulfill({ json: { ticket: 'display-test', initial: [ticket] } }));
  const avatar = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#c58c70' } }).webp().toBuffer();
  await page.route('**/api/media/*.webp', route => route.fulfill({ contentType: 'image/webp', body: avatar }));
  let socket: WebSocketRoute | undefined;
  await page.routeWebSocket('**/api/chat/live', ws => { socket = ws; ws.send(JSON.stringify({ type: 'snapshot', data: [ticket] }));
    ws.onMessage(raw => { const command = JSON.parse(String(raw)); if (command.type === 'presence') return; ticket = { ...ticket, status: 'open', messages: [...ticket.messages,
      { id: crypto.randomUUID(), author_id: buyerId, role: 'customer', body: command.input.body, created_at: now, author: buyer }] };
      ws.send(JSON.stringify({ type: 'snapshot', data: [ticket] })); ws.send(JSON.stringify({ type: 'result', id: command.id })); });
  });
  await page.goto('/support');
  const card = page.locator('.customer-ticket');
  await expect(card.locator('.customer-ticket-preview')).toContainText('Deno Shop');
  await expect(card.locator('p').filter({ hasText: ticket.message })).toHaveCount(1);
  await expect(card).not.toContainText('KEYNEST phản hồi');
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect((await card.boundingBox())!.height).toBeLessThan(280);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`support-card-${width}.png`) });
  }
  await card.getByRole('button', { name: /Xem trao đổi & trả lời/ }).click();
  const thread = card.locator('.ticket-thread');
  await expect(thread.locator('.thread-message')).toHaveCount(1);
  await expect(thread.locator('header > strong')).toContainText('Deno Shop');
  await expect(thread.locator('.thread-avatar img')).toHaveAttribute('src', seller.avatar_url);
  ticket = { ...ticket, reply: 'Đã kiểm tra giao dịch hoàn tiền.', messages: [{ id: crypto.randomUUID(), author_id: crypto.randomUUID(), role: 'admin',
    body: 'Đã kiểm tra giao dịch hoàn tiền.', created_at: now, author: admin }] };
  await expect.poll(() => !!socket).toBe(true);
  socket!.send(JSON.stringify({ type: 'snapshot', data: [ticket] }));
  await expect(thread.locator('.thread-message.admin strong')).toContainText('Deno Admin');
  await expect(thread.locator('.thread-message.admin img')).toHaveAttribute('src', admin.avatar_url);
  await card.getByRole('textbox', { name: 'Trả lời cửa hàng', exact: true }).fill('Mình đã kiểm tra và nhận đủ tiền.');
  await card.getByRole('button', { name: 'Gửi trả lời', exact: true }).click();
  await expect(thread.locator('.thread-message.customer strong')).toContainText('Minh Anh');
  await expect(thread.locator('.thread-message.customer')).toContainText('Mình đã kiểm tra và nhận đủ tiền.');
  await expect(thread).not.toContainText('KEYNEST hỗ trợ');
  await expect(thread.locator('.thread-message')).toHaveCount(3);
});

test('account and wallet show refund order number and product name without the internal item UUID', async ({ page }) => {
  const now = new Date().toISOString(), uuid = 'a47db0fa-35ba-41cd-a4f4-27510c0d1499';
  await page.addInitScript(() => localStorage.setItem('kn-academic-notice-dismissed-v1', '1'));
  await page.route('**/api/me', route => route.fulfill({ json: { id: crypto.randomUUID(), name: 'Buyer', role: 'customer', balance: 50000 } }));
  await page.route('**/api/auth/refresh', route => route.fulfill({ json: { ok: true } }));
  await page.route('**/api/products*', route => route.fulfill({ json: [] }));
  await page.route('**/api/orders', route => route.fulfill({ json: [] }));
  await page.route('**/api/wallet', route => route.fulfill({ json: { balance: 50000, payments: [], ledger: [{ id: crypto.randomUUID(), amount: 50000,
    description: `Hoàn sản phẩm KN-DBA378F2D57C · Random Steam Game Code · ${uuid}`, created_at: now }] } }));
  for (const path of ['/account', '/wallet']) {
    await page.goto(path);
    await expect(page.getByText('KN-DBA378F2D57C · Random Steam Game Code', { exact: true })).toBeVisible();
    await expect(page.locator('main')).not.toContainText(uuid);
  }
});

test('opening a notification reads only that ID and immediately updates the account badge', async ({ page }) => {
  const now = new Date().toISOString(), reads: unknown[] = [];
  const notices = [
    { id: 'refund-one', title: 'Đã hoàn tiền sản phẩm · KN-TEST', href: '/wallet', created_at: now, read_at: null as string | null },
    { id: 'other-notice', title: 'Thông báo khác cần giữ', href: '/account', created_at: now, read_at: null as string | null },
  ];
  const inbox = (items = notices.filter(notice => !notice.read_at)) => ({ items, page: 1, pages: 1, total: items.length,
    unread_count: notices.filter(notice => !notice.read_at).length, order_chat_unread: {}, product_chat_unread: {}, snapshot_at: now });
  await page.addInitScript(() => localStorage.setItem('kn-academic-notice-dismissed-v1', '1'));
  await page.route('**/api/**', route => {
    const url = new URL(route.request().url()), path = url.pathname;
    if (path === '/api/me') return route.fulfill({ json: { id: 'notice-viewer', name: 'Buyer', role: 'customer', balance: 0 } });
    if (path === '/api/region') return route.fulfill({ json: { allowed: true } });
    if (path === '/api/auth/refresh') return route.fulfill({ json: { ok: true } });
    if (path === '/api/config') return route.fulfill({ json: { mode: 'demo', captcha: { enabled: false } } });
    if (path === '/api/wallet') return route.fulfill({ json: { balance: 0, ledger: [], payments: [] } });
    if (path === '/api/notifications/read') {
      const input = route.request().postDataJSON(); reads.push(input);
      const notice = notices.find(notice => notice.id === input.id); if (notice) notice.read_at = now;
      return route.fulfill({ json: { success: true, inbox: inbox() } });
    }
    if (path === '/api/notifications') return route.fulfill({ json: inbox(url.searchParams.get('read') === '1' ? notices.filter(notice => notice.read_at) : notices.filter(notice => !notice.read_at)) });
    return route.fulfill({ json: [] });
  });
  await page.goto('/notifications');
  const badge = page.locator('.header-chat-badge');
  await expect(badge).toHaveText('2');
  await page.getByRole('link', { name: 'Đã hoàn tiền sản phẩm · KN-TEST', exact: true }).click();
  await expect(page).toHaveURL(/\/wallet$/);
  await expect(badge).toHaveText('1');
  expect(reads).toEqual([{ id: 'refund-one' }]);
  expect(notices[1].read_at).toBeNull();
  await page.goto('/notifications');
  await page.getByRole('button', { name: 'Đã đọc', exact: true }).click();
  await page.getByRole('link', { name: 'Đã hoàn tiền sản phẩm · KN-TEST', exact: true }).click();
  await expect(page).toHaveURL(/\/wallet$/);
  await expect(badge).toHaveText('1');
  expect(reads).toEqual([{ id: 'refund-one' }]);
});
