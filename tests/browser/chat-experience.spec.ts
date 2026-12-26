import { test, expect } from '@playwright/test';
import type { Page, WebSocketRoute } from '@playwright/test';

async function inboxPage(page: Page) {
  expect((await (await page.request.get('/api/health')).json()).mode).toBe('demo');
  const actor = crypto.randomUUID(), chat = crypto.randomUUID(), old = crypto.randomUUID();
  const now = new Date().toISOString();
  const profile = { id: actor, name: 'Minh Anh', role: 'customer', balance: 0 };
  const notices = [{ id: `product-chat:${old}`, title: 'Tin nhắn sản phẩm', href: `/messages?chat=${chat}`, created_at: now, read_at: null }];
  const initialAlert = { id: notices[0].id, kind: 'product', conversation_id: chat, context: 'Steam Global', sender_name: 'Deno Shop', sender_avatar: null, preview: 'Tin cũ chưa đọc', created_at: now };
  let inbox = { items: notices, unread_count: 1, page: 1, pages: 1, total: 1, product_chat_unread: { [chat]: 1 }, order_chat_unread: {}, snapshot_at: now, loaded_at: now, chat_alerts: [initialAlert] };
  let conversation = { id: chat, name: 'Steam Global', seller_name: 'Deno Shop', can_message: true, viewer_role: 'customer',
    participants: { customer: { name: 'Minh Anh' }, seller: { name: 'Deno Shop' } }, can_request: false, dispute: null,
    messages: [{ id: old, body: initialAlert.preview, role: 'seller', created_at: now }] };
  const receipts: string[][] = [], sockets = new Map<string, WebSocketRoute>(), pending: string[] = [];
  const activity: { topic: string; active: boolean }[] = [];
  await page.addInitScript(() => localStorage.setItem('kn-academic-notice-dismissed-v1', '1'));
  await page.route('**/api/**', async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname.slice(4);
    const json = (data: unknown) => route.fulfill({ json: data });
    if (path === '/me') return json(profile);
    if (path === '/auth/refresh') return json({ ok: true });
    if (path === '/config') return json({ mode: 'demo' });
    if (['/products', '/categories', '/announcements', '/banners'].includes(path)) return json([]);
    if (path === '/notifications') return json(inbox);
    if (path === '/thread-chat') return request.method()==='POST'?json({id:chat,kind:'product'}):json({ kind:'product',items: [{ id: chat, name: conversation.name, product_slug: 'steam-global', peer_name: 'Deno Shop', preview: conversation.messages.at(-1)!.body, updated_at: now }], total: 1, page: 1, pages: 1 });
    if (path === '/chat/live-ticket') {
      const topic = request.postDataJSON().topic; pending.push(topic);
      return json({ ticket: `fixture-${pending.length}`, initial: topic === 'inbox' ? inbox : conversation });
    }
    if (path === `/product-chat/${chat}/read`) {
      const ids = request.postDataJSON().message_ids as string[]; receipts.push(ids);
      inbox = { ...inbox, items: [], chat_alerts: [], unread_count: 0, product_chat_unread: {}, snapshot_at: new Date().toISOString(), loaded_at: new Date().toISOString() };
      return json({ ok: true, inbox });
    }
    return route.fallback();
  });
  await page.routeWebSocket('**/api/chat/live', socket => {
    const topic = pending.shift()!; sockets.set(topic, socket);
    socket.onMessage(raw => { const message = JSON.parse(String(raw)); if (message.type === 'presence') activity.push({ topic, active: message.active }); });
    socket.send(JSON.stringify({ type: 'ready', presence: true }));
  });
  await page.goto('/messages');
  await expect.poll(() => sockets.has('inbox')).toBe(true);
  await expect(page.getByRole('heading', { name: 'Tin nhắn.', exact: true })).toBeVisible();
  return { chat, receipts, sockets, activity, staleCount() {
    // A slow pre-receipt delivery can have the same newest notification date.
    sockets.get('inbox')!.send(JSON.stringify({ type: 'snapshot', data: { ...inbox, loaded_at: '2020-01-01T00:00:00Z', unread_count: 9 } }));
  }, async incoming(body: string) {
    const id = crypto.randomUUID(), notice = { ...notices[0], id: `product-chat:${id}` };
    const alert = { ...initialAlert, id: notice.id, preview: body };
    inbox = { ...inbox, snapshot_at: new Date().toISOString(), loaded_at: new Date().toISOString(), items: [notice, ...inbox.items], chat_alerts: [alert, ...inbox.chat_alerts], unread_count: inbox.unread_count + 1, product_chat_unread: { [chat]: (inbox.product_chat_unread[chat] || 0) + 1 } };
    conversation = { ...conversation, messages: [...conversation.messages, { id, body, role: 'seller', created_at: now }] };
    sockets.get('inbox')!.send(JSON.stringify({ type: 'snapshot', data: inbox }));
    sockets.get(`product:${chat}`)?.send(JSON.stringify({ type: 'snapshot', data: conversation }));
    return id;
  } };
}

