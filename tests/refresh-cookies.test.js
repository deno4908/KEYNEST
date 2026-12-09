import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRefreshCookies, sessionMaxAge } from '../server/refresh-cookies.js';
import { encrypt } from '../server/security.js';

const uid = '11111111-1111-4111-8111-111111111111', sid = '22222222-2222-4222-8222-222222222222';
const session = { access_token: `h.${Buffer.from(JSON.stringify({ sub: uid, session_id: sid })).toString('base64url')}.s`, refresh_token: 'private-refresh-token' };

test('refresh cookie uses randomized authenticated encryption, session binding, purpose separation and expiry', () => {
  let now = 1800000000000;
  const master = 'ab'.repeat(32), cookies = createRefreshCookies(master, () => now);
  const first = cookies.encode(session), second = cookies.encode(session);
  assert.notEqual(first, second);
  assert.ok(!first.includes(session.refresh_token));
  assert.deepEqual(cookies.read(first), { uid, sid, token: session.refresh_token, expires: now + sessionMaxAge });
  assert.ok(first.length < 3800);
  assert.equal(createRefreshCookies('cd'.repeat(32), () => now).read(first), null);
  const foreignKey = createHash('sha256').update(Buffer.from(master, 'hex')).update('keynest/oauth/v1').digest('hex');
  assert.equal(cookies.read('v1.' + encrypt(JSON.stringify({ uid, sid, token: session.refresh_token, expires: now + 10000 }), foreignKey)), null);
  for (const bad of [undefined, '', session.refresh_token, first + ':extra', first.replace('v1.', 'v2.'), first.slice(0, -2) + (first.endsWith('aa') ? 'bb' : 'aa'), 'v1.' + 'a'.repeat(4000)])
    assert.equal(cookies.read(bad), null);
  now += sessionMaxAge;
  assert.equal(cookies.read(first), null);
  assert.equal(cookies.read(first, { allowExpired: true }).sid, sid);
  assert.throws(() => cookies.encode({ ...session, access_token: 'unverified.invalid' }));
});
