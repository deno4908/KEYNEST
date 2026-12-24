// Call only after the ticket list has been scoped to the verified viewer.
// Project display names/photos, never a complete profile or authentication row.
export function decorateTicketAuthors(tickets, profiles, disputes) {
  const people = new Map(profiles.map(person => [person.id, person]));
  const origins = new Map(disputes.map(dispute => [dispute.ticket_id, dispute]));
  const person = (id, role) => {
    const profile = people.get(id);
    return profile ? { name: (role === 'seller' ? profile.seller_name : '') || profile.name || (role === 'seller' ? 'Người bán' : 'Người dùng'),
      avatar_url: profile.avatar_url || null, role } : null;
  };
  return tickets.map(ticket => {
    const origin = origins.get(ticket.id);
    const initial = ticket.refund_item_id
      ? origin && person(origin.requested_by, origin.requested_by === origin.seller_id ? 'seller' : 'customer')
      : person(ticket.user_id, 'customer');
    return { ...ticket, initial_author: initial || null,
      messages: (ticket.messages || []).map(message => ({ ...message, author: person(message.author_id, message.role) })) };
  });
}

export async function loadTicketAuthors(store, tickets) {
  if (!tickets.length) return tickets;
  if (store.db) return decorateTicketAuthors(tickets, store.db.users, store.db.seller_disputes || []);
  const read = async (table, fields, column, values) => {
    const result = [];
    for (let index = 0; index < values.length; index += 100)
      result.push(...await store.query(store.client.from(table).select(fields).in(column, values.slice(index, index + 100))));
    return result;
  };
  const ticketIds = tickets.map(ticket => ticket.id);
  // The seller RPC omits owner/author IDs. Resolve those only for the ticket IDs
  // that RPC has already authorized; do not accept IDs supplied by the browser.
  const needsHeaders = tickets.some(ticket => !ticket.user_id);
  const needsAuthors = tickets.some(ticket => ticket.messages?.some(message => !message.author_id && message.created_at));
  const [headers, authors, disputes] = await Promise.all([
    needsHeaders ? read('tickets', 'id,user_id,refund_item_id', 'id', ticketIds) : [],
    needsAuthors ? read('ticket_messages', 'id,author_id', 'ticket_id', ticketIds) : [],
    read('seller_disputes', 'ticket_id,requested_by,seller_id', 'ticket_id', tickets.filter(ticket => needsHeaders || ticket.refund_item_id).map(ticket => ticket.id)),
  ]);
  const headerMap = new Map(headers.map(row => [row.id, row])), authorMap = new Map(authors.map(row => [row.id, row.author_id]));
  const rows = tickets.map(ticket => ({ ...ticket, ...headerMap.get(ticket.id),
    messages: (ticket.messages || []).map(message => ({ ...message, author_id: message.author_id || authorMap.get(message.id) })) }));
  const ids = [...new Set([...rows.map(row => row.user_id), ...rows.flatMap(row => row.messages.map(message => message.author_id)),
    ...disputes.map(dispute => dispute.requested_by)].filter(Boolean))];
  const profiles = await read('profiles', 'id,name,seller_name,avatar_url', 'id', ids);
  return decorateTicketAuthors(rows, profiles, disputes);
}
