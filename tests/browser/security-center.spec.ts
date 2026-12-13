import { test, expect } from "@playwright/test";
import { createPasswordTransport } from "../../server/password-transport.js";
import { ipBlockedPage } from "../../shared/ip-blocked-page.js";

test("admin manually bans and unbans IPs with confirmation, private reason, self-ban protection and responsive dialogs", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fixture(page, true);
  let ban: {
    id: string;
    ip: string;
    reason: string;
    expires_at: string | null;
    created_at: string;
  } | null = null;
  let writes = 0,
    deletes = 0;
  const access = () => ({
    ready: true,
    unavailable: false,
    current_ip: "2001:db8::10",
    active_count: ban ? 1 : 0,
  });
  await page.route("**/api/admin/security?*", (route) =>
    route.fulfill({
      json: {
        settings: {
          password_expiry_enabled: true,
          password_max_age_days: 1,
          ids_email_enabled: true,
          ids_threshold: 20,
          ids_window_seconds: 300,
          ids_email_cooldown_minutes: 60,
        },
        incidents: [
          {
            id: "incident",
            ip: "2001:db8:1234:5678:abcd:ef01:2345:6789",
            status: "open",
            score: 342,
            event_count: 342,
            signals: { rate_limit: 342 },
            rule_ids: [],
            first_seen: new Date().toISOString(),
            last_seen: new Date().toISOString(),
            window_started: new Date().toISOString(),
            ban,
          },
        ],
        total: 1,
        page: 1,
        demo: false,
        mail_configured: true,
        alerts: [],
        events: [],
        ip_access: access(),
        collector: {
          pending: 0,
          dropped: 0,
          last_flush: null,
          unavailable: false,
          waf_connected: true,
          socket_enabled: true,
        },
      },
    }),
  );
  await page.route("**/api/admin/security/ip-bans**", async (route) => {
    if (route.request().method() === "POST") {
      writes++;
      const input = route.request().postDataJSON();
      expect(input.duration_minutes).toBe(1440);
      ban = {
        id: "11111111-1111-4111-8111-111111111111",
        ...input,
        expires_at: new Date(Date.now() + 86400000).toISOString(),
        created_at: new Date().toISOString(),
      };
      await new Promise((resolve) => setTimeout(resolve, 150));
      return route.fulfill({ json: { ok: true, ban } });
    }
    if (route.request().method() === "DELETE") {
      deletes++;
      if (deletes === 1)
        return route.fulfill({
          status: 503,
          json: {
            error: "Chưa cập nhật được danh sách chặn IP. Vui lòng thử lại.",
          },
        });
      ban = null;
      return route.fulfill({ json: { ok: true } });
    }
    return route.fulfill({
      json: {
        ...access(),
        bans: ban ? [ban] : [],
        total: ban ? 1 : 0,
        page: 1,
      },
    });
  });
  await page.goto("/admin?tab=security");
  const security = page.locator(".security-center");
  await security
    .getByRole("table")
    .getByRole("button", { name: "Chặn IP", exact: true })
    .click();
  const modal = page.getByRole("dialog", { name: "Chặn địa chỉ IP" });
  await expect(modal.getByLabel("Địa chỉ IP", { exact: true })).toHaveValue(
    "2001:db8:1234:5678:abcd:ef01:2345:6789",
  );
  await modal.getByLabel("Thời hạn chặn").selectOption("1440");
  await modal
    .getByLabel("Lý do chặn")
    .fill("Gửi nhiều yêu cầu liên tục sau khi bị giới hạn.");
  await modal.screenshot({
    path: ".data/security-changes/ip-ban-dialog-mobile.png",
    animations: "disabled",
  });
  const submit = modal.getByRole("button", { name: "Xác nhận chặn IP" });
  await submit.click();
  await expect(modal).toHaveCount(0);
  expect(writes).toBe(1);
  await expect(security.locator(".security-banned-badge")).toBeVisible();
  await expect(
    security.getByText("Gửi nhiều yêu cầu liên tục sau khi bị giới hạn.", {
      exact: true,
    }),
  ).toBeVisible();
  for (const width of [320, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
  }
  await security.screenshot({
    path: ".data/security-changes/ip-ban-admin-desktop.png",
    animations: "disabled",
  });
  await security
    .getByRole("table")
    .getByRole("button", { name: "Bỏ chặn", exact: true })
    .click();
  const unban = page.getByRole("dialog", { name: "Cho phép truy cập lại" });
  await unban.getByRole("button", { name: "Hủy", exact: true }).click();
  expect(deletes).toBe(0);
  await security
    .getByRole("table")
    .getByRole("button", { name: "Bỏ chặn", exact: true })
    .click();
  await unban.getByRole("button", { name: "Xác nhận bỏ chặn" }).click();
  await expect(unban.getByRole("alert")).toContainText("Chưa cập nhật");
  await unban.getByRole("button", { name: "Xác nhận bỏ chặn" }).click();
  await expect(unban).toHaveCount(0);
  await expect(security.getByText("Chưa có IP nào đang bị chặn")).toBeVisible();
  await security
    .locator(".security-bans")
    .getByRole("button", { name: "Chặn IP", exact: true })
    .click();
  await modal.getByLabel("Địa chỉ IP", { exact: true }).fill("2001:db8::10");
  await expect(
    modal.getByRole("button", { name: "Xác nhận chặn IP" }),
  ).toBeDisabled();
  await expect(modal.getByRole("alert")).toContainText("IP bạn đang dùng");
  await page.keyboard.press("Escape");
  await expect(modal).toHaveCount(0);
});

