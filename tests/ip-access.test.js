import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { createIpAccess, ipBanInput } from "../server/ip-access.js";
import { canonicalIp } from "../server/security-center.js";
import { ipBlockedPage } from "../shared/ip-blocked-page.js";

test("IP ban validation normalizes equivalent hosts and rejects networks, zones and injected fields", () => {
  for (const ip of [
    "::ffff:192.0.2.44",
    "::FFFF:c000:22c",
    "0:0:0:0:0:ffff:c000:22c",
    "192.0.2.44",
  ])
    assert.equal(canonicalIp(ip), "192.0.2.44");
  for (const ip of [
    "192.0.2.0/24",
    "2001:db8::/64",
    "fe80::1%eth0",
    "not-an-ip",
    "192.0.2.44\n",
  ])
    assert.equal(
      ipBanInput.safeParse({ ip, reason: "Reason", duration_minutes: 60 })
        .success,
      false,
    );
  assert.equal(
    ipBanInput.safeParse({
      ip: "192.0.2.44",
      reason: "Reason",
      duration_minutes: null,
      admin: true,
    }).success,
    false,
  );
  assert.equal(canonicalIp("2001:0DB8:0:0::1"), "2001:db8::1");
});

test("origin rejects banned IPv4/IPv6 before body parsing, preserves private reasons and exact callback exceptions", async (t) => {
  let now = Date.now();
  const store = {
    db: {
      ip_bans: [
        {
          id: "ban",
          ip: "192.0.2.44",
          reason: "PRIVATE_REASON",
          created_at: new Date(now).toISOString(),
          expires_at: new Date(now + 60000).toISOString(),
        },
        {
          id: "six",
          ip: "2001:db8::1",
          reason: "PRIVATE_REASON",
          created_at: new Date(now).toISOString(),
          expires_at: null,
        },
      ],
    },
    save() {},
  };
  const control = createIpAccess({ store, clock: () => now });
  await control.refresh();
  const app = express();
  app.set("trust proxy", 1);
  app.use(control.middleware);
  app.use(express.json());
  app.use((req, res) => res.json({ passed: true }));
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const ip of ["192.0.2.44", "2001:0db8::1", "::ffff:c000:22c"]) {
    const response = await fetch(base + "/api/products", {
      headers: { "X-Forwarded-For": ip },
    });
    assert.equal(response.status, 403);
    const body = await response.json();
    assert.equal(body.code, "IP_BANNED");
    assert.equal("reason" in body, false);
    assert.match(response.headers.get("cache-control"), /no-store/);
  }
  const document = await fetch(base + "/orders", {
    headers: { Accept: "text/html", "X-Forwarded-For": "192.0.2.44" },
  });
  assert.equal(document.status, 403);
  assert.match(document.headers.get("content-type"), /text\/html/);
  const html = await document.text();
  assert.match(html, /IP_BANNED/);
  assert.ok(!html.includes("PRIVATE_REASON"));
  assert.ok(!html.includes("<script"));
  const invalidBody = await fetch(base + "/api/auth/login", {
    method: "POST",
    headers: {
      "X-Forwarded-For": "192.0.2.44",
      "Content-Type": "application/json",
    },
    body: "invalid JSON",
  });
  assert.equal((await invalidBody.json()).code, "IP_BANNED");
  for (const [path, method] of [
    ["/api/health", "GET"],
    ["/api/webhooks/pay2s", "POST"],
    ["/api/webhooks/sepay", "POST"],
  ])
    assert.equal(
      (
        await fetch(base + path, {
          method,
          headers: { "X-Forwarded-For": "192.0.2.44" },
        })
      ).status,
      200,
    );
  assert.equal(
    (
      await fetch(base + "/api/webhooks/pay2s/extra", {
        method: "POST",
        headers: { "X-Forwarded-For": "192.0.2.44" },
      })
    ).status,
    403,
  );
  now += 60001;
  assert.equal(control.lookup("192.0.2.44"), null);
  assert.ok(control.lookup("2001:db8::1"));
  app.set("trust proxy", false);
  assert.equal(
    (
      await fetch(base + "/api/products", {
        headers: { "X-Forwarded-For": "2001:db8::1" },
      })
    ).status,
    200,
    "untrusted forwarding header cannot change IP",
  );
});

