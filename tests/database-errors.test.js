import test from 'node:test';
import assert from 'node:assert/strict';
import { SupabaseStore } from '../server/supabase-store.js';

test('store exposes only exact approved business errors, never P0001 diagnostics or near matches', async t => {
  t.mock.method(console, 'error', () => {});
  const query = error => SupabaseStore.prototype.query.call({}, Promise.resolve({ data: null, error }));
  for (const message of ['Số dư ví không đủ', 'Không tìm thấy sản phẩm', 'Bạn đã có yêu cầu đổi tên đang chờ duyệt'])
    await assert.rejects(query({ code: 'P0001', message }), { message, status: 400 });
  for (const message of ['relation private_users does not exist', 'P0001: secret=hidden', 'Số dư ví không đủ\nDETAIL: private table', 'Không tìm thấy sản phẩm: api_key=hidden', 'Admin required'])
    await assert.rejects(query({ code: 'P0001', message, details: 'private', hint: 'private' }), { message: 'Không thể xử lý dữ liệu.', status: 400 });
  for (const code of ['42P01', 'XX000', 'PGRST200', '42501'])
    await assert.rejects(query({ code, message: 'private table path and credentials' }), { message: 'Không thể xử lý dữ liệu.', status: 400 });
  await assert.rejects(query({ code: '23505', message: 'private constraint name' }), { message: 'Dữ liệu trùng lặp.', status: 409 });
  assert.deepEqual(await SupabaseStore.prototype.query.call({}, Promise.resolve({ data: [1], error: null })), [1]);
});