test("an existing banned IPv6 row has a visible unban action even with the ban list collapsed and stays readable across sizes", async ({
  page,
}) => {
  await fixture(page, true);
  let blocked = true,
    deletes = 0;
  const now = new Date().toISOString();
  const ban = {
    id: "11111111-1111-4111-8111-111111111111",
    ip: "2001:db8:2e40:2f07:b962:9f84:c922:3fb5",
    reason: "Dò đường dẫn nhạy cảm liên tục.",
    expires_at: null,
    created_at: now,
  };
  const access = () => ({
    ready: true,
    unavailable: false,
    current_ip: "2001:db8::10",
    active_count: blocked ? 1 : 0,
  });
  const base = {
    first_seen: now,
    last_seen: now,
    window_started: now,
    rule_ids: [],
    ban: null,
  };
  await page.route("**/api/admin/security?*", (route) =>
    route.fulfill({
      json: {
        settings: {
          password_expiry_enabled: true,
          password_max_age_days: 1,
          ids_email_enabled: true,
          ids_threshold: 20,
          ids_window_seconds: 300,
          ids_email_cooldown_minutes: 60,
        },
        incidents: [
          {
            ...base,
            id: "banned-row",
            ip: ban.ip,
            score: 6,
            event_count: 1,
            signals: { waf_match: 1 },
            rule_ids: [930120, 932160, 949110],
            status: "watching",
            ban: blocked ? ban : null,
          },
          {
            ...base,
            id: "watching-row",
            ip: "192.0.2.44",
            score: 2,
            event_count: 2,
            signals: { rate_limit: 2 },
            status: "watching",
          },
          {
            ...base,
            id: "open-row",
            ip: "2001:db8:1111:2222:3333:4444:5555:6666",
            score: 28,
            event_count: 7,
            signals: { permission_denied: 4, auth_failure: 3 },
            status: "open",
          },
        ],
        total: 3,
        page: 1,
        demo: false,
        mail_configured: true,
        alerts: [],
        events: [],
        ip_access: access(),
        collector: {
          pending: 0,
          dropped: 0,
          last_flush: now,
          unavailable: false,
          waf_connected: true,
          socket_enabled: true,
        },
      },
    }),
  );
  await page.route("**/api/admin/security/ip-bans**", async (route) => {
    if (route.request().method() === "DELETE") {
      deletes++;
      blocked = false;
      return route.fulfill({ json: { ok: true } });
    }
    return route.fulfill({
      json: {
        ...access(),
        bans: blocked ? [ban] : [],
        total: blocked ? 1 : 0,
        page: 1,
      },
    });
  });
  await page.goto("/admin?tab=security");
  const security = page.locator(".security-center");
  await security.getByRole("button", { name: "Thu gọn", exact: true }).click();
  const row = security.getByRole("row").filter({ hasText: ban.ip });
  await expect(row.locator(".security-banned-badge")).toHaveText("Đang chặn");
  await expect(
    row.getByRole("button", { name: "Bỏ chặn", exact: true }),
  ).toBeEnabled();
  await expect(
    row.getByRole("button", { name: "Đang chặn", exact: true }),
  ).toHaveCount(0);
  await expect(row.locator(".security-ip-ban-expiry")).toContainText(
    "Đến khi bỏ chặn",
  );
  for (const width of [320, 390, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
    const ip = await row.locator("code").boundingBox(),
      container = await row.boundingBox();
    expect(
      ip &&
        container &&
        ip.x >= container.x &&
        ip.x + ip.width <= container.x + container.width,
    ).toBeTruthy();
    if ([390, 1440].includes(width))
      await security
        .locator(".security-table-wrap")
        .screenshot({
          path: `.data/security-changes/ids-rows-${width}.png`,
          animations: "disabled",
        });
  }
  await row.getByRole("button", { name: "Bỏ chặn", exact: true }).click();
  const modal = page.getByRole("dialog", { name: "Cho phép truy cập lại" });
  await expect(modal.getByText(ban.ip, { exact: true })).toBeVisible();
  await modal.getByRole("button", { name: "Xác nhận bỏ chặn" }).click();
  await expect(modal).toHaveCount(0);
  await expect(
    row.getByRole("button", { name: "Chặn IP", exact: true }),
  ).toBeEnabled();
  await expect(row.locator(".security-banned-badge")).toHaveCount(0);
  expect(deletes).toBe(1);
});

test("ban responses replace the active app and dialogs with a private accessible blocked screen; origin HTML works without JS", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fixture(page);
  await page.addInitScript(() =>
    localStorage.removeItem("kn-academic-notice-dismissed-v1"),
  );
  await page.route("**/api/products", (route) =>
    route.fulfill({
      status: 403,
      json: {
        code: "IP_BANNED",
        error: "Blocked",
        expires_at: "2027-01-01T00:00:00Z",
        reason: "SERVER_PRIVATE_REASON",
      },
    }),
  );
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "Kết nối này đã bị chặn" }),
  ).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByText("SERVER_PRIVATE_REASON")).toHaveCount(0);
  await expect(page.locator(".header-main")).toHaveCount(0);
  await expect(
    page.getByRole("link", { name: "Thử truy cập lại" }),
  ).toHaveAttribute("href", "/");
  await expect(page.getByText("01/01/2027", { exact: false })).toBeVisible();
  await page.screenshot({
    path: ".data/security-changes/ip-blocked-mobile.png",
    animations: "disabled",
  });
  for (const width of [320, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
    ).toBe(true);
  }
  await page.screenshot({
    path: ".data/security-changes/ip-blocked-desktop.png",
    animations: "disabled",
  });
  await page.route("**/origin-blocked-fixture", (route) =>
    route.fulfill({
      status: 403,
      contentType: "text/html",
      body: ipBlockedPage(null, true),
    }),
  );
  await page.goto("/origin-blocked-fixture");
  await expect(
    page.getByRole("heading", { name: "Kết nối này đã bị chặn" }),
  ).toBeVisible();
  await expect(
    page.getByText("Cần quản trị viên xem xét", { exact: true }),
  ).toBeVisible();
  expect(await page.locator("script").count()).toBe(0);
});

