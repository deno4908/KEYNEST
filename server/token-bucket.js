import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { AppError } from './security.js';

// Credit is an integer: one request costs windowMs, each millisecond adds
// capacity credits. Fractional tokens survive without floating point drift.
// Redis TIME gives all API processes the same clock. Only successful requests
// write state; denied traffic cannot prolong a bucket's lifetime.
export const tokenBucketScript = `
redis.replicate_commands()
local capacity = tonumber(ARGV[1])
local period = tonumber(ARGV[2])
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local state = redis.call('HMGET', KEYS[1], 'credit', 'stamp')
local credit = capacity * period
if state[1] then
  local stamp = tonumber(state[2])
  now = math.max(now, stamp)
  credit = math.min(credit, tonumber(state[1]) + (now - stamp) * capacity)
end
local allowed = 0
local retry = 0
if credit >= period then
  allowed = 1
  credit = credit - period
else
  retry = math.ceil((period - credit) / capacity)
end
local reset = math.ceil((capacity * period - credit) / capacity)
if allowed == 1 then
  redis.call('HSET', KEYS[1], 'credit', credit, 'stamp', now)
  redis.call('PEXPIRE', KEYS[1], math.max(1, reset))
end
return {allowed, math.floor(credit / period), retry, reset}
`;
const scriptSha = createHash('sha1').update(tokenBucketScript).digest('hex');
export const rateLimitUnavailable = () => new AppError('Giới hạn truy cập tạm thời không khả dụng. Vui lòng thử lại.', 503);

function validatePolicy({ capacity, windowMs }) {
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 100000 ||
      !Number.isSafeInteger(windowMs) || windowMs < 1 || windowMs > 86400000) {
    throw new TypeError('Invalid token bucket policy');
  }
}

export function createRedisTokenBucket({ sendCommand, prefix = 'keynest:tb:v1:' }) {
  return async (key, policy) => {
    validatePolicy(policy);
    const args = ['1', prefix + key, String(policy.capacity), String(policy.windowMs)];
    let result;
    try {
      try { result = await sendCommand(['EVALSHA', scriptSha, ...args]); }
      catch (error) {
        if (!error?.message?.startsWith('NOSCRIPT')) throw error;
        result = await sendCommand(['EVAL', tokenBucketScript, ...args]);
      }
      if (!Array.isArray(result) || result.length !== 4 || result.some(n => !Number.isSafeInteger(Number(n)) || Number(n) < 0) ||
          ![0, 1].includes(Number(result[0])) || Number(result[1]) > policy.capacity ||
          Number(result[2]) > policy.windowMs || Number(result[3]) > policy.windowMs) throw new Error('Invalid bucket result');
    } catch { throw rateLimitUnavailable(); }
    return { allowed: Number(result[0]) === 1, remaining: Number(result[1]), retryMs: Number(result[2]), resetMs: Number(result[3]) };
  };
}

// Used for local/demo mode only when Redis is explicitly disabled. Bounded RAM;
// do not evict active buckets to make room for a flood of new identities.
export function createMemoryTokenBucket({ clock = () => performance.now(), maxKeys = 10000 } = {}) {
  if (!Number.isInteger(maxKeys) || maxKeys < 1) throw new TypeError('Invalid token bucket bound');
  const entries = new Map();
  let sweep = entries.entries();
  return (key, policy) => {
    validatePolicy(policy);
    const now = Math.floor(clock());
    // Amortized bounded cleanup, with no per-bucket timers.
    for (let i = 0; i < 16; i++) {
      let item = sweep.next();
      if (item.done) { sweep = entries.entries(); break; }
      if (item.value[1].expires <= now) entries.delete(item.value[0]);
    }
    const state = entries.get(key);
    const stamp = Math.max(now, state?.stamp ?? now);
    let credit = policy.capacity * policy.windowMs;
    if (state) credit = Math.min(credit, state.credit + (stamp - state.stamp) * policy.capacity);
    const allowed = credit >= policy.windowMs;
    if (allowed) credit -= policy.windowMs;
    const resetMs = Math.ceil((policy.capacity * policy.windowMs - credit) / policy.capacity);
    if (allowed) {
      if (!state && entries.size >= maxKeys) throw rateLimitUnavailable();
      entries.set(key, { credit, stamp, expires: stamp + Math.max(1, resetMs) });
    }
    return { allowed, remaining: Math.floor(credit / policy.windowMs),
      retryMs: allowed ? 0 : Math.ceil((policy.windowMs - credit) / policy.capacity), resetMs };
  };
}
