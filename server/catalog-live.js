import { ipKeyGenerator } from 'express-rate-limit';

// One public catalog feed per Node process, shared by all connected browsers.
export function createCatalogLive(load, { intervalMs = 10000, heartbeatMs = 15000, version, revalidateMs = 300000,
  isAllowed = () => true,
  maxClients = 200, maxPerIp = 8, maxAgeMs = 300000 } = {}) {
  const clients = new Set();
  const addresses = new Map(), cleanups = new Map();
  let snapshot = "", timer, heartbeat, running, pending = false, revision, loadedAt = 0, checkedAt = 0;
  const send = (client, message) => {
    if (client.destroyed || client.writableEnded) return;
    if (!isAllowed(client.req?.ip || client.req?.socket?.remoteAddress)) return client.end();
    if (client.writableLength > 1024 * 1024) return client.destroy();
    client.write(message);
  };
  const broadcast = message => { for (const client of clients) send(client, message); };
  // Mutations force a fresh load; timer polls normally transfer only a fingerprint.
  const refresh = ({ force = true } = {}) => {
    if (!clients.size) return Promise.resolve();
    if (running) { pending ||= force; return running; }
    running = Promise.resolve().then(async () => {
      const nextRevision = version ? await version() : null;
      if (!force && snapshot && nextRevision !== null && nextRevision === revision && Date.now() - loadedAt < revalidateMs) {
        checkedAt = Date.now();
        return;
      }
      const rows = await load();
      const next = JSON.stringify(rows);
      revision = nextRevision;
      loadedAt = checkedAt = Date.now();
      if (next !== snapshot) {
        snapshot = next;
        broadcast(`data: ${snapshot}\n\n`);
      }
    }).catch(() => {
      broadcast('event: catalog-unavailable\ndata: {}\n\n');
    }).finally(() => {
      running = null;
      if (pending) { pending = false; void refresh(); }
    });
    return running;
  };
  const stop = () => { clearInterval(timer); clearInterval(heartbeat); timer = heartbeat = undefined; };
  return {
    refresh,
    subscribe(req, res) {
      // HEAD is metadata only and must never reserve a stream or trigger a load.
      if (req.method === 'HEAD') return res.set('Content-Type', 'text/event-stream; charset=utf-8').end();
      // req.ip comes from Express's configured trusted proxy, never raw XFF.
      const address = ipKeyGenerator(req.ip || req.socket?.remoteAddress || '127.0.0.1', 64);
      if (clients.size >= maxClients || (addresses.get(address) || 0) >= maxPerIp) {
        return res.status(clients.size >= maxClients ? 503 : 429)
          .set({ 'Retry-After': '30', 'Cache-Control': 'no-store' })
          .json({ error: 'Có quá nhiều kết nối danh mục. Vui lòng thử lại sau.', code: 'CATALOG_CONNECTION_LIMIT' });
      }
      clients.add(res);
      addresses.set(address, (addresses.get(address) || 0) + 1);
      let expiry;
      const cleanup = () => {
        if (!clients.delete(res)) return;
        clearTimeout(expiry);
        cleanups.delete(res);
        const remaining = (addresses.get(address) || 1) - 1;
        if (remaining) addresses.set(address, remaining); else addresses.delete(address);
        if (!clients.size) stop();
      };
      cleanups.set(res, cleanup);
      res.once('close', cleanup);
      res.once('error', () => { cleanup(); res.destroy(); });
      expiry = setTimeout(() => {
        res.end();
        // Keep admission occupied until the transport closes. A peer which
        // stops reading cannot retain a socket indefinitely after end().
        if (clients.has(res)) {
          expiry = setTimeout(() => res.destroy(), 1000);
          expiry.unref?.();
        }
      }, maxAgeMs);
      expiry.unref?.();
      res.set({
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
      });
      res.flushHeaders();
      res.write(`retry: ${5000 + Math.floor(Math.random() * 5000)}\n\n`);
      if (snapshot) send(res, `data: ${snapshot}\n\n`);
      if (!timer) {
        timer = setInterval(() => void refresh({ force: false }), intervalMs);
        heartbeat = setInterval(() => broadcast(': keepalive\n\n'), heartbeatMs);
        timer.unref?.(); heartbeat.unref?.();
      }
      // Additional tabs share the current snapshot instead of re-reading Supabase.
      if (!snapshot || Date.now() - checkedAt >= intervalMs) void refresh({ force: false });
    },
    close() { stop(); for (const client of clients) { cleanups.get(client)?.(); client.end(); } },
  };
}
