import { parentPort, workerData } from 'node:worker_threads';
import sharp from 'sharp';
import jsQR from 'jsqr';

// Decode only bounded, normalized image pixels. QR text is never returned,
// logged, opened as a URL or sent to any external service.
try {
  const bytes = Buffer.from(workerData);
  let found = false;
  for (const size of [2400, 1000]) {
    const { data, info } = await sharp(bytes, { limitInputPixels: 5760000 }).flatten({ background: '#ffffff' })
      .resize({ width: size, height: size, fit: 'inside', withoutEnlargement: true }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    if (jsQR(new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength), info.width, info.height, { inversionAttempts: 'attemptBoth' })) { found = true; break; }
    if (info.width <= 1000 && info.height <= 1000) break;
  }
  parentPort.postMessage({ found });
} catch { parentPort.postMessage({ failed: true }); }
