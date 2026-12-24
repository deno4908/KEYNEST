import test from 'node:test';
import assert from 'node:assert/strict';
import QRCode from 'qrcode';
import sharp from 'sharp';
import { prepareChatFile } from '../server/chat-attachments.js';

test('chat rejects QR images in normal, inverted, rotated and screenshot forms without opening QR contents', async () => {
  const normal = await QRCode.toBuffer('https://example.test/not-opened', { width: 260, margin: 4 });
  const inverted = await QRCode.toBuffer('ordinary text is blocked too', { width: 300, margin: 4, color: { dark: '#ffffff', light: '#000000' } });
  const rotated = await sharp(normal).rotate(27, { background: '#ffffff' }).png().toBuffer();
  const screenshot = await sharp({ create: { width: 1000, height: 1400, channels: 3, background: '#fafafa' } }).composite([{ input: normal, left: 380, top: 750 }]).png().toBuffer();
  for (const input of [normal, inverted, rotated, screenshot]) await assert.rejects(prepareChatFile(input, 'screen.png'), error => error.code === 'CHAT_QR_BLOCKED' && error.status === 422);
  const ordinary = await sharp({ create: { width: 800, height: 600, channels: 3, background: '#6e8b99' } }).jpeg().toBuffer();
  assert.equal((await prepareChatFile(ordinary, 'product.jpg')).metadata.mime, 'image/webp');
});
