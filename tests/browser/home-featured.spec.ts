import { test, expect } from '@playwright/test';

test('featured section honors admin selection, category counts and removal without filling from ordinary products', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('kn-academic-notice-dismissed-v1', '1'));
  const products = [
    // Ordinary products precede selected ones, including when fewer than six
    // featured products exist; they must still stay out of the featured grid.
    { slug: 'ordinary-game', category: 'game', featured: false },
    { slug: 'ordinary-gift', category: 'gift', featured: false },
    { slug: 'chosen-game', category: 'game', featured: true },
    { slug: 'chosen-proxy', category: 'mmo', featured: true },
  ].map(p => ({ ...p, id: p.slug, name: p.slug, platform: 'KEYNEST', subcategory: '',
    subtitle: '', description: '', image: '', active: true, review_count: 0, rating_average: 0, rating_counts: [],
    variants: [{ id: p.slug, name: 'Standard', price: 100000, original_price: 100000,
      stock: 10, region: 'VN', delivery: 'manual', warranty_days: 0 }],
  }));
  await page.route('**/api/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/api/me' || path === '/api/auth/refresh')
      return route.fulfill({ status: 401, json: { code: 'AUTH_REQUIRED' } });
    return route.fulfill({ json: path === '/api/region' ? { allowed: true }
      : path === '/api/config' ? { mode: 'supabase', captcha: { enabled: false } }
      : path === '/api/products' ? products
      : path === '/api/categories' ? [
        { id: 'game', name: 'Game key' }, { id: 'gift', name: 'Gift card' }, { id: 'mmo', name: 'MMO & Proxy' },
      ] : [] });
  });
  await page.goto('/');
  const section = page.locator('.home-section').filter({ has: page.getByRole('heading', { name: 'Sản phẩm nổi bật', exact: true }) });
  const cards = section.locator('.card-name');
  const tabs = section.locator('.category-tabs');
  await expect(cards).toHaveText(['chosen-game', 'chosen-proxy']);
  await expect(tabs.getByRole('button', { name: /Tất cả/ }).locator('span')).toHaveText('2');
  await expect(tabs.getByRole('button', { name: /Game key/ }).locator('span')).toHaveText('1');
  await expect(tabs.getByRole('button', { name: /Gift card/ }).locator('span')).toHaveText('0');
  await tabs.getByRole('button', { name: /Game key/ }).click();
  await expect(cards).toHaveText(['chosen-game']);
  await tabs.getByRole('button', { name: /Gift card/ }).click();
  await expect(cards).toHaveCount(0);
  await expect(section).toContainText('Chưa có sản phẩm nổi bật trong danh mục này.');
  // The budget section still includes ordinary products for this category.
  await expect(page.locator('.budget-section .card-name')).toHaveText(['ordinary-gift']);
  products.forEach(p => { p.featured = false; });
  await page.reload();
  await expect(cards).toHaveCount(0);
  await expect(tabs.getByRole('button', { name: /Tất cả/ }).locator('span')).toHaveText('0');
  await expect(section).toContainText('Chưa có sản phẩm nổi bật trong danh mục này.');
  await expect(page.locator('.budget-section .card-name')).toHaveCount(4);
});