async function fixture(page: import("@playwright/test").Page, admin = false) {
  const transport = createPasswordTransport("ab".repeat(32));
  await page.addInitScript(() =>
    localStorage.setItem("kn-academic-notice-dismissed-v1", "1"),
  );
  const user = {
    id: "security-user",
    name: "Security Member",
    email: "security@example.test",
    role: admin ? "admin" : "customer",
    balance: 0,
    password_expired: !admin,
    password_expires_at: null,
  };
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/auth/password-key")
      return route.fulfill({ json: transport.publicKey() });
    if (path === "/api/region")
      return route.fulfill({ json: { allowed: true } });
    if (path === "/api/config")
      return route.fulfill({
        json: { mode: "demo", captcha: { enabled: false } },
      });
    if (path === "/api/auth/refresh") return route.fulfill({ json: {} });
    if (path === "/api/me") return route.fulfill({ json: user });
    if (path === "/api/cart")
      return route.fulfill({ json: { user_id: user.id, items: [] } });
    if (path === "/api/wallet")
      return route.fulfill({ json: { balance: 0, ledger: [] } });
    if (path === "/api/notifications")
      return route.fulfill({ json: { items: [], unread: 0 } });
    if (path === "/api/admin/overview")
      return route.fulfill({
        json: {
          products: [],
          users: [],
          orders: [],
          tickets: [],
          payments: [],
          audit: [],
          events: [],
          coupons: [],
        },
      });
    return route.fulfill({ json: [] });
  });
  return user;
}