test('chat shows peer online status, last active time, and removes the online dot on disconnect', async ({ page }, info) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const fixture = await inboxPage(page);
  await page.getByRole('button', { name: /Mở chat với Deno Shop/ }).click();
  const chat = page.locator('.order-chat-inline');
  await expect(chat).toBeVisible();
  await expect.poll(() => fixture.sockets.has(`product:${fixture.chat}`)).toBe(true);
  const socket = fixture.sockets.get(`product:${fixture.chat}`)!;
  await expect.poll(() => fixture.activity.some(row => row.topic === `product:${fixture.chat}` && row.active)).toBe(true);
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, value: true }); document.dispatchEvent(new Event('visibilitychange')); });
  await expect.poll(() => fixture.activity.filter(row => row.topic === `product:${fixture.chat}`).at(-1)?.active).toBe(false);
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, value: false }); document.dispatchEvent(new Event('visibilitychange')); });
  await expect.poll(() => fixture.activity.filter(row => row.topic === `product:${fixture.chat}`).at(-1)?.active).toBe(true);
  const presence = (seller: { online: boolean; last_seen_at: string | null }, topic = `product:${fixture.chat}`) =>
    socket.send(JSON.stringify({ type: 'presence', topic, data: { observed_at: new Date().toISOString(),
      customer: { online: true, last_seen_at: null }, seller } }));
  presence({ online: false, last_seen_at: null });
  await expect(chat.getByRole('status')).toHaveText('Hiện không hoạt động');
  await expect(chat.locator('.order-chat-peer-online')).toHaveCount(0);
  presence({ online: true, last_seen_at: null });
  await expect(chat.getByRole('status')).toHaveText('Đang hoạt động');
  await expect(chat.locator('.order-chat-peer-online')).toBeVisible();
  presence({ online: false, last_seen_at: null }, `product:${crypto.randomUUID()}`);
  await expect(chat.getByRole('status')).toHaveText('Đang hoạt động');
  await page.screenshot({ path: info.outputPath('seller-online-desktop.png') });
  presence({ online: false, last_seen_at: new Date(Date.now() - 10 * 60000).toISOString() });
  await expect(chat.getByRole('status')).toHaveText('Hoạt động 10 phút trước');
  await expect(chat.locator('.order-chat-peer-online')).toHaveCount(0);
  presence({ online: true, last_seen_at: null });
  await expect(chat.locator('.order-chat-peer-online')).toBeVisible();
  socket.close();
  await expect(chat.locator('.order-chat-peer-online')).toHaveCount(0);
  await page.setViewportSize({ width: 320, height: 740 });
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();
  await expect.poll(() => fixture.sockets.get(`product:${fixture.chat}`) !== socket).toBe(true);
  fixture.sockets.get(`product:${fixture.chat}`)!.send(JSON.stringify({ type: 'presence', topic: `product:${fixture.chat}`,
    data: { observed_at: new Date().toISOString(), seller: { online: true, last_seen_at: null }, customer: { online: false, last_seen_at: null } } }));
  await expect(dialog.getByRole('status')).toHaveText('Đang hoạt động');
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath('seller-online-mobile.png') });
});

test('emoji picker stays fully clickable inside the desktop chat pane and narrow phone dialog', async ({ page }, info) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await inboxPage(page);
  await page.getByRole('button', { name: /Mở chat với Deno Shop/ }).click();
  for (const width of [1440, 1280, 1024, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    const chat = page.locator('.order-chat-main');
    const draft = chat.getByRole('textbox', { name: 'Tin nhắn', exact: true });
    await draft.fill('');
    await chat.getByRole('button', { name: 'Chọn biểu cảm', exact: true }).click();
    const picker = chat.getByRole('group', { name: 'Biểu cảm', exact: true });
    await expect(picker.getByRole('button')).toHaveCount(8);
    const geometry = await picker.evaluate(element => {
      const box = element.getBoundingClientRect(), parent = element.closest('.order-chat-main')!.getBoundingClientRect();
      return { left: box.left, right: box.right, top: box.top, bottom: box.bottom,
        minX: Math.max(0, parent.left), maxX: Math.min(innerWidth, parent.right),
        minY: Math.max(0, parent.top), maxY: Math.min(innerHeight, parent.bottom),
        clickable: [...element.querySelectorAll('button')].every(button => {
          const rect = button.getBoundingClientRect();
          const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
          return hit !== null && button.contains(hit);
        }) };
    });
    expect(geometry.left).toBeGreaterThanOrEqual(geometry.minX);
    expect(geometry.right).toBeLessThanOrEqual(geometry.maxX);
    expect(geometry.top).toBeGreaterThanOrEqual(geometry.minY);
    expect(geometry.bottom).toBeLessThanOrEqual(geometry.maxY);
    expect(geometry.clickable).toBe(true);
    if (width === 1440 || width === 320) await page.screenshot({ path: info.outputPath(`emoji-picker-${width}.png`) });
    await picker.getByRole('button', { name: 'Chèn 🤝', exact: true }).click();
    await expect(draft).toHaveValue('🤝');
    await expect(picker).toHaveCount(0);
  }
});

