import { test, expect } from '@playwright/test';
import type { Page, WebSocketRoute } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { SELLER_TERMS_VERSION } from '../../shared/seller-terms.js';
import sharp from 'sharp';
import type { ChatAttachment } from '../../shared/chat-attachments.js';

type Message = { id: string; body: string; role: string; created_at: string; attachments?: ChatAttachment[] };
type Dispute = { status: string; amount: number; reason: string; resolution?: string };
const now = new Date().toISOString();
const history: Message[] = [
  { id: 'one', body: 'Chào shop, mình cần hướng dẫn kích hoạt sản phẩm.', role: 'customer', created_at: '2026-12-20T04:20:00.000Z' },
  { id: 'two', body: 'Chào bạn! Mình sẽ hướng dẫn bạn kích hoạt trên Steam nhé.', role: 'seller', created_at: now },
  { id: 'three', body: 'Bạn mở ứng dụng Steam và chọn thêm trò chơi ở góc trái nhé.', role: 'seller', created_at: now },
];

async function openChat(page: Page, options: { messages?: Message[]; readOnly?: boolean; seller?: boolean; accessToken?: string; dispute?: Dispute; variant?: string } = {}) {
  const health = await page.request.get('/api/health');
  expect((await health.json()).mode).toBe('demo');
  await page.addInitScript(() => localStorage.setItem('kn-academic-notice-dismissed-v1', '1'));
  // This suite renders the real chat component with controlled transport data.
  // Keep unrelated storefront requests out of the shared demo API budget.
  await page.route('**/api/products*', route => route.fulfill({ json: [] }));
  await page.route('**/api/categories', route => route.fulfill({ json: [{ id: 'game', name: 'Game key' }] }));
  await page.route('**/api/config', route => route.fulfill({ json: { mode: 'demo' } }));
  const itemId = crypto.randomUUID();
  // Keep the historical single-item view covered during rolling upgrades.
  await page.route('**/api/thread-chat', route => route.fulfill({json:{id:itemId,kind:'order'}}));
  const profile = { id: crypto.randomUUID(), name: 'Demo seller', seller_name: 'Deno12345', role: 'seller', balance: 0,
    seller_terms_version: SELLER_TERMS_VERSION, seller_terms_accepted_at: now };
  let conversation = {
    name: 'Random Steam Game Code', seller_name: 'Deno12345', order_number: 'KN-C64F81608703', order_status: 'completed',
    order_total: 149000, refund_amount: 99000, quantity: 1, variant_name: options.variant ?? 'Steam · Global', can_request: !options.readOnly,
    can_message: !options.readOnly, viewer_role: options.readOnly ? 'admin' : options.seller ? 'seller' : 'customer',
    can_seller_refund: Boolean(options.seller && !options.readOnly),
    participants: { customer: { name: 'Minh Anh', avatar_url: '/api/media/chat-buyer.webp' }, seller: { name: 'Deno12345', avatar_url: '/api/media/chat-seller.webp' } },
    dispute: options.dispute || null as Dispute | null, messages: options.messages ?? history,
  };
  await page.route('**/api/me', route => route.fulfill({ json: profile }));
  await page.route('**/api/auth/refresh', route => route.fulfill({ headers: options.accessToken ? { 'X-Access-Token': options.accessToken } : {}, json: { ok: true } }));
  await page.route('**/api/seller/overview', route => route.fulfill({ json: {
    profile, products: [], withdrawals: [], ledger: [], held: 0, fee_bps: 700,
    sales: [{ id: itemId, name: conversation.name, variant_name: conversation.variant_name, price: 99000, quantity: 1, delivery: 'manual',
      order: { number: conversation.order_number, status: 'processing', created_at: now, customer_note: '' } }],
  } }));
  await page.route('**/api/chat/live-ticket', route => route.request().postDataJSON().topic === 'inbox'
    ? route.fulfill({ status: 403, json: { error: 'Inbox excluded from the controlled conversation fixture' } })
    : route.fulfill({ json: { ticket: 'layout-preview', initial: conversation } }));
  const avatar = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#c98760' } }).webp().toBuffer();
  await page.route('**/api/media/chat-*.webp', route => route.fulfill({ contentType: 'image/webp', body: avatar }));
  const financialCommands: unknown[] = [];
  await page.route(`**/api/order-chat/${itemId}`, async route => {
    const input = route.request().postDataJSON(); financialCommands.push(input);
    conversation = { ...conversation, can_seller_refund: false, dispute: { status: 'refunded', amount: conversation.refund_amount, reason: input.body } };
    await route.fulfill({ json: conversation });
  });
  let socket: WebSocketRoute | undefined;
  const commands: { action: string; body: string; request_id?: string }[] = [];
  await page.routeWebSocket('**/api/chat/live', ws => {
    socket = ws;
    ws.send(JSON.stringify({ type: 'snapshot', data: conversation }));
    ws.onMessage(raw => {
      const message = JSON.parse(String(raw));
      if (message.type === 'presence') return;
      commands.push(message.input);
      if (message.input.action === 'message') conversation = { ...conversation, messages: [...conversation.messages,
        { id: crypto.randomUUID(), body: message.input.body, role: conversation.viewer_role, created_at: new Date().toISOString() }] };
      if (message.input.action === 'request') conversation = { ...conversation, can_request: false,
        dispute: { status: 'open', amount: conversation.refund_amount, reason: message.input.body } };
      ws.send(JSON.stringify({ type: 'snapshot', data: conversation }));
      ws.send(JSON.stringify({ type: 'result', id: message.id }));
    });
  });
  await page.goto('/seller?tab=sales');
  await page.getByRole('button', { name: 'Chat', exact: true }).first().click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('status')).toHaveText('Đã kết nối chat trực tiếp');
  return { dialog, commands, financialCommands, presence() {
    socket!.send(JSON.stringify({ type: 'presence', topic: `order:${itemId}`, data: { observed_at: new Date().toISOString(),
      customer: { online: true, last_seen_at: null }, seller: { online: false, last_seen_at: null } } }));
  }, receive(message: Message) {
    conversation = { ...conversation, messages: [...conversation.messages, message] };
    socket!.send(JSON.stringify({ type: 'snapshot', data: conversation }));
  } };
}

