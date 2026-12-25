import { randomUUID } from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { AppError } from "./security.js";
import { itemPaidAmount } from "./seller-conversations.js";
import {
  productMessageInput,
  openProductChat,
  listProductChats,
} from "./product-chat.js";
import { chatReceiptInput } from "./order-chat-receipts.js";

const unavailable = () =>
  new AppError(
    "Cuộc trò chuyện chung chưa sẵn sàng. Vui lòng thử lại sau.",
    503,
  );
async function rpc(store, name, input, optional = false) {
  if (!store.client?.rpc && optional) return null;
  const result = await store.client.rpc(name, input);
  if (["42P01", "42883", "PGRST202", "PGRST205"].includes(result.error?.code)) {
    if (optional) return null;
    throw unavailable();
  }
  return store.query(Promise.resolve(result));
}
function actorFor(db, actor) {
  const user = db.users.find((row) => row.id === actor);
  if (
    !user ||
    db.account_controls?.some((row) => row.user_id === actor && row.suspended)
  )
    throw new AppError("Không có quyền truy cập.", 403);
  return user;
}
function access(store, actor, id) {
  const user = actorFor(store.db, actor),
    thread = store.db.chat_threads?.find((row) => row.id === id);
  if (
    !thread ||
    (![thread.buyer_id, thread.seller_id].includes(actor) &&
      user.role !== "admin")
  )
    throw new AppError("Không có quyền truy cập cuộc trò chuyện.", 403);
  return { user, thread };
}
function ensure(db, buyer, seller, at) {
  const threads = (db.chat_threads ||= []);
  let thread = threads.find(
    (row) => row.buyer_id === buyer && row.seller_id === seller,
  );
  if (!thread)
    threads.push(
      (thread = {
        id: randomUUID(),
        buyer_id: buyer,
        seller_id: seller,
        created_at: at,
        updated_at: at,
      }),
    );
  return thread;
}
export function syncPurchaseThreads(store, notify = false) {
  const db = store.db;
  if (!db) return;
  db.chat_threads ||= [];
  for (const chat of db.product_chats || [])
    ensure(db, chat.buyer_id, chat.seller_id, chat.created_at);
  for (const order of db.orders || []) {
    const sellers = [
      ...new Set(
        order.items
          .filter(
            (item) =>
              item.seller_id &&
              item.seller_id !== order.user_id &&
              db.users.some(
                (user) => user.id === item.seller_id && user.role !== "admin",
              ),
          )
          .map((item) => item.seller_id),
      ),
    ];
    for (const seller of sellers) {
      const t = ensure(db, order.user_id, seller, order.created_at);
      if (!order.paid_at) continue;
      const messages = (db.chat_thread_messages ||= []);
      if (
        messages.some(
          (row) =>
            row.thread_id === t.id &&
            row.order_id === order.id &&
            row.kind === "purchase",
        )
      )
        continue;
      const id = randomUUID(),
        body = `Đã mua hàng · ${order.number}`;
      messages.push({
        id,
        thread_id: t.id,
        author_id: order.user_id,
        kind: "purchase",
        order_id: order.id,
        body,
        created_at: order.paid_at,
        payload: {
          order_id: order.id,
          order_number: order.number,
          items: order.items
            .filter((item) => item.seller_id === seller)
            .map((item) => ({
              id: item.id,
              name: item.name,
              quantity: item.quantity,
              amount: itemPaidAmount(order, item.id),
            })),
        },
      });
      t.updated_at =
        order.paid_at > t.updated_at ? order.paid_at : t.updated_at;
      if (notify)
        (db.notifications ||= []).push({
          id: `thread-chat:${id}`,
          user_id: seller,
          title: `Đơn hàng mới · ${order.number}`,
          body,
          href: `/messages?thread=${t.id}`,
          created_at: order.paid_at,
          read_at: null,
        });
    }
  }
}
export function threadHistory(db, t) {
  const products = new Set(
    (db.product_chats || [])
      .filter(
        (row) => row.buyer_id === t.buyer_id && row.seller_id === t.seller_id,
      )
      .map((row) => row.id),
  );
  const items = new Set(
    db.orders
      .filter((row) => row.user_id === t.buyer_id)
      .flatMap((order) =>
        order.items
          .filter((item) => item.seller_id === t.seller_id)
          .map((item) => item.id),
      ),
  );
  return [
    ...(db.chat_thread_messages || [])
      .filter((row) => row.thread_id === t.id)
      .map((row) => ({ ...row, notice_id: `thread-chat:${row.id}` })),
    ...(db.product_chat_messages || [])
      .filter((row) => products.has(row.chat_id))
      .map((row) => ({
        ...row,
        kind: "message",
        notice_id: `product-chat:${row.id}`,
      })),
    ...(db.seller_chat_messages || [])
      .filter((row) => items.has(row.item_id))
      .map((row) => ({
        ...row,
        kind: "message",
        notice_id: `seller-chat:${row.id}`,
      })),
  ]
    .filter((row) => row.kind !== 'message' || [t.buyer_id, t.seller_id].includes(row.author_id))
    .sort(
      (a, b) =>
        Date.parse(a.created_at) - Date.parse(b.created_at) ||
        a.id.localeCompare(b.id),
    );
}
export async function openChatThread(store, actor, input) {
  const source = z
    .object({
      product_id: z.uuid().optional(),
      item_id: z.uuid().optional(),
      legacy_chat_id: z.uuid().optional(),
    })
    .strict()
    .refine((value) => Object.keys(value).length === 1)
    .parse(input);
  if (!store.db)
    return rpc(store, "open_chat_thread", {
      p_actor: actor,
      p_product: source.product_id || null,
      p_item: source.item_id || null,
      p_legacy: source.legacy_chat_id || null,
    });
  const db = store.db;
  actorFor(db, actor);
  syncPurchaseThreads(store);
  let buyer, seller;
  if (source.product_id) {
    const p = db.products.find((row) => row.id === source.product_id);
    if (!p?.active || p.review_status !== "approved")
      throw new AppError("Sản phẩm không còn bán.", 409);
    buyer = actor;
    seller = p.seller_id;
  } else if (source.item_id) {
    const o = db.orders.find((row) =>
      row.items.some((item) => item.id === source.item_id),
    );
    buyer = o?.user_id;
    seller = o?.items.find((item) => item.id === source.item_id)?.seller_id;
  } else {
    const c = db.product_chats?.find((row) => row.id === source.legacy_chat_id);
    buyer = c?.buyer_id;
    seller = c?.seller_id;
  }
  if (
    !buyer ||
    !seller ||
    buyer === seller ||
    ![buyer, seller].includes(actor) ||
    !db.users.some((row) => row.id === seller && row.role === "seller") ||
    db.account_controls?.some(
      (row) => [buyer, seller].includes(row.user_id) && row.suspended,
    )
  )
    throw new AppError("Không có quyền truy cập cuộc trò chuyện.", 403);
  const old = db.chat_threads.find(
    (row) => row.buyer_id === buyer && row.seller_id === seller,
  );
  if (old) return old.id;
  if (
    db.chat_threads.filter(
      (row) =>
        row.buyer_id === buyer &&
        Date.parse(row.created_at) > Date.now() - 86400000,
    ).length >= 20
  )
    throw new AppError(
      "Đã đạt giới hạn cuộc trò chuyện mới trong 24 giờ.",
      429,
    );
  const t = ensure(db, buyer, seller, new Date().toISOString());
  store.save();
  return t.id;
}
export function threadItemStatus(db, order, item) {
  const dispute = db.seller_disputes?.find((row) => row.item_id === item.id),
    expires =
      item.delivered_at && item.warranty_days > 0
        ? new Date(
            Date.parse(item.delivered_at) + item.warranty_days * 86400000,
          ).toISOString()
        : null;
  const eligible =
    !!order.paid_at &&
    ["processing", "completed"].includes(order.status) &&
    !item.refunded_at &&
    !item.seller_reversed_at &&
    item.warranty_days > 0 &&
    (!expires || Date.parse(expires) > Date.now());
  return {
    id: item.id,
    order_id: order.id,
    order_number: order.number,
    name: item.name,
    variant_name: item.variant_name,
    quantity: item.quantity,
    amount: itemPaidAmount(order, item.id),
    warranty_days: item.warranty_days,
    delivered_at: item.delivered_at,
    warranty_expires_at: expires,
    warranty_status: item.refunded_at
      ? "refunded"
      : !item.warranty_days
        ? "none"
        : !item.delivered_at
          ? "waiting"
          : Date.parse(expires) <= Date.now()
            ? "expired"
            : "active",
    can_request: eligible && !dispute,
    can_refund:
      eligible && (!dispute || ["open", "agreed"].includes(dispute.status)),
    dispute: dispute
      ? {
          status: dispute.status,
          reason: dispute.reason,
          resolution: dispute.resolution,
        }
      : null,
  };
}
const eventRoles = new WeakMap();
async function decorateThreadEvents(store, id, conversation) {
  const events=conversation.messages?.filter(message=>message.kind&&message.kind!=='message')||[];
  if(!events.length)return conversation;
  let cache=eventRoles.get(store);
  if(!cache){cache=new Map();eventRoles.set(store,cache);}
  const key=mid=>`${id}:${mid}`,now=Date.now();
  const missing=events.filter(message=>!cache.has(key(message.id))||cache.get(key(message.id)).expires<=now);
  if(missing.length)try{
    // A conversation RPC always authorizes this viewer first. Resolve only
    // immutable event authors and cache roles, never private profile objects.
    const authors=await store.query(store.client.from('chat_thread_messages')
      .select('id,author_id,thread:chat_threads!inner(buyer_id,seller_id)').eq('thread_id',id).in('id',missing.map(message=>message.id)));
    for(const row of authors)cache.set(key(row.id),{role:row.author_id===row.thread.buyer_id?'customer':row.author_id===row.thread.seller_id?'seller':'admin',expires:now+300000});
    while(cache.size>2000)cache.delete(cache.keys().next().value);
  }catch{console.warn('Chat event authors unavailable.');}
  return {...conversation,messages:conversation.messages.map(message=>cache.get(key(message.id))?.expires>now?{...message,sender_role:cache.get(key(message.id)).role}:message)};
}
export async function threadConversation(store, actor, id, command) {
  const input = command ? productMessageInput.parse(command) : undefined;
  if (!store.db) {
    const conversation = await rpc(store, "thread_conversation", {
      p_actor: actor,
      p_thread: id,
      ...(input
        ? {
            p_action: "message",
            p_body: input.body,
            p_request: input.request_id,
            p_attachments: input.attachment_ids,
          }
        : {}),
    });
    return decorateThreadEvents(store,id,conversation);
  }
  const db = store.db,
    { thread: t } = access(store, actor, id);
  const writable =
    [t.buyer_id, t.seller_id].includes(actor) &&
    db.users.some(
      (user) => user.id === t.seller_id && user.role === "seller",
    ) &&
    !db.account_controls?.some(
      (row) => [t.buyer_id, t.seller_id].includes(row.user_id) && row.suspended,
    );
  if (input) {
    if (!writable) throw new AppError("Không có quyền gửi tin nhắn.", 403);
    const messages = (db.chat_thread_messages ||= []),
      old = messages.find(
        (row) => row.author_id === actor && row.request_id === input.request_id,
      );
    if (
      old &&
      (old.thread_id !== id ||
        old.body !== input.body ||
        JSON.stringify(old.attachment_ids) !==
          JSON.stringify(input.attachment_ids))
    )
      throw new AppError("Mã gửi đã được sử dụng.", 409);
    const files = input.attachment_ids.map((fid) =>
      db.order_chat_attachments?.find((file) => file.id === fid),
    );
    if (
      files.some(
        (file) =>
          !file ||
          file.thread_id !== id ||
          file.author_id !== actor ||
          !file.ready ||
          (file.thread_message_id !== old?.id &&
            (file.thread_message_id ||
              Date.parse(file.created_at) <= Date.now() - 86400000)),
      )
    )
      throw new AppError(
        "Tệp chưa sẵn sàng, đã dùng hoặc không thuộc cuộc trò chuyện.",
        409,
      );
    if (!old) {
      const mid = randomUUID(),
        at = new Date().toISOString();
      messages.push({
        id: mid,
        thread_id: id,
        author_id: actor,
        body: input.body,
        kind: "message",
        request_id: input.request_id,
        attachment_ids: input.attachment_ids,
        created_at: at,
      });
      for (const file of files) file.thread_message_id = mid;
      t.updated_at = at;
      (db.notifications ||= []).push({
        id: `thread-chat:${mid}`,
        user_id: actor === t.buyer_id ? t.seller_id : t.buyer_id,
        title: "Tin nhắn mới",
        body: input.body.slice(0, 160),
        href: `/messages?thread=${id}`,
        created_at: at,
        read_at: null,
      });
      store.save();
    }
  }
  const person = (uid, seller = false) => {
    const u = db.users.find((row) => row.id === uid);
    return {
      name:
        (seller ? u?.seller_name : "") ||
        u?.name ||
        (seller ? "Người bán" : "Người mua"),
      avatar_url: u?.avatar_url || null,
    };
  };
  const participants = {
    customer: person(t.buyer_id),
    seller: person(t.seller_id, true),
  };
  return {
    id,
    name: "Tư vấn & hỗ trợ đơn hàng",
    seller_name: participants.seller.name,
    participants,
    viewer_role:
      actor === t.buyer_id
        ? "customer"
        : actor === t.seller_id
          ? "seller"
          : "admin",
    can_message: writable,
    can_request: false,
    can_seller_refund: false,
    dispute: null,
    items: db.orders
      .filter((order) => order.user_id === t.buyer_id && order.paid_at)
      .sort((a, b) => (b.created_at || '').localeCompare(a.created_at || ''))
      .flatMap((order) =>
        order.items
          .filter((item) => item.seller_id === t.seller_id)
          .map((item) => threadItemStatus(db, order, item)),
      ),
    messages: threadHistory(db, t)
      .slice(-200)
      .map((row) => ({
        id: row.id,
        body: row.body,
        created_at: row.created_at,
        kind: row.kind,
        sender_role: row.author_id === t.buyer_id ? 'customer' : row.author_id === t.seller_id ? 'seller' : 'admin',
        payload: row.payload || {},
        role:
          row.kind !== "message"
            ? "system"
            : row.author_id === t.buyer_id
              ? "customer"
              : "seller",
        attachments: (db.order_chat_attachments || [])
          .filter(
            (file) =>
              [
                file.message_id,
                file.product_message_id,
                file.thread_message_id,
              ].includes(row.id) && file.ready,
          )
          .map(({ id, name, mime, bytes, width, height }) => ({
            id,
            name,
            mime,
            bytes,
            width,
            height,
          })),
      })),
  };
}
export async function listChatThreads(store, actor, page = 1) {
  if (!store.db)
    return rpc(store, "list_chat_threads", { p_actor: actor, p_page: page });
  syncPurchaseThreads(store);
  const db = store.db,
    user = actorFor(db, actor);
  const chats = (db.chat_threads || [])
    .filter(
      (t) => [t.buyer_id, t.seller_id].includes(actor) || user.role === "admin",
    )
    .map((t) => {
      const peer = db.users.find(
          (row) =>
            row.id === (actor === t.seller_id ? t.buyer_id : t.seller_id),
        ),
        last = threadHistory(db, t).at(-1);
      return {
        id: t.id,
        name: "Tư vấn & hỗ trợ đơn hàng",
        peer_name:
          (actor === t.seller_id ? "" : peer?.seller_name) || peer?.name,
        avatar_url: peer?.avatar_url,
        updated_at: last?.created_at || t.updated_at,
        preview: last?.body,
      };
    })
    .sort(
      (a, b) =>
        b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id),
    );
  return {
    items: chats.slice((page - 1) * 20, page * 20),
    page,
    pages: Math.ceil(chats.length / 20),
    total: chats.length,
  };
}
export async function threadUnreadCounts(store, actor) {
  if (!store.db)
    return rpc(store, "thread_unread_counts", { p_actor: actor }, true);
  actorFor(store.db, actor);
  syncPurchaseThreads(store);
  const counts = {},
    notices = new Set(
      (store.db.notifications || [])
        .filter((n) => n.user_id === actor && !n.read_at)
        .map((n) => n.id),
    );
  for (const t of store.db.chat_threads || [])
    if ([t.buyer_id, t.seller_id].includes(actor)) {
      const n = threadHistory(store.db, t).filter((m) =>
        notices.has(m.notice_id),
      ).length;
      if (n) counts[t.id] = n;
    }
  return counts;
}
export async function threadSourceCounts(store, actor) {
  if(!await threadSchemaReady(store))return null;
  if (!store.db)
    return rpc(store, "thread_source_counts", { p_actor: actor }, true);
  const counts = await threadUnreadCounts(store, actor),
    orders = {},
    products = {};
  for (const t of store.db.chat_threads || [])
    if ([t.buyer_id, t.seller_id].includes(actor)) {
      for (const o of store.db.orders)
        if (o.user_id === t.buyer_id)
          for (const i of o.items)
            if (i.seller_id === t.seller_id) orders[i.id] = counts[t.id] || 0;
      for (const c of store.db.product_chats || [])
        if (c.buyer_id === t.buyer_id && c.seller_id === t.seller_id)
          products[c.id] = counts[t.id] || 0;
    }
  return { orders, products, threads:counts };
}
const schemaCache = new WeakMap();
export async function threadSchemaReady(store) {
  if (store.db) return true;
  const cached = schemaCache.get(store);
  if (cached && cached.until > Date.now()) return cached.ready;
  const ready =
    (await rpc(store, "chat_thread_schema_version", {}, true)) === 2;
  schemaCache.set(store, { ready, until: Date.now() + 30000 });
  return ready;
}
export async function readThreadMessages(store, actor, id, body) {
  const { message_ids: ids } = chatReceiptInput.parse(body);
  if (!store.db)
    return rpc(store, "read_thread_messages", {
      p_actor: actor,
      p_thread: id,
      p_messages: ids,
    });
  const { thread: t } = access(store, actor, id),
    messages = threadHistory(store.db, t).filter(
      (m) => m.author_id !== actor || m.kind !== "message",
    );
  if (
    ![t.buyer_id, t.seller_id].includes(actor) ||
    ids.some((mid) => !messages.some((m) => m.id === mid))
  )
    throw new AppError("Tin nhắn không hợp lệ.", 403);
  const notices = new Set(
    messages.filter((m) => ids.includes(m.id)).map((m) => m.notice_id),
  );
  let updated = 0;
  for (const n of store.db.notifications || [])
    if (n.user_id === actor && !n.read_at && notices.has(n.id)) {
      n.read_at = new Date().toISOString();
      updated++;
    }
  store.save();
  return { ok: true, updated };
}
export async function threadAttachment(store, actor, id, fileId) {
  if (!store.db)
    return rpc(store, "thread_attachment", {
      p_actor: actor,
      p_thread: id,
      p_file: fileId,
    });
  const { thread: t } = access(store, actor, id),
    file = store.db.order_chat_attachments?.find((a) => a.id === fileId),
    history = threadHistory(store.db, t);
  if (
    !file ||
    !(
      (file.thread_id === id &&
        (file.thread_message_id ||
          (file.author_id === actor &&
            Date.parse(file.created_at) > Date.now() - 86400000))) ||
      history.some((m) =>
        [file.message_id, file.product_message_id].includes(m.id),
      )
    )
  )
    throw new AppError("Không tìm thấy tệp đính kèm.", 404);
  return file;
}
export async function threadAlerts(store, actor, ids) {
  if(!await threadSchemaReady(store))return null;
  if (!store.db)
    return rpc(
      store,
      "thread_chat_alerts",
      { p_actor: actor, p_ids: ids },
      true,
    );
  actorFor(store.db, actor);
  syncPurchaseThreads(store);
  const alerts = [];
  for (const t of store.db.chat_threads || [])
    if ([t.buyer_id, t.seller_id].includes(actor))
      for (const m of threadHistory(store.db, t)) {
        const n = store.db.notifications?.find(
          (n) =>
            ids.includes(n.id) &&
            n.id === m.notice_id &&
            n.user_id === actor &&
            !n.read_at,
        );
        if (!n) continue;
        const sender = store.db.users.find((u) => u.id === m.author_id);
        alerts.push({
          id: n.id,
          kind: "thread",
          conversation_id: t.id,
          context: "Tư vấn & hỗ trợ đơn hàng",
          sender_name:
            (m.author_id === t.seller_id ? sender?.seller_name : "") ||
            sender?.name ||
            "KEYNEST",
          sender_avatar: sender?.avatar_url || null,
          preview: m.body?.slice(0, 160) || "Đã gửi ảnh hoặc tệp đính kèm",
          created_at: n.created_at,
        });
      }
  return alerts.sort((a, b) => b.created_at.localeCompare(a.created_at));
}

