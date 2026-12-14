# KEYNEST — Bảo mật server, backend và frontend

Tài liệu đối chiếu mã nguồn ngày **10/12/2026**, gồm **30 nhóm kiểm soát**, liên kết repo đang dùng và cách thu bằng chứng. Các kết quả vận hành nêu dưới đây là những mốc đã được xác nhận trong quá trình triển khai; cần thu lại báo cáo khi đánh giá bản đang chạy.

## Cách đọc và thu bằng chứng

| Loại bằng chứng | Chứng minh được gì? | Ví dụ |
| --- | --- | --- |
| Mã nguồn | Cơ chế đã được triển khai trong repo | Backend xác minh CAPTCHA, kiểm tra quyền và giải mã JWE |
| Cấu hình đang dùng | Tính năng được cấu hình trên đúng VPS tại thời điểm kiểm tra | CAPTCHA bật, cổng DB chỉ bind loopback, lịch backup active |
| Kiểm thử hành vi | Luồng hợp lệ thành công và luồng vi phạm bị từ chối | Sai CAPTCHA bị chặn, cookie bị sửa không được chấp nhận |

Có mã nguồn hoặc một dòng config chưa đủ để đánh dấu toàn bộ tính năng đã hoạt động trên production. Các lệnh `node --test`, `python -m unittest`, `npm test` bên dưới chạy tại **máy phát triển/CI**, không chạy để gây tải trên web thật. Lệnh `nginx`, `systemctl`, `ss`, `docker` chạy trên **VPS được ghi rõ**.

### Thu báo cáo đã lọc

Trong PowerShell tại thư mục `MMO_WEB`, với bộ helper đã chuẩn bị trên máy quản trị:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File ".\.data\keynest-migration-20261209\collect-security-evidence.ps1"
```

Kết quả: `KEYNEST_SECURITY_EVIDENCE_READY` và hai báo cáo JSON trong `.data`. Helper này nằm trong thư mục công cụ local, không nằm trong Git. Mã bộ thu được lưu tại [scripts/security-evidence.py](../scripts/security-evidence.py); nếu đã chép lên đúng VPS, chạy riêng:

```bash
# VPS WEB
python3 /root/security-evidence.py web

# VPS Supabase self-host
python3 /root/security-evidence.py selfhost
```

Bộ thu chỉ đọc, xuất các trường đã chọn: quyền DB, cổng, dịch vụ, thuộc tính file và thống kê hàng đợi. Không in `.env`, token, mật khẩu, email/IP khách hay nội dung đơn hàng. Các mục CAPTCHA/API email dùng thêm lệnh riêng ở phần dưới.

### Kiểm tra các cờ backend mà không in secret

Trên **VPS WEB**:

```bash
cd /opt/keynest/current
node --input-type=module <<'JS'
import { config } from './server/config.js';
console.log(JSON.stringify({
  mode: config.mode,
  production: config.production,
  captcha_enabled: config.captcha.enabled,
  captcha_site_key_present: Boolean(config.captcha.siteKey),
  captcha_secret_present: Boolean(config.captcha.secret),
  signup_email_api_enabled: config.signupEmailApi,
  studio_gate_enabled: config.studio.enabled,
  inventory_key_present: Boolean(config.encryption),
}, null, 2));
JS
```

Lệnh đọc cấu hình từ bản release và môi trường của lần chạy lệnh; cần đối chiếu thời điểm restart và kiểm tra HTTP để chứng minh tiến trình web đã nhận cấu hình đó. Không dùng `cat .env`, `docker inspect` toàn bộ hoặc `systemctl show ... -p Environment` để chụp minh chứng.

## Bảng tổng quan

| # | Lớp bảo mật | Nơi thực hiện | Bằng chứng chính |
| --- | --- | --- | --- |
| 1 | HTTPS, CSP và header trình duyệt | Cloudflare/Nginx/Helmet | Chứng thư và response header |
| 2 | Giới hạn khu vực ở Cloudflare | Worker | `request.cf.country`, kiểm tra vùng |
| 3 | WAF ModSecurity + OWASP CRS | VPS WEB | Engine/rule ID và request bị chặn |
| 4 | Rate limit IP và user | Nginx/backend/Redis | HTTP 429, `Retry-After`, test bucket |
| 5 | CAPTCHA v2 được backend xác minh | Frontend/backend/Google | Thiếu/sai token hoặc hostname bị từ chối |
| 6 | Lọc email tạm qua DB + API | Backend/Auth/DeBounce | Miền bị chặn không tạo user/gửi mã |
| 7 | Mã hóa mật khẩu trước khi gửi | Frontend/backend | JWE ECDH-ES + A256GCM, nonce một lần |
| 8 | Mật khẩu mạnh, hash và lịch sử | Backend/Auth/DB | Hash có salt, chặn dùng lại mật khẩu |
| 9 | Chống dò mật khẩu theo email | Backend/DB | Sau 5 lần sai yêu cầu OTP + CAPTCHA |
| 10 | MFA và OTP email admin | Backend/Auth | Thiếu bước xác minh không có quyền |
| 11 | Xác minh đăng ký, khôi phục mật khẩu | Backend/Auth/DB | Mã/link hết hạn, dùng lại bị từ chối |
| 12 | OAuth PKCE và cookie giao dịch | Backend/Auth | Callback thiếu verifier không tạo phiên |
| 13 | Phân quyền role và quyền sở hữu | Backend/DB | Customer không gọi API admin/đơn của người khác |
| 14 | Kiểm tra và thu hồi phiên server | Backend/Auth/DB | Logout lỗi không giả báo thành công |
| 15 | Hết hạn mật khẩu định kỳ | Backend/DB | Hết hạn bị yêu cầu đổi mật khẩu |
| 16 | Chống CSRF | Backend | Sai Origin/header bị trả 403 |
| 17 | Cookie bí mật mã hóa AES-GCM | Backend/trình duyệt | Cookie sửa/sai khóa/hết hạn bị từ chối |
| 18 | Mã hóa key sản phẩm trước khi lưu | Backend/DB | AES-256-GCM và kiểm tra tag |
| 19 | RLS, quyền RPC và `search_path` | PostgreSQL | Quyền thực tế theo role |
| 20 | Siết quyền mặc định đối tượng mới | PostgreSQL | Migration 065 và default ACL |
| 21 | Xác minh lại giao dịch tiền | Backend/Auth/DB | Proof gắn số tiền, đích và phiên |
| 22 | Giới hạn input và che lỗi DB | Backend | Zod, body limit, allowlist lỗi nghiệp vụ |
| 23 | Cô lập cổng, tiến trình, file secret | VPS/Docker/systemd | Loopback, user riêng, mode file |
| 24 | IDS, ban IP thủ công, audit | Nginx/backend/DB | Event, điểm, cảnh báo và lịch sử thao tác |
| 25 | Backup mã hóa và kiểm tra phục hồi | VPS/age/rclone | SHA-256, lịch backup, thử giải mã |
| 26 | Admin KEYNEST trước Studio Basic | Backend/Nginx/DB | Gate production đã cài; kiểm tra chặn công khai đạt |
| 27 | Kiểm tra dependency và CI trước deploy | GitHub Actions | Audit, test DB/Redis/Nginx và build |
| 28 | Giảm nguy cơ SQL injection | Backend/PostgREST/PostgreSQL | Giá trị truyền thành tham số, SQL tĩnh, kiểm thử RPC thật |
| 29 | Giảm nguy cơ XSS | React/HTML renderer/CSP | Nội dung người dùng thành text, URL hợp lệ, không tạo node mã độc |
| 30 | Mỗi mã giảm giá một lần/IP | Backend/PostgreSQL | Unique index, IP server xác định, giữ/trả lượt và rollback |

## Chi tiết và cách chứng minh

### 1. HTTPS, CSP và các header bảo vệ trình duyệt

**Mục đích:** mã hóa đường truyền; hạn chế nguồn script, nhúng trang và việc diễn giải sai kiểu nội dung. [server/index.js](../server/index.js) dùng [Helmet](https://github.com/helmetjs/helmet), có CSP với `object-src 'none'`, `frame-ancestors 'none'`; origin dùng [Nginx](https://github.com/nginx/nginx).

Từ máy có quyền truy cập khu vực Việt Nam, dùng Bash/WSL:

```bash
curl -sS --max-time 15 -D - -o /dev/null https://keynest.store/api/health |
  sed -n -E '/^[Hh][Tt][Tt][Pp]\//p;/^[Cc]ontent-[Ss]ecurity-[Pp]olicy:/p;/^[Ss]trict-[Tt]ransport-[Ss]ecurity:/p;/^[Xx]-[Cc]ontent-[Tt]ype-[Oo]ptions:/p;/^[Xx]-[Ff]rame-[Oo]ptions:/p'
