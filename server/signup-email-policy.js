import { domainToASCII } from 'node:url';
import snapshot from '../shared/disposable-email-domains.json' with { type: 'json' };
import { AppError } from './security.js';

const blockedDomains = new Set(snapshot.domains);
const validDomain = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

export function signupEmailDomain(email) {
  if (typeof email !== 'string' || email.split('@').length !== 2) return null;
  const raw = email.trim().split('@')[1].toLowerCase().replace(/\.$/, '');
  if (/[\s/\\:#?%\[\]]/u.test(raw)) return null;
  const domain = domainToASCII(raw);
  return domain && domain.length <= 253 && validDomain.test(domain) ? domain : null;
}

// Demo uses the pinned snapshot. Production's database is authoritative so an
// operator can correct a false positive with a more specific allow rule.
export function isDisposableSignupEmail(email) {
  let domain = signupEmailDomain(email);
  while (domain) {
    if (blockedDomains.has(domain)) return true;
    const dot = domain.indexOf('.');
    if (dot < 0) break;
    domain = domain.slice(dot + 1);
  }
  return false;
}

export async function assertSignupEmailAllowed(store, email, checkDomain) {
  const domain = signupEmailDomain(email);
  if (!domain) throw new AppError('Địa chỉ email không hợp lệ.', 400);
  let blocked;
  if (store.db) blocked = isDisposableSignupEmail(email);
  else {
    try {
      blocked = await store.query(store.client.rpc('signup_email_is_disposable', { p_domain: domain }));
      if (typeof blocked !== 'boolean') throw new Error('Invalid policy response');
    } catch {
      // A missing migration or unavailable policy must never silently permit a
      // registration that the Auth database would otherwise reject.
      throw new AppError('Chưa thể kiểm tra email đăng ký. Vui lòng thử lại sau.', 503);
    }
  }
  if (!blocked && checkDomain && await checkDomain(domain) === true) {
    if (!store.db) {
      // An explicit, most-specific database allow rule also corrects remote
      // false positives. Never let an API verdict overwrite operator rules.
      try {
        const candidates = [];
        let suffix = domain;
        while (suffix.includes('.')) { candidates.push(suffix); suffix = suffix.slice(suffix.indexOf('.') + 1); }
        const rules = await store.query(store.client.from('signup_email_domains').select('domain,blocked').in('domain', candidates));
        if (!Array.isArray(rules) || rules.some(rule => !candidates.includes(rule.domain) || typeof rule.blocked !== 'boolean')) throw new Error('Invalid policy rules');
        const rule = rules.sort((a, b) => b.domain.length - a.domain.length)[0];
        if (rule?.blocked === false) return;
      } catch { throw new AppError('Chưa thể kiểm tra email đăng ký. Vui lòng thử lại sau.', 503); }
    }
    blocked = true;
  }
  if (blocked) throw Object.assign(new AppError(
    'Email tạm thời không được hỗ trợ. Vui lòng dùng email cá nhân hoặc công việc.', 400,
  ), { code: 'DISPOSABLE_EMAIL' });
}