test('rate-limit notices do not duplicate action errors or overlap incoming chat popups', async ({ page }, info) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.route('**/api/wallet', route => route.fulfill({ json: { balance: 0, ledger: [], payments: [] } }));
  let attempts = 0;
  await page.route('**/api/wallet/topup', route => {
    attempts++;
    return route.fulfill({ status: 429, headers: { 'Retry-After': '30' }, json: { code: 'RATE_LIMITED', retry_after: 30 } });
  });
  const fixture = await inboxPage(page);
  await page.goto('/wallet');
  await page.getByRole('button', { name: 'Tạo mã nạp tiền' }).click();
  const notice = page.getByRole('complementary', { name: 'Giới hạn thao tác' });
  await expect(notice).toBeVisible();
  await expect(page.locator('.toast')).toHaveCount(1);
  await expect.poll(() => fixture.sockets.has('inbox')).toBe(true);
  await fixture.incoming('Mình gửi thông tin sản phẩm nhé');
  const popup = page.locator('.chat-alert');
  await expect(popup).toBeVisible();
  for (const width of [1440, 320]) {
    await page.setViewportSize({ width, height: 740 });
    const a = (await notice.boundingBox())!, b = (await popup.boundingBox())!;
    expect(a.y + a.height <= b.y || b.y + b.height <= a.y).toBe(true);
    expect(Math.min(a.x, b.x)).toBeGreaterThanOrEqual(0);
    expect(Math.max(a.x + a.width, b.x + b.width)).toBeLessThanOrEqual(width);
  }
  expect(attempts).toBe(1);
  await page.screenshot({ path: info.outputPath('chat-and-rate-notices-mobile.png') });
});

