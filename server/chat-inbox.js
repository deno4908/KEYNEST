import { threadAlerts } from './chat-threads.js';

// Input is a viewer-scoped notification page, never arbitrary message IDs from
// a browser. Recheck membership before exposing even a short chat preview.
export async function chatInbox(store, operations, actor) {
  const inbox = await operations.notifications(actor, { page: 1, page_size: 20, unread: true, chat_counts: true });
  const unified = await threadAlerts(store, actor, inbox.items.map(notice => notice.id));
  if (unified !== null) return { ...inbox, chat_alerts: unified };
  const notices = inbox.items.filter(notice => /^(seller|product)-chat:[0-9a-f-]{36}$/i.test(notice.id));
  const alerts = [];
  for (const kind of ['order', 'product']) {
    const selected = notices.filter(notice => notice.id.startsWith(kind === 'order' ? 'seller-chat:' : 'product-chat:'));
    if (!selected.length) continue;
    const ids = selected.map(notice => notice.id.split(':')[1]);
    let messages, parents, profiles;
    if (store.db) {
      messages = (store.db[kind === 'order' ? 'seller_chat_messages' : 'product_chat_messages'] || []).filter(row => ids.includes(row.id));
      parents = kind === 'order' ? store.db.orders.flatMap(order => order.items.map(item => ({ id: item.id, buyer_id: order.user_id, seller_id: item.seller_id, name: item.name })))
        : (store.db.product_chats || []).map(chat => ({ ...chat, name: chat.product_name }));
      profiles = store.db.users;
    } else {
      messages = await store.query(store.client.from(kind === 'order' ? 'seller_chat_messages' : 'product_chat_messages')
        .select(`id,author_id,body,${kind === 'order' ? 'item_id' : 'chat_id'}`).in('id', ids));
      const parentIds = [...new Set(messages.map(message => message[kind === 'order' ? 'item_id' : 'chat_id']))];
      if (!parentIds.length) continue;
      parents = await store.query(store.client.from(kind === 'order' ? 'order_items' : 'product_chats')
        .select(kind === 'order' ? 'id,name,seller_id,order:orders!inner(user_id)' : 'id,buyer_id,seller_id,product_name').in('id', parentIds));
      parents = parents.map(row => ({ ...row, buyer_id: kind === 'order' ? row.order.user_id : row.buyer_id, name: row.name || row.product_name }));
      profiles = await store.query(store.client.from('profiles').select('id,name,seller_name,avatar_url').in('id', [...new Set(messages.map(message => message.author_id))]));
    }
    for (const notice of selected) {
      const message = messages.find(row => row.id === notice.id.split(':')[1]);
      const parent = parents.find(row => row.id === message?.[kind === 'order' ? 'item_id' : 'chat_id']);
      if (!message || !parent || ![parent.buyer_id, parent.seller_id].includes(actor) || message.author_id === actor
        || ![parent.buyer_id, parent.seller_id].includes(message.author_id)) continue;
      const sender = profiles.find(row => row.id === message.author_id);
      alerts.push({ id: notice.id, kind, conversation_id: parent.id, context: parent.name,
        sender_name: (message.author_id === parent.seller_id ? sender?.seller_name : '') || sender?.name || 'Người dùng',
        sender_avatar: sender?.avatar_url || null, preview: message.body?.slice(0, 160) || 'Đã gửi ảnh hoặc tệp đính kèm', created_at: notice.created_at });
    }
  }
  alerts.sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  return { ...inbox, chat_alerts: alerts };
}

// Used only after the command has passed conversation authorization.
export async function chatRecipients(store, topic) {
  if (topic.startsWith('thread:')) {
    const id = topic.slice(7);
    const t = store.db ? store.db.chat_threads?.find(row => row.id === id)
      : await store.query(store.client.from('chat_threads').select('buyer_id,seller_id').eq('id', id).maybeSingle());
    return t ? [t.buyer_id,t.seller_id] : [];
  }
  const kind = topic.startsWith('product:') ? 'product' : 'order', id = topic.slice(kind === 'product' ? 8 : 6);
  if (store.db) {
    if (kind === 'product') { const parent = store.db.product_chats?.find(row => row.id === id); return parent ? [parent.buyer_id, parent.seller_id] : []; }
    const order = store.db.orders.find(row => row.items.some(item => item.id === id));
    return order ? [order.user_id, order.items.find(item => item.id === id).seller_id] : [];
  }
  const row = await store.query(store.client.from(kind === 'product' ? 'product_chats' : 'order_items')
    .select(kind === 'product' ? 'buyer_id,seller_id' : 'seller_id,order:orders!inner(user_id)').eq('id', id).maybeSingle());
  return row ? [kind === 'product' ? row.buyer_id : row.order.user_id, row.seller_id] : [];
}

export async function threadTopicForSource(store, topic) {
  if(topic.startsWith('thread:'))return topic;
  const [buyer,seller]=await chatRecipients(store,topic);
  if(!buyer||!seller)return null;
  const t=store.db?store.db.chat_threads?.find(t=>t.buyer_id===buyer&&t.seller_id===seller)
    :await store.query(store.client.from('chat_threads').select('id').eq('buyer_id',buyer).eq('seller_id',seller).maybeSingle());
  return t?`thread:${t.id}`:null;
}
