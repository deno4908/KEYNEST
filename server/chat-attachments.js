import express from 'express';
import sharp from 'sharp';
import busboy from 'busboy';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { AppError } from './security.js';
import { sellerConversation } from './seller-conversations.js';
import { productConversation } from './product-chat.js';
import { threadConversation, threadAttachment, threadSchemaReady } from './chat-threads.js';
import { rejectChatQr, isChatQrChecked } from './chat-qr.js';
import { CHAT_FILE_LIMIT, CHAT_FILE_TYPES, chatFileExtension } from '../shared/chat-attachments.js';

const bucket = 'order-chat-attachments';
const publicFile = ({ id, name, mime, bytes, width, height }) => ({ id, name, mime, bytes, width, height });
const objectPath = file => `${file.item_id || file.product_chat_id || file.thread_id}/${file.id}`;
const conversationFor = (kind, store, actor, id) => kind === 'thread' ? threadConversation(store, actor, id) : kind === 'product' ? productConversation(store, actor, id) : sellerConversation(store, actor, id);
const unavailable = () => new AppError('Tệp đính kèm chưa sẵn sàng trên máy chủ. Vui lòng liên hệ hỗ trợ.', 503);

async function chatFileBytes(store, file) {
  let bytes;
  if (store.db) {
    try { bytes = await readFile(join(dirname(store.path), bucket, objectPath(file))); }
    catch { throw new AppError('Không tìm thấy tệp đính kèm.', 404); }
  } else {
    const { data, error } = await store.client.storage.from(bucket).download(objectPath(file));
    if (error || !data || data.size > CHAT_FILE_LIMIT) throw unavailable();
    bytes = Buffer.from(await data.arrayBuffer());
  }
  if (bytes.length !== file.bytes || createHash('sha256').update(bytes).digest('hex') !== file.sha256) throw unavailable();
  return bytes;
}
async function checkStoredImage(store, file, bytes) {
  if (file.mime !== 'image/webp' || isChatQrChecked(file.sha256)) return;
  try { await rejectChatQr(bytes || await chatFileBytes(store, file)); }
  catch (error) {
    if (error.code === 'CHAT_QR_BLOCKED') {
      // Revoke legacy uploads too, retaining private evidence rather than
      // deleting a message or any other attachments in that message.
      if (store.db) { file.ready = false; store.save(); }
      else await store.query(store.client.from('order_chat_attachments').update({ ready: false }).eq('id', file.id).eq('sha256', file.sha256));
    }
    throw error;
  }
}
export async function checkChatAttachments(store, actor, parentId, ids, kind = 'order') {
  if (!ids.length) return;
  await conversationFor(kind, store, actor, parentId);
  const parent = kind === 'thread' ? 'thread_id' : kind === 'product' ? 'product_chat_id' : 'item_id';
  const files = store.db ? (store.db.order_chat_attachments || []).filter(file => ids.includes(file.id) && file[parent] === parentId && file.author_id === actor && file.ready)
    : await store.query(store.client.from('order_chat_attachments').select('*').in('id', ids).eq(parent, parentId).eq('author_id', actor).eq('ready', true));
  if (files.length !== ids.length) throw new AppError('Tệp chưa sẵn sàng, đã dùng hoặc không thuộc cuộc trò chuyện.', 409);
  for (const file of files) await checkStoredImage(store, file);
}