```

**Kỳ vọng:** HTTPS xác minh được chứng thư, có CSP và `nosniff`. Không thêm `-k` khi chứng minh chứng thư hợp lệ. Cloudflare edge và TLS origin là hai chặng; xem `nginx.tls_protocols` trong báo cáo để đối chiếu cấu hình origin, không suy ra từ header ngoài Internet.

### 2. Giới hạn khu vực tại Cloudflare

[deploy/cloudflare-country-handler.js](cloudflare-country-handler.js) quyết định vùng bằng `request.cf.country === 'VN'`. File Worker dùng để triển khai được sinh tại [cloudflare-vietnam-worker.js](cloudflare-vietnam-worker.js). Dữ liệu quốc gia do Cloudflare cung cấp, không tin một header do người gọi tự đặt; xem [tài liệu Request của Cloudflare](https://developers.cloudflare.com/workers/runtime-apis/request/).

```bash
curl -sS --max-time 15 https://keynest.store/api/region
```

**Chứng minh:** so sánh từ hai vị trí kiểm thử được phép: VN nhận `allowed:true`; ngoài VN nhận `allowed:false` và request storefront thông thường bị chặn. Webhook được cho qua riêng vẫn phải xác thực ở backend. Một số trang chính sách được công khai có chủ đích. Không gọi đây là xác thực người dùng hoặc bằng chứng ngăn mọi DDoS. Việc Worker có trong repo chưa chứng minh account Cloudflare đang dùng đúng phiên bản.

### 3. WAF ModSecurity và OWASP CRS

[ModSecurity](https://github.com/owasp-modsecurity/ModSecurity) phân tích request; [OWASP CRS](https://github.com/coreruleset/coreruleset) cung cấp bộ rule. Trên **VPS WEB**, chỉ hiện các dòng liên quan:

```bash
nginx -T 2>/dev/null | sed -n -E '/^[[:space:]]*modsecurity[[:space:]]+(on|off)[[:space:]]*;/p'
sed -n -E '/^[[:space:]]*SecRuleEngine[[:space:]]+(On|Off|DetectionOnly)[[:space:]]*$/p' /etc/modsecurity/modsecurity.conf
```

**Kỳ vọng:** `modsecurity on`, engine `On`, log đã khử thông tin nhạy cảm có rule ID khi kiểm thử trên staging. `DetectionOnly` chỉ ghi nhận. Nếu file thiếu, xác định file include thật thay vì kết luận WAF tắt. Không spam hoặc thử payload phá hoại trên production để chụp bằng chứng.

### 4. Rate limit nhiều lớp: Nginx, backend và Redis

[server/rate-limits.js](../server/rate-limits.js) và [token-bucket.js](../server/token-bucket.js) có ngân sách IP trước bước xác thực, sau đó thêm ngân sách user đã xác minh cho checkout, đổi mật khẩu, rút/hoàn tiền và API quản trị. Redis chia sẻ bucket giữa các tiến trình; [express-rate-limit](https://github.com/express-rate-limit/express-rate-limit) được dùng cho chuẩn hóa khóa IP, thuật toán bucket là phần triển khai của KEYNEST.

Trên **VPS WEB**:

```bash
nginx -T 2>/dev/null | sed -n -E '/^[[:space:]]*limit_req_zone[[:space:]]/s/.*rate=([0-9]+r\/[sm]).*/rate=\1/p;/^[[:space:]]*limit_req_status[[:space:]]+[0-9]+[[:space:]]*;/p'
sed -n -E '/^(port|protected-mode|unixsocketperm|maxmemory-policy)[[:space:]]/p' /etc/keynest-redis/redis.conf
```

Nếu Redis config ở vị trí khác, dùng đường dẫn đã xác định trong triển khai. Bản repo: [deploy/redis/redis.conf](redis/redis.conf).

```bash
node --test tests/rate-limits.test.js tests/ids-rate-limits.test.js
```

**Kỳ vọng:** hết ngân sách trả `429` và `Retry-After`; thay ID đơn không tạo ngân sách mới. Các tài khoản chung IP cùng chịu lớp IP, admin cũng chịu giới hạn. Nginx có thể chặn trước Express nên IDS cần cả nguồn log Nginx.

**Chặng Studio → WEB:** mỗi lần Studio xác minh quyền có thể tạo một request tới `/api/studio-gate/check` từ VPS Supabase. Kiểm tra ngày 13/12/2026 xác định 993 lượt bị Nginx WEB chặn bởi ngân sách API chung `2r/s`; các lượt này tạo cảnh báo IDS thật dù chưa chứng minh có xâm nhập. [Bộ sửa giới hạn riêng](studio/fix-web-limits.py) đã áp dụng thành công trên VPS WEB ngày 13/12/2026: sao chép chính sách proxy hiện có cho đúng đường dẫn, dùng zone `keynest_studio_check` ở `10r/s`, burst 599, phối hợp với ngân sách backend 600 request/phút. Kiểm thử Nginx cô lập, kiểm tra cấu hình đầy đủ và xác minh sau reload đều đạt (`KEYNEST_STUDIO_WEB_RATE_FIX_COMPLETED`). Các API khác giữ ngân sách cũ. Bộ thu vẫn ghi nhận vượt giới hạn Studio riêng tại `/nginx/studio-check`; không miễn toàn bộ IP VPS hoặc loại sự kiện WAF. Cần theo dõi request mới khi dùng Studio để xác nhận tình trạng cảnh báo lặp lại đã hết; kết quả cài đặt chưa thay thế bước theo dõi này.

### 5. Google reCAPTCHA v2 Checkbox

Widget tại [src/Recaptcha.tsx](../src/Recaptcha.tsx); backend tại [server/captcha.js](../server/captcha.js). Backend gửi token tới Google `siteverify`, kiểm tra `success` và **hostname đúng website**. Secret chỉ nằm server; `/api/config` chỉ cung cấp site key và trạng thái bật. Google mô tả xác minh token ở [tài liệu server-side verification](https://developers.google.com/recaptcha/docs/verify).

Khi bật `RECAPTCHA_ENABLED=true`, CAPTCHA bảo vệ đăng nhập email, đăng ký/gửi lại/xác minh đăng ký, quên mật khẩu và các luồng tạo hỗ trợ/bảo hành được gắn guard. Luồng OTP sau nhiều lần sai mật khẩu **bắt buộc có CAPTCHA**; chưa cấu hình thì trả lỗi, không tự bỏ qua. OAuth dùng bảo vệ riêng.

**Chứng minh cấu hình:** chạy lệnh kiểm tra cờ ở đầu tài liệu; cần `captcha_enabled`, `captcha_site_key_present`, `captcha_secret_present` đều `true`. Không in hai giá trị key để chụp ảnh.

```bash
node --test tests/captcha.test.js tests/support-captcha-api.test.js tests/login-recovery.test.js
```

**Kỳ vọng:** thiếu/sai token hoặc sai hostname bị từ chối; Google lỗi trả `503`; production từ chối test key. Kiểm tra UI có checkbox chỉ là một phần; cần chứng minh backend cũng chặn request bỏ qua widget.

### 6. Lọc email tạm: danh sách DB và API DeBounce

Hai lớp phối hợp tại [signup-email-policy.js](../server/signup-email-policy.js), [signup-email-api.js](../server/signup-email-api.js) và [migration 059](../supabase/migrations/059_signup_email_policy.sql):

- **DB:** danh sách miền từ [disposable-email-domains](https://github.com/disposable-email-domains/disposable-email-domains), snapshot cố định tại [shared/disposable-email-domains.json](../shared/disposable-email-domains.json). Có chuẩn hóa domain/IDN và kiểm tra miền cha. Trigger Auth bảo vệ cả user mới từ OAuth hoặc gọi Auth trực tiếp.
- **API:** [DeBounce Disposable Detection](https://debounce.com/free-disposable-check-api/) bổ sung phát hiện ở luồng đăng ký của backend khi `SIGNUP_EMAIL_API_ENABLED=true`. Request chỉ gửi **domain**, không gửi đầy đủ email, token hay IP khách. Có timeout, cache, gộp request và giới hạn số lượt gọi.

DB là nguồn chính: quy tắc cho phép cụ thể của admin có thể sửa báo nhầm. API ngoài lỗi/rate limit thì tiếp tục bằng chính sách DB, không coi lỗi API là kết quả “email an toàn”. DB policy không truy cập được thì luồng bị dừng. OAuth/Auth trực tiếp dùng trigger DB, không gọi DeBounce từ trigger. Lọc miền tạm không chứng minh mailbox tồn tại hoặc người dùng sở hữu email; bước OTP làm việc đó.

```bash
node --test tests/signup-email-policy.test.js tests/signup-email-api.test.js
```

**Kỳ vọng:** miền bị cấm không tạo tài khoản/gửi mã; subdomain của miền cấm bị chặn; tên giả như `mailinator.com.example.org` không bị nhận nhầm là `mailinator.com`. Chỉ chụp trạng thái và thống kê, không xuất danh sách email khách.

### 7. Mã hóa mật khẩu phía frontend trước khi gửi

[src/password-transport.ts](../src/password-transport.ts) sử dụng [jose](https://github.com/panva/jose) để tạo **JWE `ECDH-ES` trên P-256 + `A256GCM`**. Backend [server/password-transport.js](../server/password-transport.js) giải mã, giới hạn thuật toán và kiểm tra `kid`, mục đích, route, thời gian và nonce do server ký.

Luồng: lấy public JWK từ `/api/auth/password-key` → mã hóa body trong trình duyệt → gửi `{encrypted_credentials: "..."}` → server xác thực và tiêu thụ nonce dùng một lần. Hạn yêu cầu **120 giây**; production Supabase từ chối body mật khẩu plaintext ở các đường login/register/reset/đổi mật khẩu được bảo vệ. Nonce được tiêu thụ nguyên tử qua DB, chống dùng lại trên nhiều tiến trình.

```bash
node --test tests/password-transport.test.js
```

**Chứng minh trên DevTools:** dùng tài khoản test; request body chỉ có `encrypted_credentials`, không có trường mật khẩu rõ. Che toàn bộ body khi chụp. Test kiểm tra sửa ciphertext, sai route/khóa, hết hạn, nonce giả và hai lần gửi đồng thời.

Đây là mã hóa lúc truyền ở lớp ứng dụng, vẫn cần HTTPS để lấy đúng public key. Nó không ngăn XSS đọc mật khẩu trước khi mã hóa và không thay cho hash mật khẩu trong Auth.

### 8. Độ mạnh, hash và lịch sử mật khẩu

[server/accounts.js](../server/accounts.js) yêu cầu mật khẩu **10–128 ký tự, có chữ thường, chữ hoa và chữ số**, đồng thời xác minh mật khẩu hiện tại khi đổi. [password-history.js](../server/password-history.js) cùng [migration 029](../supabase/migrations/029_password_history.sql) chặn mật khẩu hiện tại và mật khẩu đã dùng trong **30 ngày**. Auth lưu hash có salt; `bcryptjs` chỉ dùng so sánh lịch sử bcrypt ở backend, không tự thay Auth bằng một kho mật khẩu riêng. Demo dùng `scrypt` trong [security.js](../server/security.js).

```bash
node --test tests/password-history.test.js tests/security.test.js
```

**Chứng minh DB:** trường `database.auth_passwords` trong báo cáo chỉ thống kê số tài khoản có hash và số hash bcrypt; không in hash. Test xác nhận mật khẩu cũ bị từ chối và lịch sử không xuất hiện trong profile API. Mật khẩu Google/Discord do nhà cung cấp quản lý; không nhận định mọi tài khoản OAuth đều có mật khẩu local.

### 9. Chống dò mật khẩu và lạm dụng OTP theo email

[login-protection.js](../server/login-protection.js), [login-recovery.js](../server/login-recovery.js) và [migration 058](../supabase/migrations/058_login_protection.sql) lưu trạng thái theo **HMAC của email chuẩn hóa**, serialize lượt đăng nhập để request song song không né bộ đếm. Sau **5 lần sai trong cửa sổ 15 phút**, chuyển sang yêu cầu OTP email + CAPTCHA để đặt mật khẩu mới. Tải lại trang, đổi client hoặc đổi IP không tự xóa trạng thái theo email.

Có ngân sách gửi/thử OTP và thời gian khóa tăng khi lạm dụng. Lỗi hạ tầng không bị tính là sai mật khẩu; DB gate lỗi thì không cấp cookie. Đây là lớp backend KEYNEST, không phải lời khẳng định mọi lời gọi trực tiếp tới Auth đều đi qua middleware này.

```bash
node --test tests/login-protection.test.js tests/login-recovery.test.js tests/login-throttle-api.test.js
```

**Kỳ vọng:** lượt sai thứ năm bật gate; email khác không bị khóa theo tài khoản đó; mật khẩu đúng cũng không bỏ qua gate đang tồn tại. Chứng minh bằng fixture test, không cố khóa tài khoản production.

### 10. MFA TOTP và OTP email cho admin

[server/mfa.js](../server/mfa.js), [admin-otp.js](../server/admin-otp.js) và guard trong [index.js](../server/index.js) kiểm tra mức xác thực trước quyền được bảo vệ. MFA dùng Supabase Auth; email OTP admin là bước bổ sung do KEYNEST yêu cầu.

**Chứng minh:** báo cáo self-host có `containers[].auth.totp_enroll`, `totp_verify` và `database.mfa.verified`; chỉ có tổng số, không có TOTP secret. Với tài khoản test đã bật MFA, phiên chưa AAL2 phải xác minh. Admin chưa OTP nhận `ADMIN_OTP_REQUIRED`; OTP sai/hết hạn không qua được.

```bash
node --test tests/authorization.test.js tests/action-verification.test.js
```

Bật cấu hình TOTP không có nghĩa mọi người dùng đã enroll. Email OTP phụ thuộc quyền truy cập hộp thư và SMTP; không đồng nhất độ bảo vệ với thiết bị TOTP độc lập.

### 11. Xác minh đăng ký và khôi phục mật khẩu

[registration.js](../server/registration.js) và [password-recovery.js](../server/password-recovery.js) dùng Auth cùng trạng thái lưu DB để ràng buộc luồng đăng ký/khôi phục. Mã/link khôi phục được kiểm tra thời hạn và trạng thái sử dụng; xác minh email không chỉ dựa trên trạng thái màn hình. Các migration 027–028 và 058 lưu thêm trạng thái khôi phục/ngân sách OTP.

```bash
node --test tests/password-recovery.test.js tests/login-recovery.test.js
```

**Chứng minh:** mã sai/hết hạn hoặc link đã tiêu thụ bị từ chối; mở trang không tự cấp quyền đặt lại tùy ý. Trên self-host đối chiếu `signup_autoconfirm=false` và gửi/nhận email thật với tài khoản test. SMTP đã login thành công chưa chứng minh email đã vào inbox. Không chụp/chia sẻ URL reset chứa token.

### 12. OAuth Google/Discord với PKCE

[server/oauth.js](../server/oauth.js) tạo verifier ngẫu nhiên và `S256` challenge. Verifier/provider/thời hạn được giữ trong cookie giao dịch mã hóa AES-GCM, callback đổi code bằng verifier ở backend; không đưa access/refresh token lên URL redirect. Giao dịch có hạn **10 phút** và cookie được xóa ở callback.

```bash
node --test tests/oauth.test.js
```

**Kỳ vọng:** callback thiếu cookie, cookie sửa/hết hạn hoặc provider chưa bật không tạo phiên. Kiểm tra Google/Discord thật sau thay đổi callback/domain. Client ID, client secret và URL callback được cấu hình ở Auth/provider, không được suy ra đã hợp lệ từ việc có nút đăng nhập.

### 13. Xác thực API, phân quyền role và quyền sở hữu

[api-access.js](../server/api-access.js) mặc định API là riêng tư, chỉ công khai allowlist. [bearer.js](../server/bearer.js) xác minh token qua Auth; quyền lấy từ profile/phiên phía server. Các route còn kiểm tra quyền trên đối tượng như đơn hàng, kho và gian hàng.

```bash
# Request chỉ đọc, không đăng nhập
curl -sS --max-time 15 -o /dev/null -w '%{http_code}\n' https://keynest.store/api/admin/overview

