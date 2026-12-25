import { randomUUID } from "node:crypto";
import { AppError } from "./security.js";
import { z } from 'zod';

export const conversationInput = z.object({
  action: z.enum(['message', 'request', 'agree', 'reject', 'refund', 'seller_refund']),
  body: z.string().trim().max(3000).default(''),
  request_id: z.uuid().optional(),
  attachment_ids: z.array(z.uuid()).max(4).refine(ids => new Set(ids).size === ids.length).default([]),
}).strict().refine(input => input.action === 'message' || input.attachment_ids.length === 0, { message: 'Chỉ đính kèm tệp vào tin nhắn.' });

// Only decorate a snapshot after the conversation RPC has checked access.
// Never return the private profile objects or look up participants from input.
export async function orderChatConversation(store, actor, itemId, ...command) {
  const conversation = await sellerConversation(store, actor, itemId, ...command);
  let buyer, seller;
  try {
    if (store.db) {
      const order = store.db.orders.find(row => row.items.some(item => item.id === itemId));
      buyer = store.db.users.find(row => row.id === order?.user_id);
      seller = store.db.users.find(row => row.id === order?.items.find(item => item.id === itemId)?.seller_id);
    } else {
      const item = await store.query(store.client.from('order_items').select('seller_id,order:orders!inner(user_id)').eq('id', itemId).single());
      const profiles = await store.query(store.client.from('profiles').select('id,name,seller_name,avatar_url').in('id', [...new Set([item.order.user_id, item.seller_id])]));
      buyer = profiles.find(row => row.id === item.order.user_id);
      seller = profiles.find(row => row.id === item.seller_id);
    }
  } catch {
    // Presentation metadata must not turn a committed financial action into
    // an apparent failure, or substitute the viewer for another participant.
    console.warn('Chat participant details unavailable.');
  }
  const person = (profile, fallback, isSeller = false) => ({
    name: (isSeller ? profile?.seller_name : '') || profile?.name || fallback,
    avatar_url: profile?.avatar_url || null,
  });
  const participants = {
    customer: person(buyer, 'Người mua'),
    seller: person(seller, conversation.seller_name || 'Người bán', true),
  };
  return { ...conversation, seller_name: participants.seller.name, participants };
}

export function itemPaidAmount(order, itemId) {
  let cumulative = 0n;
  for (const item of [...order.items].sort((a,b) => a.id.localeCompare(b.id))) {
    const previous = cumulative;
    cumulative += BigInt(item.price) * BigInt(item.quantity);
    if (item.id === itemId) return order.subtotal ? Number(cumulative * BigInt(order.total) / BigInt(order.subtotal) - previous * BigInt(order.total) / BigInt(order.subtotal)) : 0;
  }
  throw new AppError('Không tìm thấy sản phẩm.', 404);
}

function refundItem(store, order, item, dispute, actor, reason) {
  const warrantyApproval = store.db.users.some(u=>u.id===actor&&u.role==='admin') && ![order.user_id,item.seller_id].includes(actor)
    && item.warranty_days>0 && (!item.delivered_at || Date.parse(dispute.created_at)<Date.parse(item.delivered_at)+item.warranty_days*86400000)
    && store.db.chat_refund_batches?.some(batch=>batch.action==='request'&&batch.item_ids.includes(item.id));
  if (!['processing','completed'].includes(order.status) || !order.paid_at || item.refunded_at || item.seller_reversed_at || (item.seller_settled_at && !warrantyApproval) || dispute.amount !== itemPaidAmount(order,item.id)) throw new AppError('Sản phẩm không thể hoàn tiền hoặc đã hoàn trước đó.',409);
  const now = new Date().toISOString();
  if(item.seller_settled_at){
    const seller=store.db.users.find(u=>u.id===item.seller_id);
    for(const w of store.db.seller_withdrawals||[])if(w.user_id===seller.id&&w.status==='pending'){
      Object.assign(w,{status:'cancelled',reason:'Hủy để đối soát hoàn tiền bảo hành',resolved_at:now});seller.balance+=w.amount;
      store.db.ledger.unshift({id:randomUUID(),user_id:seller.id,amount:w.amount,description:`Hủy yêu cầu rút ${w.id} để đối soát`,created_at:now});
    }
    const recovered=Math.min(seller.balance,item.seller_net);seller.balance-=recovered;seller.seller_debt=(seller.seller_debt||0)+item.seller_net-recovered;
    store.db.ledger.unshift({id:randomUUID(),user_id:seller.id,amount:-recovered,description:`Thu hồi doanh thu ${order.number} · ${item.name}`,created_at:now});
  }
  const buyer = store.db.users.find(u => u.id === order.user_id);
  buyer.balance += dispute.amount;
  store.db.ledger.unshift({id:randomUUID(),user_id:buyer.id,amount:dispute.amount,description:`Hoàn sản phẩm ${order.number} · ${item.name} · ${item.id}`,created_at:now});
  Object.assign(item,{refund_amount:dispute.amount,refunded_at:now,seller_reversed_at:now});
  Object.assign(dispute,{status:'refunded',resolution:reason,resolved_at:now});
  if (order.items.every(i=>i.refunded_at)) Object.assign(order,{status:'refunded',refunded_at:now,refund_method:'wallet',refund_reason:reason,refund_ticket_id:dispute.ticket_id,refunded_by:actor});
  else if (order.status==='processing' && order.items.every(i=>i.delivered_at || i.refunded_at)) order.status='completed';
  const ticket = store.db.tickets.find(t=>t.id===dispute.ticket_id);
  if (ticket) Object.assign(ticket,{status:'closed',reply:reason,updated_at:now});
  store.db.notifications ||= [];
  for (const n of store.db.notifications) if ([`seller-refund:${item.id}`,`seller-refund:${order.id}`].includes(n.id)) n.read_at ||= now;
  for (const uid of [buyer.id,item.seller_id]) store.db.notifications.push({id:`seller-refund:done:${item.id}:${uid}`,user_id:uid,title:`Đã hoàn tiền sản phẩm · ${order.number}`,body:`${item.name} · ${dispute.amount} ₫ đã hoàn vào ví người mua.`,href:uid===buyer.id?`/orders/${order.id}`:'/seller?tab=sales',created_at:now});
  store.audit(actor,'refund_item_wallet',item.id);
}

