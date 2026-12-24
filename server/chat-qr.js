import { Worker } from 'node:worker_threads';
import { AppError } from './security.js';
import { createHash } from 'node:crypto';

let running = 0;
const checked = new Map();
export const isChatQrChecked = hash => (checked.get(hash) || 0) > Date.now();
export async function rejectChatQr(bytes) {
  const hash = createHash('sha256').update(bytes).digest('hex');
  if (isChatQrChecked(hash)) return;
  if (running >= 2) throw new AppError('Bộ kiểm tra ảnh đang bận. Vui lòng thử lại.', 503);
  running++;
  let worker;
  try {
    const result = await new Promise((resolve, reject) => {
      worker = new Worker(new URL('./chat-qr-worker.js', import.meta.url), { workerData: bytes,
        resourceLimits: { maxOldGenerationSizeMb: 192, maxYoungGenerationSizeMb: 32 } });
      const timer = setTimeout(() => reject(new Error('QR scan timeout')), 5000);
      const finish = work => { clearTimeout(timer); work(); };
      worker.once('message', result => finish(() => resolve(result)));
      worker.once('error', () => finish(() => reject(new Error('QR scan failed'))));
      worker.once('exit', code => { if (code) finish(() => reject(new Error('QR scanner exited'))); });
    });
    if (!result || result.failed || typeof result.found !== 'boolean') throw new Error('QR scan failed');
    if (result.found) {
      const error = new AppError('Ảnh đã bị thu hồi và không được gửi. Vui lòng chọn ảnh khác.', 422);
      error.code = 'CHAT_QR_BLOCKED'; throw error;
    }
    checked.delete(hash); checked.set(hash, Date.now() + 600000);
    while (checked.size > 1000) checked.delete(checked.keys().next().value);
  } catch (error) {
    if (error.code === 'CHAT_QR_BLOCKED') throw error;
    throw new AppError('Chưa kiểm tra được ảnh. Vui lòng thử lại.', 503);
  } finally { await worker?.terminate(); running--; }
}