# Máy phát triển/CI
node --test tests/authorization.test.js
```

**Kỳ vọng:** không đăng nhập trả `401`; customer có phiên hợp lệ gọi admin bị `403`; không đọc/thay đổi đơn không thuộc quyền. `403` do Cloudflare chặn vùng không chứng minh guard backend. Không đưa bearer/cookie thật vào câu lệnh chụp ảnh.

### 14. Kiểm tra phiên server và logout có xác nhận

[session-logout.js](../server/session-logout.js), [session-refresh.js](../server/session-refresh.js) và [migration 064](../supabase/migrations/064_confirmed_logout.sql) thu hồi đúng phiên ứng dụng, xóa phiên Auth/refresh token trong transaction. Backend còn kiểm tra tài khoản bị đình chỉ, phiên đã thu hồi và thời điểm thu hồi.

```bash
node --test tests/session-logout.test.js tests/session-revocation.test.js tests/refresh-cookies.test.js
```

**Kỳ vọng:** DB/Supabase lỗi trả `503 LOGOUT_UNCONFIRMED`, không giả `{ok:true}` rồi xóa cookie. Thành công mới xóa cookie; thiết bị khác giữ phiên riêng. JWT đã phát hành vẫn có hạn riêng: API KEYNEST kiểm tra phiên server, không cam kết mọi dịch vụ bên ngoài vô hiệu hóa JWT tức thì.

### 15. Hết hạn mật khẩu định kỳ

[password-expiry.js](../server/password-expiry.js) và [migration 061](../supabase/migrations/061_security_center.sql) theo dõi lần hash mật khẩu đổi qua trigger Auth. Admin bật/tắt, chỉnh **1–365 ngày**, mặc định **1 ngày**. [Migration 068](../supabase/migrations/068_immediate_password_change.sql) thêm **0 ngày: bắt đổi ngay một lần** cho mật khẩu có trước hoặc đúng lúc kích hoạt. Đổi/reset mật khẩu thành công xóa yêu cầu và trả `expires_at: null`, tránh vòng lặp đổi mật khẩu liên tục. Lưu lại cài đặt IDS giữ nguyên mốc kích hoạt; tắt rồi bật lại bắt đầu đợt mới. Tài khoản cũ được khoảng đầu từ lúc kích hoạt với hạn 1–365 ngày. Chỉ áp dụng phiên email/mật khẩu; miễn trừ OAuth dựa trên token đã được xác minh.

```bash
node --test tests/security-center.test.js tests/security-center-api.test.js
```

**Chứng minh:** Admin → Bảo mật & IDS → Chính sách; tài khoản test quá hạn nhận `PASSWORD_EXPIRED`, chỉ tiếp tục sau đổi mật khẩu. Không sửa đồng hồ hệ thống hoặc hash tài khoản thật để demo. Tuổi mật khẩu và thời hạn JWT là hai cấu hình khác nhau.

Với bản đã áp dụng 068, dùng tài khoản test đặt 0 rồi lưu: chính tài khoản admin dùng mật khẩu cũng phải đổi; API nghiệp vụ trả `PASSWORD_EXPIRED` ở request tiếp theo. Sau đổi thành công, reload vẫn vào được và lưu cài đặt IDS không bắt đổi lại. Test SQL chạy trigger Auth thật trong DB cô lập để kiểm mốc đổi mật khẩu, metadata không gia hạn, bật lại chính sách tạo đợt mới và tài khoản chưa có mật khẩu được miễn. Test trình duyệt `saving zero days` trong [security-center.spec.ts](../tests/browser/security-center.spec.ts) kiểm từ nhập 0, lưu, hiện form đến đổi thành công và tải lại. Không dùng cấu hình 0 trên production để chụp minh chứng nếu chưa chủ động yêu cầu tất cả tài khoản mật khẩu đổi ngay.

### 16. Chống CSRF cho mutation

[security.js](../server/security.js) `requireOrigin` và [index.js](../server/index.js) yêu cầu đúng `Origin` + `X-App-Request: keynest` cho mutation. Webhook có xác thực riêng; Studio exchange có đúng origin DB riêng.

Trên **VPS WEB**, request sai origin bị chặn trước thay đổi mật khẩu:

```bash
curl --noproxy '*' -sS --max-time 10 -X POST \
  -H 'Origin: https://example.invalid' -H 'X-App-Request: keynest' \
  -H 'Content-Type: application/json' --data '{}' \
  -o /dev/null -w '%{http_code}\n' http://127.0.0.1:3001/api/me/password
```

```bash
node --test tests/security.test.js tests/request-body-security.test.js
```

**Kỳ vọng:** `403`, không đổi dữ liệu. SameSite cookie hỗ trợ giảm rủi ro nhưng guard server vẫn cần thiết.

### 17. Cookie bí mật mã hóa AES-256-GCM

[refresh-cookies.js](../server/refresh-cookies.js) mã hóa `kn_refresh`, ràng buộc user, Auth session và thời hạn; cookie OAuth/admin/Studio dùng mục đích và khóa dẫn xuất riêng. Production refresh cookie có `HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/api`. Cookie Studio dùng `__Host-kn_studio`, `SameSite=Strict`, `Path=/`.

[security.js](../server/security.js) dùng IV ngẫu nhiên **12 byte**, tag **16 byte**, kiểm tra định dạng và độ dài trước giải mã. Không tuyên bố mọi cookie đều mã hóa hoặc không có access token ở nơi khác trong luồng đăng nhập.

```bash
node --test tests/refresh-cookies.test.js tests/security.test.js tests/studio-gate.test.js
```

**Chứng minh:** DevTools chỉ chụp tên và cột thuộc tính, che giá trị. Test sửa ciphertext/tag, sai khóa hoặc quá hạn bị từ chối. `HttpOnly` hạn chế JavaScript đọc cookie; không thay cho phòng chống XSS.

### 18. Mã hóa inventory và key giao sản phẩm

[security.js](../server/security.js) mã hóa dữ liệu giao hàng nhạy cảm bằng **AES-256-GCM trước khi lưu DB**; backend chỉ giải mã ở thao tác có quyền. Khóa lấy từ cấu hình server, không đưa vào frontend. Khi migration đã kiểm chứng giải mã được 176 inventory và 2 shared key; đây là số tại mốc migration, không phải thống kê hiện tại.

```bash
node --test tests/security.test.js tests/order-receipts.test.js
```

**Kỳ vọng:** ciphertext bị sửa không giải mã được; email biên nhận không lộ key giao hàng. Không SELECT/in key hoặc dữ liệu giải mã để làm minh chứng. Lớp này không đồng nghĩa toàn bộ ổ đĩa/PostgreSQL được mã hóa.

### 19. RLS, service-role RPC và SECURITY DEFINER

Các [migration](../supabase/migrations/) kiểm soát `GRANT`, RLS, policy và RPC. Dữ liệu riêng không được browser role tự do truy cập; RPC nghiệp vụ nhạy cảm chỉ cấp `service_role`. Hàm `SECURITY DEFINER` cần `search_path` cố định và kiểm tra quyền/đầu vào phù hợp. Cơ chế RLS được mô tả trong [PostgreSQL 17](https://www.postgresql.org/docs/17/ddl-rowsecurity.html).

SQL **chỉ đọc** trên self-host, ví dụ hàm logout:

```sql
begin read only;
select r, has_function_privilege(r,
  'public.logout_app_session(uuid,uuid)', 'EXECUTE') as can_execute
