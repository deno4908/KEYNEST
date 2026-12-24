import type { Ticket } from './types';

export const sameSupportText = (left = '', right = '') =>
  left.normalize('NFC').trim().replace(/\s+/gu, ' ') === right.normalize('NFC').trim().replace(/\s+/gu, ' ');

export function supportMessages(ticket: Ticket) {
  const messages = ticket.messages?.length ? ticket.messages : ticket.reply
    ? [{ id: `legacy-${ticket.id}`, role: 'admin' as const, body: ticket.reply, created_at: null }] : [];
  return messages.filter(message => !(ticket.refund_item_id && !message.author_id && !message.created_at
    && sameSupportText(message.body, ticket.message)));
}

export function supportAuthor(message: NonNullable<Ticket['messages']>[number]) {
  return message.author || { name: message.author_id ? (message.role === 'seller' ? 'Người bán' : message.role === 'customer' ? 'Khách hàng' : 'Quản trị viên') : 'Kết quả xử lý',
    role: message.author_id ? message.role : 'system', avatar_url: null };
}

export const supportRoles: Record<string, string> = { customer: 'Người mua', seller: 'Người bán', admin: 'Quản trị viên', system: 'Hệ thống' };