test('new chat popups ignore backlog, merge a source, dismiss without reading and open the exact conversation', async ({ page }, info) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  const fixture = await inboxPage(page);
  await expect(page.locator('.chat-alert')).toHaveCount(0);
  await fixture.incoming('Shop vừa có sản phẩm phù hợp với bạn');
  const popup = page.locator('.chat-alert');
  await expect(popup).toContainText('Deno Shop');
  await expect(popup).toContainText('Shop vừa có sản phẩm phù hợp với bạn');
  expect(await popup.evaluate(el => el.getAnimations().some(animation => Number(animation.effect?.getTiming().duration) > 0))).toBe(true);
  expect(fixture.receipts).toEqual([]);
  await fixture.incoming('Mình gửi thêm thông tin nhé');
  await expect(popup).toHaveCount(1);
  await expect(popup).toContainText('Mình gửi thêm thông tin nhé');
  await page.screenshot({ path: info.outputPath('chat-popup-desktop.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  const bounds = (await popup.boundingBox())!;
  expect(bounds.x).toBeGreaterThanOrEqual(0);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(390);
  expect((await popup.getByRole('button', { name: 'Ẩn thông báo từ Deno Shop' }).boundingBox())!.width).toBeGreaterThanOrEqual(44);
  await page.screenshot({ path: info.outputPath('chat-popup-mobile.png') });
  await page.setViewportSize({ width: 1440, height: 1000 });
  // Observe the exit before its short timer unmounts the card, even on slow CI.
  const exit = await popup.evaluate(el => new Promise<{ inert: boolean; animated: boolean }>(resolve => {
    const observer = new MutationObserver(() => {
      if (!el.classList.contains('is-leaving')) return;
      observer.disconnect();
      resolve({ inert: (el as HTMLElement).inert, animated: getComputedStyle(el).animationName !== 'none' });
    });
    observer.observe(el, { attributes: true, attributeFilter: ['class'] });
    (el.querySelector('.chat-alert-close') as HTMLButtonElement).click();
  }));
  expect(exit).toEqual({ inert: true, animated: true });
  await expect(popup).toHaveCount(0);
  expect(fixture.receipts).toEqual([]);
  await fixture.incoming('Bạn cần mình hỗ trợ thêm không?');
  await popup.getByRole('button', { name: 'Mở trò chuyện' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('log')).toContainText('Bạn cần mình hỗ trợ thêm không?');
  await expect.poll(() => fixture.receipts.flat().length).toBeGreaterThan(0);
  await expect(page.locator('.header-chat-badge')).toHaveCount(0);
  fixture.staleCount();
  await expect(page.locator('.header-chat-badge')).toHaveCount(0);
  await fixture.incoming('Tin đến khi đang xem cuộc trò chuyện');
  await expect(dialog.getByRole('log')).toContainText('Tin đến khi đang xem cuộc trò chuyện');
  await expect(popup).toHaveCount(0);
});

test('reduced motion shows and dismisses popups without animation or marking messages read', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const fixture = await inboxPage(page);
  await fixture.incoming('Tin nhắn khi đã bật giảm chuyển động');
  const popup = page.locator('.chat-alert');
  await expect(popup).toContainText('Tin nhắn khi đã bật giảm chuyển động');
  await expect(popup).toHaveCSS('animation-name', 'none');
  await popup.getByRole('button', { name: 'Ẩn thông báo từ Deno Shop' }).click();
  await expect(popup).toHaveCount(0);
  expect(fixture.receipts).toEqual([]);
});

test('messages uses a desktop conversation pane and a full-screen mobile dialog without overflowing', async ({ browser }, info) => {
  for (const width of [1440, 390, 360]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    try {
      const fixture = await inboxPage(page);
      await page.screenshot({ path: info.outputPath(`messages-list-${width}.png`) });
      await page.getByRole('button', { name: 'Mở chat với Deno Shop về Steam Global' }).click();
      const frame = width >= 1000 ? page.getByRole('region', { name: /Deno Shop/ }) : page.getByRole('dialog');
      await expect(frame.getByRole('log')).toContainText('Tin cũ chưa đọc');
      await expect(frame.getByRole('status')).toHaveText('Đã kết nối chat trực tiếp');
      await frame.getByRole('textbox', { name: 'Tin nhắn', exact: true }).fill('Bản nháp của mình');
      await expect.poll(() => fixture.receipts.length).toBeGreaterThan(0);
      if (width >= 1000) {
        await page.setViewportSize({ width: 390, height: 900 });
        await expect(page.getByRole('dialog').getByRole('textbox', { name: 'Tin nhắn', exact: true })).toHaveValue('Bản nháp của mình');
        await page.setViewportSize({ width, height: 900 });
        await expect(frame.getByRole('textbox', { name: 'Tin nhắn', exact: true })).toHaveValue('Bản nháp của mình');
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      const text = (await frame.getByRole('textbox', { name: 'Tin nhắn', exact: true }).boundingBox())!;
      const log = (await frame.getByRole('log').boundingBox())!;
      const pane = (await frame.boundingBox())!;
      expect(text.width).toBeGreaterThan(width >= 1000 ? pane.width * .55 : pane.width - 130);
      expect(text.y).toBeGreaterThan(log.y + log.height);
      if (width >= 1000) {
        expect(pane.height).toBeGreaterThan(900 * .85);
        expect(log.height).toBeGreaterThan(900 * .64);
        expect(text.y + text.height).toBeLessThan(900);
      }
      await page.screenshot({ path: info.outputPath(`messages-open-${width}.png`) });
    } finally { await page.close(); }
  }
});

test('a stalled reconnect times out, manual retry recovers immediately and neither clears nor resends the draft', async ({ page }) => {
  const fixture = await inboxPage(page);
  await page.getByRole('button', { name: 'Mở chat với Deno Shop về Steam Global' }).click();
  const frame = page.getByRole('region', { name: /Deno Shop/ });
  const draft = frame.getByRole('textbox', { name: 'Tin nhắn', exact: true });
  await draft.fill('Giữ nguyên bản nháp khi mất kết nối');
  let attempts = 0, release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/chat/live-ticket', async route => {
    if (route.request().postDataJSON().topic === 'inbox') return route.fallback();
    if (++attempts <= 2) { await gate; await route.abort().catch(() => {}); return; }
    return route.fallback();
  });
  fixture.sockets.get(`product:${fixture.chat}`)!.close({ code: 1012, reason: 'Server restart' });
  try {
    await expect(frame.getByRole('button', { name: 'Kết nối lại chat' })).toBeVisible();
    await expect.poll(() => attempts, { timeout: 16000 }).toBe(2);
    await expect(draft).toHaveValue('Giữ nguyên bản nháp khi mất kết nối');
    await frame.getByRole('button', { name: 'Kết nối lại chat' }).click();
    await expect(frame.getByRole('status')).toHaveText('Đã kết nối chat trực tiếp', { timeout: 4000 });
    await expect(draft).toHaveValue('Giữ nguyên bản nháp khi mất kết nối');
    await expect(frame.getByRole('log')).not.toContainText('Giữ nguyên bản nháp khi mất kết nối');
    expect(attempts).toBe(3);
  } finally { release(); }
});
