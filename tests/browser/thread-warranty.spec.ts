import { test, expect } from "@playwright/test";
import type { Page, WebSocketRoute } from "@playwright/test";
import { SELLER_TERMS_VERSION } from "../../shared/seller-terms.js";

async function threadPage(page: Page, seller: boolean) {
  expect((await (await page.request.get("/api/health")).json()).mode).toBe(
    "demo",
  );
  const id = crypto.randomUUID(),
    now = new Date().toISOString(),
    actor = crypto.randomUUID(),
    peer = seller ? "Minh Anh" : "Deno Shop";
  const make = (name: string, status: string) => ({
    id: crypto.randomUUID(),
    order_id: crypto.randomUUID(),
    order_number: `KN-${crypto.randomUUID().slice(0, 12)}`,
    name,
    quantity: 1,
    amount: 10000,
    warranty_days: status === "none" ? 0 : 30,
    warranty_status: status,
    warranty_expires_at:
      status === "none"
        ? null
        : new Date(
            Date.now() + (status === "expired" ? -1 : 1) * 86400000,
          ).toISOString(),
    can_request: status === "active",
    can_refund: status === "active",
    dispute: null,
  });
  const items = [
    make("Steam Global", "active"),
    make("Tài khoản phần mềm", "active"),
    make("Sản phẩm hết hạn", "expired"),
    make("Sản phẩm không bảo hành", "none"),
  ];
  const event = {
    id: crypto.randomUUID(),
    role: "system",
    kind: "purchase",
    sender_role: "customer",
    body: "Đã mua hàng · KN-THREAD",
    created_at: now,
    payload: {
      order_number: "KN-THREAD",
      items: items.map((item) => ({
        id: item.id,
        name: item.name,
        quantity: item.quantity,
        amount: item.amount,
        order_number: item.order_number,
      })),
    },
  };
  let conversation = {
    id,
    name: "Tư vấn & hỗ trợ đơn hàng",
    seller_name: "Deno Shop",
    viewer_role: seller ? "seller" : "customer",
    can_message: true,
    can_request: false,
    can_seller_refund: false,
    dispute: null,
    participants: {
      customer: { name: "Minh Anh" },
      seller: { name: "Deno Shop" },
    },
    items,
    messages: [
      {
        id: crypto.randomUUID(),
        role: seller ? "customer" : "seller",
        kind: "message",
        body: "Trao đổi trước khi mua vẫn ở đây",
        created_at: now,
      },
      event,
    ],
  };
  const refunds: any[] = [],
    receipts: string[][] = [];
  let fail = false;
  await page.addInitScript(() =>
    localStorage.setItem("kn-academic-notice-dismissed-v1", "1"),
  );
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname.slice(4),
      json = (data: unknown) => route.fulfill({ json: data });
    if (path === "/me")
      return json({
        id: actor,
        name: seller ? "Deno Shop" : "Minh Anh",
        role: seller ? "seller" : "customer",
        balance: 0,
        seller_terms_version: SELLER_TERMS_VERSION,
      });
    if (path === "/auth/refresh") return json({ ok: true });
    if (path === "/config") return json({ mode: "demo" });
    if (
      ["/products", "/categories", "/announcements", "/banners"].includes(path)
    )
      return json([]);
    if (path === "/notifications")
      return json({
        items: [],
        unread_count: 0,
        page: 1,
        pages: 0,
        total: 0,
        thread_chat_unread: { [id]: 1 },
      });
    if (path === "/thread-chat")
      return json({
        kind: "thread",
        items: [
          {
            id,
            name: conversation.name,
            peer_name: peer,
            preview: "Đã mua hàng",
            updated_at: now,
          },
        ],
        page: 1,
        pages: 1,
        total: 1,
      });
    if (path === "/chat/live-ticket")
      return route.request().postDataJSON().topic === "inbox"
        ? route.fulfill({ status: 403, json: { error: "Controlled fixture" } })
        : json({ ticket: "thread-warranty-preview", initial: conversation });
    if (path === `/thread-chat/${id}/read`) {
      receipts.push(route.request().postDataJSON().message_ids);
      return json({ ok: true });
    }
    if (path === `/thread-chat/${id}/refunds`) {
      const input = route.request().postDataJSON();
      refunds.push(input);
      if (fail) {
        fail = false;
        return route.fulfill({
          status: 409,
          json: {
            error: "Sản phẩm đang được kiểm tra. Thử lại với cùng mã xác nhận.",
          },
        });
      }
      conversation = {
        ...conversation,
        items: conversation.items.map((item) =>
          input.item_ids.includes(item.id)
            ? {
                ...item,
                can_refund: false,
                can_request: false,
                warranty_status: seller ? "refunded" : item.warranty_status,
              }
            : item,
        ),
        messages: [
          ...conversation.messages,
          {
            id: crypto.randomUUID(),
            role: "system",
            kind: seller ? "refund" : "request",
            sender_role: seller ? "seller" : "customer",
            body: seller
              ? "Đã hoàn tiền vào ví người mua"
              : "Yêu cầu hoàn tiền sản phẩm",
            created_at: now,
            payload: {
              order_number: "KN-THREAD",
              items: input.item_ids.map((id: string) =>
                items.find((item) => item.id === id)!,
              ),
            },
          },
        ],
      };
      return json(conversation);
    }
    return route.fallback();
  });
  let live: WebSocketRoute | undefined;
  await page.routeWebSocket("**/api/chat/live", socket => {live=socket;socket.send(JSON.stringify({type:'ready'}));});
  await page.goto(`/messages?thread=${id}`);
  const frame = page.locator(".order-chat-modal");
  await expect(frame.getByRole("log").getByLabel('Đơn hàng đã mua')).toContainText('KN-THREAD');
  return {
    frame,
    items,
    refunds,
    receipts,
    incomingRefund(sender_role:string,body:string){const id=crypto.randomUUID();conversation={...conversation,messages:[...conversation.messages,{...event,id,kind:'refund',sender_role,body,payload:{...event.payload,items:event.payload.items.slice(0,1)}}]};live!.send(JSON.stringify({type:'snapshot',data:conversation}));return id;},
    failNext: () => {
      fail = true;
    },
  };
}
test('refund bubbles show the seller for buyers and preserve KEYNEST identity for admin decisions',async({page},info)=>{
  await page.setViewportSize({width:390,height:844});
  const f=await threadPage(page,false);
  const sellerId=f.incomingRefund('seller','Đã hoàn tiền vào ví người mua');
  const seller=f.frame.locator(`[data-message-id="${sellerId}"]`);
  await expect(seller.locator('.chat-message-content > strong')).toContainText('Deno Shop');
  await expect(seller.locator('.chat-message-avatar')).toHaveText('DS');
  await expect(seller).not.toHaveClass(/chat-message-own/);
  await expect(seller).toHaveAttribute('data-chat-incoming','true');
  await page.screenshot({path:info.outputPath('thread-refund-from-seller-mobile.png')});
  const adminId=f.incomingRefund('admin','KEYNEST đã xử lý hoàn tiền');
  const admin=f.frame.locator(`[data-message-id="${adminId}"]`);
  await expect(admin.locator('.chat-message-content > strong')).toContainText('KEYNEST hỗ trợ');
  await expect(admin.locator('.chat-message-content > strong')).not.toContainText('Deno Shop');
  await expect(admin).not.toHaveClass(/chat-message-own/);
});
for (const seller of [false, true]) for (const width of [1440, 390, 360]) {
test(`shared warranty selection and atomic retry for ${seller ? "seller" : "buyer"} at ${width}px`, async ({ browser }, info) => {
      const page = await browser.newPage({
        viewport: { width, height: width === 360 ? 640 : 900 },
      });
      try {
        const f = await threadPage(page, seller),
          { frame } = f;
        await expect(frame.getByRole("log")).toContainText(
          "Trao đổi trước khi mua vẫn ở đây",
        );
        await expect(frame.getByRole("log")).toContainText("Hết bảo hành");
        const purchase=frame.locator('.chat-message-event:has(.is-purchase)');
        await expect(purchase.locator('.chat-message-content > strong')).toContainText('Minh Anh');
        await expect(purchase.locator('.chat-message-avatar')).toHaveText('MA');
        if(seller)await expect(purchase).not.toHaveClass(/chat-message-own/);else await expect(purchase).toHaveClass(/chat-message-own/);
        await expect(purchase).toHaveCSS('flex-direction',seller?'row':'row-reverse');
        expect(await frame.getByRole('log').evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
        await page.screenshot({path:info.outputPath(`thread-purchase-${seller?'seller':'buyer'}-${width}.png`)});
        await frame
          .getByRole("button", { name: "Đơn hàng & bảo hành", exact: true })
          .click();
        const orders = frame.getByRole("region", {
          name: "Đơn hàng & bảo hành",
        });
        await expect(orders).toContainText("Không bảo hành");
        await expect(orders).toContainText("Hết bảo hành");
        await orders
          .getByRole("button", {
            name: seller ? "Hoàn tiền" : "Yêu cầu hoàn tiền",
            exact: true,
          })
          .click();
        await expect(frame.getByRole("checkbox")).toHaveCount(2);
        for(const choice of await frame.locator('.thread-refund-choice').all()){
          const heading=(await choice.locator('.thread-refund-choice-heading').boundingBox())!,meta=(await choice.locator('.thread-refund-choice-meta').boundingBox())!,warranty=(await choice.locator('.thread-refund-choice-warranty').boundingBox())!;
          expect(meta.y-heading.y-heading.height).toBeGreaterThanOrEqual(10);
          expect(warranty.y-meta.y-meta.height).toBeGreaterThanOrEqual(10);
          expect(await choice.evaluate(el=>el.scrollWidth<=el.clientWidth+1)).toBe(true);
        }
        await expect(frame.locator(".thread-refund-form")).not.toContainText(
          "Sản phẩm hết hạn",
        );
        const confirm = frame.getByRole("button", {
          name: seller ? "Xác nhận hoàn tiền" : "Gửi yêu cầu",
          exact: true,
        });
        await expect(confirm).toBeDisabled();
        for (const box of await frame.getByRole("checkbox").all())
          await box.check();
        await frame
          .getByRole("textbox", {
            name: seller ? "Lý do hoàn tiền" : "Lý do yêu cầu",
            exact: true,
          })
          .fill("Hai sản phẩm đã chọn gặp lỗi và cần được hỗ trợ.");
        await expect(frame.locator(".thread-refund-total")).toContainText(
          "20.000",
        );
        await expect(confirm).toBeEnabled();
        await frame.getByRole('button',{name:'Quay lại chat',exact:true}).click();
        await expect(frame.getByRole('log')).toBeVisible();
        await frame.locator('.order-chat-help-bar').getByRole('button',{name:seller?'Hoàn tiền cho người mua':'Yêu cầu hoàn tiền',exact:true}).click();
        await expect(frame.getByRole('checkbox').first()).toBeChecked();
        await expect(frame.getByRole('textbox',{name:seller?'Lý do hoàn tiền':'Lý do yêu cầu',exact:true})).toHaveValue('Hai sản phẩm đã chọn gặp lỗi và cần được hỗ trợ.');
        expect(
          await frame.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
        ).toBe(true);
        const box = (await confirm.boundingBox())!;
        expect(box.height).toBeGreaterThanOrEqual(44);
        expect(box.y + box.height).toBeLessThanOrEqual(
          page.viewportSize()!.height,
        );
        await page.screenshot({
          path: info.outputPath(
            `thread-refund-${seller ? "seller" : "buyer"}-${width}.png`,
          ),
        });
        f.failNext();
        await confirm.click();
        await expect(frame.getByRole("alert")).toContainText("Thử lại");
        await expect(frame.getByRole("checkbox").first()).toBeChecked();
        await confirm.click();
        expect(f.refunds).toHaveLength(2);
        expect(f.refunds[1]).toEqual(f.refunds[0]);
        expect(new Set(f.refunds[0].item_ids)).toEqual(
          new Set(f.items.slice(0, 2).map((item) => item.id)),
        );
        await expect(frame.getByRole("log")).toContainText(
          seller
            ? "Đã hoàn tiền vào ví người mua"
            : "Yêu cầu hoàn tiền sản phẩm",
        );
        const outcome=frame.locator(`.chat-message-event:has(.is-${seller?'refund':'request'})`);
        await expect(outcome).toHaveClass(/chat-message-own/);
        await expect(outcome.locator('.chat-message-content > strong')).toContainText(seller?'Deno Shop':'Minh Anh');
        await page.screenshot({path:info.outputPath(`thread-outcome-${seller?'seller':'buyer'}-${width}.png`)});
      } finally {
        await page.close();
      }
});
}