test('seller sees the buyer activity rather than their own status', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const fixture = await openChat(page, { seller: true });
  fixture.presence();
  await expect(fixture.dialog.getByRole('status')).toHaveText('Đang hoạt động');
  await expect(fixture.dialog.locator('.order-chat-heading-copy > span')).toHaveText('Minh Anh');
  await expect(fixture.dialog.locator('.order-chat-peer-online')).toBeVisible();
  await page.screenshot({ path: info.outputPath('buyer-online-seller-chat.png') });
});

test('order chat shows order context, searches history and sends a composed draft with suggestions and emoji', async ({ page, context }, info) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const { dialog, commands } = await openChat(page);
  await expect(dialog.getByRole('complementary')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Thông tin đơn hàng', exact: true }).click();
  const details = dialog.getByRole('complementary', { name: 'Chi tiết đơn hàng' });
  await expect(details).toContainText('KN-C64F81608703');
  await expect(details).toContainText('Steam · Global');
  await dialog.getByRole('button', { name: 'Sao chép mã đơn hàng', exact: true }).click();
  await expect(dialog.getByRole('button', { name: 'Đã sao chép mã đơn hàng' })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('KN-C64F81608703');
  await expect(dialog.locator('.order-chat-day')).toHaveCount(2);
  await expect(dialog.locator('.chat-message-grouped')).toHaveCount(1);
  await dialog.getByRole('button', { name: 'Tìm tin nhắn', exact: true }).click();
  const search = dialog.getByRole('textbox', { name: 'Tìm trong cuộc trò chuyện' });
  await search.fill('ứng dụng Steam');
  await expect(dialog.locator('.chat-message')).toHaveCount(1);
  await expect(dialog.locator('.order-chat-search')).toContainText('1 kết quả');
  await search.fill('not-a-message');
  await expect(dialog.getByText('Không tìm thấy tin nhắn', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Xóa tìm kiếm', exact: true }).click();
  await expect(dialog.locator('.chat-message')).toHaveCount(3);
  await dialog.getByRole('button', { name: 'Đóng tìm kiếm', exact: true }).click();
  await dialog.getByRole('button', { name: 'Tìm tin nhắn', exact: true }).click();
  await search.press('Escape');
  await expect(search).toHaveCount(0);
  await expect(dialog).toBeVisible();
  const draft = dialog.getByRole('textbox', { name: 'Tin nhắn', exact: true });
  await draft.fill('Mình đã nhận được sản phẩm.');
  await dialog.getByRole('button', { name: 'Gợi ý tin nhắn', exact: true }).click();
  await dialog.getByRole('button', { name: 'Hướng dẫn sử dụng', exact: true }).click();
  await expect(draft).toHaveValue('Mình đã nhận được sản phẩm.\nShop hướng dẫn mình cách sử dụng sản phẩm này nhé.');
  await dialog.getByRole('button', { name: 'Chọn biểu cảm', exact: true }).click();
  expect(await dialog.getByRole('group', { name: 'Biểu cảm', exact: true }).evaluate(picker => {
    const box = picker.getBoundingClientRect(), parent = picker.closest('.order-chat-main')!.getBoundingClientRect();
    return box.left >= parent.left && box.right <= parent.right && [...picker.querySelectorAll('button')].every(button => {
      const rect = button.getBoundingClientRect(), hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return hit !== null && button.contains(hit);
    });
  })).toBe(true);
  await dialog.getByRole('button', { name: 'Chèn 👍', exact: true }).click();
  await expect(draft).toHaveValue(/nhé\.👍$/);
  await dialog.getByRole('button', { name: 'Chọn biểu cảm', exact: true }).click();
  await dialog.getByRole('button', { name: 'Chèn 👍', exact: true }).focus();
  await page.keyboard.press('Escape');
  await expect(dialog.getByRole('group', { name: 'Biểu cảm', exact: true })).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await draft.press('Shift+Enter');
  await expect(draft).toHaveValue(/👍\n$/);
  expect(commands).toHaveLength(0);
  await draft.press('Enter');
  await expect(draft).toHaveValue('');
  expect(commands).toHaveLength(1);
  expect(commands[0].request_id).toBeTruthy();
  await expect(dialog.getByRole('log')).toContainText('Mình đã nhận được sản phẩm.');
  await expect(dialog.getByRole('log')).toContainText('Đã gửi');
  await page.screenshot({ path: info.outputPath('order-chat-desktop.png') });
});

test('chat uses the participant photos and names for the peer heading and both sides of messages', async ({ page }) => {
  for (const seller of [false, true]) {
    const { dialog } = await openChat(page, { seller });
    await expect(dialog.locator('.order-chat-heading-copy > span')).toHaveText(seller ? 'Minh Anh' : 'Deno12345');
    await expect(dialog.locator('.order-chat-heading-avatar img')).toHaveAttribute('src', seller ? '/api/media/chat-buyer.webp' : '/api/media/chat-seller.webp');
    const buyer = dialog.locator('.chat-message').filter({ hasText: history[0].body });
    const shop = dialog.locator('.chat-message').filter({ hasText: history[1].body });
    await expect(buyer.locator('.chat-message-content > strong')).toContainText('Minh Anh');
    await expect(shop.locator('.chat-message-content > strong')).toContainText('Deno12345');
    await expect(buyer.locator('.chat-message-avatar img')).toHaveAttribute('src', '/api/media/chat-buyer.webp');
    await expect(shop.locator('.chat-message-avatar img')).toHaveAttribute('src', '/api/media/chat-seller.webp');
    await dialog.getByRole('button', { name: 'Đóng', exact: true }).click();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('payment reminder stays in the header, opens without shrinking the thread and closes without closing chat', async ({ browser }, info) => {
  for (const width of [1440, 390, 360]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    try {
      const { dialog } = await openChat(page);
      const reminder = dialog.getByRole('note');
      const trigger = reminder.locator('summary');
      const explanation = reminder.locator('.chat-trade-popover');
      const height = await dialog.getByRole('log').evaluate(el => el.clientHeight);
      await expect(explanation).not.toBeVisible();
      await trigger.click();
      await expect(explanation).toContainText('Giao dịch riêng không được ghi nhận');
      expect(await dialog.getByRole('log').evaluate(el => el.clientHeight)).toBe(height);
      const frame = (await dialog.boundingBox())!, popup = (await explanation.boundingBox())!;
      expect(popup.x).toBeGreaterThanOrEqual(frame.x);
      expect(popup.x + popup.width).toBeLessThanOrEqual(frame.x + frame.width);
      if (width < 600) {
        expect((await trigger.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        expect((await trigger.boundingBox())!.width).toBeGreaterThanOrEqual(44);
      }
      await page.screenshot({ path: info.outputPath(`payment-note-${width}.png`) });
      await trigger.press('Escape');
      await expect(explanation).not.toBeVisible();
      await expect(dialog).toBeVisible();
      await trigger.click();
      await explanation.getByRole('button', { name: 'Đóng lưu ý thanh toán' }).click();
      await expect(explanation).not.toBeVisible();
      await trigger.click();
      await dialog.getByRole('textbox', { name: 'Tin nhắn', exact: true }).click();
      await expect(explanation).not.toBeVisible();
    } finally { await page.close(); }
  }
});

test('seller confirms a direct refund through HTTP while the buyer keeps the request flow', async ({ browser }, info) => {
  for (const width of [390, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    try {
      const { dialog, commands, financialCommands } = await openChat(page, { seller: true });
      await expect(dialog.getByRole('button', { name: 'Yêu cầu hoàn tiền', exact: true })).toHaveCount(0);
      await dialog.getByRole('button', { name: 'Hoàn tiền cho người mua', exact: true }).click();
      await expect(dialog.getByRole('heading', { name: /^Hoàn tiền cho người mua/ })).toBeVisible();
      await expect(dialog.getByText('Số tiền hoàn cho người mua', { exact: true })).toBeVisible();
      await expect(dialog.getByRole('button', { name: 'Gửi yêu cầu', exact: true })).toHaveCount(0);
      const confirm = dialog.getByRole('button', { name: 'Xác nhận hoàn tiền', exact: true });
      await expect(confirm).toBeDisabled();
      await dialog.getByRole('textbox', { name: 'Lý do hoàn tiền', exact: false }).fill('Shop xác nhận sản phẩm bị lỗi và hoàn lại tiền cho bạn.');
      await expect(confirm).toBeEnabled();
      await page.screenshot({ path: info.outputPath(`seller-direct-refund-${width}.png`) });
      await confirm.click();
      await expect(dialog.locator('.order-dispute-card')).toContainText('Đã hoàn tiền');
      expect(financialCommands).toEqual([{ action: 'seller_refund', body: 'Shop xác nhận sản phẩm bị lỗi và hoàn lại tiền cho bạn.' }]);
      expect(commands).toHaveLength(0);
    } finally { await page.close(); }
  }
});

test('order chat remains usable on mobile, short screens and tablets with long content and expanded order details', async ({ browser }, info) => {
  for (const [width, height] of [[360, 740], [390, 420], [768, 1024], [1440, 900]]) {
    const page = await browser.newPage({ viewport: { width, height } });
    try {
      const messages = Array.from({ length: 24 }, (_, index) => ({ id: String(index), role: index % 2 ? 'customer' : 'seller',
        body: index === 0 ? '<img src=x onerror="alert(1)">' : `Tin nhắn ${index}: ${'Nội dung trao đổi về sản phẩm và đơn hàng. '.repeat(3)}${'x'.repeat(90)}`,
        created_at: now }));
      const { dialog } = await openChat(page, { messages });
      const draft = dialog.getByRole('textbox', { name: 'Tin nhắn', exact: true });
      await draft.fill('Một dòng tin nhắn\n'.repeat(5));
      await expect(draft).toHaveCSS('resize', 'none');
      const checkBounds = async () => {
        const modal = (await dialog.boundingBox())!, input = (await draft.boundingBox())!;
        const send = (await dialog.getByRole('button', { name: 'Gửi tin nhắn', exact: true }).boundingBox())!;
        expect(input.width).toBeGreaterThan(180);
        expect(send.x).toBeGreaterThanOrEqual(input.x + input.width);
        expect(send.y + send.height).toBeLessThanOrEqual(modal.y + modal.height);
        await dialog.getByRole('button', { name: 'Gửi tin nhắn', exact: true }).click({ trial: true });
        expect(await dialog.evaluate(el => el.scrollHeight <= el.clientHeight + 1 && el.scrollWidth <= el.clientWidth + 1)).toBe(true);
        const reading = await dialog.getByRole('log').evaluate(el => ({ content: el.scrollHeight, height: el.clientHeight }));
        expect(reading.content).toBeGreaterThan(reading.height);
        expect(reading.height, `${width}×${height}: message area with order details`).toBeGreaterThan(30);
      };
      await checkBounds();
      if (width < 900) {
        await expect(dialog.getByRole('complementary')).toHaveCount(0);
        await dialog.getByRole('button', { name: 'Thông tin đơn hàng', exact: true }).click();
        await expect(dialog.getByRole('complementary')).toBeVisible();
        await checkBounds();
        await dialog.getByRole('button', { name: 'Ẩn thông tin đơn hàng', exact: true }).click();
      }
      await draft.fill('Tin nhắn trên điện thoại');
      await dialog.getByRole('log').evaluate(el => { el.scrollTop = 0; });
      await expect(dialog.getByRole('log')).toContainText('<img src=x onerror="alert(1)">');
      await expect(dialog.getByRole('log').locator('script,img[src="x"],[onerror]')).toHaveCount(0);
      await page.screenshot({ path: info.outputPath(`order-chat-${width}x${height}.png`) });
    } finally { await page.close(); }
  }
});

test('new messages do not pull readers away from history and the latest-message button catches up', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 850 });
  const { dialog, receive } = await openChat(page, { messages: Array.from({ length: 30 }, (_, index) => ({
    id: String(index), role: index % 2 ? 'seller' : 'customer', body: `Nội dung lịch sử ${index}`, created_at: now,
  })) });
  const log = dialog.getByRole('log');
  await expect.poll(() => log.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(10);
  await log.evaluate(el => { el.scrollTop = 0; });
  await expect(dialog.getByRole('button', { name: 'Tin nhắn mới nhất', exact: true })).toBeVisible();
  receive({ id: 'new', role: 'seller', body: 'Tin nhắn mới trong lúc đang đọc lịch sử', created_at: now });
  await expect(dialog.getByRole('button', { name: '1 tin nhắn mới', exact: true })).toBeVisible();
  expect(await log.evaluate(el => el.scrollTop)).toBeLessThan(20);
  await dialog.getByRole('button', { name: '1 tin nhắn mới', exact: true }).click();
  await expect.poll(() => log.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(10);
  await expect(dialog.locator('.order-chat-jump')).toHaveCount(0);
});

test('chat gives the reading area most of the dialog before opening optional controls', async ({ browser }) => {
  for (const [width, height, minimum] of [[1440, 900, .65], [1280, 720, .60], [390, 844, .50], [360, 740, .45]]) {
    const page = await browser.newPage({ viewport: { width, height } });
    try {
      const { dialog } = await openChat(page);
      await expect(dialog.getByRole('complementary')).toHaveCount(0);
      await expect(dialog.locator('.order-chat-suggestions')).toHaveCount(0);
      const modal = (await dialog.boundingBox())!, log = (await dialog.getByRole('log').boundingBox())!;
      expect(log.height / modal.height).toBeGreaterThanOrEqual(minimum);
      expect(log.width / modal.width).toBeGreaterThan(.95);
    } finally { await page.close(); }
  }
});

test('completed refunds use a compact disclosure and show duplicate reasons once for both participants', async ({ browser }, info) => {
  test.setTimeout(90000);
  for (const seller of [false, true]) for (const width of [390, 1440]) {
    const page = await browser.newPage({ viewport: { width, height: 844 } });
    try {
      const { dialog } = await openChat(page, { seller, variant: 'Random Steam Game Code', dispute: {
        status: 'refunded', amount: 50000, reason: 'Shop xác nhận hoàn tiền.', resolution: '  Shop xác nhận hoàn tiền.\n',
      } });
      const card = dialog.getByRole('region', { name: 'Trạng thái hoàn tiền' });
      await expect(card.locator('details')).not.toHaveAttribute('open', '');
      await expect(card.locator('summary')).toContainText('Đã hoàn tiền');
      await expect(card.locator('summary')).toContainText('50.000');
      await expect(card.locator('summary')).not.toContainText('Random Steam Game Code · Random Steam Game Code');
      expect((await card.boundingBox())!.height).toBeLessThan(90);
      await page.screenshot({ path: info.outputPath(`refund-compact-${seller ? 'seller' : 'buyer'}-${width}.png`) });
      await card.locator('summary').click();
      await expect(card.locator('p').filter({ hasText: 'Shop xác nhận hoàn tiền.' })).toHaveCount(1);
      await expect(card.locator('.order-dispute-content')).toBeVisible();
      await card.locator('summary').click();
      await expect(card.locator('.order-dispute-content')).not.toBeVisible();
    } finally { await page.close(); }
  }
});

test('refund form separates product and reason, keeps actions reachable and preserves both drafts', async ({ browser }, info) => {
  for (const [width, height] of [[1366, 768], [390, 844], [360, 640], [844, 390], [768, 1024]]) {
    const page = await browser.newPage({ viewport: { width, height } });
    try {
      const { dialog, commands } = await openChat(page);
      const draft = dialog.getByRole('textbox', { name: 'Tin nhắn', exact: true });
      await draft.fill('Bản nháp chat của tôi');
      await dialog.getByLabel('Chọn tệp đính kèm', { exact: true }).setInputFiles({ name: 'minh-chung.txt', mimeType: 'text/plain', buffer: Buffer.from('draft evidence') });
      await dialog.getByRole('button', { name: 'Yêu cầu hoàn tiền', exact: true }).click();
      const summary = dialog.getByRole('region', { name: 'Sản phẩm yêu cầu hoàn tiền' });
      await expect(summary).toContainText('KN-C64F81608703');
      await expect(summary).toContainText('99.000');
      await expect(summary).not.toContainText('149.000');
      await expect(summary).toContainText('ví KEYNEST');
      const reason = dialog.getByRole('textbox', { name: /Lý do yêu cầu/ });
      const submit = dialog.getByRole('button', { name: 'Gửi yêu cầu', exact: true });
      const back = dialog.getByRole('button', { name: 'Quay lại chat', exact: true });
      await expect(submit).toBeDisabled();
      const modal = (await dialog.boundingBox())!;
      for (const button of [submit, back]) {
        const bounds = (await button.boundingBox())!;
        expect(bounds.height).toBeGreaterThanOrEqual(44);
        expect(bounds.y + bounds.height).toBeLessThanOrEqual(modal.y + modal.height);
        expect(bounds.x).toBeGreaterThanOrEqual(modal.x);
        expect(bounds.x + bounds.width).toBeLessThanOrEqual(modal.x + modal.width);
      }
      expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1)).toBe(true);
      await page.screenshot({ path: info.outputPath(`refund-${width}x${height}.png`) });
      await reason.fill('Quá ngắn');
      await expect(submit).toBeDisabled();
      await reason.fill('Mã kích hoạt không sử dụng được, mình đã thử lại theo hướng dẫn.');
      await expect(submit).toBeEnabled();
      if (width <= 600) await expect(reason).toHaveCSS('font-size', '16px');
      await page.screenshot({ path: info.outputPath(`refund-reason-${width}x${height}.png`) });
      await back.click();
      await expect(draft).toHaveValue('Bản nháp chat của tôi');
      await expect(dialog.getByLabel('Tệp chờ gửi', { exact: true })).toContainText('minh-chung.txt');
      await dialog.getByRole('button', { name: 'Yêu cầu hoàn tiền', exact: true }).click();
      await expect(reason).toHaveValue('Mã kích hoạt không sử dụng được, mình đã thử lại theo hướng dẫn.');
      await submit.click();
      await expect(draft).toHaveValue('Bản nháp chat của tôi');
      expect(commands).toHaveLength(1);
      expect(commands[0]).toMatchObject({ action: 'request', body: 'Mã kích hoạt không sử dụng được, mình đã thử lại theo hướng dẫn.' });
    } finally { await page.close(); }
  }
});

test('empty chat offers a draft and refund flow preserves it until the user sends', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const { dialog, commands } = await openChat(page, { messages: [] });
  await expect(dialog.getByText('Bắt đầu cuộc trò chuyện', { exact: true })).toBeVisible();
  await page.screenshot({ path: info.outputPath('order-chat-empty-mobile.png') });
  const draft = dialog.getByRole('textbox', { name: 'Tin nhắn', exact: true });
  await draft.fill('Giữ bản nháp của mình');
  await dialog.getByRole('button', { name: 'Yêu cầu hoàn tiền', exact: true }).click();
  await expect(dialog.getByRole('heading', { name: /Yêu cầu hoàn tiền/ })).toBeVisible();
  await expect(dialog.getByText('Số tiền đề nghị hoàn', { exact: true })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Gửi yêu cầu', exact: true })).toBeDisabled();
  await dialog.getByRole('button', { name: 'Quay lại chat', exact: true }).last().click();
  await expect(draft).toHaveValue('Giữ bản nháp của mình');
  await dialog.getByRole('button', { name: 'Yêu cầu hoàn tiền', exact: true }).click();
  await dialog.getByRole('textbox', { name: 'Lý do yêu cầu', exact: false }).fill('Sản phẩm không thể kích hoạt, nhờ shop kiểm tra.');
  await dialog.getByRole('button', { name: 'Gửi yêu cầu', exact: true }).click();
  await expect(dialog.getByRole('textbox', { name: 'Tin nhắn', exact: true })).toHaveValue('Giữ bản nháp của mình');
  await expect(dialog.locator('.order-dispute-card')).toContainText('Đang chờ phản hồi');
  expect(commands).toHaveLength(1);
  expect(commands[0].action).toBe('request');
});

test('admin preview stays read only and seller suggestions match the seller role', async ({ page }) => {
  const { dialog } = await openChat(page, { readOnly: true });
  await expect(dialog.getByText('Chế độ xem dành cho quản trị viên.', { exact: false })).toBeVisible();
  await expect(dialog.getByRole('textbox', { name: 'Tin nhắn', exact: true })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'Yêu cầu hoàn tiền', exact: true })).toHaveCount(0);
  await expect(dialog.locator('.chat-message-own')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Đóng', exact: true }).click();
  await page.unrouteAll({ behavior: 'wait' });
  const seller = await openChat(page, { seller: true });
  await seller.dialog.getByRole('button', { name: 'Gợi ý tin nhắn', exact: true }).click();
  await seller.dialog.getByRole('button', { name: 'Xác nhận đơn', exact: true }).click();
  await expect(seller.dialog.getByRole('textbox', { name: 'Tin nhắn', exact: true })).toHaveValue(/Mình đã nhận được đơn hàng/);
});

test('order chat action and product heading leave space before delivered codes', async ({ page }) => {
  const css = ['styles', 'dark', 'orders', 'order-chat'].map(name => readFileSync(`src/${name}.css`, 'utf8')).join('\n');
  await page.setContent(`<style>${css}</style><div class="order-detail-page"><div class="order-delivery-item"><div class="order-delivery-heading"><div class="order-delivery-label">Product details</div><button class="button order-chat-trigger">Chat</button></div><div class="delivered-key">Delivery code</div></div></div>`);
  const heading = (await page.locator('.order-delivery-heading').boundingBox())!, code = (await page.locator('.delivered-key').boundingBox())!;
  expect(code.y - heading.y - heading.height).toBeGreaterThanOrEqual(16);
});

test('chat composer separates controls and keeps image/file drafts usable on mobile and short screens', async ({ browser }, info) => {
  const png = await sharp({ create: { width: 40, height: 30, channels: 3, background: '#baad9e' } }).png().toBuffer();
  for (const [width, height] of [[360, 740], [390, 420], [1440, 1000]]) {
    const page = await browser.newPage({ viewport: { width, height } });
    try {
      const { dialog } = await openChat(page, { messages: [] });
      const draft = dialog.getByRole('textbox', { name: 'Tin nhắn', exact: true });
      await dialog.getByLabel('Chọn ảnh đính kèm', { exact: true }).setInputFiles({ name: 'anh.png', mimeType: 'image/png', buffer: png });
      await dialog.getByLabel('Chọn tệp đính kèm', { exact: true }).setInputFiles({ name: 'tai-lieu.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.7\nexample') });
      await expect(dialog.getByLabel('Tệp chờ gửi', { exact: true }).getByRole('img', { name: 'Xem trước anh.png', exact: true })).toBeVisible();
      await draft.fill('Mô tả kèm ảnh và tài liệu.\n'.repeat(5));
      if (height >= 560) await dialog.getByRole('button', { name: 'Gợi ý tin nhắn', exact: true }).click();
      const composer = (await dialog.locator('.order-chat-composer').boundingBox())!;
      const footer = (await dialog.locator('.order-chat-composer-footer').boundingBox())!;
      if (width >= 900) expect(footer.x - composer.x - composer.width).toBeGreaterThanOrEqual(12);
      else expect(footer.y - composer.y - composer.height).toBeGreaterThanOrEqual(height < 560 ? 8 : 12);
      if (height >= 560) {
        const chips = (await dialog.locator('.order-chat-suggestions').boundingBox())!;
        const files = (await dialog.locator('.order-chat-draft-files').boundingBox())!;
        expect(files.y - chips.y - chips.height).toBeGreaterThanOrEqual(12);
      }
      await dialog.getByRole('button', { name: 'Gửi tin nhắn', exact: true }).click({ trial: true });
      if (width < 900) {
        await dialog.getByRole('button', { name: 'Thông tin đơn hàng', exact: true }).click();
        await dialog.getByRole('button', { name: 'Gửi tin nhắn', exact: true }).click({ trial: true });
        await dialog.getByRole('button', { name: 'Ẩn thông tin đơn hàng', exact: true }).click();
      }
      expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1)).toBe(true);
      await dialog.getByRole('button', { name: 'Bỏ anh.png', exact: true }).click();
      await expect(dialog.getByLabel('Tệp chờ gửi', { exact: true })).not.toContainText('anh.png');
      await draft.evaluate((element, content) => {
        const transfer = new DataTransfer();
        transfer.items.add(new File([new Uint8Array(content)], 'dan-tu-clipboard.png', { type: 'image/png' }));
        element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer }));
      }, [...png]);
      await expect(dialog.getByLabel('Tệp chờ gửi', { exact: true })).toContainText('dan-tu-clipboard.png');
      const transfer = await page.evaluateHandle(() => {
        const files = new DataTransfer(); files.items.add(new File(['nội dung'], 'keo-tha.txt', { type: 'text/plain' })); return files;
      });
      await dialog.locator('.order-chat-compose-area').dispatchEvent('drop', { dataTransfer: transfer });
      await transfer.dispose();
      await expect(dialog.getByLabel('Tệp chờ gửi', { exact: true })).toContainText('keo-tha.txt');
      await dialog.getByLabel('Chọn tệp đính kèm', { exact: true }).setInputFiles({ name: 'payload.exe', mimeType: 'application/octet-stream', buffer: Buffer.from('MZ') });
      await expect(dialog.getByRole('alert')).toContainText('Chọn ảnh JPG');
      await dialog.getByLabel('Chọn tệp đính kèm', { exact: true }).setInputFiles([
        { name: 'four.txt', mimeType: 'text/plain', buffer: Buffer.from('4') },
        { name: 'five.txt', mimeType: 'text/plain', buffer: Buffer.from('5') },
      ]);
      await expect(dialog.getByRole('alert')).toContainText('tối đa 4 tệp');
      await expect(dialog.locator('.order-chat-draft-file')).toHaveCount(3);
      await expect(draft).toHaveValue('Mô tả kèm ảnh và tài liệu.\n'.repeat(5));
      await page.screenshot({ path: info.outputPath(`chat-file-draft-${width}x${height}.png`) });
    } finally { await page.close(); }
  }
});

