import { test as baseTest, expect as baseExpect } from '@playwright/test';

// These scenarios exercise the real demo API, including its rate limits.
// Space browser requests instead of disabling those limits for the tests.
const test = baseTest.extend<{ demoBrowser: void }>({
  demoBrowser: [async ({ context }, use) => {
    await context.addInitScript(() => localStorage.setItem('kn-academic-notice-dismissed-v1', '1'));
    let nextRequest = 0;
    await context.route('**/api/**', async route => {
      const now = Date.now();
      const wait = Math.max(0, nextRequest - now);
      nextRequest = Math.max(nextRequest, now) + 250;
      if (wait) await new Promise(resolve => setTimeout(resolve, wait));
      await route.continue();
    });
    await use();
  }, { auto: true }],
});

const expect = baseExpect.configure({ timeout: 15000 });
export { test, expect };
