import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { createPublicReadCache } from './read-budget.js';

export const publicCacheLimits = Object.freeze({ ttlMs: 10000, maxEntries: 64, maxBytes: 4 * 1024 * 1024, maxEntryBytes: 512 * 1024 });

// Only display data from explicitly public endpoints belongs in this store.
const publicKey = key => typeof key === 'string' && key.length <= 2048 &&
  (['products', 'categories', 'promotions', 'banners', 'announcements'].includes(key) ||
   /^product:[a-z0-9-]{1,120}$/.test(key) || key.startsWith('catalog:{'));
const timeScript = `
redis.replicate_commands()
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
`;
const readScript = timeScript + `
redis.call('SET', KEYS[1], ARGV[2], 'NX')
local generation = redis.call('GET', KEYS[1])
local value = redis.call('HGET', KEYS[2], ARGV[1])
local expires = tonumber(redis.call('ZSCORE', KEYS[3], ARGV[1])) or 0
if value and expires > now then return {generation, now, 1, value} end
return {generation, now, 0, ''}
`;
const writeScript = timeScript + `
if redis.call('GET', KEYS[1]) ~= ARGV[2] then return 0 end
local ttl = math.min(tonumber(ARGV[4]) - now, tonumber(ARGV[7]))
if ttl < 1 then return 0 end
local bytes = tonumber(redis.call('GET', KEYS[4])) or 0
local function remove(field)
  local previous = redis.call('HGET', KEYS[2], field)
  if previous then bytes = math.max(0, bytes - string.len(previous)) end
  redis.call('HDEL', KEYS[2], field)
  redis.call('ZREM', KEYS[3], field)
end
local expired = redis.call('ZRANGEBYSCORE', KEYS[3], '-inf', now)
for _, field in ipairs(expired) do remove(field) end
remove(ARGV[1])
local size = string.len(ARGV[3])
while bytes + size > tonumber(ARGV[5]) or redis.call('HLEN', KEYS[2]) >= tonumber(ARGV[6]) do
  local oldest = redis.call('ZRANGE', KEYS[3], 0, 0)
  if not oldest[1] then return 0 end
  remove(oldest[1])
end
redis.call('HSET', KEYS[2], ARGV[1], ARGV[3])
redis.call('ZADD', KEYS[3], now + ttl, ARGV[1])
redis.call('SET', KEYS[4], bytes + size, 'PX', ARGV[7])
redis.call('PEXPIRE', KEYS[2], ARGV[7])
redis.call('PEXPIRE', KEYS[3], ARGV[7])
return 1
`;
const clearScript = `
redis.call('DEL', KEYS[2], KEYS[3], KEYS[4])
redis.call('SET', KEYS[1], ARGV[1])
return 1
`;

// Atomic, bounded cache within the existing noeviction Redis instance. Evict
// only our public hash fields; never remove or reset token bucket keys.
export function createRedisPublicCache({ sendCommand, prefix, limits = publicCacheLimits }) {
  const keys = ['generation', 'pages', 'expiry', 'bytes'].map(name => prefix + name);
  const execute = async (script, args) => {
    const sha = createHash('sha1').update(script).digest('hex');
    const input = [String(keys.length), ...keys, ...args.map(String)];
    try { return await sendCommand(['EVALSHA', sha, ...input]); }
    catch (error) {
      if (!error?.message?.startsWith('NOSCRIPT')) throw error;
      return sendCommand(['EVAL', script, ...input]);
    }
  };
  const field = key => {
    if (!publicKey(key)) throw new TypeError('Only public display data may be cached');
    return createHash('sha256').update(key).digest('hex');
  };
  return {
    async read(key) {
      const result = await execute(readScript, [field(key), randomUUID()]);
      if (!Array.isArray(result) || result.length !== 4 || typeof result[0] !== 'string' ||
          !Number.isSafeInteger(Number(result[1])) || ![0, 1].includes(Number(result[2]))) throw new Error('Invalid public cache result');
      return { generation: result[0], deadline: Number(result[1]) + limits.ttlMs,
        hit: Number(result[2]) === 1, value: Number(result[2]) === 1 ? JSON.parse(result[3]) : undefined };
    },
    async write(key, value, snapshot) {
      const payload = JSON.stringify(value);
      if (payload === undefined || Buffer.byteLength(payload) > Math.min(limits.maxEntryBytes, limits.maxBytes)) return false;
      return Number(await execute(writeScript, [field(key), snapshot.generation, payload, snapshot.deadline,
        limits.maxBytes, limits.maxEntries, limits.ttlMs])) === 1;
    },
    async clear() { await execute(clearScript, [randomUUID()]); },
  };
}

// Redis stores the payload and expiry. There is no second long-lived L1 cache
// on Redis hits: another API process's invalidation is visible on the next read.
// A per-process pending map still coalesces simultaneous requests to one load.
export function createPublicDataCache({ shared, now = () => performance.now(), limits = publicCacheLimits } = {}) {
  const local = createPublicReadCache({ ...limits, now });
  const pending = new Map();
  let generation = 0, barrier = Promise.resolve(), bypassUntil = 0;
  return {
    clear() {
      generation++;
      pending.clear();
      local.clear();
      if (shared) {
        barrier = barrier.then(() => shared.clear()).catch(() => {
          // A failed invalidation must not make this process read old Redis
          // values on recovery. All older entries/writers expire by this time.
          bypassUntil = now() + limits.ttlMs + 500;
        });
      }
      return barrier;
    },
    async get(key, load) {
      if (!publicKey(key)) throw new TypeError('Only public display data may be cached');
      if (!shared) return local.get(key, load);
      if (pending.has(key)) return pending.get(key);
      const version = generation;
      const promise = Promise.resolve().then(async () => {
        await barrier;
        if (now() < bypassUntil) return local.get(key, load);
        let snapshot;
        try { snapshot = await shared.read(key); }
        catch { return local.get(key, load); }
        if (snapshot.hit) return snapshot.value;
        const value = await load();
        if (version === generation) {
          try { await shared.write(key, value, snapshot); } catch { /* Display cache is optional; the database remains authoritative. */ }
        }
        return value;
      }).finally(() => { if (pending.get(key) === promise) pending.delete(key); });
      pending.set(key, promise);
      while (pending.size > limits.maxEntries) pending.delete(pending.keys().next().value);
      return promise;
    },
  };
}
