import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import sharp from 'sharp';
import QRCode from 'qrcode';
import { createHash } from 'node:crypto';
import { prepareChatFile, readChatUpload } from '../server/chat-attachments.js';
import { SELLER_TERMS_VERSION } from '../shared/seller-terms.js';
import { threadConversation } from '../server/chat-threads.js';

test('chat file validation checks content, filename, type, size and image decoding', async () => {
  const png = await sharp({ create: { width: 18, height: 12, channels: 3, background: '#e9b18e' } }).png().toBuffer();
  const image = await prepareChatFile(png, encodeURIComponent('Ảnh sản phẩm.png'));
  assert.equal(image.metadata.name, 'Ảnh sản phẩm.webp');
  assert.equal(image.metadata.mime, 'image/webp');
  assert.equal(image.metadata.width, 18);
  assert.equal((await sharp(image.buffer).metadata()).format, 'webp');
  assert.equal((await prepareChatFile(Buffer.from('Nội dung UTF-8'), 'note.txt')).metadata.mime, 'text/plain');
  assert.equal((await prepareChatFile(Buffer.from('%PDF-1.7\nfixture'), 'manual.pdf')).metadata.mime, 'application/pdf');
  assert.equal((await prepareChatFile(Buffer.from('504b0506000000000000000000000000000000000000', 'hex'), 'archive.zip')).metadata.mime, 'application/zip');
  for (const name of ['../file.txt', 'bad\\name.txt', 'bad\r\n.txt', 'index.html', 'payload.svg', 'program.exe', 'file.js', 'bad\u202e.txt', 'file.constructor', 'file.__proto__', 'file.toString'])
    await assert.rejects(prepareChatFile(Buffer.from('data'), encodeURIComponent(name)));
  await assert.rejects(prepareChatFile(Buffer.from('not an image'), 'photo.png'));
  await assert.rejects(prepareChatFile(png, 'photo.jpg'));
  await assert.rejects(prepareChatFile(Buffer.from('<html>'), 'manual.pdf'));
  await assert.rejects(prepareChatFile(Buffer.from([0xff, 0x00]), 'note.txt'));
  await assert.rejects(prepareChatFile(Buffer.from('not a zip'), 'document.docx'));
  await assert.rejects(prepareChatFile(Buffer.alloc(0), 'empty.txt'));
  await assert.rejects(prepareChatFile(Buffer.alloc(8388609), 'large.txt'));
  assert.equal((await prepareChatFile(Buffer.alloc(8388608, 'a'), 'maximum.txt')).metadata.bytes, 8388608);
});

test('multipart uploads accept one UTF-8 named file and reject extra fields, malformed envelopes and oversized content', async () => {
  const parse = async form => {
    const envelope = new Response(form);
    return readChatUpload(Buffer.from(await envelope.arrayBuffer()), envelope.headers.get('content-type'));
  };
  const single = (bytes, name = 'Ảnh sản phẩm.txt') => {
    const form = new FormData(); form.append('file', new Blob([bytes]), name); return form;
  };
  const file = await parse(single('Nội dung UTF-8'));
  assert.equal(decodeURIComponent(file.name), 'Ảnh sản phẩm.txt');
  assert.equal(file.buffer.toString(), 'Nội dung UTF-8');
  const maximum = await parse(single(Buffer.alloc(8388608, 'a')));
  assert.equal(maximum.buffer.length, 8388608);
  await assert.rejects(parse(single(Buffer.alloc(8388609, 'a'))), error => error.status === 413);
  for (const field of ['file', 'extra']) {
    const form = single('first'); form.append(field, new Blob(['second']), 'second.txt');
    await assert.rejects(parse(form));
  }
  const extra = single('first'); extra.append('description', 'not accepted'); await assert.rejects(parse(extra));
  const wrong = new FormData(); wrong.append('upload', new Blob(['wrong']), 'wrong.txt'); await assert.rejects(parse(wrong));
  await assert.rejects(parse(new FormData()));
  await assert.rejects(readChatUpload(Buffer.from('broken'), 'multipart/form-data'));
  await assert.rejects(readChatUpload(Buffer.from('--boundary\r\ninvalid'), 'multipart/form-data; boundary=boundary'));
  await assert.rejects(prepareChatFile((await parse(single('content', '../hidden.txt'))).buffer, encodeURIComponent('../hidden.txt')));
  assert.throws(() => readChatUpload(Buffer.from('x'), 'image/png'), error => error.status === 415);
});