test("expired password requires change before restoring account pages, retains input on failure and submits only once", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const user = await fixture(page);
  user.email = 'long-email-for-layout-check.security-member@example.test';
  let changes = 0;
  await page.route("**/api/me/password", (route) => {
    changes++;
    if (changes === 1)
      return route.fulfill({
        status: 400,
        json: { error: "Mật khẩu hiện tại không đúng." },
      });
    user.password_expired = false;
    return route.fulfill({ json: { message: "Đã cập nhật mật khẩu." } });
  });
  await page.goto("/orders");
  await expect(
    page.getByRole("heading", { name: "Đã đến lúc đổi mật khẩu" }),
  ).toBeVisible();
  const form = page.getByRole("form", { name: "Đổi mật khẩu" });
  const requirements = form.getByRole('list', { name: 'Yêu cầu mật khẩu mới' });
  await expect(requirements.getByRole('listitem', { name: /^Chưa đạt:/ })).toHaveCount(3);
  const newPassword = form.getByLabel('Mật khẩu mới', { exact: true });
  await newPassword.fill('lowercaseonly');
  await expect(requirements.getByRole('listitem', { name: 'Đã đạt: 10 ký tự trở lên', exact: true })).toHaveClass('met');
  await expect(requirements.getByRole('listitem', { name: /^Chưa đạt:/ })).toHaveCount(2);
  await newPassword.fill('MixedCaseOnly');
  await expect(requirements.getByRole('listitem', { name: 'Đã đạt: Chữ hoa & thường', exact: true })).toHaveClass('met');
  await expect(requirements.getByRole('listitem', { name: 'Chưa đạt: Có chữ số', exact: true })).toBeVisible();
  await newPassword.fill('MixedCase123!');
  await expect(requirements.locator('.met')).toHaveCount(3);
  await newPassword.clear();
  await expect(requirements.locator('.met')).toHaveCount(0);
  await expect(page.locator('.password-expired-account')).toContainText(user.email);
  for (const width of [1440, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 1000 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await expect(form.getByLabel('Mật khẩu mới', { exact: true })).toBeVisible();
    const fieldWidth = await form.getByLabel('Mật khẩu mới', { exact: true }).evaluate(input => input.getBoundingClientRect().width);
    expect(fieldWidth).toBeGreaterThan(200);
    if (width === 1440 || width === 390) await page.screenshot({
      path: `.data/security-changes/password-expired-${width === 1440 ? 'desktop' : 'mobile'}-ready.png`,
      fullPage: true, animations: 'disabled',
    });
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await form
    .getByLabel("Mật khẩu hiện tại", { exact: true })
    .fill("CurrentPassword123!");
  await form
    .getByLabel("Mật khẩu mới", { exact: true })
    .fill("ChangedPassword123!");
  await form
    .getByLabel("Nhập lại mật khẩu mới", { exact: true })
    .fill("ChangedPassword123!");
  await form.getByRole('button', { name: 'Hiện mật khẩu mới', exact: true }).click();
  await expect(form.getByLabel('Mật khẩu mới', { exact: true })).toHaveAttribute('type', 'text');
  await expect(form.getByLabel('Mật khẩu mới', { exact: true })).toHaveValue('ChangedPassword123!');
  await form.getByRole('button', { name: 'Ẩn mật khẩu mới', exact: true }).click();
  await expect(form.getByLabel('Mật khẩu mới', { exact: true })).toHaveAttribute('type', 'password');
  expect(changes).toBe(0);
  await form.getByRole("button", { name: "Cập nhật mật khẩu" }).click();
  await expect(form.getByRole("alert")).toContainText(
    "Mật khẩu hiện tại không đúng.",
  );
  await expect(form.getByLabel("Mật khẩu mới", { exact: true })).toHaveValue(
    "ChangedPassword123!",
  );
  await expect(requirements.locator('.met')).toHaveCount(3);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  await page.screenshot({
    path: ".data/security-changes/password-expired-mobile.png",
    animations: "disabled",
  });
  await form.getByRole("button", { name: "Cập nhật mật khẩu" }).click();
  await expect(form).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: "Đã đến lúc đổi mật khẩu" }),
  ).toHaveCount(0);
  expect(changes).toBe(2);
});

