import { Router } from 'express';
import { z } from 'zod';
import { AppError, decrypt } from './security.js';
import { requireSeller } from './seller-accounting.js';

const filters = z.object({
  state: z.enum(['available', 'assigned', 'all']).default('available'),
  page: z.coerce.number().int().min(1).max(10000).default(1),
  page_size: z.coerce.number().int().min(1).max(50).default(25),
}).strict();

export function inventoryViewRouter({ store, auth, limiter }) {
  const router = Router();
  const authorize = async (req, scope) => {
    if (req.user.role !== scope) throw new AppError('Không có quyền xem kho này.', 403);
    if (scope === 'seller') requireSeller(req.user);
    const id = z.uuid().parse(req.params.variant);
    const product = store.db?.products.find(p => p.variants.some(v => v.id === id));
    const variant = store.db ? product?.variants.find(v => v.id === id)
      : await store.query(store.client.from('variants').select('id,delivery,unlimited,product:products!inner(seller_id)').eq('id', id).maybeSingle());
    if (!variant || (scope === 'seller' && (product?.seller_id ?? variant.product?.seller_id) !== req.user.id))
      throw new AppError('Không có quyền xem kho này.', 403);
    if (variant.delivery !== 'key') throw new AppError('Gói này không sử dụng kho mã hoặc tài khoản.', 409);
    return variant;
  };
  for (const scope of ['admin', 'seller']) {
    const path = `/${scope}/variants/:variant/inventory`;
    router.get(path, auth, limiter(60, 60000, 'inventory-view'), async (req, res) => {
      res.set('Cache-Control', 'private, no-store');
      const variant = await authorize(req, scope);
      const query = filters.parse(req.query);
      if (variant.unlimited) {
        const present = store.db ? Boolean(store.db.sharedKeys?.[variant.id])
          : Boolean(await store.query(store.client.from('variant_shared_keys').select('variant_id').eq('variant_id', variant.id).maybeSingle()));
        return res.json({ shared: true, page: 1, page_size: query.page_size, total: present ? 1 : 0,
          items: present ? [{ id: 'shared', state: 'shared' }] : [] });
      }
      const result = await store.inventory(variant.id, query);
      res.json({ ...result, shared: false, items: result.items.map(row => ({ id: row.id, state: row.order_id ? 'assigned' : 'available' })) });
    });
    router.post(`${path}/:entry/reveal`, auth, limiter(60, 60000, 'inventory-reveal'), async (req, res) => {
      res.set('Cache-Control', 'private, no-store');
      const variant = await authorize(req, scope);
      z.object({}).strict().parse(req.body);
      const entry = z.union([z.literal('shared'), z.uuid()]).parse(req.params.entry);
      if (Boolean(variant.unlimited) !== (entry === 'shared')) throw new AppError('Không tìm thấy mã trong kho.', 404);
      let secret;
      if (entry === 'shared') {
        secret = store.db ? store.db.sharedKeys?.[variant.id]
          : (await store.query(store.client.from('variant_shared_keys').select('secret').eq('variant_id', variant.id).maybeSingle()))?.secret;
      } else {
        secret = store.db ? store.db.inventory.find(row => row.id === entry && row.variant_id === variant.id)?.secret
          : (await store.query(store.client.from('inventory').select('secret').eq('id', entry).eq('variant_id', variant.id).maybeSingle()))?.secret;
      }
      if (!secret) throw new AppError('Không tìm thấy mã trong kho.', 404);
      let value;
      try { value = decrypt(secret, store.key); }
      catch { throw new AppError('Không thể đọc mã trong kho. Vui lòng liên hệ quản trị viên.', 503); }
      // Audit identifiers only, before returning any decrypted inventory.
      await store.audit(req.user.id, 'view_inventory_entry', `${variant.id}:${entry}`);
      res.json({ value });
    });
  }
  return router;
}