export const threadRefundInput = z
  .object({
    action: z.enum(["request", "refund"]),
    item_ids: z
      .array(z.uuid())
      .min(1)
      .max(50)
      .refine((ids) => new Set(ids).size === ids.length),
    reason: z.string().trim().min(10).max(2000),
    request_id: z.uuid(),
  })
  .strict();
export async function refundThreadItems(store, actor, id, body) {
  const input = threadRefundInput.parse(body);
  if (!store.db) {
    const conversation=await rpc(store, "refund_thread_items", {
      p_actor: actor,
      p_thread: id,
      p_action: input.action,
      p_items: input.item_ids,
      p_reason: input.reason,
      p_request: input.request_id,
    });
    return decorateThreadEvents(store,id,conversation);
  }
  const { thread: t, user } = access(store, actor, id),
    db = store.db;
  if (
    (input.action === "request"
      ? actor !== t.buyer_id
      : actor !== t.seller_id || user.role !== "seller") ||
    db.account_controls?.some(
      (c) => [t.buyer_id, t.seller_id].includes(c.user_id) && c.suspended,
    )
  )
    throw new AppError("Không có quyền hoàn tiền sản phẩm.", 403);
  const ids = [...input.item_ids].sort(),
    previous = db.chat_refund_batches?.find(
      (b) => b.actor_id === actor && b.request_id === input.request_id,
    );
  if (previous) {
    if (
      previous.thread_id !== id ||
      previous.action !== input.action ||
      JSON.stringify(previous.item_ids) !== JSON.stringify(ids) ||
      previous.reason !== input.reason
    )
      throw new AppError("Mã xác nhận đã được sử dụng.", 409);
    return threadConversation(store, actor, id);
  }
  const selected = ids.map((iid) => {
    const order = db.orders.find((o) => o.items.some((i) => i.id === iid));
    return { order, item: order?.items.find((i) => i.id === iid) };
  });
  if (
    selected.some(
      ({ order, item }) =>
        !item ||
        order.user_id !== t.buyer_id ||
        item.seller_id !== t.seller_id ||
        !threadItemStatus(db, order, item)[
          input.action === "refund" ? "can_refund" : "can_request"
        ],
    )
  )
    throw new AppError(
      "Có sản phẩm đã hết bảo hành, đã hoàn, đang có yêu cầu hoặc không thuộc cuộc trò chuyện. Chưa hoàn sản phẩm nào.",
      409,
    );
  // Demo mutations are synchronous. Restore every collection if persistence fails.
  const snapshot = structuredClone(db),
    at = new Date().toISOString(),
    result = [];
  try {
    for (const { order, item } of selected) {
      const amount = itemPaidAmount(order, item.id);
      let d = (db.seller_disputes ||= []).find((d) => d.item_id === item.id);
      if (d && d.amount !== amount)
        throw new AppError("Số tiền hoàn không khớp.", 409);
      if (!d) {
        const ticket = randomUUID();
        db.tickets.push({
          id: ticket,
          user_id: t.buyer_id,
          order_id: order.id,
          refund_item_id: item.id,
          kind: "warranty",
          subject: `${input.action === "refund" ? "Người bán hoàn tiền" : "Hoàn tiền sản phẩm"} · ${item.name} · ${order.number}`,
          message: input.reason,
          status: "open",
          reply: "",
          messages: [],
          created_at: at,
          updated_at: at,
        });
        db.seller_disputes.push(
          (d = {
            order_id: order.id,
            item_id: item.id,
            requested_by: actor,
            seller_id: t.seller_id,
            ticket_id: ticket,
            reason: input.reason,
            amount,
            status: "open",
            created_at: at,
          }),
        );
      }
      if (input.action === "refund") {
        const seller = db.users.find((u) => u.id === t.seller_id),
          buyer = db.users.find((u) => u.id === t.buyer_id);
        if (item.seller_settled_at) {
          for (const w of db.seller_withdrawals || [])
            if (w.user_id === seller.id && w.status === "pending") {
              w.status = "cancelled";
              w.reason = "Hủy để đối soát hoàn tiền bảo hành";
              w.resolved_at = at;
              seller.balance += w.amount;
              db.ledger.unshift({
                id: randomUUID(),
                user_id: seller.id,
                amount: w.amount,
                description: `Hủy yêu cầu rút ${w.id} để đối soát`,
                created_at: at,
              });
            }
          const recovered = Math.min(seller.balance, item.seller_net);
          seller.balance -= recovered;
          seller.seller_debt =
            (seller.seller_debt || 0) + item.seller_net - recovered;
          db.ledger.unshift({
            id: randomUUID(),
            user_id: seller.id,
            amount: -recovered,
            description: `Thu hồi doanh thu ${order.number} · ${item.name}`,
            created_at: at,
          });
        }
        buyer.balance += amount;
        db.ledger.unshift({
          id: randomUUID(),
          user_id: buyer.id,
          amount,
          description: `Hoàn sản phẩm ${order.number} · ${item.name} · ${item.id}`,
          created_at: at,
        });
        Object.assign(item, {
          refund_amount: amount,
          refunded_at: at,
          seller_reversed_at: at,
        });
        Object.assign(d, {
          status: "refunded",
          resolution: input.reason,
          resolved_at: at,
        });
        const ticket = db.tickets.find((ticket) => ticket.id === d.ticket_id);
        if (ticket)
          Object.assign(ticket, {
            status: "closed",
            reply: input.reason,
            updated_at: at,
          });
        if (order.items.every((i) => i.refunded_at))
          Object.assign(order, {
            status: "refunded",
            refunded_at: at,
            refund_method: "wallet",
            refund_reason: input.reason,
            refund_ticket_id: d.ticket_id,
            refunded_by: actor,
          });
        else if (
          order.status === "processing" &&
          order.items.every((i) => i.refunded_at || i.delivered_at)
        )
          order.status = "completed";
        (db.audit ||= []).unshift({
          id: randomUUID(),
          user_id: actor,
          action: "refund_item_wallet",
          target: item.id,
          created_at: at,
        });
        for (const n of db.notifications || [])
          if (
            [`seller-refund:${item.id}`, `seller-refund:${order.id}`].includes(
              n.id,
            )
          )
            n.read_at ||= at;
      }
      result.push({
        id: item.id,
        order_id: order.id,
        order_number: order.number,
        name: item.name,
        quantity: item.quantity,
        amount,
      });
    }
    (db.chat_refund_batches ||= []).push({
      actor_id: actor,
      thread_id: id,
      request_id: input.request_id,
      action: input.action,
      item_ids: ids,
      reason: input.reason,
    });
    const mid = randomUUID(),
      text =
        input.action === "refund"
          ? "Đã hoàn tiền vào ví người mua"
          : "Yêu cầu hoàn tiền sản phẩm";
    (db.chat_thread_messages ||= []).push({
      id: mid,
      thread_id: id,
      author_id: actor,
      kind: input.action === "refund" ? "refund" : "request",
      body: text,
      payload: {
        items: result,
        amount: result.reduce((n, i) => n + i.amount, 0),
        reason: input.reason,
      },
      created_at: at,
    });
    (db.notifications ||= []).push({
      id: `thread-chat:${mid}`,
      user_id: input.action === "refund" ? t.buyer_id : t.seller_id,
      title: text,
      href: `/messages?thread=${id}`,
      created_at: at,
      read_at: null,
    });
    t.updated_at = at;
    store.save();
  } catch (error) {
    store.db = snapshot;
    throw error;
  }
  return threadConversation(store, actor, id);
}
export function chatThreadsRouter({
  store,
  auth,
  limiter,
  operations,
  changed,
}) {
  const router = Router(),
    uuid = z.uuid();
  router.post(
    "/thread-chat",
    auth,
    limiter(15, 60000, "thread-open"),
    async (req, res) => {
      if (await threadSchemaReady(store))
        return res
          .set("Cache-Control", "private, no-store")
          .json({
            id: await openChatThread(store, req.user.id, req.body),
            kind: "thread",
          });
      const source = z
        .object({
          product_id: uuid.optional(),
          item_id: uuid.optional(),
          legacy_chat_id: uuid.optional(),
        })
        .strict()
        .refine((value) => Object.keys(value).length === 1)
        .parse(req.body);
      const kind = source.item_id ? "order" : "product",
        id = source.product_id
          ? await openProductChat(store, req.user.id, source.product_id)
          : source.item_id || source.legacy_chat_id;
      // The existing endpoint validates access again before any content is read.
      res.set("Cache-Control", "private, no-store").json({ id, kind });
    },
  );
  router.get(
    "/thread-chat",
    auth,
    limiter(60, 60000, "thread-list"),
    async (req, res) => {
      const { page } = z
        .object({ page: z.coerce.number().int().min(1).max(10000).default(1) })
        .strict()
        .parse(req.query);
      const ready = await threadSchemaReady(store),
        data = ready
          ? await listChatThreads(store, req.user.id, page)
          : await listProductChats(store, req.user.id, page);
      res
        .set("Cache-Control", "private, no-store")
        .json({ ...data, kind: ready ? "thread" : "product" });
    },
  );
  router.post(
    "/thread-chat/:id/read",
    auth,
    limiter(60, 60000, "thread-read"),
    async (req, res) => {
      const result = await readThreadMessages(
        store,
        req.user.id,
        uuid.parse(req.params.id),
        req.body,
      );
      let inbox;
      try {
        inbox = await operations.notifications(req.user.id, {
          page: 1,
          page_size: 8,
          unread: true,
          chat_counts: true,
        });
      } catch {}
      res
        .set("Cache-Control", "private, no-store")
        .json({ ...result, ...(inbox ? { inbox } : {}) });
    },
  );
  router.post(
    "/thread-chat/:id/refunds",
    auth,
    limiter(10, 60000, "thread-refund"),
    async (req, res) => {
      const id = uuid.parse(req.params.id),
        result = await refundThreadItems(store, req.user.id, id, req.body);
      changed(id);
      res.set("Cache-Control", "private, no-store").json(result);
    },
  );
  return router;
}