test("saving zero days immediately opens password change for the admin and rotation clears the prompt", async ({ page }) => {
  const user = await fixture(page, true);
  const settings = { password_expiry_enabled: true, password_max_age_days: 1, ids_email_enabled: true,
    ids_threshold: 20, ids_window_seconds: 300, ids_email_cooldown_minutes: 60 };
  let saves = 0, changes = 0;
  await page.route('**/api/admin/security**', route => {
    if (route.request().method() === 'PUT') {
      Object.assign(settings, route.request().postDataJSON());
      user.password_expired = settings.password_expiry_enabled && settings.password_max_age_days === 0;
      saves++;
      return route.fulfill({ json: { ok: true } });
    }
    return route.fulfill({ json: { settings, incidents: [], total: 0, page: 1, alerts: [], events: [],
      mail_configured: false, demo: true, collector: { pending: 0, dropped: 0, last_flush: null,
        unavailable: false, waf_connected: false, socket_enabled: false } } });
  });
  await page.route('**/api/me/password', route => {
    changes++;
    user.password_expired = false;
    user.password_expires_at = null;
    return route.fulfill({ json: { message: 'Đã cập nhật mật khẩu.' } });
  });
  await page.goto('/admin?tab=security');
  const security = page.locator('.security-center');
  await security.getByRole('button', { name: 'Chính sách', exact: true }).click();
  const age = page.getByLabel('Hạn mật khẩu (ngày)');
  await expect(age).toHaveAttribute('min', '0');
  await age.fill('0');
  await expect(page.getByText('0: yêu cầu đổi ngay một lần.', { exact: false })).toBeVisible();
  expect(saves).toBe(0);
  await page.getByRole('button', { name: 'Lưu chính sách', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Đã đến lúc đổi mật khẩu' })).toBeVisible();
  expect(saves).toBe(1);
  const form = page.getByRole('form', { name: 'Đổi mật khẩu' });
  await form.getByLabel('Mật khẩu hiện tại', { exact: true }).fill('CurrentPassword123!');
  await form.getByLabel('Mật khẩu mới', { exact: true }).fill('ChangedPassword123!');
  await form.getByLabel('Nhập lại mật khẩu mới', { exact: true }).fill('ChangedPassword123!');
  await form.getByRole('button', { name: 'Cập nhật mật khẩu', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Trung tâm bảo mật' })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Trung tâm bảo mật' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Đã đến lúc đổi mật khẩu' })).toHaveCount(0);
  expect(changes).toBe(1);
});

test("admin dashboard shows reasons and mail status, saves age settings and reviews an IP on mobile", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fixture(page, true);
  const incident = {
    id: "11111111-1111-4111-8111-111111111111",
    ip: "192.0.2.44",
    status: "open",
    score: 24,
    event_count: 6,
    signals: { auth_failure: 6 },
    rule_ids: [930120],
    first_seen: "2026-12-09T00:00:00Z",
    last_seen: "2026-12-09T00:01:00Z",
    window_started: "2026-12-09T00:00:00Z",
  };
  const settings = {
    password_expiry_enabled: true,
    password_max_age_days: 1,
    ids_email_enabled: true,
    ids_threshold: 20,
    ids_window_seconds: 300,
    ids_email_cooldown_minutes: 60,
  };
  let saved = 0,
    reviewed = 0;
  await page.route("**/api/admin/security**", (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/settings")) {
      Object.assign(settings, route.request().postDataJSON());
      saved++;
      return route.fulfill({ json: { ok: true } });
    }
    if (path.endsWith("/review")) {
      incident.status = "reviewed";
      reviewed++;
      return route.fulfill({ json: { ok: true } });
    }
    return route.fulfill({
      json: {
        settings,
        incidents: [incident],
        total: 1,
        page: 1,
        mail_configured: true,
        demo: false,
        collector: {
          pending: 0,
          dropped: 0,
          last_flush: incident.last_seen,
          unavailable: false,
          waf_connected: true,
          socket_enabled: true,
        },
        alerts: [
          {
            id: "mail",
            incident_id: incident.id,
            status: "sent",
            attempts: 1,
            last_error: null,
            created_at: incident.last_seen,
          },
        ],
        events: [
          {
            id: "nginx-event",
            incident_id: "another-incident",
            source: "nginx",
            kind: "rate_limit",
            route: "/nginx/api",
            count: 20,
            rule_ids: [],
            created_at: incident.last_seen,
          },
          {
            id: "event",
            incident_id: incident.id,
            source: "app",
            kind: "auth_failure",
            route: "/api/auth/*",
            count: 6,
            rule_ids: [],
            created_at: incident.last_seen,
          },
        ],
      },
    });
  });
  await page.goto("/admin?tab=security");
  await expect(
    page.getByRole("heading", { name: "Trung tâm bảo mật" }),
  ).toBeVisible();
  await expect(page.getByText("192.0.2.44", { exact: true })).toBeVisible();
  await expect(
    page.getByText("Đăng nhập sai: 6", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Đã kiểm tra", exact: true }),
  ).toBeVisible();
  const security = page.locator(".security-center");
  await expect(
    security.locator(".security-source").getByText("Nginx", { exact: true }),
  ).toBeVisible();
  await security.getByRole("button", { name: "Email cảnh báo" }).click();
  await expect(page.getByText("Đã gửi", { exact: true })).toBeVisible();
  await security
    .getByRole("button", { name: "Chính sách", exact: true })
    .click();
  await page.getByLabel("Hạn mật khẩu (ngày)").fill("3");
  // A refresh must not replace an unsaved policy draft.
  await security.getByRole("button", { name: "Làm mới", exact: true }).click();
  await expect(
    security.getByRole("button", { name: "Làm mới", exact: true }),
  ).toBeEnabled();
  await expect(page.getByLabel("Hạn mật khẩu (ngày)")).toHaveValue("3");
  await expect(
    page.getByRole("button", { name: "Lưu chính sách" }),
  ).toBeEnabled();
  await page.getByRole("button", { name: "Lưu chính sách" }).click();
  expect(saved).toBe(1);
  expect(settings.password_max_age_days).toBe(3);
  await expect(
    page.getByRole("button", { name: "Lưu chính sách" }),
  ).toBeDisabled();
  await security.screenshot({
    path: ".data/security-changes/ids-policy-mobile.png",
    animations: "disabled",
  });
  await security.getByRole("button", { name: "Giám sát", exact: true }).click();
  await page.getByRole("button", { name: "Đã kiểm tra", exact: true }).click();
  expect(reviewed).toBe(1);
  await expect(page.locator(".ids-state.reviewed")).toHaveText("Đã xem");
  await page.clock.install();
  await page.clock.fastForward(5000);
  await security.screenshot({
    path: ".data/security-changes/ids-dashboard-mobile.png",
    animations: "disabled",
  });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  ).toBe(true);
  for (const width of [320, 768, 1024]) {
    await page.setViewportSize({ width, height: 900 });
    expect(
      await security
        .locator(".security-table-wrap")
        .evaluate((element) => element.scrollWidth <= element.clientWidth),
      `IP rows at ${width}px`,
    ).toBe(true);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
      `populated monitor at ${width}px`,
    ).toBe(true);
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await security.screenshot({
    path: ".data/security-changes/ids-dashboard-desktop.png",
    animations: "disabled",
  });
  await security
    .getByRole("button", { name: "Chính sách", exact: true })
    .click();
  await security.screenshot({
    path: ".data/security-changes/ids-policy-desktop.png",
    animations: "disabled",
  });
});

test("IDS context shows Studio sources, event lag and live heartbeat without trusting old WAF history", async ({page}) => {
  await fixture(page,true);
  let connected=true;
  const received=new Date().toISOString(),observed=new Date(Date.now()-60000).toISOString();
  await page.route('**/api/admin/security?*',route=>route.fulfill({json:{
    settings:{password_expiry_enabled:false,password_max_age_days:1,ids_email_enabled:true,ids_threshold:20,ids_window_seconds:300,ids_email_cooldown_minutes:60},
    incidents:[{id:'fixture',ip:'192.0.2.87',status:'open',score:24,event_count:24,signals:{rate_limit:24},rule_ids:[],first_seen:observed,last_seen:observed,
      window_started:new Date(Date.now()-300000).toISOString(),window_ends_at:received,sources:{nginx:24},routes:{'/nginx/studio-check':24}},
      {id:'expired-fixture',ip:'203.0.113.99',status:'watching',score:0,event_count:200,signals:{},rule_ids:[],first_seen:observed,last_seen:observed,window_started:observed}],
    total:1,page:1,demo:false,mail_configured:true,alerts:[],
    events:[{id:'fixture-event',incident_id:'fixture',ip:'192.0.2.87',source:'nginx',kind:'rate_limit',route:'/nginx/studio-check',count:24,rule_ids:[],created_at:observed,received_at:received}],
    collector:{pending:0,dropped:0,last_flush:received,unavailable:false,waf_connected:true,waf_ever_seen:true,socket_enabled:true,
      connected,heartbeat_at:received,sources:{waf:'ok',nginx:'ok'}}
  }}));
  await page.goto('/admin?tab=security');
  const security=page.locator('.security-center');
  await expect(security.locator('.security-ip-address')).toHaveCount(1);
  await expect(security.getByText('203.0.113.99',{exact:true})).toHaveCount(0);
  await expect(security.getByText('Đang hoạt động',{exact:true})).toBeVisible();
  await expect(security.getByText('Nguồn: Nginx 24',{exact:true})).toBeVisible();
  await expect(security.getByText('Xác minh quyền Studio: 24',{exact:true})).toBeVisible();
  await expect(security.getByText('Nhận sau 60 giây',{exact:true})).toBeVisible();
  connected=false;
  await security.getByRole('group',{name:'Lọc cảnh báo IDS'}).getByRole('button',{name:'Cần kiểm tra',exact:true}).click();
  await expect(security.getByText('Chưa có tín hiệu mới',{exact:true})).toBeVisible();
  await page.setViewportSize({width:390,height:844});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth)).toBe(true);
});