// Bound the entire envelope as well as its single file. Authorization runs
// before buffering, and malformed/extra parts never reach storage or quota RPCs.
export function readChatUpload(body, contentType, legacyName) {
  if (/^application\/octet-stream(?:;|$)/i.test(contentType || '')) return Promise.resolve({ buffer: body, name: legacyName });
  if (!/^multipart\/form-data(?:;|$)/i.test(contentType || '')) throw new AppError('Định dạng gửi tệp không được hỗ trợ.', 415);
  return new Promise((resolve, reject) => {
    let parser;
    try {
      parser = busboy({ headers: { 'content-type': contentType }, defParamCharset: 'utf8', preservePath: true,
        limits: { files: 1, fields: 0, parts: 2, fileSize: CHAT_FILE_LIMIT + 1, fieldNameSize: 32 } });
    } catch { reject(new AppError('Dữ liệu gửi tệp không hợp lệ.')); return; }
    let file, failure;
    const invalid = () => { failure ||= new AppError('Chỉ gửi một tệp đính kèm trong mỗi lần tải.'); };
    parser.on('file', (field, stream, info) => {
      if (field !== 'file' || file || !info.filename) invalid();
      const chunks = [];
      let length = 0;
      stream.on('data', chunk => {
        length += chunk.length;
        if (length > CHAT_FILE_LIMIT) failure = new AppError('Mỗi tệp không được vượt quá 8 MB.', 413);
        if (!failure) chunks.push(chunk);
      });
      stream.on('limit', () => { failure = new AppError('Mỗi tệp không được vượt quá 8 MB.', 413); });
      stream.on('error', () => { failure ||= new AppError('Dữ liệu gửi tệp không hợp lệ.'); });
      stream.on('end', () => { file = { buffer: Buffer.concat(chunks), name: encodeURIComponent(info.filename) }; });
    });
    for (const event of ['field', 'filesLimit', 'fieldsLimit', 'partsLimit']) parser.on(event, invalid);
    parser.on('error', () => { failure ||= new AppError('Dữ liệu gửi tệp không hợp lệ.'); });
    parser.on('close', () => failure || !file ? reject(failure || new AppError('Chọn một tệp để gửi.')) : resolve(file));
    parser.end(Buffer.isBuffer(body) ? body : Buffer.alloc(0));
  });
}

export async function prepareChatFile(input, encodedName) {
  let name;
  try { name = decodeURIComponent(encodedName || '').normalize('NFC').trim(); } catch { throw new AppError('Tên tệp không hợp lệ.'); }
  if (!name || name.length > 180 || /[/\\\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(name)) throw new AppError('Tên tệp không hợp lệ.');
  const extension = chatFileExtension(name), mime = CHAT_FILE_TYPES[extension];
  if (!mime) throw new AppError('Chọn ảnh JPG, PNG, WebP hoặc tệp PDF, TXT, CSV, ZIP, DOCX, XLSX.');
  if (!Buffer.isBuffer(input) || !input.length || input.length > CHAT_FILE_LIMIT) throw new AppError('Mỗi tệp phải có nội dung và không vượt quá 8 MB.', 413);
  let bytes = input, width = null, height = null, contentType = mime;
  if (mime.startsWith('image/')) {
    try {
      const decoder = sharp(input, { limitInputPixels: 24000000, failOn: 'warning' });
      const metadata = await decoder.metadata();
      if (!['jpeg', 'png', 'webp'].includes(metadata.format) || (metadata.pages || 1) > 1 || mime !== `image/${metadata.format}`) throw new Error('format');
      const result = await decoder.rotate().resize({ width: 2400, height: 2400, fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 86 }).toBuffer({ resolveWithObject: true });
      bytes = result.data; width = result.info.width; height = result.info.height;
      name = name.replace(/\.[^.]+$/, '.webp'); contentType = 'image/webp';
    } catch { throw new AppError('Ảnh bị lỗi, là ảnh động hoặc vượt quá 24 megapixel. Hãy chọn ảnh tĩnh JPG, PNG hoặc WebP khác.'); }
    await rejectChatQr(bytes);
  } else if (mime === 'application/pdf') {
    if (input.subarray(0, 5).toString('ascii') !== '%PDF-') throw new AppError('Nội dung tệp PDF không hợp lệ.');
  } else if (['txt', 'csv'].includes(extension)) {
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(input);
      if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text)) throw new Error('binary');
    } catch { throw new AppError('Tệp TXT/CSV cần dùng văn bản UTF-8 hợp lệ.'); }
  } else if (!['504b0304', '504b0506'].includes(input.subarray(0, 4).toString('hex'))) throw new AppError('Nội dung tệp nén hoặc tài liệu không hợp lệ.');
  if (bytes.length > CHAT_FILE_LIMIT) throw new AppError('Ảnh sau xử lý vượt quá 8 MB. Hãy chọn ảnh nhỏ hơn.', 413);
  return { buffer: bytes, metadata: { name, mime: contentType, bytes: bytes.length, width, height,
    sha256: createHash('sha256').update(bytes).digest('hex') } };
}

