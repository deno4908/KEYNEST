export const CHAT_FILE_LIMIT = 8 * 1024 * 1024;
export const CHAT_FILE_COUNT = 4;
export const CHAT_FILE_ACCEPT = '.jpg,.jpeg,.png,.webp,.pdf,.txt,.csv,.zip,.docx,.xlsx';
export const CHAT_FILE_TYPES = Object.freeze(Object.assign(Object.create(null), {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
  pdf: 'application/pdf', txt: 'text/plain', csv: 'text/csv', zip: 'application/zip',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
}));
export function chatFileExtension(name) { return name.split('.').at(-1)?.toLowerCase() || ''; }
export function chatFileSize(bytes) { return bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.ceil(bytes / 1024))} KB`; }