test("empty security dashboard distinguishes inactive email and missing WAF data, and policy controls fit narrow screens", async ({
  page,
}) => {
  await fixture(page, true);
  const settings = {
    password_expiry_enabled: true,
    password_max_age_days: 1,
    ids_email_enabled: false,
    ids_threshold: 20,
    ids_window_seconds: 300,
    ids_email_cooldown_minutes: 60,
  };
  await page.route("**/api/admin/security**", (route) =>
    route.fulfill({
      json: {
        settings,
        incidents: [],
        total: 0,
        page: 1,
        mail_configured: true,
        demo: false,
        collector: {
          pending: 0,
          dropped: 0,
          last_flush: null,
          unavailable: false,
          waf_connected: false,
          socket_enabled: true,
        },
        alerts: [],
        events: [],
      },
    }),
  );
  await page.goto("/admin?tab=security");
  const security = page.locator(".security-center");
  await expect(
    security.getByText("Chưa có IP được ghi nhận", { exact: true }),
  ).toBeVisible();
  await expect(
    security.getByText("Chưa có tín hiệu mới", { exact: true }),
  ).toBeVisible();
  await expect(security.getByText("Đang tắt", { exact: true })).toBeVisible();
  await security.getByRole("button", { name: "Email cảnh báo" }).click();
  await expect(
    security.getByText("Chưa có email cảnh báo", { exact: true }),
  ).toBeVisible();
  await security
    .getByRole("group", { name: "Lọc cảnh báo IDS" })
    .getByRole("button", { name: "Cần kiểm tra" })
    .click();
  await expect(
    security.getByText("Chưa có IP trong trạng thái này", { exact: true }),
  ).toBeVisible();
  await security
    .getByRole("group", { name: "Lọc cảnh báo IDS" })
    .getByRole("button", { name: "Tất cả" })
    .click();
  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
      `monitor at ${width}px`,
    ).toBe(true);
  }
  await security.screenshot({
    path: ".data/security-changes/ids-empty-desktop.png",
    animations: "disabled",
  });
  await security
    .getByRole("button", { name: "Chính sách", exact: true })
    .click();
  const age = security.getByLabel("Hạn mật khẩu (ngày)", { exact: true });
  await security
    .getByRole("switch", { name: "Yêu cầu đổi mật khẩu định kỳ" })
    .uncheck();
  await expect(age).toBeDisabled();
  await security.getByRole("button", { name: "Hoàn tác", exact: true }).click();
  await expect(age).toBeEnabled();
  await age.fill("");
  await expect(age).toHaveValue("");
  await age.fill("7");
  await security.getByRole("button", { name: "Giám sát", exact: true }).click();
  await security.getByRole("button", { name: "Chính sách" }).click();
  await expect(age).toHaveValue("7");
  await security.locator("summary").click();
  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
      `policy at ${width}px`,
    ).toBe(true);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await security.screenshot({
    path: ".data/security-changes/ids-policy-expanded-mobile.png",
    animations: "disabled",
  });
});