test('canceling an upload preserves the text and selected files for retry', async ({ page }) => {
  const { dialog, commands } = await openChat(page, { messages: [] });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/api/order-chat/*/attachments/*', async route => {
    await gate;
    await route.fulfill({ status: 201, json: { id: route.request().url().split('/').at(-1), name: 'note.txt', mime: 'text/plain', bytes: 5 } }).catch(() => {});
  });
  try {
    await dialog.getByRole('textbox', { name: 'Tin nhắn', exact: true }).fill('Giữ nội dung bản nháp');
    await dialog.getByLabel('Chọn tệp đính kèm', { exact: true }).setInputFiles({ name: 'note.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') });
    await dialog.getByRole('button', { name: 'Gửi tin nhắn', exact: true }).click();
    await expect(dialog.getByText('Đang tải tệp 1/1…', { exact: false })).toBeVisible();
    await dialog.getByRole('button', { name: 'Hủy tải', exact: true }).click();
    await expect(dialog.getByRole('alert')).toContainText('Đã hủy tải tệp');
    await expect(dialog.getByRole('textbox', { name: 'Tin nhắn', exact: true })).toHaveValue('Giữ nội dung bản nháp');
    await expect(dialog.getByLabel('Tệp chờ gửi', { exact: true })).toContainText('note.txt');
    expect(commands).toHaveLength(0);
  } finally { release(); }
});

test('private file downloads send bearer authentication and retry after refreshing an expired token', async ({ page }) => {
  const fileId = crypto.randomUUID();
  const { dialog } = await openChat(page, { accessToken: 'initial-file-token', messages: [
    { id: 'file-message', body: '', role: 'seller', created_at: now, attachments: [
      { id: fileId, name: 'hướng dẫn.txt', mime: 'text/plain', bytes: 6 },
    ] },
  ] });
  await page.route('**/api/auth/refresh', route => route.fulfill({ headers: { 'X-Access-Token': 'refreshed-file-token' }, json: { ok: true } }));
  const tokens: string[] = [];
  await page.route(`**/api/order-chat/*/attachments/${fileId}`, route => {
    tokens.push(route.request().headers().authorization);
    return tokens.length === 1 ? route.fulfill({ status: 401, json: { code: 'AUTH_REQUIRED', error: 'Session expired' } }) :
      route.fulfill({ contentType: 'application/octet-stream', body: Buffer.from('hello!') });
  });
  const received = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Tải hướng dẫn.txt', exact: true }).click();
  expect((await received).suggestedFilename()).toBe('hướng dẫn.txt');
  expect(tokens).toEqual(['Bearer initial-file-token', 'Bearer refreshed-file-token']);
});