from unnest(array['anon','authenticated','service_role']) r;
rollback;
```

**Kỳ vọng:** `false`, `false`, `true`. Đối chiếu thêm `database.tables`, `functions`, `policies`, `roles` trong báo cáo. RLS bật chưa đủ nếu GRANT/policy/view/RPC quá rộng. `service_role` bỏ qua RLS theo thiết kế, chỉ dùng server; các bảng catalog có chủ đích công khai phải được phân biệt với bảng riêng.

### 20. Siết default privileges và quyền tạo đối tượng

[065_future_object_privileges.sql](../supabase/migrations/065_future_object_privileges.sql) đã được áp dụng qua role có quyền `supabase_admin`, giữ ACL hiện có và loại bỏ quyền tự cấp quá rộng cho **đối tượng tạo mới** của `postgres`/`supabase_admin`. Đồng thời bỏ `CREATE` schema `public` của browser roles. Tham khảo [ALTER DEFAULT PRIVILEGES](https://www.postgresql.org/docs/17/sql-alterdefaultprivileges.html).

SQL **chỉ đọc**, không chạy lại migration để chụp:

```sql
begin read only;
select r, has_schema_privilege(r, 'public', 'CREATE') as can_create
from unnest(array['anon','authenticated']) r;
select defaclrole::regrole as owner,
       case when defaclnamespace=0 then '*' else defaclnamespace::regnamespace::text end as schema,
       defaclobjtype as kind, defaclacl
from pg_default_acl
where defaclrole in ('postgres'::regrole, 'supabase_admin'::regrole)
  and (defaclnamespace=0 or defaclnamespace='public'::regnamespace);