export function chatAttachmentsRouter({ store, mode, auth, limiter, kind = 'order' }) {
  const router = express.Router();
  const parent = kind === 'thread' ? 'thread_id' : kind === 'product' ? 'product_chat_id' : 'item_id';
  const linked = kind === 'thread' ? 'thread_message_id' : kind === 'product' ? 'product_message_id' : 'message_id';
  const directory = mode === 'demo' ? join(dirname(store.path), bucket) : null;
  const query = async work => {
    const result = await work;
    if (result.error && ['42P01', 'PGRST202', 'PGRST204', 'PGRST205'].includes(result.error.code)) throw unavailable();
    return store.query(Promise.resolve(result));
  };
  const authorize = async (actor, item, write = false) => {
    const conversation = await conversationFor(kind, store, actor, item);
    if (write && !conversation.can_message) throw new AppError('Không có quyền gửi tệp trong cuộc trò chuyện.', 403);
  };
  const reserve = async (actor, item, id, metadata) => {
    if (!store.db) return query(store.client.rpc(kind === 'thread' ? 'reserve_thread_attachment' : kind === 'product' ? 'reserve_product_chat_attachment' : 'reserve_order_chat_attachment', { p_actor: actor, p_item: item, p_id: id, p_meta: metadata }));
    const files = store.db.order_chat_attachments ||= [];
    const old = files.find(file => file.id === id);
    if (old) {
      if (old.author_id !== actor || old[parent] !== item || ['sha256', 'name', 'mime', 'bytes'].some(key => old[key] !== metadata[key]) || (!old[linked] && Date.parse(old.created_at) <= Date.now() - 86400000))
        throw new AppError('Mã gửi tệp đã được sử dụng.', 409);
      return old;
    }
    const recent = files.filter(file => file.author_id === actor && Date.parse(file.created_at) > Date.now() - 86400000);
    if (recent.length >= 40 || recent.reduce((sum, file) => sum + file.bytes, 0) + metadata.bytes > 104857600)
      throw new AppError('Đã đạt giới hạn gửi tệp trong 24 giờ. Vui lòng thử lại sau.', 429);
    const file = { ...metadata, id, author_id: actor, [parent]: item, message_id: null, product_message_id: null, ready: false, created_at: new Date().toISOString() };
    files.push(file); store.save(); return file;
  };
  const removeBytes = async file => {
    if (directory) { try { await unlink(join(directory, objectPath(file))); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
    else { const { error } = await store.client.storage.from(bucket).remove([objectPath(file)]); if (error) throw unavailable(); }
  };
  const removeRow = async file => {
    if (store.db) { store.db.order_chat_attachments = store.db.order_chat_attachments.filter(row => row.id !== file.id || row.message_id || row.product_message_id || row.thread_message_id); store.save(); }
    else await query(store.client.from('order_chat_attachments').delete().eq('id', file.id).is('message_id', null).is('product_message_id', null).is('thread_message_id', null));
  };
  const prune = async () => {
    if (!await threadSchemaReady(store)) return;
    const before = new Date(Date.now() - 86400000).toISOString();
    const files = store.db ? (store.db.order_chat_attachments || []).filter(file => !file.message_id && !file.product_message_id && !file.thread_message_id && file.created_at < before).slice(0, 20)
      : await query(store.client.from('order_chat_attachments').select('*').is('message_id', null).is('product_message_id', null).is('thread_message_id', null).lt('created_at', before).limit(20));
    for (const file of files) {
      // Claim before deleting bytes: a message may have linked this file after
      // the initial scan. The UPDATE waits for that transaction and rechecks
      // message_id so cleanup cannot remove a newly attached file.
      const claimed = store.db ? store.db.order_chat_attachments.find(row => row.id === file.id && !row.message_id && !row.product_message_id && !row.thread_message_id && row.created_at < before)
        : await query(store.client.from('order_chat_attachments').update({ ready: false }).eq('id', file.id).is('message_id', null).is('product_message_id', null).is('thread_message_id', null).lt('created_at', before).select('*').maybeSingle());
      if (!claimed) continue;
      if (store.db) { claimed.ready = false; store.save(); }
      await removeBytes(claimed); await removeRow(claimed);
    }
  };
  const find = async (actor, item, id) => {
    await authorize(actor, item);
    if (kind === 'thread') return threadAttachment(store, actor, item, id);
    const file = store.db ? store.db.order_chat_attachments?.find(row => row.id === id && row[parent] === item)
      : await query(store.client.from('order_chat_attachments').select('*').eq('id', id).eq(parent, item).maybeSingle());
    if (!file || (!file[linked] && (file.author_id !== actor || Date.parse(file.created_at) <= Date.now() - 86400000))) throw new AppError('Không tìm thấy tệp đính kèm.', 404);
    return file;
  };
  const ids = (req, res, next) => { req.chatItem = z.uuid().parse(req.params.item); req.chatFile = z.uuid().parse(req.params.file); next(); };
  const path = `/${kind}-chat/:item/attachments/:file`;
  router.post(path, auth, ids, limiter(12, 60000, 'chat-file-upload'),
    async (req, res, next) => { await authorize(req.user.id, req.chatItem, true); next(); },
    express.raw({ type: ['application/octet-stream', 'multipart/form-data'], limit: CHAT_FILE_LIMIT + 16384, inflate: false }), async (req, res) => {
      const upload = await readChatUpload(req.body, req.get('content-type'), req.get('x-file-name'));
      const { buffer, metadata } = await prepareChatFile(upload.buffer, upload.name);
      await prune();
      const file = await reserve(req.user.id, req.chatItem, req.chatFile, metadata);
      if (!file.ready) {
        if (directory) {
          await mkdir(join(directory, req.chatItem), { recursive: true });
          await writeFile(join(directory, objectPath(file)), buffer, { mode: 0o600 });
        } else {
          const { error } = await store.client.storage.from(bucket).upload(objectPath(file), buffer, {
            contentType: metadata.mime === 'image/webp' ? 'image/webp' : 'application/octet-stream', cacheControl: '0', upsert: true,
          });
          if (error) throw unavailable();
        }
        await authorize(req.user.id, req.chatItem, true);
        if (store.db) { file.ready = true; store.save(); }
        else await query(store.client.from('order_chat_attachments').update({ ready: true }).eq('id', file.id).eq('author_id', req.user.id));
      }
      res.status(201).json(publicFile(file));
    });
  router.get(path, auth, ids, limiter(90, 60000, 'chat-file-read'), async (req, res) => {
    const file = await find(req.user.id, req.chatItem, req.chatFile);
    if (!file.ready) throw new AppError('Tệp chưa tải lên xong.', 409);
    let bytes = await chatFileBytes(store, file);
    await checkStoredImage(store, file, bytes);
    const image = file.mime === 'image/webp';
    if (image && req.query.thumbnail === '1') bytes = await sharp(bytes).resize({ width: 640, height: 480, fit: 'inside', withoutEnlargement: true }).webp({ quality: 80 }).toBuffer();
    res.set({ 'Content-Type': image ? 'image/webp' : 'application/octet-stream',
      'Content-Disposition': `${image && req.query.thumbnail === '1' ? 'inline' : 'attachment'}; filename="attachment${image ? '.webp' : ''}"; filename*=UTF-8''${encodeURIComponent(file.name).replace(/['()*]/g, char => `%${char.charCodeAt(0).toString(16)}`)}`,
      'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin', 'Content-Security-Policy': "sandbox; default-src 'none'; frame-ancestors 'none'" }).send(bytes);
  });
  // Ready files remain immutable until attached or expiry. Expired unlinked
  // objects are removed in bounded batches on the next upload.
  return router;
}
