import { createHash } from 'node:crypto';
import { decrypt, encrypt } from './security.js';

export const sessionMaxAge = 7 * 86400000;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Only call for an access token returned/verified by Auth, never an unverified
// browser header. These claims bind the encrypted cookie to one Auth session.
export function sessionIdentity(token) {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return uuid.test(claims.sub) && uuid.test(claims.session_id)
      ? { uid: claims.sub, sid: claims.session_id } : null;
  } catch { return null; }
}

export function createRefreshCookies(encryption, clock = Date.now) {
  const key = createHash('sha256').update(Buffer.from(encryption, 'hex'))
    .update('keynest/refresh-cookie/v1').digest('hex');
  return {
    encode(session) {
      const identity = sessionIdentity(session.access_token);
      if (!identity || typeof session.refresh_token !== 'string' || !session.refresh_token.length || session.refresh_token.length > 1024)
        throw new Error('Invalid Auth session for cookie delivery');
      return 'v1.' + encrypt(JSON.stringify({ ...identity, token: session.refresh_token,
        expires: clock() + sessionMaxAge }), key);
    },
    read(value, { allowExpired = false } = {}) {
      try {
        if (typeof value !== 'string' || value.length > 3800 || !/^v1\.[a-f0-9]{24}:[a-f0-9]+:[a-f0-9]{32}$/.test(value)) return null;
        const data = JSON.parse(decrypt(value.slice(3), key));
        if (!uuid.test(data.uid) || !uuid.test(data.sid) || typeof data.token !== 'string' || !data.token.length || data.token.length > 1024 ||
          !Number.isSafeInteger(data.expires) || data.expires > clock() + sessionMaxAge || (!allowExpired && data.expires <= clock())) return null;
        return data;
      } catch { return null; }
    },
  };
}
