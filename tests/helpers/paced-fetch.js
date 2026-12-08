import { mock } from 'node:test';
import { performance } from 'node:perf_hooks';

// Large HTTP business suites represent many sequential user actions, not a
// load test. Advance the monotonic clock by 500ms per request without sleeping
// or disabling middleware. Date-based session/stock/payment expiry is untouched.
// Rate-limit tests exercise bursts and refill separately with explicit clocks.
export function createPacedFetch() {
  let now = performance.now();
  const clock = mock.method(performance, 'now', () => now);
  const request = (...args) => {
    now += 500;
    return globalThis.fetch(...args);
  };
  request.restore = () => clock.mock.restore();
  return request;
}