test("ban snapshots keep last-good blocks on storage errors and expire locally", async () => {
  let now = Date.now(),
    fail = false,
    missing = false;
  const calls = [];
  const saved = {
    id: "b",
    ip: "192.0.2.4",
    reason: "Private",
    created_at: new Date(now).toISOString(),
    expires_at: new Date(now + 60000).toISOString(),
  };
  const store = {
    client: {
      rpc(name) {
        calls.push(name);
        return {
          async abortSignal() {
            return fail
              ? { error: { code: missing ? "PGRST202" : "NETWORK" } }
              : { data: [saved] };
          },
        };
      },
    },
  };
  const control = createIpAccess({
    store,
    clock: () => now,
    logger: { error() {} },
  });
  fail = true;
  await control.refresh();
  assert.equal(control.status().ready, false);
  assert.throws(
    () => control.requireAllowed("192.0.2.5"),
    (error) => error.status === 503,
    "fresh process fails closed on unavailable storage",
  );
  missing = true;
  await control.refresh();
  assert.doesNotThrow(
    () => control.requireAllowed("192.0.2.5"),
    "feature remains optional until migration is installed",
  );
  fail = false;
  await control.refresh();
  assert.ok(control.lookup(saved.ip));
  fail = true;
  await control.refresh();
  assert.equal(control.status().unavailable, true);
  assert.ok(control.lookup(saved.ip));
  assert.throws(
    () => control.requireAllowed(saved.ip),
    (error) => error.code === "IP_BANNED",
  );
  now += 60001;
  assert.equal(control.lookup(saved.ip), null);
  assert.ok(calls.length < 10);
});

test("refreshes cannot overwrite an acknowledged admin ban and another process sees bans and unbans", async (t) => {
  let saved = [],
    pendingResolve,
    hold = false;
  const ban = {
    id: "11111111-1111-4111-8111-111111111111",
    ip: "192.0.2.44",
    reason: "Fixture reason",
    created_at: new Date().toISOString(),
    expires_at: null,
  };
  const store = {
    client: {
      rpc(name) {
        return {
          async abortSignal() {
            if (name === "active_ip_bans")
              return hold
                ? new Promise((resolve) => {
                    pendingResolve = resolve;
                  })
                : { data: [...saved] };
            if (name === "set_ip_ban") {
              saved = [ban];
              return { data: ban };
            }
            if (name === "revoke_ip_ban") {
              saved = [];
              return { data: true };
            }
            throw new Error("Unexpected query");
          },
        };
      },
    },
  };
  const control = createIpAccess({ store }),
    replica = createIpAccess({ store });
  await control.refresh();
  await replica.refresh();
  hold = true;
  const stale = control.refresh();
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.user = { id: "actor" };
    next();
  });
  app.use(control.router);
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  t.after(() => new Promise((r) => server.close(r)));
  const base = `http://127.0.0.1:${server.address().port}/admin/security/ip-bans`;
  const response = await fetch(base, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ip: ban.ip,
      reason: ban.reason,
      duration_minutes: null,
    }),
  });
  assert.equal(response.status, 200);
  assert.ok(control.lookup(ban.ip));
  assert.equal(replica.lookup(ban.ip), null);
  pendingResolve({ data: [] });
  await stale;
  hold = false;
  assert.ok(
    control.lookup(ban.ip),
    "stale refresh must not discard acknowledged write",
  );
  await replica.refresh();
  assert.ok(replica.lookup(ban.ip));
  assert.equal(
    (await fetch(base + "/" + ban.id, { method: "DELETE" })).status,
    200,
  );
  assert.equal(control.lookup(ban.ip), null);
  await replica.refresh();
  assert.equal(replica.lookup(ban.ip), null);
});

test("public blocked screen safely renders even malformed timestamps and needs no JavaScript", () => {
  const html = ipBlockedPage("<img src=x onerror=alert(1)>", true);
  assert.ok(!html.includes("<img"));
  assert.ok(!html.includes("<script"));
  assert.match(html, /lang="vi"/);
  assert.match(html, /IP_BANNED/);
  assert.match(html, /prefers-reduced-motion/);
});
