import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { WebSocket } from "ws";
process.env.NODE_ENV = "test";
process.env.APP_MODE = "demo";
process.env.TRUST_PROXY = "1";
const dir = mkdtempSync(join(tmpdir(), "keynest-ip-api-"));
process.env.DEMO_DATA_PATH = join(dir, "store.json");
const { createServer, chatLive, store } = await import("../server/index.js");

test("only verified admins can ban/unban hosts, cannot self-ban, and banned sessions cannot bypass the public gate", async (t) => {
  const server = createServer().listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  t.after(async () => {
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}/api`;
  async function request(
    path,
    method = "GET",
    body,
    cookie = "",
    ip = "192.0.2.10",
  ) {
    const response = await fetch(base + path, {
      method,
      headers: {
        "Content-Type": "application/json",
        Origin: "http://127.0.0.1:5173",
        "X-App-Request": "keynest",
        "X-Forwarded-For": ip,
        Cookie: cookie,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return {
      status: response.status,
      body: await response.json(),
      cookie: response.headers
        .getSetCookie()
        .map((v) => v.split(";")[0])
        .join("; "),
    };
  }
  const admin = await request("/auth/login", "POST", {
    email: "admin@keynest.local",
    password: "Admin123!",
  });
  const customer = await request(
    "/auth/login",
    "POST",
    { email: "student@keynest.local", password: "Student123!" },
    "",
    "192.0.2.44",
  );
  const input = {
    ip: "192.0.2.44",
    reason: "PRIVATE_ADMIN_NOTE",
    duration_minutes: 60,
  };
  const ticket = await request(
    "/chat/live-ticket",
    "POST",
    { topic: "tickets" },
    customer.cookie,
    input.ip,
  );
  const unused = await request(
    "/chat/live-ticket",
    "POST",
    { topic: "tickets" },
    customer.cookie,
    input.ip,
  );
  const connect = (token) =>
    new WebSocket(
      base.replace(/^http/, "ws").replace(/\/api$/, "/api/chat/live"),
      ["keynest-chat", `ticket.${token}`],
      {
        headers: {
          Origin: "http://127.0.0.1:5173",
          "X-Forwarded-For": input.ip,
        },
      },
    );
  const socket = connect(ticket.body.ticket);
  const snapshot = once(socket, "message");
  await once(socket, "open");
  await snapshot;
  assert.equal(
    (await request("/admin/security/ip-bans", "POST", input)).status,
    401,
  );
  assert.equal(
    (await request("/admin/security/ip-bans", "POST", input, customer.cookie))
      .status,
    403,
  );
  assert.equal(
    (
      await request(
        "/admin/security/ip-bans",
        "POST",
        { ...input, ip: "::ffff:c000:20a" },
        admin.cookie,
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await request(
        "/admin/security/ip-bans",
        "POST",
        { ...input, ip: "192.0.2.0/24" },
        admin.cookie,
      )
    ).status,
    400,
  );
  const banned = await request(
    "/admin/security/ip-bans",
    "POST",
    input,
    admin.cookie,
  );
  assert.equal(banned.status, 200);
  assert.ok(banned.body.ban.id);
  const deniedFrame = once(socket, "message"),
    closed = once(socket, "close");
  chatLive.invalidate();
  assert.equal(JSON.parse((await deniedFrame)[0].toString()).status, 403);
  assert.equal((await closed)[0], 4001);
  const upgradeStatus = await new Promise((resolve) => {
    const rejected = connect(unused.body.ticket);
    rejected.on("unexpected-response", (req, res) => {
      res.resume();
      resolve(res.statusCode);
    });
    rejected.on("error", () => {});
  });
  assert.ok(
    [401, 403].includes(upgradeStatus),
    "even a previously issued valid ticket cannot bypass the IP gate",
  );
  assert.ok(
    store.db.audit_logs?.some((row) => row.action === "ip_banned") ||
      store.db.audit?.some((row) => row.action === "ip_banned"),
  );
  const dashboard = await request("/admin/security", "GET", null, admin.cookie);
  assert.equal(dashboard.body.ip_access.active_count, 1);
  assert.equal(dashboard.body.ip_access.current_ip, "192.0.2.10");
  const list = await request(
    "/admin/security/ip-bans",
    "GET",
    null,
    admin.cookie,
  );
  assert.equal(list.body.bans[0].reason, input.reason);
  for (const path of ["/products", "/config", "/auth/password-key", "/me"]) {
    const response = await request(
      path,
      "GET",
      null,
      customer.cookie,
      "192.0.2.44",
    );
    assert.equal(response.status, 403);
    assert.equal(response.body.code, "IP_BANNED");
    assert.equal(response.body.reason, undefined);
  }
  assert.equal(
    (await request("/auth/refresh", "POST", {}, customer.cookie, "192.0.2.44"))
      .body.code,
    "IP_BANNED",
  );
  assert.equal(
    (
      await request(
        "/admin/security/ip-bans/" + banned.body.ban.id,
        "DELETE",
        null,
        customer.cookie,
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await request(
        "/admin/security/ip-bans/" + banned.body.ban.id,
        "DELETE",
        null,
        admin.cookie,
      )
    ).status,
    200,
  );
  assert.equal(
    (await request("/products", "GET", null, "", "192.0.2.44")).status,
    200,
  );
  assert.equal(
    (await request("/admin/security/ip-bans", "GET", null, admin.cookie)).body
      .total,
    0,
  );
});
