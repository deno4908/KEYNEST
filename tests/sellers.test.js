import { withLegalConsent } from './helpers/legal.js';
import { createPacedFetch } from './helpers/paced-fetch.js';
﻿import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { createSellers } from "../server/sellers.js";
import { settleSellerRevenue } from "../server/seller-accounting.js";
import { SELLER_TERMS_VERSION } from "../shared/seller-terms.js";
process.env.NODE_ENV = "test";
process.env.APP_MODE = "demo";
const dir = mkdtempSync(join(tmpdir(), "keynest-sellers-"));
process.env.DEMO_DATA_PATH = join(dir, "store.json");
const fetch = createPacedFetch();
const { app, store } = await import("../server/index.js");
const server = app.listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const base = `http://127.0.0.1:${server.address().port}/api`;
async function req(path, body, cookie = "") {
  const r = await fetch(base + path, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      Origin: "http://127.0.0.1:5173",
      "X-App-Request": "keynest",
      Cookie: cookie,
      "Idempotency-Key": randomUUID(),
    },
    ...(body ? { body: JSON.stringify(withLegalConsent(path, body)) } : {}),
  });
  return {
    status: r.status,
    body: await r.json(),
    cookie: r.headers
      .getSetCookie()
      .map((s) => s.split(";")[0])
      .join("; "),
  };
}
test("seller HTTP ownership, onboarding, payment settlement, withdrawals and refund debt", async (t) => {
  t.after(() => fetch.restore());
  t.after(() => {
    server.close();
    assert.ok(
      resolve(dir).startsWith(resolve(tmpdir()) + sep + "keynest-sellers-"),
    );
    rmSync(dir, { recursive: true, force: true });
  });
  const admin = await req("/auth/login", {
    email: "admin@keynest.local",
    password: "Admin123!",
  });
  const buyer = await req("/auth/login", {
    email: "student@keynest.local",
    password: "Student123!",
  });
  const seller = store.register(
    "seller@example.test",
    "Seller123!",
    "Seller Test",
  );
  const login = await req("/auth/login", {
    email: seller.email,
    password: "Seller123!",
  });
  assert.equal((await req("/seller/overview", null, buyer.cookie)).status, 403);
  assert.equal(
    (
      await req(
        "/admin/sellers/role",
        { user_id: seller.id, role: "seller" },
        buyer.cookie,
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await req(
        "/admin/sellers/role",
        { user_id: seller.id, role: "seller" },
        admin.cookie,
      )
    ).status,
    200,
  );
  assert.equal(
    (await req("/seller/withdrawals", { amount: 50000 }, login.cookie)).status,
    403,
  );
  const profile = {
    name: "Seller Test",
    accepted: true,
    terms_version: SELLER_TERMS_VERSION,
    fee_bps: 700,
  };
  assert.equal(
    (
      await req(
        "/seller/profile",
        { ...profile, accepted: false },
        login.cookie,
      )
    ).status,
    400,
  );
  assert.equal(
    (await req("/seller/profile", profile, login.cookie)).status,
    200,
  );
  const payload = {
    slug: "seller-test",
    name: "Seller Test Product",
    category: "game",
    platform: "PC",
    subcategory: "",
    subtitle: "",
    description: "",
    image: "",
    featured: true,
    active: true,
  };
  const created = await req("/seller/products", payload, login.cookie);
  assert.equal(created.status, 200);
  const product = store.db.products.find((p) => p.id === created.body.id);
  assert.equal(product.seller_id, seller.id);
  assert.equal(product.featured, false);
  for (const image of ['https://tracking.example.test/pixel.png', 'https://shared.fastly.steamstatic.com.attacker.test/pixel.png']) {
    assert.equal((await req('/seller/products', { ...payload, id: product.id, image }, login.cookie)).status, 400);
    assert.equal(product.image, '');
  }
  const foreign = store.db.products.find((p) => !p.seller_id);
  const inventoryCount = store.db.inventory.length;
  assert.equal((await req(`/seller/inventory/${foreign.variants[0].id}`, {
    entries: ['Unauthorized stock insertion'],
  }, login.cookie)).status, 403);
  assert.equal(store.db.inventory.length, inventoryCount);
  assert.equal(
    (
      await req(
        "/seller/products",
        { ...payload, id: foreign.id },
        login.cookie,
      )
    ).status,
    403,
  );
  const variant = {
    name: "Service",
    price: 100000,
    original_price: 100000,
    delivery: "manual",
    stock: 20,
    region: "Global",
    warranty_days: 30,
  };
  assert.equal(
    (
      await req(
        `/seller/products/${product.id}/variants`,
        variant,
        login.cookie,
      )
    ).status,
    200,
  );
  assert.notEqual(
    (
      await req(
        `/seller/products/${product.id}/variants`,
        { ...variant, id: foreign.variants[0].id },
        login.cookie,
      )
    ).status,
    200,
  );
  assert.equal(product.active, false);
  assert.equal((await req(`/seller/products/${product.id}/visibility`, { active: true }, login.cookie)).status, 409);
  const review = { version: product.review_version, approve: true };
  assert.equal((await req(`/admin/products/${product.id}/review`, review, login.cookie)).status, 403);
  assert.equal((await req(`/admin/products/${product.id}/review`, review, buyer.cookie)).status, 403);
  assert.equal((await req(`/admin/products/${product.id}/review`, review, admin.cookie)).status, 200);
  assert.equal((await req(`/admin/products/${product.id}/review`, review, admin.cookie)).status, 409);
  assert.equal(product.active, true);
  const reviewNotice = store.db.notifications.filter(n => n.id.startsWith(`seller-review:${product.id}:`));
  assert.equal(reviewNotice.length, 1);
  assert.equal(reviewNotice[0].user_id, seller.id);
  assert.equal(reviewNotice[0].href, '/seller?tab=products');
  const orderPayload = {
    items: [{ variant_id: product.variants[0].id, quantity: 1 }],
    method: "wallet",
    coupon: "",
    customer_note: "Player 123",
  };
  assert.equal((await req("/orders", orderPayload, login.cookie)).status, 409);
  const order = await req("/orders", orderPayload, buyer.cookie);
  assert.equal(order.status, 201);
  const owner = store.db.users.find((u) => u.id === seller.id),
    rawOrder = store.db.orders.find((o) => o.id === order.body.id);
  assert.equal(owner.balance, 0);
  assert.equal(
    (
      await req(
        `/seller/items/${rawOrder.items[0].id}/fulfill`,
        { entries: ["Delivered"] },
        login.cookie,
      )
    ).status,
    200,
  );
  assert.equal(owner.balance, 0);
  const mature = (o) => {
    o.items.forEach((i) => {
      i.delivered_at = new Date(Date.now() - 49 * 3600000).toISOString();
    });
    settleSellerRevenue(store, o);
  };
  mature(rawOrder);
  assert.equal(owner.balance, 93000);
  assert.equal(rawOrder.items[0].seller_fee, 7000);
  settleSellerRevenue(store, rawOrder);
  assert.equal(owner.balance, 93000);
  const pending = await req(
    "/orders",
    { ...orderPayload, method: "sepay" },
    buyer.cookie,
  );
  assert.equal(pending.status, 201);
  assert.equal(owner.balance, 93000);
  await req("/admin/sellers/fee", { fee_bps: 1000 }, admin.cookie);
  const pay = store.db.payments.find((p) => p.order_id === pending.body.id);
  store.settle("seller-bank", pay.code, pay.amount);
  store.settle("seller-bank", pay.code, pay.amount);
  assert.equal(owner.balance, 93000);
  mature(store.db.orders.find((o) => o.id === pending.body.id));
  assert.equal(owner.balance, 186000);
  const w = {
    amount: 50000,
    bank: "VCB",
    account_number: "123456789",
    account_name: "Seller Test",
    idempotency: randomUUID(),
  };
  const withdrawal = await req("/seller/withdrawals", w, login.cookie);
  assert.equal(withdrawal.status, 201);
  assert.equal(
    (await req("/seller/withdrawals", w, login.cookie)).body.id,
    withdrawal.body.id,
  );
  assert.equal(owner.balance, 136000);
  assert.equal(
    (await req("/seller/withdrawals", { ...w, amount: 60000 }, login.cookie))
      .status,
    409,
  );
  assert.equal(
    (
      await req(
        `/admin/sellers/withdrawals/${withdrawal.body.id}`,
        { status: "paid", reason: "Done", reference: "" },
        admin.cookie,
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await req(
        `/admin/sellers/withdrawals/${withdrawal.body.id}`,
        { status: "rejected", reason: "Wrong account" },
        admin.cookie,
      )
    ).status,
    200,
  );
  assert.equal(owner.balance, 186000);
  assert.equal(
    (
      await req(
        `/admin/sellers/withdrawals/${withdrawal.body.id}`,
        { status: "rejected", reason: "Again" },
        admin.cookie,
      )
    ).status,
    409,
  );
  const item = rawOrder.items[0];
  assert.equal(
    (
      await req(
        `/seller/items/${item.id}/fulfill`,
        { secrets: ["Delivered"] },
        login.cookie,
      )
    ).status,
    409,
  );
  assert.equal(
    (
      await req(
        `/seller/items/${item.id}/fulfill`,
        { secrets: ["Again"] },
        login.cookie,
      )
    ).status,
    409,
  );
  const held = await req(
    "/seller/withdrawals",
    { ...w, idempotency: randomUUID() },
    login.cookie,
  );
  assert.equal(held.status, 201);
  settleSellerRevenue(store, rawOrder, true);
  assert.equal(owner.balance, 93000);
  assert.equal(
    store.db.seller_withdrawals.find((w) => w.id === held.body.id).status,
    "cancelled",
  );
  settleSellerRevenue(store, rawOrder, true);
  assert.equal(owner.balance, 93000);
  owner.balance = 1000;
  const bankOrder = store.db.orders.find((o) => o.id === pending.body.id);
  settleSellerRevenue(store, bankOrder, true);
  assert.equal(owner.balance, 0);
  assert.equal(owner.seller_debt, 92000);
  // This sixth withdrawal attempt in the same window is throttled before the
  // business handler. Check the debt rule directly as well, without weakening
  // the production request budget or dropping coverage of the ledger rule.
  assert.equal(
    (
      await req(
        "/seller/withdrawals",
        { ...w, idempotency: randomUUID() },
        login.cookie,
      )
    ).status,
    429,
  );
  await assert.rejects(
    createSellers(store).command(seller.id, 'withdraw', { ...w, idempotency: randomUUID() }),
    error => error.status === 409,
  );
  const next = await req("/orders", orderPayload, buyer.cookie);
  assert.equal(next.status, 201);
  mature(store.db.orders.find((o) => o.id === next.body.id));
  assert.equal(owner.seller_debt, 2000);
  assert.equal(owner.balance, 0);
  const overview = await req("/seller/overview", null, login.cookie);
  assert.ok(overview.body.products.every((p) => p.seller_id === seller.id));
  assert.ok(!JSON.stringify(overview.body).includes("password_hash"));
  const publicProduct = store.products().find((p) => p.id === product.id);
  assert.equal(publicProduct.seller.name, "Seller Test");
  assert.equal(publicProduct.seller.email, undefined);
  const acceptedAt = owner.seller_terms_accepted_at;
  assert.equal(
    (
      await req(
        "/seller/profile/name",
        { name: "Seller renamed" },
        login.cookie,
      )
    ).status,
    200,
  );
  assert.equal(owner.seller_terms_accepted_at, acceptedAt);
  assert.equal(owner.seller_name, 'Seller Test', 'submission must not rename the storefront');
  const nameRequest = (await req('/seller/overview', null, login.cookie)).body.name_request;
  assert.equal(nameRequest.requested_name, 'Seller renamed');
  assert.equal(nameRequest.status, 'pending');
  assert.equal((await req('/seller/profile/name', { name: 'Seller renamed' }, login.cookie)).body.id, nameRequest.id);
  assert.equal((await req('/seller/profile/name', { name: 'Another name' }, login.cookie)).status, 409);
  assert.equal((await req('/seller/profile', { ...profile, name: 'Bypass approval' }, login.cookie)).status, 409);
  const reviewPath = `/admin/sellers/name-requests/${nameRequest.id}`;
  assert.equal((await req(reviewPath, { status: 'approved' }, login.cookie)).status, 403);
  assert.equal((await req(reviewPath, { status: 'approved' }, buyer.cookie)).status, 403);
  assert.ok((await req('/admin/sellers', null, admin.cookie)).body.name_requests.some(r => r.id === nameRequest.id));
  assert.equal((await req(reviewPath, { status: 'rejected', reason: 'Tên chưa phù hợp' }, admin.cookie)).status, 200);
  assert.equal(owner.seller_name, 'Seller Test');
  assert.equal((await req('/seller/overview', null, login.cookie)).body.name_request.status, 'rejected');
  assert.equal((await req(reviewPath, { status: 'approved' }, admin.cookie)).status, 409);
  const second = await req('/seller/profile/name', { name: 'Approved storefront' }, login.cookie);
  assert.equal(second.status, 200);
  assert.equal((await req(`/admin/sellers/name-requests/${second.body.id}`, { status: 'approved' }, admin.cookie)).status, 200);
  assert.equal(owner.seller_name, 'Approved storefront');
  assert.equal(store.products().find(p => p.id === product.id).seller.name, 'Approved storefront');
  assert.equal(owner.seller_terms_accepted_at, acceptedAt);
  assert.ok(store.db.notifications.some(n => n.id === `seller-name:${second.body.id}` && n.user_id === seller.id));
  assert.equal(
    (
      await req(
        `/seller/products/${foreign.id}/visibility`,
        { active: false },
        login.cookie,
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await req(
        `/seller/products/${product.id}/visibility`,
        { active: false },
        login.cookie,
      )
    ).status,
    200,
  );
  assert.equal(product.active, false);
  await req(
    `/seller/products/${product.id}/visibility`,
    { active: true },
    login.cookie,
  );
  store.db.users.find((u) => u.email === "student@keynest.local").balance =
    1000000;
  const escrow = await req("/orders", orderPayload, buyer.cookie);
  assert.equal(escrow.status, 201);
  const escrowOrder = store.db.orders.find((o) => o.id === escrow.body.id),
    escrowItem = escrowOrder.items[0];
  const outsider = store.register(
    "outsider-seller@example.test",
    "Outsider123!",
    "Outsider",
  );
  const outsiderLogin = await req("/auth/login", {
    email: outsider.email,
    password: "Outsider123!",
  });
  assert.equal(
    (await req(`/order-chat/${escrowItem.id}`, null, outsiderLogin.cookie))
      .status,
    403,
  );
  const buyerChat = (await req(`/order-chat/${escrowItem.id}`, null, buyer.cookie)).body;
  assert.equal(buyerChat.viewer_role, 'customer');
  assert.equal(buyerChat.can_message, true);
  const sellerChat = (await req(`/order-chat/${escrowItem.id}`, null, login.cookie)).body;
  assert.equal(sellerChat.viewer_role, 'seller');
  assert.equal(sellerChat.can_message, true);
  const adminChat = (await req(`/order-chat/${escrowItem.id}`, null, admin.cookie)).body;
  assert.equal(adminChat.can_message, false);
  assert.equal(adminChat.viewer_role, 'admin');
  const deniedMessage = await req(`/order-chat/${escrowItem.id}`, { action: 'message', body: 'Admin test', request_id: randomUUID() }, admin.cookie);
  assert.equal(deniedMessage.status, 403);
  const buyerProfile = store.db.users.find(u => u.id === escrowOrder.user_id);
  const originalRole = buyerProfile.role;
  buyerProfile.role = 'admin';
  try {
    const adminBuyer = (await req(`/order-chat/${escrowItem.id}`, null, buyer.cookie)).body;
    assert.equal(adminBuyer.can_message, true);
    assert.equal(adminBuyer.can_request, true);
    assert.equal(adminBuyer.viewer_role, 'customer');
    const sent = await req(`/order-chat/${escrowItem.id}`, { action: 'message', body: 'Admin purchasing as a customer', request_id: randomUUID() }, buyer.cookie);
    assert.equal(sent.status, 200);
    assert.equal(sent.body.messages.at(-1).role, 'customer');
  } finally {
    buyerProfile.role = originalRole;
    store.db.seller_chat_messages = store.db.seller_chat_messages.filter(m => m.body !== 'Admin purchasing as a customer');
  }
  const message = {
    action: "message",
    body: "Can you check my order?",
    request_id: randomUUID(),
  };
  assert.equal(
    (await req(`/order-chat/${escrowItem.id}`, message, buyer.cookie)).status,
    200,
  );
  assert.equal(
    (await req(`/order-chat/${escrowItem.id}`, message, buyer.cookie)).status,
    200,
  );
  assert.equal(
    (await req(`/order-chat/${escrowItem.id}`, null, login.cookie)).body
      .messages.length,
    1,
  );
  assert.equal((await req(`/order-chat/${escrowItem.id}`, { action: 'request', body: 'Observer cannot request a refund' }, admin.cookie)).status, 409);
  buyerProfile.role = 'admin';
  try {
    assert.equal((await req(`/order-chat/${escrowItem.id}`, { action: 'request', body: 'Product delivery needs a refund review' }, buyer.cookie)).status, 200);
    const inbox = (await req('/notifications?page_size=1', null, login.cookie)).body;
    assert.equal(inbox.unread_order_count, inbox.unread_chat_count + 1);
    const notice = store.db.notifications.find(n => n.id === `seller-refund:${escrowItem.id}`);
    assert.equal(notice.user_id, escrowItem.seller_id);
    assert.equal(notice.href, '/seller?tab=sales');
  } finally {
    buyerProfile.role = originalRole;
  }
  assert.equal(
    (
      await req(
        `/order-chat/${escrowItem.id}`,
        { action: "agree" },
        buyer.cookie,
      )
    ).status,
    403,
  );
  const beforeHold = owner.balance;
  mature(escrowOrder);
  assert.equal(owner.balance, beforeHold);
  const escrowOverview = await req("/seller/overview", null, login.cookie);
  assert.ok(escrowOverview.body.held >= 90000);
  assert.equal(
    escrowOverview.body.sales.find((s) => s.id === escrowItem.id).seller_frozen,
    true,
  );
  assert.equal(
    (
      await req(
        `/order-chat/${escrowItem.id}`,
        { action: "reject", body: "Seller cannot unfreeze their own payout" },
        login.cookie,
      )
    ).status,
    403,
  );
  const buyerUser = store.db.users.find((u) => u.id === escrowOrder.user_id),
    beforeRefund = buyerUser.balance;
  // Actor identity must come from the authenticated session, never JSON fields.
  for (const field of ['p_actor', 'seller_id', 'user_id', 'role']) {
    const forged = await req(`/order-chat/${escrowItem.id}`, {
      action: 'agree', [field]: field === 'role' ? 'seller' : escrowItem.seller_id,
    }, buyer.cookie);
    assert.equal(forged.status, 400);
    assert.equal(buyerUser.balance, beforeRefund);
    assert.equal(store.db.seller_disputes.find(d => d.item_id === escrowItem.id).status, 'open');
  }
  // Hiding admin controls in the UI is not authorization: call every privileged
  // action directly with both conversation participants' valid sessions.
  for (const cookie of [buyer.cookie, login.cookie]) {
    for (const action of ['refund', 'reject']) {
      assert.equal((await req(`/order-chat/${escrowItem.id}`, {
        action, body: 'Participant attempts to resolve their own dispute',
      }, cookie)).status, 403);
      assert.equal(buyerUser.balance, beforeRefund);
      assert.equal(owner.balance, beforeHold);
      assert.equal(store.db.seller_disputes.find(d => d.order_id === escrowOrder.id).status, 'open');
    }
  }
  assert.equal(
    (
      await req(
        `/order-chat/${escrowItem.id}`,
        { action: "agree" },
        login.cookie,
      )
    ).status,
    200,
  );
  assert.equal(buyerUser.balance, beforeRefund + escrowOrder.total);
  for (const cookie of [buyer.cookie, login.cookie]) {
    assert.equal((await req(`/order-chat/${escrowItem.id}`, { action: 'agree' }, cookie)).status, 409);
    assert.equal((await req(`/order-chat/${escrowItem.id}`, {
      action: 'request', body: 'Try to request a second refund for the same product',
    }, cookie)).status, 409);
    assert.equal(buyerUser.balance, beforeRefund + escrowOrder.total);
  }
  assert.equal(owner.balance, beforeHold);
  assert.equal(
    (
      await req(
        `/order-chat/${escrowItem.id}`,
        { action: "refund", body: "Repeated refund must not credit again" },
        admin.cookie,
      )
    ).status,
    409,
  );
  settleSellerRevenue(store, escrowOrder);
  assert.equal(owner.balance, beforeHold);
  await req(
    "/admin/sellers/role",
    { user_id: seller.id, role: "customer" },
    admin.cookie,
  );
  assert.equal(product.active, false);
  assert.equal((await req("/seller/overview", null, login.cookie)).status, 403);
  await createSellers(store).command(
    store.db.users.find((u) => u.role === "admin").id,
    "fee",
    { fee_bps: 700 },
  );
});
