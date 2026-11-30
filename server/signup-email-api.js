import { signupEmailDomain } from './signup-email-policy.js';

// This free endpoint takes a domain only: never send a mailbox, token or user IP.
// Remote checks supplement the database policy; null means use that local result.
export function createDisposableDomainLookup({ fetcher = fetch, clock = () => performance.now(), timeoutMs = 2500 } = {}) {
  const cache = new Map(), pending = new Map();
  let nextLookupAt = -Infinity;
  function remember(domain, value, ttl) {
    cache.delete(domain);
    if (cache.size >= 1024) cache.delete(cache.keys().next().value);
    cache.set(domain, { value, expires: clock() + ttl });
  }
  return async function lookup(domain) {
    if (typeof domain !== 'string' || signupEmailDomain(`lookup@${domain}`) !== domain) return null;
    const cached = cache.get(domain);
    if (cached && cached.expires > clock()) return cached.value;
    cache.delete(domain);
    if (pending.has(domain)) return pending.get(domain);
    // Bound requests without queuing signup traffic behind an external service.
    if (pending.size >= 4 || clock() < nextLookupAt) return null;
    nextLookupAt = clock() + 1000;
    const request = Promise.resolve().then(async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const url = new URL('https://disposable.debounce.io/');
        url.searchParams.set('email', domain);
        const response = await fetcher(url, { method: 'GET', redirect: 'error', credentials: 'omit',
          headers: { Accept: 'application/json' }, signal: controller.signal });
        if (!response.ok || !response.body) throw new Error('Disposable lookup unavailable');
        const reader = response.body.getReader();
        let text = '', bytes = 0;
        const decoder = new TextDecoder();
        try {
          while (true) {
            const chunk = await reader.read();
            if (chunk.done) break;
            bytes += chunk.value.byteLength;
            if (bytes > 1024) throw new Error('Disposable lookup response too large');
            text += decoder.decode(chunk.value, { stream: true });
          }
          text += decoder.decode();
        } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
        const value = JSON.parse(text).disposable;
        if (![true, false, 'true', 'false'].includes(value)) throw new Error('Invalid disposable lookup response');
        const disposable = value === true || value === 'true';
        remember(domain, disposable, disposable ? 6 * 3600000 : 3600000);
        return disposable;
      } catch {
        controller.abort();
        // Includes timeouts, rate limits, redirects and invalid provider data.
        // Never switch to a paid endpoint, log the response, or cache it as safe.
        remember(domain, null, 60000);
        nextLookupAt = Math.max(nextLookupAt, clock() + 30000);
        return null;
      } finally { clearTimeout(timer); pending.delete(domain); }
    });
    pending.set(domain, request);
    return request;
  };
}
