import { Router } from "express";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { canonicalIp } from "./security-center.js";
import { AppError } from "./security.js";
import { ipBlockedPage } from "../shared/ip-blocked-page.js";

export const ipBanInput = z
  .object({
    ip: z
      .string()
      .transform(canonicalIp)
      .refine(Boolean, "Địa chỉ IPv4 hoặc IPv6 không hợp lệ."),
    reason: z.string().trim().min(3, "Lý do cần ít nhất 3 ký tự.").max(300),
    duration_minutes: z.number().int().min(15).max(525600).nullable(),
  })
  .strict();
const setupError = () =>
  Object.assign(
    new AppError(
      "Chưa bật quản lý IP. Cần chạy migration 063_ip_access_controls.sql.",
      503,
    ),
    { code: "IP_BAN_SETUP_REQUIRED" },
  );
const active = (ban, now) =>
  !ban.revoked_at && (!ban.expires_at || Date.parse(ban.expires_at) > now);

// Private, bounded snapshots avoid a database request for each incoming request.
// Failed refreshes retain the last successful bans; expiry is always checked locally.
export function createIpAccess({ store, clock = Date.now, logger = console }) {
  const demo = !!store.db;
  if (demo) store.db.ip_bans ||= [];
  let bans = new Map(),
    ready = demo,
    unavailable = false,
    setupMissing = false,
    refreshing,
    nextRefresh = 0,
    version = 0;
  const install = (rows) => {
    bans = new Map(rows.map((row) => [canonicalIp(row.ip), row]));
  };
  if (demo) install(store.db.ip_bans);
  async function query(name, args) {
    const result = await store.client
      .rpc(name, args)
      .abortSignal(AbortSignal.timeout(5000));
    if (result.error) {
      if (
        ["42P01", "42883", "PGRST202", "PGRST205"].includes(result.error.code)
      )
        throw setupError();
      throw new AppError(
        "Chưa cập nhật được danh sách chặn IP. Vui lòng thử lại.",
        503,
      );
    }
    return result.data;
  }
  function refresh() {
    if (refreshing) return refreshing;
    const before = version;
    refreshing = (async () => {
      try {
        const rows = demo
          ? await Promise.resolve(store.db.ip_bans)
          : await query("active_ip_bans");
        if (!Array.isArray(rows) || rows.length > 10000)
          throw new Error("Invalid IP ban snapshot");
        if (version === before) install(rows);
        ready = true;
        unavailable = false;
        setupMissing = false;
        nextRefresh = clock() + 5000;
      } catch (error) {
        setupMissing = error.code === "IP_BAN_SETUP_REQUIRED";
        if (!unavailable)
          logger.error(
            "IP ban refresh unavailable; check migration 063 and database connectivity. Last successful bans retained.",
          );
        unavailable = true;
        nextRefresh = clock() + 30000;
      } finally {
        refreshing = null;
      }
    })();
    return refreshing;
  }
  function lookup(address) {
    if (clock() >= nextRefresh) void refresh();
    const ban = bans.get(canonicalIp(address));
    return ban && active(ban, clock()) ? ban : null;
  }
  function requireAllowed(address) {
    if (!ready && !setupMissing)
      throw new AppError(
        "Đang khôi phục kiểm soát truy cập. Vui lòng thử lại sau.",
        503,
      );
    if (lookup(address))
      throw Object.assign(
        new AppError("Kết nối này đã bị chặn truy cập.", 403),
        { code: "IP_BANNED" },
      );
  }
  const publicInfo = (ban) => ({
    code: "IP_BANNED",
    error: "Kết nối này đã bị chặn truy cập.",
    expires_at: ban.expires_at,
  });
  function middleware(req, res, next) {
    // Health exposes no private data; payment callbacks still require their existing signatures/tokens.
    if (
      (["GET", "HEAD"].includes(req.method) && req.path === "/api/health") ||
      (req.method === "POST" &&
        ["/api/webhooks/pay2s", "/api/webhooks/sepay"].includes(req.path))
    )
      return next();
    const ban = lookup(req.ip || req.socket?.remoteAddress);
    if (!ready && !setupMissing)
      return res
        .status(503)
        .set({ "Cache-Control": "private, no-store", "Retry-After": "5" })
        .json({
          error: "Đang khôi phục kiểm soát truy cập. Vui lòng thử lại sau.",
          code: "IP_ACCESS_UNAVAILABLE",
        });
    if (!ban) return next();
    req.ipBanned = true;
    res
      .status(403)
      .set({
        "Cache-Control": "private, no-store",
        "X-Robots-Tag": "noindex, nofollow",
      });
    if (!req.path.startsWith("/api/") && req.accepts("html"))
      return res.type("html").send(ipBlockedPage(ban.expires_at, true));
    return res.json(publicInfo(ban));
  }
  function status(address) {
    return {
      ready,
      unavailable,
      current_ip: canonicalIp(address),
      active_count: [...bans.values()].filter((ban) => active(ban, clock()))
        .length,
    };
  }
  const router = Router();
  router.get("/admin/security/ip-bans", async (req, res) => {
    if (!ready) throw setupError();
    const page = z.coerce
      .number()
      .int()
      .min(1)
      .max(1000)
      .default(1)
      .parse(req.query.page);
    const rows = [...bans.values()]
      .filter((ban) => active(ban, clock()))
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
    res.json({
      ...status(req.ip),
      bans: rows.slice((page - 1) * 25, page * 25),
      total: rows.length,
      page,
    });
  });
  router.post("/admin/security/ip-bans", async (req, res) => {
    const input = ipBanInput.parse(req.body),
      current = canonicalIp(req.ip || req.socket?.remoteAddress);
    if (!current || input.ip === current)
      throw new AppError("Không thể chặn IP bạn đang dùng để quản trị.", 400);
    if (!ready) throw setupError();
    let ban;
    if (demo) {
      if (
        !lookup(input.ip) &&
        [...bans.values()].filter((row) => active(row, clock())).length >= 10000
      )
        throw new AppError("Danh sách chặn IP đã đầy.", 409);
      ban = {
        id: bans.get(input.ip)?.id || randomUUID(),
        ip: input.ip,
        reason: input.reason,
        created_at: new Date(clock()).toISOString(),
        expires_at:
          input.duration_minutes === null
            ? null
            : new Date(clock() + input.duration_minutes * 60000).toISOString(),
        created_by: req.user.id,
      };
      store.db.ip_bans = store.db.ip_bans
        .filter((row) => row.ip !== input.ip)
        .concat(ban);
      await store.audit(
        req.user.id,
        "ip_banned",
        JSON.stringify({
          ip: ban.ip,
          reason: ban.reason,
          expires_at: ban.expires_at,
        }),
      );
      store.save();
    } else
      ban = await query("set_ip_ban", {
        p_actor: req.user.id,
        p_ip: input.ip,
        p_current_ip: current,
        p_reason: input.reason,
        p_minutes: input.duration_minutes,
      });
    version++;
    bans.set(input.ip, ban);
    res.json({ ok: true, ban });
  });
  router.delete("/admin/security/ip-bans/:id", async (req, res) => {
    const id = z.uuid().parse(req.params.id);
    if (!ready) throw setupError();
    if (demo) {
      const row = store.db.ip_bans.find((ban) => ban.id === id);
      if (row && !row.revoked_at) {
        row.revoked_at = new Date(clock()).toISOString();
        row.revoked_by = req.user.id;
        await store.audit(req.user.id, "ip_unbanned", row.ip);
        store.save();
      }
    } else await query("revoke_ip_ban", { p_actor: req.user.id, p_id: id });
    version++;
    for (const [ip, ban] of bans) if (ban.id === id) bans.delete(ip);
    res.json({ ok: true });
  });
  return { router, refresh, lookup, middleware, requireAllowed, status };
}
