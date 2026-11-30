import { createHash } from 'node:crypto';
import { AppError, encrypt, decrypt, digest } from './security.js';
import { accountConsentRecord } from './legal-consent.js';
import { assertSignupEmailAllowed } from './signup-email-policy.js';

// Admin Auth creates a real user or returns an error; it never returns the
// obfuscated success response used by public signUp for existing accounts.
export async function registerSupabase(store, authClient, input, checkDomain) {
  const consent = accountConsentRecord(input.legal, 'email-registration');
  await assertSignupEmailAllowed(store, input.email, checkDomain);
  const conflicts = await store.query(store.client.rpc('registration_conflicts', {
    p_email: input.email, p_name: input.name,
  }));
  if (conflicts.email) throw new AppError('Email đã được sử dụng.', 409);
  if (conflicts.name) throw new AppError('Tên đăng ký đã được sử dụng.', 409);
  const { data, error } = await store.client.auth.admin.createUser({
    email: input.email,
    password: input.password,
    email_confirm: false,
    user_metadata: { name: input.name, registration_name: input.name },
    app_metadata: { legal_acceptance: consent },
  });
  if (error || !data?.user) {
    if (['email_exists', 'user_already_exists'].includes(error?.code))
      throw new AppError('Email đã được sử dụng.', 409);
    // A concurrent registration may have won the unique name constraint.
    const latest = await store.query(store.client.rpc('registration_conflicts', {
      p_email: input.email, p_name: input.name,
    }));
    if (latest.email || latest.name)
      throw new AppError(latest.email ? 'Email đã được sử dụng.' : 'Tên đăng ký đã được sử dụng.', 409);
    throw new AppError('Không thể tạo tài khoản. Vui lòng thử lại sau.', 503);
  }
  const delivery = await authClient.auth.resend({ type: 'signup', email: input.email });
  return { pending: data.user, sent: !delivery.error };
}

export function createRegistration({ config, store, makeAuthClient, nonceStore, clock = Date.now, checkDomain }) {
  const key = createHash('sha256').update(config.encryption).update('registration-challenge-v1').digest('hex');
  const issue = (user, sent) => ({ email: user.email, verification_required: true, sent,
    challenge: encrypt(JSON.stringify({ uid: user.id, email: user.email, expires: clock() + 10 * 60000 }), key),
    retry_after: 60,
    message: sent ? 'Nhập mã xác nhận đã gửi tới email để hoàn tất đăng ký.' : 'Tài khoản chưa được xác minh. Chưa gửi được email, vui lòng gửi lại mã sau.' });
  async function pending(email, uid) {
    if (!uid) {
      const row = await store.query(store.client.from('profiles').select('id').eq('email', email).maybeSingle());
      uid = row?.id;
    }
    if (!uid) return null;
    const { data, error } = await store.client.auth.admin.getUserById(uid);
    if (error) throw new AppError('Chưa thể kiểm tra tài khoản. Vui lòng thử lại.', 503);
    return data?.user?.email?.toLowerCase() === email && !data.user.email_confirmed_at ? data.user : null;
  }
  return {
    async register(input) {
      const result = await registerSupabase(store, makeAuthClient(), input, checkDomain);
      return issue({ ...result.pending, email: input.email }, result.sent);
    },
    async resend(email) {
      await assertSignupEmailAllowed(store, email, checkDomain);
      // Reserve per address across browsers/replicas before contacting Auth.
      if (!await nonceStore.consume(digest(`registration-send:${key}:${email}:${Math.floor(clock() / 60000)}`), clock() + 120000))
        throw new AppError('Vui lòng chờ một phút trước khi gửi lại mã.', 429);
      const user = await pending(email);
      if (!user) throw new AppError('Không có đăng ký chờ xác minh. Hãy đăng nhập hoặc đăng ký tài khoản mới.', 400);
      const { error } = await makeAuthClient().auth.resend({ type: 'signup', email });
      return issue(user, !error);
    },
    async verify({ challenge, code }) {
      let value;
      try {
        value = JSON.parse(decrypt(challenge, key));
        if (!value.uid || !value.email || value.expires <= clock() || value.expires > clock() + 10 * 60000) throw new Error();
      } catch { throw new AppError('Yêu cầu xác minh hết hạn hoặc không hợp lệ. Hãy gửi lại mã.', 400); }
      // A signup receipt cannot be used as an alternate login/recovery for an
      // already-confirmed account (including one with the password OTP gate).
      if (!await pending(value.email, value.uid)) throw new AppError('Tài khoản không còn chờ xác minh. Hãy đăng nhập.', 409);
      await assertSignupEmailAllowed(store, value.email, checkDomain);
      // Browser/IP changes and resends share an account budget across replicas.
      // Each claim is retained for 120s, within the existing nonce RPC's bound.
      let reserved = false;
      for (let slot = 0; slot < 5; slot++) {
        if (await nonceStore.consume(digest(`registration-check:${value.uid}:${Math.floor(clock() / 120000)}:${slot}`), clock() + 120000)) {
          reserved = true; break;
        }
      }
      if (!reserved) throw Object.assign(new AppError('Đã thử mã quá nhiều lần. Vui lòng chờ 2 phút rồi thử lại.', 429), { retry_after: 120 });
      const client = makeAuthClient();
      const { data, error } = await client.auth.verifyOtp({ email: value.email, token: code, type: 'email' });
      if (error || !data?.session || data.user?.id !== value.uid || !data.user.email_confirmed_at)
        throw new AppError('Mã xác nhận không đúng, đã dùng hoặc hết hạn.', 400);
      return { session: data.session, user: await store.profile(data.user.id) };
    },
  };
}
