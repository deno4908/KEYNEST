import test from 'node:test';
import assert from 'node:assert/strict';
import { inventoryInput } from '../server/inventory-input.js';

test('inventory entries and legacy payloads keep the same limits and internal values', () => {
  for (const field of ['entries', 'secrets']) {
    assert.deepEqual(inventoryInput.parse({ [field]: ['  SYNTHETIC-KEY  '] }), { secrets: ['SYNTHETIC-KEY'] });
    assert.equal(inventoryInput.parse({ [field]: Array(100).fill('X'.repeat(2000)) }).secrets.length, 100);
    for (const invalid of [[], [' '], [null], ['X'.repeat(2001)], Array(101).fill('X'), 'X']) {
      assert.equal(inventoryInput.safeParse({ [field]: invalid }).success, false);
    }
  }
  for (const input of [{}, { entries: ['X'], secrets: ['Y'] }, { entries: ['X'], user_id: 'attacker' }]) {
    assert.equal(inventoryInput.safeParse(input).success, false);
  }
});