test('private order attachments enforce participants, immutable uploads, linking, retries, downloads and integrity', async t => {
  Object.assign(process.env, { NODE_ENV: 'test', APP_MODE: 'demo', APP_ORIGIN: 'http://127.0.0.1:5173',
    DOTENV_CONFIG_PATH: 'not-configured-chat-files.env', REDIS_ENABLED: 'false', KAFKA_ENABLED: 'false',
    ORDER_RECEIPTS_ENABLED: 'false', SUPPORT_EMAILS_ENABLED: 'false', SECURITY_EMAILS_ENABLED: 'false', RECAPTCHA_ENABLED: 'false' });
  const directory = mkdtempSync(join(tmpdir(), 'keynest-chat-files-'));
  process.env.DEMO_DATA_PATH = join(directory, 'store.json');
  const { createServer, store, chatLive } = await import('../server/index.js');
  const server = createServer().listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api`, origin = process.env.APP_ORIGIN;
  t.after(async () => {
    chatLive.close(); await new Promise(resolve => server.close(resolve));
    assert.ok(directory.startsWith(join(tmpdir(), 'keynest-chat-files-')));
    rmSync(directory, { recursive: true, force: true });
  });
  const request = (path, { method = 'GET', cookie = '', body, headers = {} } = {}) => fetch(base + path, {
    method, headers: { Origin: origin, 'X-App-Request': 'keynest', Cookie: cookie,
      ...(body && !Buffer.isBuffer(body) ? { 'Content-Type': 'application/json' } : {}), ...headers },
    ...(body ? { body: Buffer.isBuffer(body) ? body : JSON.stringify(body) } : {}),
  });
  const login = async (email, password) => {
    const response = await request('/auth/login', { method: 'POST', body: { email, password } });
    assert.equal(response.status, 200); return response.headers.getSetCookie().map(value => value.split(';')[0]).join('; ');
  };
  const buyer = store.db.users.find(user => user.email === 'student@keynest.local');
  const seller = store.register('files-seller@example.test', 'Seller123!', 'Files Seller');
  store.updateProfile(seller.id, { role: 'seller', seller_terms_version: SELLER_TERMS_VERSION });
  const outsider = store.register('files-outsider@example.test', 'Seller123!', 'Other customer');
  const buyerCookie = await login(buyer.email, 'Student123!'), sellerCookie = await login(seller.email, 'Seller123!');
  const outsiderCookie = await login(outsider.email, 'Seller123!'), adminCookie = await login('admin@keynest.local', 'Admin123!');
  const item = randomUUID(), sibling = randomUUID();
  const order = { id: randomUUID(), number: 'FILE-ORDER', user_id: buyer.id, status: 'processing', paid_at: new Date().toISOString(),
    total: 100000, subtotal: 100000, items: [{ id: item, seller_id: seller.id, seller_name: seller.name, name: 'File product', variant_name: 'Standard', price: 100000, quantity: 1 }] };
  store.db.orders.push(order, { ...order, id: randomUUID(), items: [{ ...order.items[0], id: sibling }] }); store.save();
  const id = randomUUID(), path = `/order-chat/${item}/attachments/${id}`, text = Buffer.from('Nội dung chứng minh đơn hàng.');
  const upload = (target, cookie, content = text, name = 'ghi chú.txt', extra = {}) => request(target, { method: 'POST', cookie, body: content,
    headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(name), ...extra } });
  assert.equal((await upload(path, '')).status, 401);
  assert.equal((await upload(path, outsiderCookie)).status, 403);
  assert.equal((await upload(path, adminCookie)).status, 403);
  assert.equal((await upload(path, buyerCookie, text, 'note.txt', { Origin: 'https://evil.test' })).status, 403);
  const multipartUpload = (target, cookie, content, name) => {
    const form = new FormData(); form.append('file', new Blob([content]), name);
    return fetch(base + target, { method: 'POST', headers: { Origin: origin, 'X-App-Request': 'keynest', Cookie: cookie }, body: form });
  };
  const uploaded = await multipartUpload(path, buyerCookie, text, 'ghi chú.txt');
  assert.equal(uploaded.status, 201);
  const file = await uploaded.json();
  assert.equal(file.name, 'ghi chú.txt'); assert.equal(file.id, id);
  assert.equal(file.sha256, undefined); assert.equal(file.author_id, undefined);
  assert.equal((await request(path, { cookie: sellerCookie })).status, 404, 'unlinked files are private to the uploader');
  assert.equal((await upload(path, buyerCookie)).status, 201, 'same upload ID retries without duplicate objects');
  assert.equal(store.db.order_chat_attachments.length, 1);
  assert.equal((await upload(path, buyerCookie, Buffer.from('Changed content'))).status, 409);
  const requestId = randomUUID(), message = { action: 'message', body: '', request_id: requestId, attachment_ids: [id] };
  const sent = await request(`/order-chat/${item}`, { method: 'POST', cookie: buyerCookie, body: message });
  assert.equal(sent.status, 200);
  assert.deepEqual((await sent.json()).messages.at(-1).attachments[0], file);
  assert.equal((await request(`/order-chat/${item}`, { method: 'POST', cookie: buyerCookie, body: message })).status, 200);
  assert.equal(store.db.seller_chat_messages.length, 1);
  assert.equal((await request(`/order-chat/${item}`, { method: 'POST', cookie: buyerCookie, body: { ...message, attachment_ids: [] } })).status, 400);
  assert.equal((await request(`/order-chat/${item}`, { method: 'POST', cookie: buyerCookie, body: { ...message, request_id: randomUUID() } })).status, 409);
  assert.equal((await request(`/order-chat/${sibling}`, { method: 'POST', cookie: buyerCookie, body: { ...message, request_id: randomUUID() } })).status, 409);
  assert.equal((await request(`/order-chat/${item}`, { method: 'POST', cookie: sellerCookie, body: { ...message, request_id: randomUUID() } })).status, 409);
  assert.equal((await request(path)).status, 401);
  assert.equal((await request(path, { cookie: outsiderCookie })).status, 403);
  assert.equal((await request(`/order-chat/${sibling}/attachments/${id}`, { cookie: buyerCookie })).status, 404);
  for (const cookie of [buyerCookie, sellerCookie, adminCookie]) {
    const response = await request(path, { cookie });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(response.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.match(response.headers.get('content-disposition'), /^attachment;/);
    assert.match(response.headers.get('content-security-policy'), /sandbox/);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), text);
  }
  const photoId = randomUUID(), photoPath = `/order-chat/${item}/attachments/${photoId}`;
  const png = await sharp({ create: { width: 900, height: 500, channels: 3, background: '#bed7e5' } }).png().toBuffer();
  assert.equal((await multipartUpload(photoPath, sellerCookie, png, 'Ảnh.png')).status, 201);
  const photo = await request(photoPath + '?thumbnail=1', { cookie: sellerCookie });
  assert.equal(photo.status, 200);
  assert.equal(photo.headers.get('content-type'), 'image/webp');
  assert.equal((await sharp(Buffer.from(await photo.arrayBuffer())).metadata()).width, 640);
  const qr = await QRCode.toBuffer('https://example.test/blocked-qr', { width: 280, margin: 4 });
  const beforeQr = store.db.order_chat_attachments.length;
  const blocked = await multipartUpload(`/order-chat/${item}/attachments/${randomUUID()}`, buyerCookie, qr, 'qr.png');
  assert.equal(blocked.status, 422); assert.equal((await blocked.json()).code, 'CHAT_QR_BLOCKED');
  assert.equal(store.db.order_chat_attachments.length, beforeQr, 'QR uploads never reserve quota or reach storage');
  const legacyId = randomUUID(), legacyBytes = await sharp(qr).webp().toBuffer();
  const legacy = { id: legacyId, item_id: item, author_id: buyer.id, message_id: store.db.seller_chat_messages[0].id,
    name: 'old-qr.webp', mime: 'image/webp', bytes: legacyBytes.length, sha256: createHash('sha256').update(legacyBytes).digest('hex'), ready: true, created_at: new Date().toISOString() };
  store.db.order_chat_attachments.push(legacy); writeFileSync(join(directory, 'order-chat-attachments', item, legacyId), legacyBytes);
  const recalled = await request(`/order-chat/${item}/attachments/${legacyId}?thumbnail=1`, { cookie: sellerCookie });
  assert.equal(recalled.status, 422); assert.equal(legacy.ready, false, 'a legacy QR is revoked before any image bytes are served');
  assert.equal(store.db.seller_chat_messages.length, 1, 'recalling one image preserves the message and other files');
  assert.equal((await upload(`/order-chat/${item}/attachments/${randomUUID()}`, buyerCookie, Buffer.alloc(8388609), 'large.txt')).status, 413);
  assert.equal((await multipartUpload(`/order-chat/${item}/attachments/${randomUUID()}`, buyerCookie, Buffer.alloc(8388608, 'a'), 'maximum.txt')).status, 201);
  writeFileSync(join(directory, 'order-chat-attachments', item, id), 'tampered');
  assert.equal((await request(path, { cookie: buyerCookie })).status, 503);
  const old = store.db.order_chat_attachments.find(row => row.id === photoId);
  old.created_at = new Date(Date.now() - 86400001).toISOString();
  assert.equal((await request(photoPath, { cookie: sellerCookie })).status, 404);
  await upload(`/order-chat/${item}/attachments/${randomUUID()}`, buyerCookie, text, 'cleanup.txt');
  assert.equal(store.db.order_chat_attachments.some(row => row.id === photoId), false, 'expired unlinked uploads are pruned');
  const opened=await request('/thread-chat',{method:'POST',cookie:buyerCookie,body:{item_id:item}}),thread=(await opened.json()).id;
  assert.equal((await request(`/thread-chat/${thread}/attachments/${id}`,{cookie:outsiderCookie})).status,403);
  // Historical files resolve through the pair without changing their object path.
  const historical=await request(`/thread-chat/${thread}/attachments/${id}`,{cookie:sellerCookie});
  assert.equal(historical.status,503,'integrity validation also applies to the historical tampered file');
  const linked=randomUUID(),threadPath=`/thread-chat/${thread}/attachments/${linked}`;
  assert.equal((await upload(threadPath,buyerCookie,text,'thread.txt')).status,201);
  assert.equal((await request(threadPath,{cookie:sellerCookie})).status,404);
  await threadConversation(store,buyer.id,thread,{action:'message',body:'',request_id:randomUUID(),attachment_ids:[linked]});
  store.db.order_chat_attachments.find(file=>file.id===linked).created_at=new Date(Date.now()-86400001).toISOString();
  assert.equal((await upload(`/thread-chat/${thread}/attachments/${randomUUID()}`,buyerCookie,text,'prune-thread.txt')).status,201);
  const kept=await request(threadPath,{cookie:sellerCookie});assert.equal(kept.status,200);assert.deepEqual(Buffer.from(await kept.arrayBuffer()),text);
  const deniedQr=await multipartUpload(`/thread-chat/${thread}/attachments/${randomUUID()}`,buyerCookie,qr,'thread-qr.png');
  assert.equal(deniedQr.status,422);assert.equal((await deniedQr.json()).code,'CHAT_QR_BLOCKED');
});
