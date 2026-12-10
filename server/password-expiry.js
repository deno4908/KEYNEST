import { AppError } from './security.js';
import { isSocialSession } from './accounts.js';

export function demoPasswordPolicy(store, uid, now = Date.now()) {
  const settings = store.db.security_settings;
  const user = store.db.users.find(row => row.id === uid);
  if (!settings || !user) return null;
  if (settings.password_max_age_days === 0) {
    const needsChange = Date.parse(user.password_changed_at || settings.password_activated_at) <= Date.parse(settings.password_activated_at);
    return { enabled: settings.password_expiry_enabled, max_age_days: 0,
      expires_at: needsChange ? settings.password_activated_at : null,
      expired: settings.password_expiry_enabled && needsChange };
  }
  const expires = Math.max(Date.parse(user.password_changed_at || settings.password_activated_at), Date.parse(settings.password_activated_at))
    + settings.password_max_age_days * 86400000;
  return { enabled: settings.password_expiry_enabled, max_age_days: settings.password_max_age_days,
    expires_at: new Date(expires).toISOString(), expired: settings.password_expiry_enabled && expires <= now };
}

export function passwordUser(req) {
  const social = !!req.authToken && isSocialSession(req.authToken);
  const policy = social ? null : req.passwordPolicy;
  return { ...req.user, password_expired: policy?.expired === true,
    password_expires_at: policy?.enabled ? policy.expires_at : null };
}
export function applyPasswordPolicy(req) {
  // Called only after provider token verification, suspension, MFA and admin OTP.
  req.user = passwordUser(req);
  const path = (req.originalUrl || '').split('?')[0].toLowerCase().replace(/\/+$/, '');
  const allowed = (['GET', 'HEAD'].includes(req.method) && ['/api/me', '/api/me/password-policy'].includes(path))
    || (req.method === 'POST' && path === '/api/me/password')
    || /^\/api\/auth\/(?:mfa|admin-otp)\//.test(path);
  if (req.user.password_expired && !allowed) throw Object.assign(
    new AppError('Mật khẩu đã hết hạn. Vui lòng đổi mật khẩu mới để tiếp tục.', 403), { code: 'PASSWORD_EXPIRED' });
}