// Authentication/MFA is enforced by the router; ownership is checked again here.
export async function sellerConversation(
  store,
  actor,
  itemId,
  action = "read",
  body = "",
  requestId = null,
  attachmentIds = [],
) {
  if (!store.db) {
    const result = await store.client.rpc(action === 'seller_refund' ? 'refund_seller_item' : 'seller_conversation', action === 'seller_refund' ? {
      p_actor: actor, p_item: itemId, p_reason: body,
    } : {
        p_actor: actor,
        p_item: itemId,
        p_action: action,
        p_body: body,
        p_request: requestId,
        ...(attachmentIds.length ? { p_attachments: attachmentIds } : {}),
      });
    if (action === 'seller_refund' && ['PGRST202', '42883'].includes(result.error?.code)) throw new AppError('Chức năng hoàn tiền chưa sẵn sàng. Vui lòng liên hệ hỗ trợ.', 503);
    return store.query(Promise.resolve(result));
  }
  const db = store.db;
  db.seller_chat_messages ||= [];
  db.seller_disputes ||= [];
  const user = db.users.find((u) => u.id === actor);
  const order = db.orders.find((o) => o.items.some((i) => i.id === itemId));
  const item = order?.items.find((i) => i.id === itemId);
  if (
    !user ||
    db.account_controls?.some((c) => c.user_id === actor && c.suspended) ||
    !item?.seller_id ||
    db.users.some((u) => u.id === item.seller_id && u.role === "admin") ||
    (actor !== order.user_id &&
      actor !== item.seller_id &&
      user.role !== "admin")
  )
    throw new AppError("Không có quyền truy cập cuộc trò chuyện.", 403);
  const deadline = item.delivered_at
    ? new Date(Date.parse(item.delivered_at) + 48 * 3600000).toISOString()
    : null;
  const canRequest =
    (actor === order.user_id || (actor === item.seller_id && user.role !== 'admin')) &&
    ["processing", "completed"].includes(order.status) &&
    !!order.paid_at && !item.refunded_at &&
    !item.seller_settled_at &&
    !item.seller_reversed_at &&
    (!deadline || Date.parse(deadline) > Date.now());
  let dispute = db.seller_disputes.find((d) => d.item_id === itemId);
  if (action === "message") {
    if (user.role === 'admin' && actor !== order.user_id) throw new AppError('Quản trị viên chỉ được xem cuộc trò chuyện. Hãy phản hồi qua yêu cầu hỗ trợ.', 403);
    if (
      (!body.trim() && !attachmentIds.length) ||
      body.length > 3000 ||
      !requestId || attachmentIds.length > 4 || new Set(attachmentIds).size !== attachmentIds.length
    )
      throw new AppError("Tin nhắn không hợp lệ.");
    const existing = db.seller_chat_messages.find(
      (m) => m.author_id === actor && m.request_id === requestId,
    );
    if (
      existing &&
      (existing.item_id !== itemId || existing.body !== body.trim() || JSON.stringify(existing.attachment_ids || []) !== JSON.stringify(attachmentIds))
    )
      throw new AppError("Mã gửi đã được sử dụng.", 409);
    if (!existing) {
      const files = attachmentIds.map(id => db.order_chat_attachments?.find(file => file.id === id));
      if (files.some(file => !file || file.item_id !== itemId || file.author_id !== actor || !file.ready || file.message_id || Date.parse(file.created_at) <= Date.now() - 86400000))
        throw new AppError('Tệp chưa sẵn sàng, đã dùng hoặc không thuộc cuộc trò chuyện.', 409);
      const id = randomUUID();
      db.seller_chat_messages.push({
        id,
        item_id: itemId,
        author_id: actor,
        body: body.trim(),
        request_id: requestId,
        attachment_ids: attachmentIds,
        created_at: new Date().toISOString(),
      });
      for (const file of files) file.message_id = id;
      db.notifications ||= [];
      const incoming = new Set(db.seller_chat_messages
        .filter(m => m.item_id === itemId && m.author_id !== actor)
        .map(m => `seller-chat:${m.id}`));
      for (const notice of db.notifications) {
        if (notice.user_id === actor && !notice.read_at && incoming.has(notice.id)) {
          notice.read_at = new Date().toISOString();
        }
      }
      db.notifications.push({
        id: `seller-chat:${id}`,
        user_id: actor === order.user_id ? item.seller_id : order.user_id,
        title: `Tin nhắn mới · ${order.number} · ${item.name}`,
        href:
          actor === order.user_id ? "/seller?tab=sales" : `/orders/${order.id}`,
        created_at: new Date().toISOString(),
      });
    }
  } else if (action === 'seller_refund') {
    if (actor !== item.seller_id || actor === order.user_id || user.role !== 'seller') throw new AppError('Không có quyền hoàn tiền sản phẩm.', 403);
    if (!canRequest || (dispute && !['open', 'agreed'].includes(dispute.status))) throw new AppError('Sản phẩm không thể hoàn tiền hoặc đã hoàn trước đó.', 409);
    if (body.trim().length < 10 || body.length > 2000) throw new AppError('Nhập lý do xử lý từ 10 đến 2000 ký tự.');
    if (!dispute) {
      const now = new Date().toISOString(), ticketId = randomUUID();
      db.tickets.push({ id: ticketId, user_id: order.user_id, order_id: order.id, refund_item_id: item.id, kind: 'warranty',
        subject: `Người bán hoàn tiền · ${item.name} · ${order.number}`, message: body.trim(), reply: '', status: 'open', messages: [], created_at: now, updated_at: now });
      dispute = { order_id: order.id, item_id: item.id, requested_by: actor, seller_id: actor, ticket_id: ticketId,
        reason: body.trim(), amount: itemPaidAmount(order, item.id), status: 'open', created_at: now };
      db.seller_disputes.push(dispute);
    }
    refundItem(store, order, item, dispute, actor, body.trim());
  } else if (action === "request") {
    if (!canRequest || dispute || body.trim().length < 10 || body.length > 2000)
      throw new AppError(
        "Không thể yêu cầu hoàn tiền. Kiểm tra thời hạn hoặc liên hệ hỗ trợ.",
        409,
      );
    let ticket = db.tickets.find(
      (t) =>
        t.refund_item_id === itemId &&
        t.kind === "warranty" &&
        ["open", "in_progress"].includes(t.status),
    );
    if (!ticket) {
      ticket = {
        id: randomUUID(),
        order_id: order.id,
        refund_item_id: itemId,
        user_id: order.user_id,
        kind: "warranty",
        subject: `Hoàn tiền sản phẩm · ${item.name} · ${order.number}`,
        message: body.trim(),
        status: "open",
        priority: "normal",
        reply: "",
        messages: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      db.tickets.push(ticket);
    }
    dispute = {
      order_id: order.id,
      item_id: itemId,
      requested_by: actor,
      seller_id: item.seller_id,
      ticket_id: ticket.id,
      reason: body.trim(),
      amount: itemPaidAmount(order,itemId),
      status: "open",
      resolution: "",
      created_at: new Date().toISOString(),
    };
    db.seller_disputes.push(dispute);
    db.notifications ||= [];
    db.notifications.push({
      id: `seller-refund:${itemId}`,
      user_id: actor === order.user_id ? item.seller_id : order.user_id,
      title: `Yêu cầu hoàn tiền · ${order.number} · ${item.name}`,
      body: body.trim(),
      href: actor === order.user_id ? '/seller?tab=sales' : `/orders/${order.id}`,
      created_at: new Date().toISOString(),
    });
  } else if (["agree", "reject", "refund"].includes(action)) {
    if (action !== 'agree' && (user.role !== 'admin' || [order.user_id,item.seller_id].includes(actor))) throw new AppError('Cần quản trị viên không tham gia đơn hàng.',403);
    if (
      !dispute ||
      dispute.item_id !== itemId ||
      !["open", "agreed"].includes(dispute.status)
    )
      throw new AppError("Yêu cầu đã xử lý hoặc không tồn tại.", 409);
    if (action === "agree") {
      if (
        actor === dispute.requested_by ||
        ![order.user_id, dispute.seller_id].includes(actor)
      )
        throw new AppError("Chỉ bên còn lại được xác nhận đồng ý.", 403);
      if (Date.parse(dispute.created_at) + 48 * 3600000 <= Date.now()) throw new AppError('Yêu cầu quá 48 giờ, vui lòng chờ admin xử lý.',409);
      dispute.amount ??= itemPaidAmount(order,itemId);
      // refundItem validates before mutating balances or state.
      refundItem(store,order,item,dispute,actor,'Hai bên đã đồng ý. Đã hoàn tiền sản phẩm vào ví người mua.');
      dispute.agreed_by = actor;
    } else {
      if (
        user.role !== "admin" ||
        body.trim().length < 10 ||
        body.length > 2000
      )
        throw new AppError("Cần quản trị viên và lý do xử lý.", 403);
      if (action === 'refund') {
        dispute.amount ??= itemPaidAmount(order,itemId);
        refundItem(store,order,item,dispute,actor,body.trim());
      }
      Object.assign(dispute, {
        status: action === "refund" ? "refunded" : "rejected",
        resolution: body.trim(),
        resolved_at: new Date().toISOString(),
      });
      store.audit(actor, `seller_dispute_${action}`, order.id);
      if (action === 'reject') {
        const ticket = db.tickets.find(t=>t.id===dispute.ticket_id);
        if(ticket) Object.assign(ticket,{status:'closed',reply:body.trim(),updated_at:new Date().toISOString()});
      }
    }
  } else if (action !== "read") throw new AppError("Thao tác không hợp lệ.");
  if (action !== "read") store.save();
  return {
    item_id: itemId,
    name: item.name,
    variant_name: item.variant_name,
    quantity: item.quantity,
    refund_amount: dispute?.amount ?? itemPaidAmount(order,itemId),
    seller_name: item.seller_name,
    order_number: order.number,
    order_status: order.status,
    order_total: order.total,
    seller_hold_until: deadline,
    seller_settled_at: item.seller_settled_at,
    can_request: canRequest && !dispute,
    can_seller_refund: canRequest && actor === item.seller_id && actor !== order.user_id && user.role === 'seller' && (!dispute || ['open', 'agreed'].includes(dispute.status)),
    can_message: actor === order.user_id || (actor === item.seller_id && user.role !== 'admin'),
    viewer_role: actor === order.user_id ? 'customer' : user.role === 'admin' ? 'admin' : 'seller',
    dispute: dispute
      ? dispute.item_id !== itemId &&
        actor !== order.user_id &&
        user.role !== "admin"
        ? { status: dispute.status, can_agree: false }
        : {
            ...dispute,
            amount: dispute.amount ?? itemPaidAmount(order,itemId),
            response_due_at: new Date(Date.parse(dispute.created_at)+48*3600000).toISOString(),
            needs_admin: ['open','agreed'].includes(dispute.status) && Date.parse(dispute.created_at)+48*3600000<=Date.now(),
            can_resolve: user.role==='admin' && ![order.user_id,item.seller_id].includes(actor),
            can_agree:
              dispute.status === 'open' && Date.parse(dispute.created_at)+48*3600000>Date.now() &&
              dispute.item_id === itemId &&
              actor !== dispute.requested_by &&
              [order.user_id, dispute.seller_id].includes(actor),
          }
      : null,
    messages: db.seller_chat_messages
      .filter((m) => m.item_id === itemId)
      .slice(-200)
      .map(({ id, body, created_at, author_id }) => ({
        id,
        body,
        created_at,
        role: author_id === order.user_id ? "customer" : "seller",
        attachments: (db.order_chat_attachments || []).filter(file => file.message_id === id && file.ready)
          .map(({ id, name, mime, bytes, width, height }) => ({ id, name, mime, bytes, width, height })),
      })),
  };
}