test("security loading error has a working retry and does not imply an empty system is safe", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fixture(page, true);
  let fail = true;
  await page.route("**/api/admin/security**", (route) =>
    fail
      ? route.fulfill({
          status: 503,
          json: { error: "Chưa kết nối được bộ thu dữ liệu." },
        })
      : route.fulfill({
          json: {
            settings: {
              password_expiry_enabled: true,
              password_max_age_days: 1,
              ids_email_enabled: true,
              ids_threshold: 20,
              ids_window_seconds: 300,
              ids_email_cooldown_minutes: 60,
            },
            incidents: [],
            total: 0,
            page: 1,
            mail_configured: false,
            demo: false,
            collector: {
              pending: 2,
              dropped: 3,
              last_flush: null,
              unavailable: true,
              waf_connected: false,
              socket_enabled: false,
            },
            alerts: [],
            events: [],
          },
        }),
  );
  await page.goto("/admin?tab=security");
  const security = page.locator(".security-center");
  await expect(security.getByRole("alert")).toContainText(
    "Chưa kết nối được bộ thu dữ liệu.",
  );
  await security.screenshot({
    path: ".data/security-changes/ids-load-error-mobile.png",
    animations: "disabled",
  });
  fail = false;
  await security.getByRole("button", { name: "Thử lại", exact: true }).click();
  await expect(security.getByRole("alert")).toContainText("Đã bỏ 3 sự kiện");
  await expect(
    security.getByText("Chưa có IP được ghi nhận", { exact: true }),
  ).toBeVisible();
});