test('phone keyboard and rotation keep the composer visible, preserve drafts and leave touch controls usable', async ({ browser }, info) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  await page.addInitScript(() => {
    // Desktop automation has no OS keyboard. Emit its real browser API events
    // without changing the layout viewport, as on iOS and modern Android.
    const visual = Object.assign(new EventTarget(), { height: window.innerHeight, offsetTop: 0 });
    Object.defineProperty(window, 'visualViewport', { configurable: true, get: () => visual });
    window.addEventListener('chat-test-viewport', event => {
      const next = (event as CustomEvent<{ height: number; top: number }>).detail;
      visual.height = next.height; visual.offsetTop = next.top;
      visual.dispatchEvent(new Event('resize')); visual.dispatchEvent(new Event('scroll'));
    });
  });
  try {
    const { dialog, commands } = await openChat(page, { messages: Array.from({ length: 35 }, (_, index) => ({
      id: String(index), body: `Lịch sử trao đổi trên điện thoại ${index}`, role: index % 2 ? 'seller' : 'customer', created_at: now,
    })) });
    const draft = dialog.getByRole('textbox', { name: 'Tin nhắn', exact: true });
    const send = dialog.getByRole('button', { name: 'Gửi tin nhắn', exact: true });
    const log = dialog.getByRole('log');
    await draft.fill('Nội dung đang soạn\nDòng thứ hai');
    await dialog.getByLabel('Chọn tệp đính kèm', { exact: true }).setInputFiles({ name: 'dien-thoai.txt', mimeType: 'text/plain', buffer: Buffer.from('draft') });
    await dialog.getByRole('button', { name: 'Thông tin đơn hàng', exact: true }).click();
    await expect(dialog.getByRole('complementary')).toBeVisible();
    await draft.focus();
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('chat-test-viewport', { detail: { height: 380, top: 24 } })));
    await expect(dialog).toHaveClass(/order-chat-keyboard-open/);
    await expect(dialog.getByRole('complementary')).toHaveCount(0);
    await expect(draft).toHaveAttribute('enterkeyhint', 'enter');
    await draft.press('End');
    await draft.press('Enter');
    await expect(draft).toHaveValue('Nội dung đang soạn\nDòng thứ hai\n');
    expect(commands).toHaveLength(0);
    const bounds = (await dialog.boundingBox())!;
    expect(bounds.y).toBe(24); expect(bounds.height).toBe(380);
    const checkControls = async () => {
      for (const name of ['Gửi ảnh', 'Đính kèm tệp', 'Chọn biểu cảm', 'Gửi tin nhắn', 'Đóng']) {
        const button = dialog.getByRole('button', { name, exact: true });
        const box = (await button.boundingBox())!;
        expect(box.width).toBeGreaterThanOrEqual(44); expect(box.height).toBeGreaterThanOrEqual(44);
        await button.click({ trial: true });
      }
      const modal = (await dialog.boundingBox())!, sender = (await send.boundingBox())!;
      expect(sender.y + sender.height).toBeLessThanOrEqual(modal.y + modal.height);
      expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1)).toBe(true);
      expect(await log.evaluate(el => el.clientHeight)).toBeGreaterThan(40);
    };
    await checkControls();
    await expect.poll(() => log.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(10);
    await page.screenshot({ path: info.outputPath('phone-chat-keyboard.png') });
    await log.evaluate(el => { el.scrollTop = 0; });
    await expect(dialog.getByRole('button', { name: 'Tin nhắn mới nhất', exact: true })).toBeVisible();
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('chat-test-viewport', { detail: { height: 420, top: 0 } })));
    await expect(dialog).toHaveCSS('height', '420px');
    expect(await log.evaluate(el => el.scrollTop)).toBeLessThan(20);
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('chat-test-viewport', { detail: { height: 844, top: 0 } })));
    await expect(dialog).not.toHaveClass(/order-chat-keyboard-open/);
    await expect(dialog.getByRole('button', { name: 'Yêu cầu hoàn tiền', exact: true })).toBeVisible();
    await expect(draft).toHaveValue('Nội dung đang soạn\nDòng thứ hai\n');
    await expect(dialog.getByLabel('Tệp chờ gửi', { exact: true })).toContainText('dien-thoai.txt');
    await page.setViewportSize({ width: 844, height: 390 });
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('chat-test-viewport', { detail: { height: 390, top: 0 } })));
    await expect(dialog).toHaveCSS('width', '844px');
    await expect(dialog).toHaveCSS('height', '390px');
    await checkControls();
    await page.screenshot({ path: info.outputPath('phone-chat-landscape.png') });
  } finally { await context.close(); }
});