rollback;
```

**Kỳ vọng:** browser `can_create=false`; default ACL không tự cấp quyền browser ngoài các grant chủ đích. Cần kiểm cả mức global và per-schema; một dòng default ACL không tồn tại chưa đủ chứng minh quyền EXECUTE global bị bỏ. Sửa default ACL không tự sửa quyền các đối tượng cũ.

### 21. Xác minh lại thao tác tiền bằng proof dùng một lần

[action-verification.js](../server/action-verification.js) yêu cầu TOTP của tài khoản đã bật MFA hoặc OTP email cho các thao tác rút/duyệt rút/hoàn tiền và chấp thuận được bảo vệ. Challenge ràng buộc user, session, đường dẫn, nội dung và trạng thái giao dịch; proof mã hóa có hạn **120 giây**, nonce được tiêu thụ nguyên tử.

```bash
node --test tests/action-verification.test.js
```

**Kỳ vọng:** đổi số tiền/tài khoản nhận/route/phiên sau xác minh làm proof mất hiệu lực; không dùng một proof hai lần hoặc hạ TOTP xuống email sau khi bật MFA. Đây là bảo vệ các thao tác được khai báo, không khẳng định mọi mutation đều cần OTP.

### 22. Giới hạn input và chỉ cho qua lỗi nghiệp vụ đã duyệt

Route dùng [Zod](https://github.com/colinhacks/zod) kiểm tra kiểu, độ dài, enum và giới hạn nghiệp vụ. JSON body tối đa `100kb`, `inflate:false` từ chối body nén. [database-errors.js](../server/database-errors.js) chỉ xuất thông báo `P0001` **khớp chính xác allowlist đã duyệt**, không chuyển nguyên thông báo DB tùy ý.

```bash
node --test tests/database-errors.test.js tests/request-body-security.test.js
```

**Kỳ vọng:** lỗi tùy ý, SQLSTATE/DETAIL/HINT và thông tin nội bộ không xuất hiện trong phản hồi; thông báo nghiệp vụ hợp lệ vẫn hữu ích. Test bằng lỗi mô phỏng, không làm hỏng bảng production.

### 23. Cô lập cổng, quyền tiến trình và file secret

[keynest.service](keynest.service) chạy web bằng user riêng; [Redis config](redis/redis.conf) tắt TCP (`port 0`), dùng Unix socket và `noeviction` để không tự xóa bucket đang chống lạm dụng. Backend bind loopback. Supabase self-host dùng Docker, cổng nội bộ cần giới hạn ở localhost; container không tự chứng minh toàn bộ host được cô lập.

Trên **VPS WEB**:

```bash
systemctl show keynest.service -p User -p Group -p NoNewPrivileges -p PrivateTmp -p UMask
systemctl show keynest-redis.service -p User -p NoNewPrivileges -p ProtectSystem -p UMask
ss -H -lnt
stat -c '%a %U:%G %n' /opt/keynest/.env
```

Trên **VPS Supabase**:

```bash
docker ps --format 'table {{.Names}}\t{{.Ports}}'
stat -c '%a %U:%G %n' /opt/supabase/.env
ufw status verbose
```

**Kỳ vọng:** web user `keynest`, `NoNewPrivileges=yes`; `.env` hạn chế đọc, thường `600`; DB/pooler/gateway nội bộ bind `127.0.0.1`/`::1`, không public toàn Internet. Docker loopback không chứng minh firewall đang bật. Không hiển thị nội dung secret hoặc toàn bộ container environment.

### 24. IDS, ban IP thủ công và audit log

[security-center.js](../server/security-center.js), [security-alerts.js](../server/security-alerts.js), [ip-access.js](../server/ip-access.js) và migrations 061–063 ghi nhận dấu hiệu, cộng điểm, xếp hàng mail và thao tác admin. [collect_waf.py](ids/collect_waf.py) đọc log đã chọn, gửi event WAF/Nginx qua Unix socket, không mở TCP ingestion công khai.

**Bản nâng cấp ngày 13/12/2026:** [migration 069](../supabase/migrations/069_ids_accuracy.sql) đã được quản trị viên xác nhận áp dụng trên self-host, qua kiểm tra quyền và các hàm ngoài IDS giữ nguyên. Backend `2049933` đã qua CI và deploy; quản trị viên xác nhận timer active, heartbeat được backend nhận, hai nguồn WAF/Nginx đều `ok`. Áp dụng DB trước backend, sau đó cập nhật bản bộ thu tại `/usr/local/lib/keynest-ids/collect_waf.py`; chỉ push code chưa thay bản bộ thu được cài riêng trên VPS.

**Ngoại lệ IDS theo yêu cầu quản trị:** `IDS_EXEMPT_IPS` trong môi trường riêng của WEB nhận tối đa 16 địa chỉ host chính xác, không nhận subnet/CIDR. Backend chuẩn hóa địa chỉ, bỏ sự kiện từ các IP này trước khi ghi IDS; bộ thu nhận xác nhận để không gửi lại vô hạn. Báo cáo lọc cả dữ liệu cũ ở database trước phân trang, gồm danh sách IP, sự kiện và hàng đợi cảnh báo; không gửi danh sách ngoại lệ ra trình duyệt. Danh sách IP chỉ hiện điểm hiện tại lớn hơn 0, tổng số và phân trang tính trên cùng bộ lọc. Bằng chứng cũ vẫn được giữ riêng trong DB/log theo lịch lưu trữ.

[Migration 071](../supabase/migrations/071_ids_exempt_mail.sql) cho phép worker hủy email cũ của IP ngoại lệ bằng đúng claim đang giữ; trạng thái là `cancelled`, không giả `sent` và không gửi tới nhà cung cấp. Cài 071 và cấu hình riêng trước khi triển khai backend mới, dùng [apply-exemption.py](ids/apply-exemption.py) có sao lưu và transaction kiểm tra quyền/owner. Ngoại lệ chỉ áp dụng IDS: WAF, rate limit, ban IP và xác thực vẫn giữ nguyên. Máy chủ nội bộ vẫn có thể phát sinh request bất thường; đây là vùng được chủ động miễn giám sát IDS, không phải bằng chứng IP đó an toàn tuyệt đối.

| Cách phân loại và tính điểm mới | Ý nghĩa khi đọc cảnh báo |
| --- | --- |
| Sai mật khẩu 4; sai CAPTCHA 3; sai quyền/CSRF 4; dò đường dẫn nhạy cảm 8 | Chỉ cộng khi có dấu hiệu cụ thể. Lỗi nghiệp vụ 400, phiên hết hạn và bước OTP/MFA/hết hạn mật khẩu thông thường không tự thành sự kiện IDS |
| Vượt giới hạn 1; sai cấu trúc input 1 | Có thể do thao tác dồn, mạng dùng chung hoặc cấu hình; email nêu ngữ cảnh để kiểm tra, không kết luận bị tấn công |
| WAF xác nhận chặn 6; WAF chỉ ghi nhận 0 | Native v2 dùng `Action: Intercepted`; v3 cần thông báo chặn của engine cùng mã phản hồi tương ứng. Một HTTP 403 hay rule match riêng lẻ chưa đủ |
| Cửa sổ trượt theo thời gian sự kiện | Log đọc bù ngoài cửa sổ vẫn lưu lịch sử nhưng không cộng điểm hiện tại. Điểm tự giảm khi sự kiện ra khỏi cửa sổ, dù chưa có request mới |
| Email lưu snapshot tại lúc phát hiện | Điểm, nguồn, nhóm API và khoảng thời gian trong email không đổi theo điểm hiện tại. Job cũ chưa gửi mà không có snapshot sẽ bị hủy, không dựng lại bằng chứng từ dữ liệu mới |
| Heartbeat qua Unix socket mỗi lượt thu | Chỉ báo đang kết nối khi nhận heartbeat trong 150 giây; hiển thị riêng Nginx/WAF bình thường, đang đọc bù hoặc lỗi. Có log WAF trong quá khứ không chứng minh bộ thu đang chạy |

Nhóm `/api/studio-gate/check` và `/nginx/studio-check` được nhận diện là **xác minh quyền Studio**. Nginx đã có ngân sách riêng cho nhóm này; vẫn ghi nhận khi thực sự vượt ngân sách và không miễn toàn bộ IP VPS Supabase. Bộ thu xử lý hai nguồn độc lập, giữ cursor khi gửi lỗi và dùng ID xác định để retry không cộng trùng. Không sao chép body/header, query string hoặc token vào sự kiện IDS. Hướng tiếp cận này phù hợp với việc phân biệt thời gian sự kiện/thời gian nhận log và theo dõi sức khỏe hệ thống log trong [OWASP Logging Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html).

Trên **VPS WEB**:

```bash
systemctl is-active keynest-ids.timer
systemctl show keynest-ids.service -p User -p NoNewPrivileges -p ProtectSystem
```

Sau bản nâng cấp, đối chiếu thêm heartbeat trên Admin → Bảo mật & IDS, nguồn/nhóm API của từng IP và thời gian “Nhận sau … giây” ở lịch sử. Timer active chưa đủ chứng minh cả hai nguồn đọc và gửi thành công. Email có mốc phát hiện, mốc sự kiện và cửa sổ theo giờ Việt Nam; `sent_at` trong hàng đợi chỉ là lúc nhà cung cấp nhận, không phải lúc email vào inbox.

```bash
# Máy phát triển/CI; fixture riêng, không gửi mail hoặc gây tải production
node --test tests/security-center.test.js tests/ids-ingest.test.js tests/ids-migration-guard.test.js
python3 -m unittest discover -s tests -p 'test_ids_*.py'
npm run test:db
```

**Chứng minh UI:** cùng IP có event nguồn `app`/`nginx`/`waf`, số lần và điểm tương ứng; admin chặn IP test thì IP đó nhận màn hình chặn, bỏ chặn truy cập lại được. IDS không tự ban. Ngưỡng mặc định 20 điểm/cửa sổ 5 phút, cooldown mail mỗi IP mặc định 60 phút; ngân sách mail admin còn giới hạn một mail thành công/5 phút. Điểm cao là chỉ báo cần xem xét, không kết luận đã xâm nhập.

Báo cáo `database.queue_health` chỉ có tổng số chờ/gửi/lỗi, tuổi job, lease và số lần thử. Không chụp nguyên event chứa IP khách hoặc raw log. Thời gian provider nhận mail và thời gian mail vào inbox là hai mốc khác nhau.

**Chặn IP là chặn kết nối mạng theo địa chỉ public server nhận được, không tự khóa tài khoản hay nhận diện một máy cố định.** Với NAT/IPv4, nhiều máy và nhiều tài khoản chung Wi-Fi có thể chung một IP nên cùng bị chặn. Với IPv6, hiện hệ thống chặn đúng địa chỉ host `/128`, không chặn toàn bộ mạng `/64`. Đổi sang IP khác, VPN hoặc mạng 4G khác có thể tránh lệnh chặn IP cũ. Nếu muốn một tài khoản tiếp tục bị khóa dù đổi mạng, dùng kiểm soát tài khoản tại mục 13–14; có thể áp dụng đồng thời cả hai.

### 25. Sao lưu mã hóa, kiểm tra toàn vẹn và giải mã

Backup dùng [age](https://github.com/FiloSottile/age) mã hóa trước khi gửi Drive qua [rclone](https://github.com/rclone/rclone). Private recovery key gốc được cất riêng; VPS backup self-host chỉ cần public recipient. Bản self-host chứa DB, Storage và cấu hình theo manifest.

Trên **VPS Supabase**:

```bash
systemctl show keynest-selfhost-backup.timer -p ActiveState -p NextElapseUSecRealtime
systemctl show keynest-selfhost-backup.service -p NoNewPrivileges -p ProtectSystem -p UMask
```

Mốc cài đặt đã xác nhận: lịch **03:15 Asia/Ho_Chi_Minh**, giữ bản mã local **7 ngày**, lượt đầu có **2 DB/20 file Storage**, tải lại bản mã từ Drive khớp SHA-256. Cần theo dõi lượt mới, không dùng mốc đó thay kết quả mỗi ngày. Chưa có bài restore đầy đủ cô lập; checksum khớp chứng minh tính toàn vẹn byte, không chứng minh khôi phục hoàn chỉnh.

Công cụ [decrypt-backup.py](../scripts/decrypt-backup.py) nhận `.age`, mở vào thư mục mới, kiểm định dạng/checksum và không kết nối database. [Hướng dẫn dùng và lấy khóa gốc](decrypt-selfhost-backup.md).

```bash
python scripts/decrypt-backup.py
python -m unittest discover -s tests -p test_backup_decrypt.py
```

Phạm vi backup theo manifest, không mặc định bao gồm mọi file trên hai VPS. Bản `web.env.age` được chụp lúc bootstrap, chưa tự cập nhật mỗi ngày; Nginx Studio ngoài thư mục Supabase cần được lưu/triển khai lại riêng.

### 26. Admin KEYNEST trước Studio username/password

Thiết kế: [studio-gate.js](../server/studio-gate.js), [migration 066](../supabase/migrations/066_studio_admin_access.sql), [Nginx installer](studio/install-gate.py), UI [StudioAccess.tsx](../src/StudioAccess.tsx). Admin đã xác thực nhận grant dùng một lần **60 giây**, đổi thành cookie riêng tối đa **15 phút**. DB kiểm lại role/phiên/thu hồi/MFA/hạn mật khẩu, cache tối đa một giây. Sau đó vẫn cần Basic username/password Studio.

**Đã xác nhận triển khai ngày 10/12/2026:** 066, backend và Nginx gate đã cài; kiểm thử Nginx cô lập và HTTPS tới backend thật đều đạt. Kiểm tra bên ngoài tại `/`, `/project/default/auth/users`, hai đường `/api/platform/*` và asset Studio trả **403 kèm trang yêu cầu xác minh KEYNEST**. Portal/CSS/JS trả 200; `/_keynest/check` trực tiếp trả 404; `/auth/v1/health` vẫn nhận phản hồi riêng của Supabase (401 khi thiếu API key), không bị thay bằng portal.

Nginx vẫn bật xác minh CA, SNI và hostname cho upstream, cấu hình độ sâu chuỗi chứng thư là 5. Quản trị viên đã xác nhận luồng thật từ KEYNEST → xác minh quyền → bước đăng nhập Studio hoạt động, đồng thời cửa sổ ẩn danh phải qua trang xác minh KEYNEST. Bài test cô lập kiểm chứng có gate nhưng thiếu Basic trả 401, đủ hai bước mới tới Studio. Basic authentication có thể được trình duyệt nhớ nên không nhất thiết hỏi lại khi credential đã được lưu.

```bash
# Máy phát triển/CI: kiểm tra backend và Nginx cô lập
node --test tests/studio-gate.test.js
python tests/test_studio_nginx.py

# Máy quản trị: xem mã HTTP và Basic challenge, không gửi credentials
curl -sS --max-time 15 -D - -o /dev/null https://db.keynest.store/project/default/auth/users |
  sed -n -E '/^HTTP\//p;/^[Ww][Ww][Ww]-[Aa]uthenticate:/p'
```

**Tiêu chí hoàn tất:** root, `/project/*`, `/api/platform/*` và asset Studio phải bị gate khi chưa có quyền admin, kể cả đã nhớ Basic; đủ gate rồi vẫn cần Basic. Các API `/auth/v1`, `/rest/v1`, `/storage/v1`, `/realtime/v1`, `/functions/v1`, `/graphql/v1` tiếp tục dùng xác thực Supabase bình thường. Lỗi xác minh quyền không được tự mở Studio.

**SQL Editor ngày 13/12/2026:** quản trị viên đã chạy [migration 070](../supabase/migrations/070_studio_app_ownership.sql) qua bộ cài có kiểm tra rollback. Các đối tượng ứng dụng trong schema `public` được chuẩn hóa owner về role Studio `postgres`, giữ quyền browser/service và định nghĩa SQL; không cấp superuser hoặc đổi owner schema Auth. Lỗi xác minh trước đó do chặn nhầm IP kết nối từ self-host; sau bỏ ban, kiểm tra đường xác minh đã đạt. Ban IP vẫn áp dụng cho kết nối này, kể cả khi cấu hình ngoại lệ IDS.

Hostname `db` đã chuyển sang Cloudflare Tunnel và đường HTTP/HTTPS trực tiếp tới origin đã được khóa; xem kết quả xác minh cuối ngày 14/12/2026 bên dưới. DNS hiện tại không trỏ tới IP origin; địa chỉ đã công khai trước đây có thể còn trong lịch sử. Công cụ chẩn đoán nhận IP qua tham số riêng thay vì lưu IP production trong mã nguồn.

**Kiểm tra ban đầu ngày 14/12/2026, trước khi khóa origin:** truy cập ẩn danh qua Cloudflare tới root, SQL Editor, Auth Users, API quản trị Studio và asset đều trả 403 kèm portal KEYNEST; internal check trả 404, portal công khai trả 200, Auth health giữ 401 riêng của Supabase. Kết nối thẳng origin với đúng SNI khi đó vẫn tới được Nginx và nhận gate. TCP 3000/5432/6543/8000/8080 không truy cập được từ máy kiểm tra; đây là quan sát tại thời điểm thử, không thay cho kiểm tra firewall trên host.

[harden-nginx.py](studio/harden-nginx.py) bổ sung TLS 1.2/1.3, HSTS ban đầu 1 ngày, không cache nội dung/asset Studio sau xác thực và một origin HTTP chỉ nghe `127.0.0.1:9080` để nối Tunnel. Header HTTPS được giữ khi đi qua loopback; cổng này vẫn có KEYNEST gate và Basic. Bước này không đổi DNS hay đóng cổng production. Có sao lưu/rollback; kiểm thử Nginx riêng kiểm tra hai lớp đăng nhập, header trên phản hồi thành công/lỗi và lỗi API gốc. Helper chỉ sửa cấu hình trong `/etc/nginx` và file TLS chuẩn của Certbot; include ngoài phạm vi cần thay đổi sẽ bị dừng để rà soát.

**Đã áp dụng bước Nginx ngày 14/12/2026:** quản trị viên nhận `KEYNEST_STUDIO_HARDENING_SETUP_COMPLETED` sau khi kiểm thử Nginx/TLS cô lập và xác minh HTTPS production đạt. Kiểm tra bên ngoài xác nhận SQL Editor, Auth Users, API quản trị, asset và portal có HSTS; các đường Studio/portal có `no-store`. Auth health vẫn trả 401 riêng của Supabase kèm HSTS. Trước khi khóa listener, bắt tay trực tiếp origin với đúng SNI và xác minh chứng thư xác nhận TLS 1.0/1.1 bị từ chối bằng `TLSV1_ALERT_PROTOCOL_VERSION`, TLS 1.2/1.3 thành công. TLS origin và TLS tại Cloudflare được kiểm tra riêng.

**Connector Tunnel ngày 14/12/2026:** [connect-tunnel.py](studio/connect-tunnel.py) chỉ cài connector sau khi origin loopback đã sẵn sàng. Binary được tải từ release chính thức của Cloudflare, kiểm SHA-256 và kiến trúc; dịch vụ dùng `DynamicUser`, `NoNewPrivileges`, `ProtectSystem=strict`. Token nhập qua terminal ẩn, lưu file root `600` và được cấp cho dịch vụ bằng `LoadCredential`; không đưa vào đối số tiến trình hoặc Git. Connector không tự đổi DNS hay đóng cổng. Lần cài đầu rollback vì QUIC timeout; [bộ chẩn đoán đã lọc](../scripts/check-studio-tunnel.py) xác nhận DNS và TCP 7844 tới hai vùng edge hoạt động, nên connector chuyển sang HTTP/2 qua TLS. Lần cài lại quản trị viên nhận `KEYNEST_STUDIO_TUNNEL_CONNECTED` sau khi readiness của connector đạt. Route thử `db-tunnel-check.keynest.store` và hostname chính `db.keynest.store` đã được kiểm tra bên ngoài: readiness 200 đúng marker qua Cloudflare, Studio/SQL/API quản trị/asset trả 403 có portal, Auth health giữ 401 riêng; HSTS và chống cache đạt. Hostname chính được xác minh sau khi chỉnh bản ghi DNS sang Tunnel; chỉ thêm published route chưa đủ để suy ra DNS đã chuyển.

Trong [Cloudflare Dashboard → Tunnels](https://dash.cloudflare.com/?to=/:account/tunnels), chọn đúng account rồi tạo Tunnel riêng `KEYNEST-DB`. Sau khi connector báo `KEYNEST_STUDIO_TUNNEL_CONNECTED`, tạo route thử `db-tunnel-check.keynest.store` tới **`http://127.0.0.1:9080`**; path để trống. Giao diện có tùy chọn **HTTP Host Header** có thể đặt `db.keynest.store`; lượt kiểm tra thực tế cũng đạt với giá trị mặc định. Không trỏ service ngược về hostname công khai. Kiểm tra marker readiness qua edge, gate Studio và lỗi API gốc trước khi thêm route cho hostname `db`. Lưu bản ghi DNS cũ để rollback, chuyển `db` sang CNAME của đúng Tunnel, bật Proxied rồi xác minh lại marker trên hostname chính. Chỉ đóng đường HTTP/HTTPS trực tiếp origin khi hostname chính đã đi qua Tunnel và web vẫn dùng được Auth/REST/Storage. Xem [tạo Tunnel và published application](https://developers.cloudflare.com/tunnel/get-started/) và [tham số chạy/token-file](https://developers.cloudflare.com/tunnel/reference/run-parameters/). Binary được khóa phiên bản tại lần cài; cần cập nhật có kiểm thử khi có bản vá mới.

[seal-origin.py](studio/seal-origin.py) là bước riêng chỉ chạy khi hostname **chính** trả marker của origin Tunnel qua Cloudflare, gate/Auth API và web health đạt. Nó chuyển các listener Nginx 80/443 sang loopback, xử lý cả IPv4/IPv6, từ chối hostname/cổng công khai khác, nhiều Nginx master, tiến trình khác giữ cổng hoặc Docker publish 80/443 cần rà soát. Có sao lưu/rollback, kiểm tra socket sau **restart Nginx** và xác minh HTTP lại. Đổi wildcard sang loopback trên cùng cổng có thể xung đột khi reload mở socket mới trước khi đóng socket cũ, dù `nginx -t` thành công; kiểm thử cô lập tái hiện tình huống này. Restart làm gián đoạn ngắn kết nối HTTP/API/WebSocket trên self-host; không restart PostgreSQL, Auth container hoặc SSH. Lần áp dụng bằng reload trước đó đã rollback do còn listener công khai; lần áp dụng bằng restart sau đó đạt các kiểm tra dưới đây. Công cụ không đổi firewall, DNS, SQL hay container. Firewall nhà cung cấp/host vẫn cần duy trì để phòng dịch vụ khác vô tình mở cổng về sau. Sau khi đóng HTTP công khai, không dựa vào HTTP-01 để gia hạn chứng thư origin; cần kế hoạch DNS-01 nếu vẫn cần chứng thư này. Tunnel hiện dùng HTTP loopback nên không phụ thuộc chứng thư TLS origin đó.

**Đã khóa origin và xác minh cuối ngày 14/12/2026:** helper trên WEB xác nhận RPC chỉ đọc `catalog_live_version` thành công và Auth health có API key trả 200 qua Cloudflare. Sau đó helper trên self-host kiểm thử Nginx cô lập, sao lưu, restart và xác nhận chỉ còn listener loopback 80/443, kết thúc bằng `KEYNEST_STUDIO_NETWORK_HARDENING_COMPLETED`. Mã công cụ đã qua CI tại commit `6b044c6`; kết quả kiểm tra độc lập lúc **22:55 Asia/Ho_Chi_Minh (15:55 UTC)**:

| Phép thử | Kết quả quan sát |
| --- | --- |
| Kết nối TCP mới thẳng IP origin, cổng 80 và 443 | Cả hai bị từ chối kết nối; không tới được Nginx công khai |
| Kết nối thẳng origin, cổng loopback Tunnel 9080 và metrics 20242 | Không có phản hồi trong thời hạn kiểm tra; không xác định riêng từ phép thử này là do listener hay firewall |
| `db.keynest.store/_keynest/tunnel-ready` | 200, đúng marker Tunnel, có header Cloudflare, HSTS và `no-store` |
| Root, `/project/default/sql`, `/api/platform/profile`, `/_next/static/test.js` không đăng nhập | 403 kèm portal xác minh KEYNEST, có HSTS và `no-store` |
| `/auth/v1/health` không gửi API key | 401 riêng của Supabase qua Tunnel; không bị thay bằng portal Studio |
| HTTP của `db.keynest.store` và `keynest.store` | 301 tới đúng đường dẫn HTTPS cùng hostname |
| TLS tại Cloudflare của cả hai hostname | TLS 1.0/1.1 bị từ chối bằng `TLSV1_ALERT_PROTOCOL_VERSION`; TLS 1.2/1.3 bắt tay thành công và xác minh chứng thư đạt |

Các phép thử trên xác nhận đường mạng và các route được kiểm tra tại thời điểm đó; chưa thay cho kiểm thử toàn bộ thao tác Studio/API sau thay đổi. SSH vẫn giữ đường quản trị riêng. Lịch sử IP cũ và hostname thử không tự bị xóa; hostname thử tiếp tục đi qua cùng gate, không cấp quyền truy cập DB.

### 27. Kiểm tra dependency và CI trước triển khai

[.github/workflows/deploy.yml](../.github/workflows/deploy.yml) chạy audit dependency production, test backend, test với Redis/Nginx thật trong môi trường cô lập, kiểm tra SQL và build trước job deploy. Các dependency được khóa trong [package-lock.json](../package-lock.json).

Trên máy phát triển/CI:

```bash
npm audit --omit=dev --audit-level=high
npm test
npm run test:db
npm run build
```

**Chứng minh:** link run/commit cụ thể và kết quả job check/deploy. Audit hoặc test xanh phản ánh phạm vi được kiểm tra tại thời điểm đó; không phải chứng nhận không còn lỗ hổng. Kafka có hỗ trợ trong repo nhưng là cấu hình tùy chọn, không tính “đang bật Kafka” thành lớp bảo mật nếu chưa đối chiếu dịch vụ thực tế.

### 28. Vì sao các cơ chế hiện tại làm giảm nguy cơ SQL injection?

SQL injection xảy ra khi dữ liệu người dùng trở thành một phần của câu lệnh SQL. Ở các đường đã rà soát, KEYNEST giữ hai phần này tách biệt: [SupabaseStore](../server/supabase-store.js) truyền giá trị qua `.eq()`, `.in()` hoặc JSON đối số `.rpc()`; không ghép tên sản phẩm, email hay mã giảm giá thành câu SQL. PostgREST ánh xạ đối số JSON sang tham số hàm theo [tài liệu RPC](https://docs.postgrest.org/en/stable/references/api/functions.html). Nguyên tắc tách dữ liệu khỏi câu lệnh và dùng danh sách tên được phép cũng được khuyến nghị trong [OWASP SQL Injection Prevention](https://cheatsheetseries.owasp.org/cheatsheets/SQL_Injection_Prevention_Cheat_Sheet.html).

| Cơ chế cụ thể trong repo | Làm giảm rủi ro như thế nào? | Kiểm tra ở đâu? |
| --- | --- | --- |
| Catalog nhận `p_filters jsonb`; so khớp bằng `position(...)`, phép so sánh và `CASE` sắp xếp tĩnh | Chuỗi tìm kiếm có dấu nháy vẫn là dữ liệu; không biến thành `WHERE`, `UNION` hay `DROP` | [catalog.js](../server/catalog.js), [catalog SQL](../supabase/migrations/016_categories.sql), các bước cập nhật trong [database.sql](../supabase/database.sql) |
| Zod `.strict()`, enum sort, UUID và giới hạn số/độ dài | Từ chối tên cột/sắp xếp tùy ý, đối tượng thừa và kiểu dữ liệu sai | [server/index.js](../server/index.js), [operations.js](../server/operations.js) |
| Bảng/cột/sort của danh sách quản trị lấy từ `listConfig` cố định | Không cho request tự chọn một bảng hoặc câu lệnh bất kỳ | [operations.js](../server/operations.js) |
| `.or()` cho nhóm thông báo lấy prefix từ map cố định; điều kiện hạn mã lấy thời gian server | Không đưa nguyên một biểu thức lọc tùy ý của khách vào PostgREST | [notification-feed.js](../server/notification-feed.js), [supabase-store.js](../server/supabase-store.js) |
| RPC nhạy cảm chỉ cấp `service_role`, bảng riêng không cấp browser role và có RLS | Giới hạn đường truy cập trực tiếp và tác động của sai sót phân quyền | Mục 19–20 và [migration 067](../supabase/migrations/067_coupon_ip_limits.sql) |
| Chỉ cho qua thông báo lỗi nghiệp vụ khớp chính xác | Hạn chế dùng lỗi DB để dò tên bảng, constraint, SQL nội bộ | [database-errors.js](../server/database-errors.js) |

**Chứng minh trên máy phát triển/CI:**

```bash
npm run test:db
node --test tests/database-errors.test.js tests/notification-feed.test.js tests/authorization.test.js
```

Trong [scripts/test-db.js](../scripts/test-db.js), kiểm thử chạy `catalog_search` của database chuẩn trên PostgreSQL WASM cô lập: giá trị trông như SQL trong `q`, `platform`, `region` không mở rộng kết quả; một tên sản phẩm chứa dấu nháy được tìm đúng như chuỗi thường; `sort` chứa cú pháp SQL bị từ chối; bảng/số hồ sơ vẫn nguyên. Các test quyền kiểm tra browser không đọc bảng riêng hoặc gọi RPC tiền. Đây là bằng chứng cho các luồng được test, không phải phép quét toàn bộ production.

**Giới hạn cần ghi đúng:** dùng Supabase hoặc RPC chưa tự bảo đảm chống SQL injection; phải đọc cả SQL bên trong hàm. Backend dùng `service_role` có thể bypass RLS nên vẫn phải kiểm tra quyền sở hữu trước mỗi thao tác. Các đoạn `EXECUTE` trong migration hiện dùng metadata/định nghĩa do bản triển khai kiểm soát; không nên mở một RPC cho phép người dùng truyền SQL hoặc tên bảng tùy ý. Zod, WAF, rate limit, CAPTCHA và mã hóa mật khẩu hỗ trợ những mục đích khác; chúng không thay thế việc tách giá trị khỏi câu SQL.

### 29. Vì sao các cơ chế hiện tại làm giảm nguy cơ XSS?

Phần lớn dữ liệu sản phẩm, đánh giá, tên tài khoản và thông báo được hiển thị bằng giá trị JSX như `{p.description}` hoặc `{row.comment}`. React dựng chúng thành nội dung văn bản thay vì diễn giải thành HTML. Ví dụ mã `<img ... onerror=...>` trong đánh giá được hiển thị đúng chữ người dùng nhập, không tạo ảnh có handler. Cần tiếp tục tránh các điểm chèn HTML trực tiếp theo [tài liệu React](https://react.dev/reference/react-dom/components/common#dangerously-setting-the-inner-html) và [OWASP XSS Prevention](https://cheatsheetseries.owasp.org/cheatsheets/Cross_Site_Scripting_Prevention_Cheat_Sheet.html).

| Cơ chế cụ thể trong repo | Làm giảm rủi ro như thế nào? | Bằng chứng |
| --- | --- | --- |
| JSX cho mô tả, đánh giá, tên và nội dung thông báo | Nội dung lưu trong DB không tự trở thành HTML thực thi | [App.tsx](../src/App.tsx), [ProductFeedback.tsx](../src/ProductFeedback.tsx), [feedback.spec.ts](../tests/browser/feedback.spec.ts) |
| Escape ký tự đặc biệt trước khi tạo HTML server/email | Chặn phá thẻ/thuộc tính tại các vị trí renderer đã escape | [social-preview.js](../server/social-preview.js), [public-information.js](../server/public-information.js), [order-receipts.js](../server/order-receipts.js), [support-emails.js](../server/support-emails.js) |
| JSON-LD thay ký tự `<` bằng escape Unicode trước khi đưa vào thẻ script | Chuỗi trong dữ liệu sản phẩm không đóng thẻ `script` để thêm HTML/script khác | [social-preview.test.js](../tests/social-preview.test.js) |
| Kiểm tra URL ảnh/link; link thông báo chỉ nhận đường dẫn nội bộ hợp lệ | Hạn chế URL `javascript:`, URL ngoài hoặc backslash bị diễn giải sai | [media.js](../server/media.js), [notification-feed.js](../server/notification-feed.js), [notification-feed.test.js](../tests/notification-feed.test.js) |
| Ảnh upload được kiểm định và chuyển WebP bằng Sharp | Không trả nguyên file HTML/SVG tùy ý của người tải lên như ảnh cửa hàng | [media.js](../server/media.js), [api.test.js](../tests/api.test.js) |
| CSP `script-src 'self'` và nguồn reCAPTCHA được chọn khi bật; không cho `unsafe-inline`/`unsafe-eval` trong script | Thêm lớp hạn chế script ngoài danh sách nếu có điểm chèn bị bỏ sót | [server/index.js](../server/index.js) và lệnh xem header ở mục 1 |

**Ngoại lệ HTML phải được ghi rõ:** [IpBlocked.tsx](../src/IpBlocked.tsx) có `dangerouslySetInnerHTML`, nhưng đầu vào hiện đến từ [ip-blocked-page.js](../shared/ip-blocked-page.js): markup cố định và một thời điểm được parse rồi định dạng lại. IP, lý do ban và nguyên chuỗi do người dùng nhập không được chèn vào HTML. Test IP ban kiểm tra chuỗi chèn vào thời gian không tạo script hoặc lộ lý do riêng. Nếu renderer sau này nhận HTML người dùng, phải đánh giá lại điểm này.

```bash
node --test tests/social-preview.test.js tests/order-receipts.test.js tests/support-emails.test.js tests/notification-feed.test.js tests/ip-access.test.js
npx playwright test tests/browser/feedback.spec.ts
```

**Kỳ vọng:** script/markup thử nghiệm được lưu và hiển thị thành text, không tạo node HTML do payload; JSON-LD không xuất hiện thẻ đóng/mở script từ dữ liệu; URL không an toàn bị loại. Browser test chạy trên web local với dữ liệu test và thử lại sau reload để kiểm cả nội dung đã lưu. CSP và WAF là lớp bổ sung; riêng việc một request bị WAF chặn hoặc không thấy `alert` chưa đủ chứng minh renderer an toàn.

Browser test này cần API local trả `mode: "demo"` ở `/api/health`, dùng dữ liệu test riêng; không chạy vào database thật. [Fixture demo](../tests/helpers/demo-browser.ts) chuẩn bị trạng thái đã đọc thông báo đồ án và giãn request để không tắt hay nới rate limit của ứng dụng. Nếu cổng local hiện đang trỏ Supabase, dùng một môi trường demo riêng trước khi chạy; test sẽ dừng khi nhận sai mode.

**Cách diễn giải “thấp”:** các cơ chế trên giúp giảm nguy cơ ở những đường đã kiểm tra. Hiện chưa có báo cáo quét hoặc đánh giá phạm vi toàn bộ site để gán mức chính thức `Low` cho SQL injection/XSS hay khẳng định không có lỗ hổng. CSP vẫn cho `unsafe-inline` ở **style**, có nguồn reCAPTCHA bên thứ ba khi bật và chưa ép Trusted Types; việc thêm raw HTML, URL mới hoặc dependency mới cần được rà lại. Cookie HttpOnly hạn chế JavaScript đọc cookie, nhưng XSS vẫn có thể thao tác bằng phiên người dùng; mã hóa mật khẩu cũng không ngăn XSS đọc dữ liệu trên trang trước khi mã hóa.

### 30. Mỗi mã giảm giá chỉ được dùng một lần trên mỗi IP

[coupon-ip.js](../server/coupon-ip.js) lấy IP từ `req.ip` do Express tính theo cấu hình proxy, không lấy từ body, `CF-Connecting-IP` hay `X-Forwarded-For` trực tiếp do caller cung cấp. [Nginx](nginx.conf) ghi đè `X-Forwarded-For` bằng địa chỉ kết nối đã xác định. IPv4-mapped IPv6 được quy về IPv4; IPv6 được chuẩn hóa. Cần duy trì `TRUST_PROXY` đúng với số proxy thật và chặn đường Internet gọi thẳng cổng backend như mục 23.

[Migration 067](../supabase/migrations/067_coupon_ip_limits.sql) lưu IP trong bảng riêng `coupon_ip_claims`, không đưa IP vào dữ liệu đơn trả về trình duyệt. Unique index `(code, ip) WHERE active` bảo vệ ở database; phần tạo đơn và ghi lượt IP nằm cùng transaction. Nếu IP đã giữ/dùng mã, toàn bộ lần tạo đơn bị rollback, gồm tồn kho, số dư, payment và các ghi nhận trong transaction. API preview chỉ kiểm tra, không giữ lượt. Tài khoản khác trên cùng IP vẫn bị giới hạn cho **cùng mã**; mã khác có lượt IP độc lập. Giới hạn tổng lượt, giới hạn mỗi tài khoản, phạm vi sản phẩm và điều kiện đơn đầu tiên hiện có tiếp tục được kiểm tra.

| Trạng thái đơn | Lượt IP của mã |
| --- | --- |
| Chờ thanh toán, đang xử lý, hoàn thành | Đang giữ hoặc đã dùng; IP không tạo thêm đơn dùng cùng mã |
| Đã hoàn tiền | Vẫn tính đã dùng để tránh nhận lại ưu đãi bằng hoàn tiền |
| Hủy, hết hạn | Trả lượt; tài khoản khác cùng IP có thể áp dụng lại |
| Retry cùng idempotency | Trả lại đơn cũ, không trừ thêm lượt hoặc ghi thêm IP |

Các tài khoản chung Wi-Fi/NAT có thể chung lượt IP. Đây là giới hạn lạm dụng theo mạng, không chứng minh hai tài khoản là cùng một người; người đổi IP/VPN có thể có địa chỉ khác, nên vẫn giữ giới hạn tài khoản. Lịch sử cũ chưa có IP sẽ không được gán IP suy đoán; giới hạn IP dựa trên lượt được ghi từ bản sửa. Nếu thiếu migration, luồng mã giảm giá trả lỗi rõ và không tự rơi về đường không kiểm IP. Áp dụng 067 và triển khai backend/frontend cùng phiên bản; migration có bảo vệ đường checkout cũ dùng coupon nên cần phối hợp thời điểm cập nhật.

**Trạng thái:** đã triển khai trong mã và kiểm thử local; cần xác nhận migration/bản release trên VPS trước khi ghi là đang áp dụng production.

```bash
node --test tests/coupon-ip.test.js
npm run test:db
```

Các test kiểm tra hai tài khoản cùng IP, IP giả trong body/header, IPv4-mapped/IPv6 tương đương, tranh nhận qua API, retry, trả lượt khi hủy/hết hạn, giữ lượt khi hoàn tiền, rollback, lịch sử cũ và quyền private. PostgreSQL WASM kiểm tra transaction/index/trigger; tranh chấp nhiều kết nối PostgreSQL thật cần kiểm thử tích hợp riêng.

Trên **VPS Supabase** sau khi áp dụng 067, lệnh chỉ hiện cấu trúc/quyền, không in IP khách:

```bash
docker exec --user postgres supabase-db psql -X -qAt --no-password -U supabase_admin -d postgres -c "begin read only; select pg_get_indexdef('public.coupon_one_active_ip'::regclass); select rolname,has_table_privilege(rolname,'public.coupon_ip_claims','SELECT') as can_read_ips,has_function_privilege(rolname,'public.create_order_with_ip(uuid,jsonb,uuid,inet)','EXECUTE') as can_checkout from pg_roles where rolname in ('anon','authenticated','service_role'); commit;"
```

**Kỳ vọng:** index là unique và lọc `active`; cả ba role không được đọc trực tiếp bảng IP; chỉ `service_role` được gọi RPC checkout có IP. Kiểm tra đây không thay thế phép thử giao diện dùng tài khoản test trên đúng bản release.

## Repo và dịch vụ được dùng

Đây là các thành phần liên quan trực tiếp tới các lớp trên. Phiên bản npm thực tế lấy trong `package-lock.json`; phiên bản server/container cần xem trên VPS, không lấy bản mới nhất của repo làm phiên bản đang chạy.

| Thành phần | Repo / nguồn chính thức | Cách KEYNEST sử dụng |
| --- | --- | --- |
| KEYNEST | [deno4908/KEYNEST](https://github.com/deno4908/KEYNEST) | Mã ứng dụng, migration, kiểm thử và công cụ vận hành |
| Node.js | [nodejs/node](https://github.com/nodejs/node) | Runtime backend, `node:crypto` cho AES-GCM/HMAC/scrypt |
| Express | [expressjs/express](https://github.com/expressjs/express) | Routing và middleware xác thực/kiểm tra request |
| Helmet | [helmetjs/helmet](https://github.com/helmetjs/helmet) | Header bảo vệ trình duyệt |
| jose | [panva/jose](https://github.com/panva/jose) | JWE mật khẩu frontend/backend |
| Zod | [colinhacks/zod](https://github.com/colinhacks/zod) | Kiểm tra schema và giới hạn input |
| bcryptjs | [dcodeIO/bcrypt.js](https://github.com/dcodeIO/bcrypt.js) | So sánh hash lịch sử mật khẩu |
| express-rate-limit | [express-rate-limit/express-rate-limit](https://github.com/express-rate-limit/express-rate-limit) | Tiện ích khóa IP; bucket nằm trong code KEYNEST |
| Supabase | [supabase/supabase](https://github.com/supabase/supabase) | Nền tảng self-host và Studio |
| Supabase Auth / GoTrue | [supabase/auth](https://github.com/supabase/auth) | Email/password, OAuth, JWT, MFA, OTP |
| Supabase JS | [supabase/supabase-js](https://github.com/supabase/supabase-js) | Backend gọi Auth, DB và Storage |
| PostgreSQL | [postgres/postgres](https://github.com/postgres/postgres) | DB, transaction, RLS, ACL và RPC |
| Nginx | [nginx/nginx](https://github.com/nginx/nginx) | Reverse proxy, TLS, rate limit, auth_request |
| ModSecurity | [owasp-modsecurity/ModSecurity](https://github.com/owasp-modsecurity/ModSecurity) | Engine WAF trên VPS WEB |
| OWASP CRS | [coreruleset/coreruleset](https://github.com/coreruleset/coreruleset) | Rule nhận diện các mẫu tấn công web |
| Redis và client Node | [redis/redis](https://github.com/redis/redis), [redis/node-redis](https://github.com/redis/node-redis) | Bucket dùng chung và cache catalog giới hạn |
| Docker Compose | [docker/compose](https://github.com/docker/compose) | Quản lý các dịch vụ Supabase tự host |
| Envoy | [envoyproxy/envoy](https://github.com/envoyproxy/envoy) | Gateway trong stack self-host đã triển khai, gồm Studio Basic |
| systemd | [systemd/systemd](https://github.com/systemd/systemd) | User dịch vụ, sandbox và timer IDS/backup |
| Danh sách email tạm | [disposable-email-domains/disposable-email-domains](https://github.com/disposable-email-domains/disposable-email-domains) | Snapshot miền cấm và dữ liệu khởi tạo DB |
| age | [FiloSottile/age](https://github.com/FiloSottile/age) | Mã hóa/giải mã backup bằng recovery key |
| rclone | [rclone/rclone](https://github.com/rclone/rclone) | Chép bản backup mã hóa tới Drive |

Các dịch vụ bên dưới dùng API chính thức; không gán một repo không liên quan cho dịch vụ:

| Dịch vụ | Tài liệu chính thức | Phạm vi sử dụng |
| --- | --- | --- |
| Google reCAPTCHA v2 | [Widget](https://developers.google.com/recaptcha/docs/display), [xác minh backend](https://developers.google.com/recaptcha/docs/verify) | Chống bot ở các luồng được bảo vệ |
| DeBounce | [Disposable Detection API](https://debounce.com/free-disposable-check-api/) | Kiểm tra bổ sung domain email tạm |
| Cloudflare Workers | [Request và `cf` metadata](https://developers.cloudflare.com/workers/runtime-apis/request/) | Chính sách khu vực tại edge |
| Brevo | [SMTP integration](https://developers.brevo.com/docs/smtp-integration) | SMTP Auth cho mã email; API key riêng cho mail biên nhận/hỗ trợ/IDS |

## Những mục chưa được phép ghi thành “đã bảo vệ đầy đủ”

- **Vòng đời quyền Studio:** luồng admin thật và cửa sổ ẩn danh đã được kiểm tra; thu hồi phiên/MFA/hạn cookie có test ở backend và DB. Không dùng riêng HTTP 403 để suy ra đã kiểm thử mọi tình huống trên production.
- **SSH chỉ dùng khóa:** hiện đã vận hành bằng root/password; chưa chứng minh cấu hình chỉ nhận SSH key. Xem cấu hình hiệu lực bằng lệnh dưới, chưa thay ngay để tránh mất truy cập.
- **Firewall, chống DDoS và mã hóa ổ đĩa:** cần bằng chứng riêng; bộ thu hiện tại không đăng nhập account Cloudflare, firewall nhà cung cấp hoặc kiểm tra mã hóa ổ đĩa.
- **TLS trên các máy còn lại:** self-host đã được thử TLS trực tiếp trước khi khóa origin, và edge web/DB đã được thử riêng ngày 14/12/2026. Chưa dùng kết quả đó để suy ra cấu hình TLS origin của VPS WEB; cần bằng chứng riêng cho máy này.
- **Phục hồi đầy đủ:** đã kiểm bản mã tải lại và có test giải mã fixture; vẫn cần thử restore DB/Storage/config vào môi trường cô lập.

```bash
# VPS cần đánh giá: chỉ xuất các thuộc tính SSH đã chọn
sshd -T | awk '$1=="permitrootlogin" || $1=="passwordauthentication" || $1=="pubkeyauthentication" || $1=="permitemptypasswords" || $1=="maxauthtries"'
```

Khi lưu ảnh/log minh chứng, ghi ngày giờ, release/commit và tên VPS; che danh tính khách, email/IP, OTP, cookie, bearer, key, mật khẩu và URL khôi phục có token. Dùng tài khoản và dữ liệu test cho các phép thử thay đổi trạng thái.

## Danh sách tăng cường phù hợp Cloudflare Free

Tunnel, khóa listener origin, HTTPS redirect và TLS tối thiểu 1.2 đã được xác minh ngày 14/12/2026 tại mục 26. Các custom rule, Cache Rule và bước tăng cường còn lại dưới đây là đề xuất, chưa được ghi là đã áp dụng. [Bộ expression và tham số sẵn để xem xét](cloudflare-security-rules.json) không chứa IP origin, token hoặc thao tác tự ghi lên Cloudflare. Giữ các rule hiện có, thêm từng rule sau khi đối chiếu; Free có tối đa 5 custom rule, không dùng toán tử regex `matches` trong bộ đề xuất. Xem [giới hạn custom rules](https://developers.cloudflare.com/waf/custom-rules/).

| Ưu tiên | Việc cần làm | Phạm vi và tiêu chí kiểm tra |
| --- | --- | --- |
| 1 | Duy trì Tunnel và khóa đường HTTP/HTTPS công khai tới origin | Đã xác minh ngày 14/12/2026: hostname chính qua Tunnel, WEB đọc DB/Auth được, kết nối mới thẳng origin 80/443 bị từ chối. SSH giữ đường quản trị riêng; kiểm tra lại sau thay đổi Nginx/container. |
| 1 | TLS và HTTPS | Đã xác minh HTTP chuyển HTTPS và edge chỉ nhận TLS 1.2/1.3 cho web/DB. Xác minh riêng TLS origin VPS WEB trước khi chỉnh Full (strict); chưa ghi chế độ này đã được đối chiếu trong account. HSTS bắt đầu 1 ngày; chưa dùng `includeSubDomains`/preload khi chưa kiểm tra toàn bộ subdomain. |
| 1 | Bypass cache DB và trang riêng | Dùng Cache Rule cho toàn bộ hostname DB, các đường API/admin/tài khoản/ví/đơn/giỏ/hỗ trợ của web. Đặt rule này sau các rule cache rộng nếu có xung đột; xem kết quả cuối bằng Rules simulator và response header. |
| 1 | TOTP/passkey cho tài khoản quản trị và Cloudflare | Bật ít nhất một phương thức MFA mạnh, cất mã phục hồi riêng và kiểm tra phiên đăng nhập dự phòng trước khi siết chính sách. OTP email hiện tại vẫn là lớp bổ sung. |
| 2 | Hai WAF custom rule chặn phương thức không dùng và các đường probe phổ biến | Scope đúng ba hostname ứng dụng; giữ OPTIONS, GET, HEAD, POST, PUT, PATCH, DELETE và WebSocket. Không đặt rule chung cho subdomain tracking email. |
| 2 | Rate limit ở edge cho đường đăng nhập/đăng ký/gửi mã | Đề xuất ban đầu 30 request/10 giây/IP, block 10 giây; cần theo dõi tác động của NAT/mạng dùng chung trước khi bật. Backend tiếp tục giới hạn theo IP, user và email. Không gom Studio check hay webhook vào bucket này. |
| 2 | Cloudflare Access cho phần quản trị Studio | Thêm kiểm tra danh tính tại edge nếu cần. Hostname này đồng thời phục vụ Auth/REST/Storage/Realtime/Functions/GraphQL: phải tách hostname hoặc khai báo chính xác các đường service trước khi bảo vệ toàn host. Chưa cấu hình xong thì giữ gate KEYNEST hiện có. |
| 2 | SSH dùng khóa, giảm quyền root và kiểm tra khôi phục backup | Thử phiên SSH thứ hai bằng khóa trước khi tắt password/root; giữ console cứu hộ. Thử phục hồi DB/Storage/config vào môi trường cô lập, kiểm tra định kỳ dependency, timer backup và cảnh báo. |

Cloudflare Tunnel tạo kết nối đi ra; cần đóng đường public origin để hoàn tất lớp bảo vệ này, không chỉ đổi DNS. Khi Tunnel hoạt động, không cần tắt xác minh TLS của upstream KEYNEST. Xem [Tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/) và [bảo vệ origin](https://developers.cloudflare.com/fundamentals/security/protect-your-origin-server/). Địa chỉ đã lộ trong lịch sử không tự biến mất; có thể đổi IP tại nhà cung cấp sau khi đã khóa origin và chuẩn bị lại đường SSH.

Gói Free có [Cache Rules](https://developers.cloudflare.com/cache/how-to/cache-rules/) và hỗ trợ [Minimum TLS 1.2](https://developers.cloudflare.com/ssl/edge-certificates/additional-options/minimum-tls/). [Rate limiting Free](https://developers.cloudflare.com/waf/rate-limiting-rules/) dùng cửa sổ 10 giây. Challenge chỉ nên dùng cho điều hướng HTML được chọn; không đưa challenge tương tác vào API/webhook/OAuth callback. Bot Fight Mode Free không cho ngoại lệ bằng Skip, nên không bật toàn zone khi chưa kiểm tra các request máy chủ và cổng thanh toán; xem [tài liệu xử lý báo nhầm](https://developers.cloudflare.com/bots/troubleshooting/false-positives/). Không tạo Skip toàn bộ bảo mật cho IP DB hoặc mọi `/api/*` để chữa báo nhầm.
