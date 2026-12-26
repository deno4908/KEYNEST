# KEYNEST

KEYNEST là website bán game key, gift card, gói nạp game và sản phẩm/dịch vụ số, có gian hàng của người bán, ví mua hàng, thanh toán chuyển khoản và khu vực quản trị. Frontend dùng React + TypeScript; API dùng Node.js + Express; chế độ vận hành thật dùng Supabase Auth, PostgreSQL và Storage.

Đây là tài liệu chính của dự án: chức năng, kiến trúc, cài đặt database, cấu hình, triển khai và vận hành. Dịch vụ bên ngoài chỉ hoạt động khi được cấu hình bằng tài khoản và thông tin kết nối hợp lệ.

## Nội dung

- [Chức năng và quy tắc nghiệp vụ](#features)
- [Kiến trúc và mã nguồn](#architecture)
- [Chạy thử trên máy](#local)
- [Cài đặt database](#database)
- [Biến môi trường](#configuration)
- [Đăng nhập, email và bảo mật](#authentication)
- [Thanh toán](#payments)
- [Chat và cập nhật trực tiếp](#realtime)
- [Ảnh và tài nguyên](#assets)
- [Nhóm API](#api)
- [Triển khai GitHub Actions → VPS](#deployment)
- [Kiểm tra](#verification)
- [Sao lưu và khôi phục](#backup)
- [Xử lý lỗi](#troubleshooting)
- [Quy tắc GitHub và giới hạn](#repository)

<a id="features"></a>
## Chức năng và quy tắc nghiệp vụ

| Vai trò | Chức năng |
| --- | --- |
| Khách chưa đăng nhập | Xem danh mục, tìm kiếm, lọc/sắp xếp, ưu đãi, chi tiết và chính sách trong khu vực được phục vụ |
| Khách hàng | Đăng ký/đăng nhập, Google/Discord, quản lý hồ sơ/phiên/2FA, giỏ hàng theo tài khoản, mua bằng ví/chuyển khoản, nhận hàng, bảo hành, đánh giá và chat |
| Người bán | Quản lý sản phẩm/gói, nhập kho, gửi sản phẩm để xét duyệt, giao hàng, chat theo sản phẩm trong đơn, thu nhập, đề nghị rút tiền/đổi tên gian hàng |
| Admin | Duyệt seller/sản phẩm/tên gian hàng, quản lý danh mục/banner/coupon/kho/đơn, giao dịch vụ, đối soát, hoàn tiền/tranh chấp/rút tiền, tài khoản và nhật ký |

**Danh mục.** Nhiều nhóm hàng, nền tảng, khu vực, biến thể, tồn kho, loại giao và ghi chú sử dụng. Banner, menu, khuyến mãi, sản phẩm vừa xem và ảnh sản phẩm có phần quản lý riêng. Đánh giá gồm điểm sao và nội dung nhận xét trong cùng khu vực; API bình luận cũ vẫn được giữ để tương thích.

**Đơn và kho.** Giá, coupon, phí và tồn kho tính trên server. Đặt hàng có khóa chống xử lý trùng; checkout cập nhật giỏ theo lượng đã mua. Đơn chuyển khoản giữ kho 15 phút; hủy/hết hạn nhả phần chưa giao. Mã hàng và nội dung giao mã hóa AES-256-GCM. Hỗ trợ mã riêng, mã dùng chung không giới hạn và giao thủ công cho dịch vụ cần UID/server/thông tin khách. Key đã giao không tự nhập lại kho khi hoàn tiền.

Admin vào **Sản phẩm & kho → Quản lý → Xem kho**; seller vào **Sản phẩm → Gói bán & tồn kho → Xem kho**. Danh sách phân trang, lọc chưa bán/đã gán đơn và hiển thị cả mã dùng chung. **Nhập mã mới** cho phép dán key mỗi dòng một mã hoặc tạo từng mục tài khoản nhiều dòng, tối đa 100 mục/lượt; lưu qua API nhập kho hiện có rồi cập nhật danh sách. Gói dùng chung chỉnh nội dung tại phần sửa gói. Server kiểm tra quyền từng gói; seller chỉ đọc kho của mình. Danh sách không tải nội dung mã: thao tác hiện/sao chép mới giải mã một mục và ghi audit chỉ gồm định danh. Mã và tài khoản nhiều dòng được che mặc định, không lưu trong browser storage; đóng hoặc chuyển trang kho xóa phần đã mở. Mã đã giao trong trang đơn cũng có nút hiện/ẩn và sao chép riêng từng dòng.

**Mã giảm giá.** Mỗi mã tối đa một lượt đang giữ/đã dùng trên mỗi IP, áp dụng chung cho các tài khoản có cùng IP. Đơn chờ thanh toán giữ lượt; hủy/hết hạn trả lượt; hoàn tiền vẫn tính đã dùng. Xem trước mã không giữ lượt và gửi lại cùng khóa chống trùng không trừ thêm lượt. Hạn mức tổng và mỗi tài khoản do admin đặt vẫn áp dụng. IP do backend xác định; nhiều người chung mạng có thể chung lượt, còn đổi IP/VPN không chứng minh đó là người khác. Lượt cũ chưa ghi IP không được gán IP suy đoán. Xem cách triển khai và kiểm chứng tại mục 30 của [tài liệu bảo mật](deploy/security-evidence.md).

**Đặt trước và bảo hành.** Điều kiện gói, ngày giao dự kiến, bảo hành và chấp thuận được lưu theo giao dịch. Bảo hành tính từ thời điểm giao tương ứng. Khách xem đơn, dữ liệu nhận hàng và tải thông tin giao dịch. Email biên nhận tùy chọn qua Brevo có hàng đợi, lease và thử lại khi lỗi.

**Ví.** Số dư mua hàng nội bộ, có lịch sử nạp/mua/hoàn/đối soát. Mã thanh toán, tài khoản nhận, số tiền và sự kiện nhà cung cấp được kiểm tra để tránh ghi nhận trùng. Hoàn từng sản phẩm chỉ thu hồi thu nhập tương ứng. Ghi nhận hoàn ngoài hoặc duyệt rút tiền không tự chuyển khoản ngân hàng.

**Gian hàng.** Seller được cấp quyền và xác nhận điều kiện bán hàng. Sản phẩm/thay đổi phải qua xét duyệt; bản duyệt gắn với phiên bản sản phẩm để tránh duyệt dữ liệu cũ. Tên gian hàng mới chỉ có hiệu lực sau khi admin duyệt; trong lúc chờ vẫn hiển thị tên đã được chấp thuận.

Phí bán hàng được chụp lại theo giao dịch, mặc định 7%; phân bổ tiền bằng số nguyên VND. Thực nhận giữ đến 48 giờ sau khi từng sản phẩm được giao. Tranh chấp mở/đã đồng ý giữ phần tiền liên quan; sản phẩm khác vẫn có thể tiếp tục xử lý. Tranh chấp chưa giải quyết sau thời hạn cần admin xử lý. Hoàn tiền thu hồi thu nhập, có thể hủy yêu cầu rút đang chờ hoặc tạo khoản bù trừ nếu đã quyết toán.

Áp dụng [073_seller_direct_refunds.sql](supabase/migrations/073_seller_direct_refunds.sql) sau 072 để bật **Hoàn tiền cho người mua** trong chat của seller. Seller sở hữu sản phẩm có thể hoàn toàn bộ phần tiền thực trả vào ví người mua sau xác minh Authenticator/email, trong thời hạn giữ tiền và khi chưa quyết toán/hoàn/từ chối. Không cần tạo chấp thuận của người mua; khách vẫn dùng luồng yêu cầu hoàn tiền. DB kiểm tra quyền và trạng thái, khóa giao dịch, cập nhật ví/ledger/thông báo cùng transaction; sản phẩm khác giữ nguyên. Backend thiếu 073 từ chối thao tác và không tự dùng một đường hoàn tiền khác. Giao diện chat hiển thị tên/avatar hiện tại của đúng hai bên sau khi kiểm tra quyền cuộc trò chuyện.

Thống kê theo thời điểm đặt đơn: **doanh thu, phí và thực nhận loại phần đã hoàn/thu hồi**; thu nhập đã thu hồi hiển thị riêng. Thực nhận trong kỳ khác số dư có thể rút. Yêu cầu rút từ 50.000 đến 100.000.000 VND, không vượt số dư đủ điều kiện và không có nợ phải bù; tiền được giữ ngay khi tạo yêu cầu. Admin chuyển khoản bên ngoài rồi ghi nhận kết quả; từ chối trả lại tiền đã giữ.

<a id="architecture"></a>
## Kiến trúc và mã nguồn

```mermaid
flowchart LR
    Browser[React / TypeScript] --> Edge[Cloudflare / Nginx HTTPS]
    Edge --> API[Node.js / Express]
    API --> Auth[Supabase Auth]
    API --> DB[PostgreSQL: RPC / RLS / transactions]
    API --> Storage[Supabase Storage]
    API --> Bank[Tingee / Pay2S / SePay]
    API --> Mail[Brevo: biên nhận, hỗ trợ và bảo hành]
    API -. tùy chọn .-> Redis[Redis: rate limit và cache công khai]
    API -. tùy chọn .-> Kafka[Kafka: sự kiện thanh toán]
    Kafka --> Worker[Payment worker]
    Worker --> DB
    Worker --> Bank
```

Trình duyệt gọi API ứng dụng; `service_role` chỉ nằm trên backend. Auth xác minh danh tính, vai trò/quyền lấy từ database. Tiền, tồn kho, hoàn và phê duyệt quan trọng dùng hàm PostgreSQL có transaction. Demo là adapter tệp riêng, không phải dự phòng khi Supabase lỗi.

| Đường dẫn | Trách nhiệm |
| --- | --- |
| [src/](src/) | React/TSX, router, API client, giỏ hàng, storefront và các trang tài khoản/seller/admin |
| [server/index.js](server/index.js) | HTTP/API, middleware, route chính và gắn WebSocket |
| [server/supabase-store.js](server/supabase-store.js) | Adapter dữ liệu thật và RPC |
| [server/demo-store.js](server/demo-store.js) | Mô phỏng nghiệp vụ cho development/test |
| [server/security.js](server/security.js) | Mã hóa kho và bảo vệ request |
| [server/chat-live.js](server/chat-live.js) | Vé kết nối, phân quyền và truyền chat |
| [server/](server/) | OAuth, MFA, OTP admin, thanh toán, recovery, seller, media, thông báo và rate limit |
| [shared/](shared/) | Danh mục mẫu, điều khoản/chính sách có phiên bản và dữ liệu dùng chung |
| [supabase/database.sql](supabase/database.sql) | SQL gộp để cài schema và trích bước nâng cấp |
| [supabase/email-templates/](supabase/email-templates/) | HTML recovery và OTP để cài trong Supabase |
| [public/](public/) và [src/assets/](src/assets/) | Tài nguyên thực sự được website sử dụng |
| [scripts/](scripts/) và [tests/](tests/) | Setup, seed, build, kiểm tra SQL/API/UI và công cụ vận hành |
| [deploy/](deploy/) | Nginx, systemd, release script và Cloudflare Worker |
| [.github/workflows/deploy.yml](.github/workflows/deploy.yml) | Kiểm tra, đóng gói và deploy VPS |

<a id="local"></a>
## Chạy thử trên máy

Yêu cầu Node.js 22.12+ hoặc 24 và npm. Từ thư mục repo:

```powershell
npm ci
npm run setup
npm run dev
```

`setup` tạo `.env` và khóa mã hóa chỉ khi chưa có; nếu đã có thì giữ nguyên. Mở `http://127.0.0.1:5173`, API ở `http://127.0.0.1:3001`. `APP_ORIGIN` phải khớp chính xác địa chỉ trình duyệt, kể cả `localhost`/`127.0.0.1` và cổng.

Mặc định `APP_MODE=demo`, dữ liệu ở `.data/demo.json`; thanh toán mô phỏng, không nhận tiền thật. Demo bị chặn khi `NODE_ENV=production`.

| Tài khoản demo | Email | Mật khẩu |
| --- | --- | --- |
| Khách | `student@keynest.local` | `Student123!` |
| Admin | `admin@keynest.local` | `Admin123!` |

Khách mẫu có 1.500.000 VND mô phỏng; đăng ký mới bắt đầu 0 VND. Admin mở `/admin`. Seed không đưa tài khoản/mã demo vào Supabase.

`npm run dev:api` chỉ chạy API. Sau build, có thể thử website trên Node bằng `npm start` với `APP_ORIGIN=http://127.0.0.1:3001`, `APP_MODE=demo`, `NODE_ENV=development`.

<a id="database"></a>
## Cài đặt database

[database.sql](supabase/database.sql) định nghĩa schema, index, trigger, RLS, grants và RPC của ứng dụng. File này dùng để cài đặt cấu trúc database, không chứa backup dữ liệu khách hàng và không thay thế schema `auth`/`storage` do Supabase quản lý.

Mỗi bước có mốc `-- KEYNEST STEP ... BEGIN/END` và cần thực hiện theo thứ tự. Khi bổ sung schema, thêm bước mới vào cuối file với số tiếp theo.

### Project Supabase mới

1. Tạo project riêng, mở SQL Editor và chạy **toàn bộ** `supabase/database.sql` một lần, trước khi tạo tài khoản ứng dụng.
2. Điền `APP_MODE=supabase`, URL project, anon key, service role key và khóa mã hóa trong `.env`. Không dùng `VITE_` cho secret.
3. Cấu hình Auth, SMTP, redirect và thanh toán theo các mục bên dưới.
4. Chạy `npm run seed` nếu cần danh mục mẫu. Seed giữ sản phẩm đã tồn tại và không nhập mã demo vào kho thật. Gói giao mã cần admin nhập kho trước khi bán.
5. Đăng ký tài khoản admin trên website, hoàn thành xác minh theo cấu hình Auth rồi cấp quyền trong SQL Editor:

```sql
update public.profiles
set role = 'admin'
where id = (select id from auth.users where email = 'YOUR_ADMIN_EMAIL');
```

Nếu user đã có trước schema ứng dụng, kiểm tra profile gắn đúng `auth.users.id`. Không cấp quyền quản trị từ metadata phía trình duyệt.

### Cập nhật schema

**Không chạy lại toàn bộ bản gộp trên schema đã có, không xóa database để dùng bản gộp.** Xác nhận bước cuối đã chạy thành công, chỉ lấy bước còn thiếu:

```powershell
npm run db:sql -- --list
# Ví dụ: project đã chạy thành công đến 056.
node scripts/database-sql.js --after 056 > database-pending.sql
```

Xem trước tệp rồi chạy phần nâng cấp cần thiết trong SQL Editor sau khi sao lưu. Công cụ chỉ xuất SQL, không kết nối database. Dùng lệnh `node` khi chuyển hướng để không lẫn banner npm vào SQL. PowerShell cũ có thể xuất UTF-16; chọn UTF-8 khi mở/lưu lại bằng editor.

`--after 000` dành cho schema ứng dụng mới hoàn toàn. Trích theo số bước giả định các bước trước đã chạy đầy đủ. SQL Editor không tự tạo lịch sử migration của Supabase CLI. Nếu một bước từng chạy một phần bị lỗi, kiểm tra trạng thái thực tế trước khi tiếp tục.

SQL trích xuất tạm không đưa lên GitHub. Pipeline không tự chạy SQL trên Supabase thật.

**Nâng cấp giới hạn IP cho mã giảm giá:** áp dụng [067_coupon_ip_limits.sql](supabase/migrations/067_coupon_ip_limits.sql) trên self-host bằng `supabase_admin`, sau khi đã có 066 và có bản sao lưu. Phối hợp với bản release có `create_order_with_ip`/`quote_coupon_with_ip`: migration chặn checkout cũ dùng mã nếu thiếu IP, nên bật bảo trì khi cập nhật database và web, rồi kiểm tra trước khi mở lại. Không chạy lại bản gộp hay các công cụ chuyển Cloud. Kiểm tra bằng hai tài khoản test cùng mạng: cùng mã bị từ chối sau khi một tài khoản giữ lượt; hủy đơn sẽ trả lượt. Đơn không dùng mã tiếp tục có đường gọi tương thích. Đây là thay đổi mã/schema; chỉ ghi là đang bảo vệ production sau khi xác nhận đúng migration và release trên VPS.

### Nhóm dữ liệu và quyền

| Nhóm | Nội dung |
| --- | --- |
| Danh tính | Profile, vai trò, điều khiển tài khoản, phiên riêng tư, chấp thuận, lịch sử mật khẩu |
| Cửa hàng | Sản phẩm, biến thể, danh mục, banner, coupon, kho mã hóa và giỏ hàng |
| Giao dịch | Đơn/từng sản phẩm trong đơn, payment route, sự kiện thanh toán, số dư, sổ giao dịch, đối soát |
| Người bán | Xét duyệt sản phẩm, đổi tên, thu nhập giữ/khả dụng/thu hồi, rút tiền và bù trừ |
| Hỗ trợ | Bảo hành, đánh giá, ticket, tin nhắn theo đơn, hoàn tiền và thông báo |
| Vận hành | Audit log, nonce dùng một lần, recovery request, biên nhận email, lịch kiểm tra Tingee |

Bảng nghiệp vụ có RLS và giới hạn quyền trực tiếp `anon`/`authenticated`; backend kiểm tra actor/quyền sở hữu trước khi dùng `service_role`. Khóa này có quyền cao nên RLS không thay thế bảo vệ khóa. Phép cộng/trừ tiền và kho phải đi qua RPC hiện có để giữ tính nguyên tử/chống trùng.

<a id="configuration"></a>
## Biến môi trường

[.env.example](.env.example) là danh sách đầy đủ. `.env` thật chỉ nằm trên máy chạy ứng dụng. `VITE_*` đi vào frontend lúc build và phải là dữ liệu công khai.

| Nhóm | Biến và cách dùng |
| --- | --- |
| Runtime | `APP_MODE=demo/supabase`, `NODE_ENV`, `PORT` (3001), `APP_ORIGIN` không có path; production cần HTTPS/Supabase |
| Supabase | `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`; backend sử dụng |
| Mã hóa | `INVENTORY_ENCRYPTION_KEY`: 64 ký tự hex = 32 byte, giữ ổn định với DB đang dùng |
| OAuth | `AUTH_GOOGLE_ENABLED`, `AUTH_DISCORD_ENABLED`; chỉ bật provider đã cấu hình |
| CAPTCHA | `RECAPTCHA_ENABLED`, `RECAPTCHA_SITE_KEY`, `RECAPTCHA_SECRET_KEY`; v2 Checkbox |
| Cổng QR | `BANK_PAYMENT_PROVIDER=tingee/pay2s/sepay`, mặc định Tingee |
| Tingee | `TINGEE_QR_MODE` (bản mẫu `dynamic`), `TINGEE_CLIENT_ID`, `TINGEE_SECRET_TOKEN`, `TINGEE_BANK_BIN`, `TINGEE_VA_ACCOUNT`, `TINGEE_ACCOUNT_NAME`, `TINGEE_BASE_URL`, `TINGEE_MERCHANT_ID` nếu cần |
| Pay2S | `BANK_CODE`, `BANK_ACCOUNT_NUMBER`, `BANK_ACCOUNT_NAME`, `PAY2S_WEBHOOK_TOKEN`; cũng dùng dự phòng Tingee |
| SePay | `SEPAY_WEBHOOK_KEY`, `SEPAY_BANK`, `SEPAY_ACCOUNT_NUMBER`, `SEPAY_ACCOUNT_NAME` |
| Proxy | `TRUST_PROXY=0` nếu gọi Node trực tiếp; tăng theo topology proxy thực sự tin cậy |
| Kafka | `KAFKA_ENABLED`, `KAFKA_BROKERS`, `KAFKA_PAYMENT_TOPIC`, `KAFKA_PAYMENT_GROUP`, `KAFKA_CLIENT_ID`, `KAFKA_WORKER_CONCURRENCY`, `KAFKA_SSL`, `KAFKA_USERNAME`, `KAFKA_PASSWORD`, `KAFKA_SASL_MECHANISM` |
| Topic | `KAFKA_TOPIC_REPLICATION_FACTOR`, `KAFKA_TOPIC_MIN_ISR`; giá trị 1 của bản mẫu cho local một broker |
| Redis | `REDIS_ENABLED`, `REDIS_URL` hoặc `REDIS_SOCKET`, `REDIS_PREFIX`, `REDIS_CACHE_ENABLED`; tắt thì giới hạn/cache công khai trong RAM một API process |
| Biên nhận | `ORDER_RECEIPTS_ENABLED`, `BREVO_API_KEY`, `ORDER_RECEIPTS_FROM`; API key khác SMTP của Supabase |
| Footer | `VITE_DISCORD_URL`, `VITE_FACEBOOK_URL`; sửa thì restart Vite/build lại production |

`npm run check:config` kiểm tra sự hiện diện/hình thức cấu hình Supabase/HTTPS, không gọi nhà cung cấp hay chứng minh credentials hợp lệ. Demo không đáp ứng kiểm tra production này. Không in `.env` khi báo lỗi.

<a id="authentication"></a>
## Đăng nhập, email và bảo mật

[Bảng 30 nhóm bảo mật và cách kiểm chứng](deploy/security-evidence.md) gồm CAPTCHA, lọc email tạm qua DB/API, mã hóa mật khẩu frontend, lý do giảm nguy cơ SQL injection/XSS, mã giảm giá theo IP, các lớp backend/server, link repo đang dùng, lệnh xem cấu hình đã lọc trên VPS và test hành vi. Bộ thu chỉ đọc [security-evidence.py](scripts/security-evidence.py) xuất quyền DB, cổng mạng, trạng thái dịch vụ và thống kê hàng đợi; không xuất nội dung `.env`, cookie, token, mật khẩu hay dữ liệu đơn hàng. Cần đối chiếu cấu hình thực tế với test, không suy ra một tính năng đã bật chỉ từ mã nguồn.

Bước [065_future_object_privileges.sql](supabase/migrations/065_future_object_privileges.sql) cần chạy bằng `supabase_admin` trên self-host, không dùng role SQL Editor thiếu quyền. Nó siết quyền mặc định của đối tượng tạo mới; các quyền bảng/hàm/sequence hiện tại được giữ nguyên. Quyền thực thi browser của hàm tạo mới phải được cấp rõ ràng; thay đổi mặc định hàm của hai owner áp dụng cả ngoài schema `public`.

Studio có lớp admin KEYNEST trong [studio-gate.js](server/studio-gate.js), dùng [066_studio_admin_access.sql](supabase/migrations/066_studio_admin_access.sql) để kiểm tra phiên/role/thu hồi/MFA/hạn mật khẩu. Cần cài Nginx gate trong [deploy/studio](deploy/studio) và bật `STUDIO_GATE_ENABLED=true` sau khi backend mới sẵn sàng; chỉ chạy SQL không chặn giao diện Studio. Đường `/admin/studio` cấp quyền dùng một lần trong 60 giây, đổi thành cookie riêng tối đa 15 phút; quyền DB được kiểm lại với cache tối đa một giây. Nginx bảo vệ cả `/project/*`, `/api/platform/*` và các nhánh Studio khác, sau đó vẫn giữ Basic authentication của gateway. Các API Supabase `/auth/v1`, `/rest/v1`, `/storage/v1`, `/realtime/v1`, `/functions/v1`, `/graphql/v1` giữ xác thực riêng để web tiếp tục hoạt động.

### Phiên, quyền và mật khẩu

Supabase Auth xác minh email/mật khẩu và Google/Discord. Cookie xác thực dùng `HttpOnly`, `SameSite=Lax`, `Secure` ở production; access token có thể giữ trong bộ nhớ ứng dụng. Quyền nghiệp vụ lấy từ profile/phiên server; kiểm tra khóa tài khoản, thu hồi phiên, MFA và OTP admin cho thao tác cần bảo vệ.

Cookie `kn_refresh` được mã hóa AES-256-GCM, có nonce ngẫu nhiên, hạn dùng và ràng buộc user/phiên Auth. Khóa dẫn xuất riêng từ `INVENTORY_ENCRYPTION_KEY`, tách khỏi cookie OAuth/admin. Refresh giải mã ở server, xoay cookie sau khi Auth chấp nhận cùng phiên; không chấp nhận cookie plaintext cũ. Sau khi nâng cấp, người đang giữ cookie cũ cần đăng nhập lại một lần. Không thay khóa mã hóa đang dùng để triển khai thay đổi này.

**Trước khi triển khai**, chạy thêm [064_confirmed_logout.sql](supabase/migrations/064_confirmed_logout.sql) sau bước 063. Logout dùng RPC riêng để thu hồi đúng phiên ứng dụng, xóa phiên Auth và refresh token trong cùng transaction; giữ nguyên thiết bị khác. Chỉ xóa cookie/báo thành công khi RPC xác nhận. Kết nối lỗi hoặc thiếu migration trả 503 `LOGOUT_UNCONFIRMED`, giữ cookie để thử lại. Cookie đã xác thực vẫn cho phép thu hồi khi dịch vụ Auth tạm lỗi, miễn database hoạt động. Header-only/phiên cũ phải xác minh bearer với Auth trước. Access JWT đã cấp vẫn có thời hạn riêng; API KEYNEST kiểm tra phiên server và từ chối phiên đã thu hồi, không cam kết mọi dịch vụ ngoài ứng dụng vô hiệu hóa JWT ngay lập tức.

Lỗi database được chuyển thành thông báo chung. Riêng `P0001` chỉ được hiển thị khi khớp chính xác danh sách thông báo nghiệp vụ đã duyệt trong [database-errors.js](server/database-errors.js); thông báo mới, nội dung nối thêm, tên bảng/constraint, chi tiết và gợi ý SQL không được gửi ra client.

Đăng ký email tạo tài khoản **chưa xác minh**, gửi mã Confirm signup và chỉ cấp phiên sau khi nhập đúng mã. API riêng tư/refresh từ chối user chưa xác minh, kể cả token do Auth cấp trực tiếp. Email gửi lỗi có thể gửi lại từ cửa sổ xác minh; đăng nhập email chưa xác minh cũng mở lại bước này. Bật **Confirm email** trong Supabase Authentication → Providers → Email và cài mẫu Confirm signup bên dưới trước khi triển khai luồng này. Tài khoản đã được xác minh trước đó được giữ nguyên.

Gửi lại mã đăng ký có giới hạn theo email; xác minh đăng ký tối đa 5 lượt trong cửa sổ 2 phút theo tài khoản, dùng claim DB chung nên đổi IP/trình duyệt hoặc gửi lại mã không tạo ngân sách thử riêng. CAPTCHA áp dụng cho cả gửi lại và xác minh khi đã bật tại website.

Đăng ký chặn miền email tạm trước khi tạo user hoặc gửi mã. Áp dụng [059_signup_email_policy.sql](supabase/migrations/059_signup_email_policy.sql) trước khi triển khai API; trigger trên Auth kiểm tra cả user mới từ Google/Discord và gọi Auth trực tiếp. Quy tắc dùng khớp miền hoặc miền cha, phân biệt với tên giả như `mailinator.com.example.org`. Dữ liệu [disposable-email-domains](https://github.com/disposable-email-domains/disposable-email-domains) theo CC0, cố định revision trong [snapshot](shared/disposable-email-domains.json). Database là nguồn chính ở production; quản trị có thể sửa nhầm lẫn bằng quy tắc `blocked=false` tại `signup_email_domains`, kể cả khi API phụ trợ báo chặn. Khi cập nhật danh sách, thêm migration riêng để đồng bộ snapshot và database. Danh sách chỉ nhận diện các miền đã biết; coupon người mới vẫn cần hạn mức và theo dõi lạm dụng nhiều tài khoản.

Trong chế độ Supabase, đăng ký email/gửi lại mã/xác minh còn dùng [API DeBounce miễn phí](https://debounce.com/free-disposable-check-api/), không cần tài khoản, API key hoặc mua credit. Chỉ gửi domain đã chuẩn hóa (không gửi toàn bộ email, mật khẩu, token hay IP người dùng). Cache tối đa 1.024 domain mỗi process: kết quả cho phép 1 giờ, chặn 6 giờ, lỗi 1 phút; các yêu cầu cùng domain dùng chung một lần gọi. Giới hạn 1 lần gọi mới/giây, tối đa 4 lần đang chờ và timeout 2,5 giây; lỗi/429/JSON sai sẽ dùng kết quả bộ lọc database và tạm ngừng gọi 30 giây. Quy tắc chặn trong database luôn được áp dụng trước API. Đặt `SIGNUP_EMAIL_API_ENABLED=false` để chỉ dùng database; demo không gọi dịch vụ ngoài. Google/Discord và gọi Supabase Auth trực tiếp vẫn dùng trigger với danh sách database, không thực hiện truy vấn API này. DeBounce không công bố hạn mức cụ thể hay cam kết miễn phí vĩnh viễn; mã nguồn chỉ dùng endpoint miễn phí và không tự chuyển sang dịch vụ trả phí.

Rút tiền, xử lý yêu cầu rút tiền và duyệt hoàn tiền qua đơn/chat cần xác minh riêng: tài khoản có TOTP dùng mã Authenticator mới, còn lại dùng OTP email. Bằng chứng gắn với user, phiên, đường dẫn, nội dung và trạng thái giao dịch, hạn **2 phút**, dùng một lần bằng claim DB nguyên tử; thay số tiền/tài khoản nhận phải xác minh lại. Dùng RPC nonce hiện có từ bước 030, không cần migration mới. Xác nhận hoàn tiền từ chat đi qua HTTP có CSRF và bằng chứng này; WebSocket chỉ truyền các lệnh không duyệt tiền. Demo không gửi mã và bị cấm chạy ở production.

SSE `/api/products?live=1` giới hạn 200 kết nối mỗi process, 8 kết nối mỗi IP/mạng IPv6 /64 và thời gian sống 5 phút; browser tự kết nối lại có độ trễ. Hạn mức được trả lại khi đóng/lỗi/hết hạn; HEAD không giữ kết nối. Nếu chạy nhiều process cần thêm hạn mức tổng ở Nginx/load balancer; `TRUST_PROXY` phải khớp proxy và origin phải được firewall bảo vệ.

Request thay đổi dữ liệu từ browser cần Origin đúng và `X-App-Request: keynest`. Zod kiểm tra input; có rate limit, giới hạn body/header bảo mật/quyền sở hữu. Luồng mật khẩu dùng JWE `ECDH-ES` + `A256GCM`, nonce gắn endpoint, hạn 120 giây, dùng một lần trong DB; vẫn cần HTTPS. Thiếu schema nonce thì từ chối thay vì bỏ kiểm tra.

Nhập kho và giao hàng thủ công gửi JSON `{ "entries": ["..."] }`. OWASP CRS 930120 kiểm tra cả tên trường JSON, trong đó `.secrets` là mẫu nhạy cảm; dùng `entries` tránh chặn nhầm tên trường và vẫn kiểm tra toàn bộ nội dung. Backend tiếp nhận `secrets` từ client cũ với cùng giới hạn Zod, nhưng WAF đang bật có thể chặn tên cũ trước khi request tới API.

Rule riêng của KEYNEST nằm tại [deploy/waf/keynest-rules.conf](deploy/waf/keynest-rules.conf), bổ sung cho CRS. Rule 41010 chặn đường dẫn mã nguồn/cấu hình; 41020 chặn phương thức API không hỗ trợ; 41030 chặn body nén; 41041–41045 kiểm tra Content-Type, kích thước khai báo và parser JSON; 41051–41052 kiểm tra kiểu upload chat. Các rule vi phạm trả `403`, có ID riêng trong log WAF để IDS đối chiếu. Danh sách endpoint JSON chỉ gồm các API đã biết, tệp chat vẫn nhận multipart/octet-stream, callback thanh toán và gate Studio giữ cách xác thực hiện có. Backend vẫn kiểm tra quyền, kích thước thực tế, nội dung tệp và giao dịch đồng thời.

[keynest-before.conf](deploy/waf/keynest-before.conf) chạy trước CRS, chỉ điều chỉnh target Content-Type của rule 920420 cho POST raw trên đúng URL tệp chat có hai UUID. Guard MIME riêng của KEYNEST vẫn áp dụng; rule đánh giá điểm 949110 và các rule phát hiện tấn công giữ nguyên. Bộ cài thêm location con trong proxy hiện có, kế thừa header/IP/rate limit/WAF và đặt giới hạn body riêng **8 MiB + 16 KiB** cho phần bao upload. Không nâng giới hạn body chung của các API khác; backend vẫn giới hạn từng tệp 8 MiB và xác minh quyền trước khi buffer/lưu. CI dùng Nginx, ModSecurity và OWASP CRS thật để kiểm tra upload lớn, raw, chặn SQL injection trong location mới và chặn upload vượt giới hạn.

Cài trên **VPS WEB** từ PowerShell tại dự án: `powershell -NoProfile -ExecutionPolicy Bypass -File ".\deploy\waf\install.ps1"`. Helper hỏi mật khẩu WEB một lần, kiểm thử Nginx/ModSecurity cô lập với và không với CRS đang cài, sao lưu, `nginx -t`, reload và kiểm tra health; lỗi kích hoạt sẽ rollback. Chỉ xác nhận đã cài khi có `KEYNEST_CUSTOM_WAF_SETUP_COMPLETED`. Push ứng dụng không tự sửa WAF hệ thống. Không sửa rule gốc CRS, tắt WAF hay thêm ngoại lệ IP. Cấu hình khác dự kiến sẽ dừng với nhãn cố định; log thô giữ riêng trên VPS.

Nếu dừng ở `VALID_WAF_FIXTURE_REJECTED`, chạy lại helper với tham số `-Diagnose`. Chế độ này chỉ kiểm thử request giả lập trên localhost, so sánh rule riêng, CRS đang dùng và hai bộ kết hợp; xuất `KEYNEST_WAF_DIAGNOSTIC` gồm tên ca thử cố định, HTTP status, ID rule và cờ lỗi. Không cài rule, sửa cấu hình production hay reload Nginx. Chỉ gửi JSON đã lọc và nhãn cuối `KEYNEST_CUSTOM_WAF_DIAGNOSTIC_READY`; không gửi log thô hoặc cấu hình.

Thao tác quá nhanh vẫn do ngân sách Nginx/backend xử lý bằng `429` và `Retry-After`, không dùng `403` hoặc `409` để giả rate limit. `409` giữ ý nghĩa xung đột dữ liệu. Giao diện gộp các lỗi giới hạn của cùng thao tác, giữ thời gian chờ dài hơn khi phản hồi về lệch thứ tự, không phát lại thao tác mua/hoàn tiền, và xếp popup chat cùng vùng thông báo để tránh đè nhau.

Mật khẩu 10–128 ký tự, gồm hoa/thường/số. Đổi/reset chặn mật khẩu hiện tại và mật khẩu đã thay thế trong 30 ngày. Không lưu mật khẩu rõ trong hồ sơ cửa hàng. Thay trực tiếp ngoài ứng dụng không đi qua toàn bộ chính sách API; cần hạn chế quyền quản trị Supabase.

### Chặn IP thủ công trong Admin

Chạy thêm [063_ip_access_controls.sql](supabase/migrations/063_ip_access_controls.sql) sau bước 062. Mở **Admin → Bảo mật & IDS → Kiểm soát IP**, hoặc bấm **Chặn IP** trên một dòng nghi vấn. Hộp xác nhận yêu cầu IPv4/IPv6 đầy đủ, lý do riêng cho admin và thời hạn 15 phút / 1 giờ / 1 ngày / 7 ngày / đến khi bỏ chặn. Có danh sách phân trang và xác nhận **Bỏ chặn**. Không chặn CIDR/subnet, không tự chặn theo điểm IDS, không cho chặn IP đang dùng để quản trị. Mọi tài khoản cùng IP đều bị ảnh hưởng. Ban được lưu độc lập với dữ liệu IDS nên việc dọn sự kiện không xóa ban.

Đây là chặn ở ứng dụng Node, không phải rule firewall/Cloudflare. Middleware kiểm tra trước JSON/Auth/API; trả HTTP 403 với `IP_BANNED`, trang HTML đầy đủ khi mở website và màn hình tương ứng trong SPA đang dùng. Lý do nội bộ không xuất hiện trên trang bị chặn. Snapshot riêng tối đa 10.000 ban hoạt động, tải một lần khi khởi động và cập nhật mỗi 5 giây; thao tác admin có hiệu lực ngay trên process xử lý, process khác chậm tối đa một chu kỳ khi DB hoạt động. Hết hạn được kiểm tra mỗi request, không đợi cron. Khi refresh lỗi, giữ ban đã tải đến hết hạn; process mới chưa tải được danh sách trả 503 cho đến khi DB phục hồi. Khi chưa cài migration 063, web tiếp tục chạy và phần quản lý IP báo cần cài đặt.

Không lấy IP trực tiếp từ header do client gửi: Nginx/Cloudflare và cấu hình `TRUST_PROXY` hiện có phải xác định đúng IP. Giữ route health và hai callback thanh toán POST chính xác trong ngoại lệ; các callback vẫn phải qua xác thực chữ ký/token riêng. Các request có thể vẫn bị Nginx/WAF/rate limit xử lý trước khi tới Node. Chat kiểm tra ban khi Upgrade và khi xác thực gửi/nhận; stream danh mục đang mở ngừng gửi khi phát hiện ban. Nếu bị chặn nhầm và không còn mạng quản trị truy cập được, chủ database có thể thu hồi đúng ban trong Supabase SQL Editor:

```sql
update public.ip_bans set revoked_at=now() where ip='IP_CAN_BO_CHAN'::inet and revoked_at is null;
```

### Trung tâm bảo mật, IDS và hạn mật khẩu

Áp dụng [061_security_center.sql](supabase/migrations/061_security_center.sql), sau đó [062_ids_nginx_rate_limits.sql](supabase/migrations/062_ids_nginx_rate_limits.sql), rồi mở **Admin → Bảo mật & IDS**. Đã chạy 061 thì chỉ chạy thêm 062. Bản code vẫn phục vụ web khi chưa có bước 061; dashboard báo cần migration và hạn mật khẩu chỉ bắt đầu khi schema mới được áp dụng. Bước 062 cho phép nguồn Nginx, giữ điểm và chính sách hiện có. Không chạy lại toàn bộ database.sql trên database đã có dữ liệu.

Mật khẩu đăng nhập bằng email mặc định hết hạn sau **1 ngày**. Admin chỉnh từ 1 đến 365 ngày hoặc tắt yêu cầu định kỳ. Với [068_immediate_password_change.sql](supabase/migrations/068_immediate_password_change.sql), đặt **0 ngày** rồi lưu khi chính sách bật sẽ yêu cầu đổi mật khẩu ngay một lần, kể cả admin đang lưu; API kiểm tra ở request tiếp theo. Đổi thành công sẽ hết yêu cầu, không lặp vô hạn dù cấu hình vẫn là 0. Lưu lại cài đặt IDS không bắt đổi thêm; muốn bắt đổi một đợt mới khi vẫn đang là 0, tắt và lưu rồi bật lại và lưu. Tài khoản mới tạo mật khẩu sau lần kích hoạt không bị bắt đổi ngay lần nữa. Áp dụng 068 bằng `supabase_admin` trên self-host trước khi triển khai giao diện cho nhập 0; không chạy lại bản gộp.

Với thời hạn 1–365 ngày, tài khoản đã có khi cài migration được một khoảng thời gian đầy đủ từ lúc bật chính sách; tài khoản mới tính từ lúc tạo mật khẩu. Đổi hoặc reset mật khẩu trong Auth cập nhật thời gian bằng trigger, kể cả khi thực hiện ngoài giao diện web. Thay metadata hay đăng nhập lại không gia hạn mật khẩu. Phiên Google/Discord được miễn theo phương thức trong token đã xác minh. Khi hết hạn, API chặn các nghiệp vụ, cho phép xem trạng thái, xác minh MFA/admin OTP, đăng xuất và đổi mật khẩu. Luồng đổi mật khẩu vẫn cần mật khẩu hiện tại, chặn dùng lại trong 30 ngày, và thu hồi phiên cũ.

IDS của ứng dụng gộp dấu hiệu theo IP: đăng nhập sai, CAPTCHA bị từ chối, vượt rate limit, truy cập quản trị bị từ chối, input lỗi và dò đường dẫn nhạy cảm. Mặc định cảnh báo khi đạt 20 điểm trong 5 phút; admin chỉnh ngưỡng/cửa sổ theo dõi trong dashboard. Dữ liệu chỉ gồm IP, nhóm đường dẫn, thời gian, loại dấu hiệu, số lần và rule ID; không lưu request body, query string, header, token hay key hàng. IP do Express xác định theo cấu hình reverse proxy hiện có, không lấy trực tiếp từ header do người dùng tự gửi. Cảnh báo để kiểm tra, không phải kết luận xâm nhập và không tự chặn IP. Bộ đệm tối đa 2.000 nhóm; dashboard báo sự kiện bị bỏ khi quá tải. Sự kiện giữ 14 ngày, IP hết hoạt động 30 ngày được dọn theo lô.

Mỗi lần bị rate limit thực sự được 1 điểm; 20 lần trong cửa sổ 5 phút mặc định mở cảnh báo. Chờ đủ 5 phút hoặc gửi 20 request thành công không tự tạo điểm. Nginx và bucket chung của API giới hạn theo IP, nên tài khoản chung Wi-Fi/NAT có thể cùng bị ảnh hưởng; thao tác nhạy cảm còn có ngân sách riêng theo tài khoản đã xác thực. Popup chỉ xuất hiện trong trình duyệt nhận HTTP 429, không được phát tới tất cả tài khoản cùng IP. Nginx chặn trước Node phải được thu từ log; trước bước 062/bản collector mới, các lần chặn này chưa có trong IDS ứng dụng.

Mail IDS dùng `BREVO_API_KEY` và `ORDER_RECEIPTS_FROM`, tự sẵn sàng khi đủ cả hai; đặt `SECURITY_EMAILS_ENABLED=false` để tắt worker. Admin còn điều khiển việc tạo cảnh báo email trong dashboard. Hàng đợi chỉ gửi tới admin chưa bị khóa, kiểm tra lại email Auth/quyền lúc gửi. Cùng IP mặc định cách nhau 60 phút, có thể chỉnh; mỗi admin nhận tối đa một email IDS thành công mỗi 5 phút trên tất cả IP. Mail lỗi được thử lại tối đa 8 lần với backoff; thông báo quá một ngày sẽ hủy. Email không được gửi trong demo.

Để IDS nhìn thấy cả request bị Nginx/ModSecurity chặn trước API, trên **VPS web** tự chạy sau khi deploy code và áp dụng migration:

```bash
bash /opt/keynest/current/deploy/ids/install.sh
systemctl status keynest-ids.timer --no-pager
systemctl start keynest-ids.service
journalctl -u keynest-ids.service -n 10 --no-pager -o cat
```

Installer không sửa rule WAF, firewall hoặc ngưỡng rate limit. Nó tạo bộ thu đọc Native audit log `/var/log/keynest-waf/audit.log` và log từ chối Nginx `/var/log/keynest-waf/nginx-error.log`, timer mỗi phút và Unix socket `/run/keynest-ids/ingest.sock`; không mở cổng mạng, không cấp web quyền đọc raw log. Đã cài bộ thu cũ vẫn cần chạy lại installer để cập nhật file Python/service trên VPS. Lần đầu kết nối mỗi nguồn bắt đầu từ cuối log để tránh gửi lại cảnh báo demo cũ; thử bằng traffic mới sau khi cập nhật. Bộ thu chỉ trích IP/thời gian/rule ID hoặc dấu hiệu rate limit, dùng ID ổn định để retry không tính trùng. Nginx chỉ nhận các dòng do limit_req/limit_conn của zone KEYNEST tạo ra cho keynest.store; bỏ qua dry-run, request bị trì hoãn, log WAF và lỗi 429 do ứng dụng. Nguồn hiển thị riêng là Nginx; không tính hai lần cùng request ở Node. Log rotation và phần ghi dở có kiểm tra; cursor chỉ lưu inode/device/offset. Nút WAF phân biệt bộ nhận đã bật với việc thực sự nhận được sự kiện WAF. Chờ khoảng 1–2 phút cho chu kỳ collector và làm mới dashboard, hoặc chạy `systemctl start keynest-ids.service` sau lần thử để thu ngay. Các lần Cloudflare chặn tại edge không có trong log VPS và chưa nằm trong nguồn thu này. Nếu collector báo lỗi, kiểm tra timer, quyền và migration; không gửi raw log vào chat. Installer in đường dẫn rollback. Đây là IDS ứng dụng kết hợp log, không phải cảm biến bắt gói mạng/IDS toàn hệ điều hành.

### Chống thử mật khẩu và spam OTP

Sai mật khẩu 5 lần trong 15 phút thì tài khoản bắt buộc xác minh OTP email và CAPTCHA trước khi đặt mật khẩu mới. Trạng thái lưu trên server, không mất khi quay lại, tải trang, đổi trình duyệt/IP hay restart API. Chỉ đổi mật khẩu thành công hoặc admin mở khóa mới gỡ yêu cầu này. Gửi OTP cần CAPTCHA, chờ ít nhất 90 giây giữa hai email; xác minh mã cần CAPTCHA mới và tối đa 5 lượt thử trong cửa sổ giới hạn. Không tự gửi email chỉ vì ai đó nhập sai mật khẩu.

Spam gửi hoặc nhập sai OTP vượt giới hạn sẽ khóa luồng OTP theo tài khoản: 30 phút, 1 giờ, 2 giờ và tiếp tục gấp đôi, tối đa **365 ngày**. Request trong thời gian khóa không gửi mail hoặc kéo dài thời điểm hết khóa. Sau khi hết hạn, đợt vi phạm tiếp theo tăng mức khóa; trở về trang đăng nhập vẫn cần OTP. Đây là khóa luồng xác minh, không phải vô hiệu hóa toàn bộ tài khoản. Admin có nút **Mở khóa OTP** trong danh sách khách hàng, có kiểm tra quyền và ghi audit log.

Trong thời gian khóa OTP, gửi email/mật khẩu ở màn hình đăng nhập sẽ bị chặn ngay, kể cả mật khẩu đúng, và hiển thị thời điểm được thử lại. Hết thời gian khóa vẫn cần OTP + CAPTCHA; mật khẩu đúng không tự gỡ yêu cầu xác minh.

Triển khai tính năng cần áp dụng bước `058_login_protection` trước khi cập nhật API và bật reCAPTCHA v2 với key hợp lệ. Email mã dùng mẫu Magic Link `otp.html` hiện có; không tạo user mới khi yêu cầu mã. OTP chỉ cấp vé đặt mật khẩu một lần, không cấp phiên đăng nhập cho trình duyệt trước khi đặt mật khẩu. Chức năng email này cần Supabase, không gửi mail trong demo.

### OAuth và Authenticator

1. Bật provider trong Supabase Authentication → Providers, điền client ID/secret tại Supabase.
2. Provider callback: `https://PROJECT.supabase.co/auth/v1/callback`.
3. Site URL là `APP_ORIGIN`; cho phép redirect `APP_ORIGIN/api/auth/oauth/callback`.
4. Đặt cờ `AUTH_GOOGLE_ENABLED`/`AUTH_DISCORD_ENABLED=true` tương ứng, restart API. PKCE/callback xử lý trên backend.

Người dùng bật 2FA Authenticator và quản lý phiên trong tài khoản. Admin bật 2FA cần cả Authenticator và OTP email, hai bước riêng.

### OTP admin và email recovery

Chế độ Supabase bắt buộc admin xác minh email OTP cho phiên mới, kể cả OAuth, tại `/admin-verification`. `ADMIN_OTP_ENABLED=false` không tắt được. Gửi mail lỗi thì không cấp quyền admin. OTP gắn người dùng/email/phiên; có giới hạn gửi lại và thử mã.

Supabase Authentication → Email Templates:

| Mẫu | File/mục đích |
| --- | --- |
| Reset Password | [recovery.html](supabase/email-templates/recovery.html): liên kết đặt mật khẩu |
| Magic Link | [otp.html](supabase/email-templates/otp.html): OTP admin, xác minh đặt lại mật khẩu và xác nhận giao dịch |
| Confirm signup | [confirmation.html](supabase/email-templates/confirmation.html): mã `{{ .Token }}` xác minh email đăng ký |

SMTP cấu hình riêng; HTML không thiết lập gửi thư. Giữ nguyên placeholder `{{ .Token }}`, `{{ .TokenHash }}`, `{{ .RedirectTo }}` ở mẫu tương ứng. Mẫu dùng bảng/inline CSS, không cần JavaScript/ảnh/font ngoài.

Tiêu đề email phải đặt riêng bằng `GOTRUE_MAILER_SUBJECTS_*` trên Supabase self-host; thẻ HTML `<title>` không thay thế Subject. Công cụ [fix-email-names.py](deploy/auth/fix-email-names.py) đặt tên người gửi `KEYNEST` và 13 tiêu đề tiếng Việt theo [cấu hình Auth v2.199.0](https://github.com/supabase/auth/blob/v2.199.0/internal/conf/configuration.go). OTP dùng chung cho admin, khôi phục mật khẩu và xác nhận giao dịch nên có tiêu đề `KEYNEST · Mã xác thực tài khoản`; đăng ký là `KEYNEST · Xác nhận đăng ký tài khoản`; liên kết khôi phục là `KEYNEST · Đặt lại mật khẩu`. Công cụ cũng đặt tiêu đề cho lời mời, đổi email, xác minh lại, thay đổi mật khẩu/email/số điện thoại, liên kết/gỡ phương thức đăng nhập và thêm/gỡ MFA; giữ nguyên trạng thái bật/tắt của từng thông báo.

Trên VPS Supabase đang có cấu hình KEYNEST, chạy `python3 fix-email-names.py` để chỉ kiểm tra hoặc thêm `--apply` để áp dụng. Công cụ yêu cầu Auth v2.199.0 và JWT 604800 giây, lưu bản cấu hình trước khi sửa, kiểm tra toàn bộ Compose chỉ thay đổi các tên email rồi tạo lại riêng container Auth. Khóa SMTP/OAuth/JWT, mẫu HTML, file `.env` và các container khác được đối chiếu giữ nguyên; lỗi cập nhật sẽ khôi phục cấu hình và kiểm tra lại Auth. Sau khi thành công, yêu cầu một email mới từ web để kiểm tra Subject thực nhận. Email đã nhận trước đó giữ nguyên tên cũ.

Yêu cầu recovery từ Quên mật khẩu của website. Redirect cần `https://TEN-MIEN/reset-password\?recovery_id=*` (thay domain; dấu `\?` cho biểu thức redirect). Token trong fragment `#token_hash=...`, không ở query/Site URL. Không đổi sang `{{ .ConfirmationURL }}` vì trình quét link có thể dùng token trước người nhận. Tắt click tracking SMTP cho luồng này.

Link và vé đặt mật khẩu hạn 10 phút, một lần; mở trang tiêu thụ link, reload cần email mới. Chờ tối thiểu 90 giây giữa yêu cầu hoặc lâu hơn nếu Supabase giới hạn. Yêu cầu mới thay thế thế hệ cũ sau khi provider chấp nhận gửi. Dashboard preview không chứng minh email/luồng xác thực hoạt động; cần thử bằng email mới.

<a id="captcha"></a>
### reCAPTCHA

Tạo key **v2 Checkbox**, thêm hostname đúng, đặt `RECAPTCHA_ENABLED=true` và cặp site/secret trên backend. Frontend lấy site key qua `/api/config`; secret không công khai. Backend kiểm tra token/hostname cho login email, đăng ký, quên mật khẩu, gửi yêu cầu hỗ trợ và gửi bảo hành; OAuth không cần CAPTCHA này. Đổi key restart API; lỗi xác minh không tự cho qua. Key v3/Invisible/Enterprise không tương thích adapter hiện tại.

Yêu cầu hỗ trợ mới gửi email tới các tài khoản admin đang hoạt động. Bảo hành gửi tới seller sở hữu sản phẩm được chọn trong đơn hàng; sản phẩm do KEYNEST/admin bán gửi tới admin. Đơn nhiều seller chỉ báo người bán liên quan. Chạy migration [060_support_email_alerts.sql](supabase/migrations/060_support_email_alerts.sql) trên database hiện tại trước khi bật gửi mail. Hàng đợi chỉ nhận yêu cầu mới, kiểm tra lại quyền và email Auth hiện tại khi gửi, chống trùng theo yêu cầu/người nhận và thử lại tối đa 8 lần khi lỗi. Email không tự đính kèm key hàng hay dữ liệu giao sản phẩm; nội dung khách viết được escape HTML. Demo không gửi email thật.

Email hỗ trợ dùng chung `BREVO_API_KEY` và `ORDER_RECEIPTS_FROM`. Nếu không đặt `SUPPORT_EMAILS_ENABLED`, tính năng theo `ORDER_RECEIPTS_ENABLED`; có thể đặt `SUPPORT_EMAILS_ENABLED=true` để bật riêng hoặc `false` để tắt. Brevo áp dụng hạn mức gửi của tài khoản. Theo dõi hàng đợi `ticket_emails` và log `Support email delivery deferred` khi nhà cung cấp từ chối; việc tạo yêu cầu không chờ gửi email xong.

Chính sách có phiên bản ở [shared/legal-content.js](shared/legal-content.js), lưu bản cũ tại [shared/legal-archive/](shared/legal-archive/). Chấp thuận đăng ký/đặt hàng lưu để đối chiếu. Chủ website cần cập nhật thông tin vận hành/liên hệ/quy trình xử lý dữ liệu theo thực tế.

<a id="payments"></a>
## Thanh toán

### Tingee mặc định, Pay2S dự phòng

```dotenv
BANK_PAYMENT_PROVIDER=tingee
TINGEE_QR_MODE=dynamic
TINGEE_BANK_BIN=970422
TINGEE_VA_ACCOUNT=YOUR_LINKED_MBBANK_VA
TINGEE_ACCOUNT_NAME=YOUR_ACCOUNT_NAME
TINGEE_CLIENT_ID=YOUR_CLIENT_ID
TINGEE_SECRET_TOKEN=YOUR_SECRET_TOKEN
TINGEE_BASE_URL=https://open-api.tingee.vn
BANK_CODE=MB
BANK_ACCOUNT_NUMBER=YOUR_PAY2S_ACCOUNT
BANK_ACCOUNT_NAME=YOUR_PAY2S_ACCOUNT_NAME
PAY2S_WEBHOOK_TOKEN=YOUR_WEBHOOK_TOKEN
```

Dùng VA liên kết/cấp cho tài khoản Tingee, không tự thay bằng số tài khoản thường. Merchant ID chỉ điền khi loại credentials yêu cầu. Adapter hỗ trợ QR động/tĩnh, chỉ gọi môi trường được chấp nhận; credentials phải khớp production/UAT.

Backend lưu route/bill theo giao dịch, truy vấn trạng thái Tingee và kiểm tra bill/số tiền/thời điểm trước quyết toán; không cần webhook Tingee. Lịch kiểm tra dùng lease/backoff lưu DB để hạn chế gọi lặp. Tạo QR Tingee lỗi và Pay2S sẵn sàng thì **giao dịch mới** có thể dùng Pay2S; QR đã phát hành giữ nguyên cổng. Không yêu cầu trả lần hai chỉ vì xác nhận chậm.

Pay2S: `POST https://TEN-MIEN/api/webhooks/pay2s`, `Authorization: Bearer <PAY2S_WEBHOOK_TOKEN>`. Biến môi trường chỉ chứa token, không có chữ `Bearer`. Liên kết đúng tài khoản nhận tại provider, giữ webhook cho QR Pay2S còn chờ.

### SePay và đối soát

Đặt `BANK_PAYMENT_PROVIDER=sepay`, thông tin ngân hàng và `SEPAY_WEBHOOK_KEY`. Webhook tiền vào `POST /api/webhooks/sepay`, `Authorization: Apikey <key>`. Đây là Bank Transfer Webhook, không phải Payment Gateway SDK.

Mã giao dịch dạng `KN` + 16 ký tự hex. Kiểm tra tài khoản/nội dung/số tiền; webhook lặp không cộng tiền lần nữa. Sai tiền/mã, chuyển thêm, đơn hủy/hết hạn vào đối soát. Admin kiểm chứng, chọn khách và ghi lý do trước khi cộng số tiền thực nhận vào ví. Tingee có thể xác nhận muộn khoản nạp ví nếu thời điểm trả trước hạn; đơn đến muộn cần đối soát vì hàng có thể đã nhả.

### Kafka và Redis tùy chọn

Mặc định tắt. [compose.infrastructure.yml](compose.infrastructure.yml) phục vụ local. Sau cấu hình broker: `npm run infra:topics`, `npm run infra:status`, `npm run test:infra`. Bật Kafka ở Supabase thì chạy thêm `npm run worker:payments` hoặc service worker.

Sự kiện phân vùng theo thanh toán/tài khoản; consumer commit offset sau RPC thành công. Database chống trùng khi phát lại, không phải bảo đảm exactly-once toàn hệ thống. Redis dùng rate limit và cache công khai chung; đã bật mà lỗi có thể trả 503 thay vì bỏ giới hạn request. Compose một broker/replica không phải production dự phòng.

### Redis, Token Bucket và cache trên VPS 1 CPU / 1 GB

API dùng Token Bucket: bucket chung có tối đa **60 request dự trữ/IP**, nạp lại **2 lượt/giây** (1 lượt mỗi 500 ms, tương đương 120 lượt/phút khi dùng liên tục), nạp đầy trong 30 giây. Header policy của bucket chung là `"general";q=60;w=30`. Đăng nhập vẫn có tối đa 20 lượt dự trữ, thêm 1 lượt mỗi 45 giây; đăng ký có 5 lượt, thêm 1 lượt mỗi 180 giây. Không có đợt reset toàn bộ khi qua ranh giới phút. Ngân sách IP chạy trước parser/xác thực, tài khoản đã xác thực có thêm ngân sách riêng cho thao tác nhạy cảm. Session và webhook có nhóm riêng; lỗi request vẫn tiêu hao token. HTTP 429 giữ `RATE_LIMITED`, `retry_after`, `Retry-After` và các header `RateLimit`.

Redis dùng Lua nguyên tử và đồng hồ Redis, chia sẻ ngân sách qua các tiến trình/lần restart Node. Khóa chỉ chứa hash danh tính, tự hết hạn khi đã nạp đầy; request bị từ chối không kéo dài TTL. Redis tắt thì dùng bộ nhớ tối đa 10.000 khóa/process; Redis đã bật mà lỗi, đầy bộ nhớ hoặc timeout thì trả 503, không tự chuyển sang RAM và làm mất giới hạn. Kết nối giới hạn 128 lệnh chờ, mỗi lệnh tối đa 500 ms.

Khi `REDIS_ENABLED=true`, cache Redis mặc định bật (`REDIS_CACHE_ENABLED=true`) trong chế độ Supabase. Cache chỉ chứa sản phẩm, danh mục, bộ lọc catalog, khuyến mãi, banner và thông báo công khai. TTL **10 giây**, tối đa **64 mục**, tổng payload **4 MiB**, mỗi mục tối đa **512 KiB**; payload lớn hơn vẫn trả từ database nhưng không lưu Redis. Đọc cache không gia hạn TTL. Khóa cache tách theo database Supabase và chỉ chứa hash bộ lọc/định danh. Tài khoản, phiên, ví, đơn hàng, trạng thái thanh toán, mã hàng và quyết định phân quyền luôn đọc trực tiếp; `GET /api/products?fresh=1` vẫn bỏ qua cache.

Thao tác ghi thành công qua API đơn hàng, admin, seller, webhook hoặc demo thanh toán xóa cache chung; kết quả truy vấn cũ đang chạy không được ghi đè sau khi xóa. Thay đổi trực tiếp trong database có thể cần tối đa 10 giây để hiện trên lần đọc tiếp theo. Cache chỉ phục vụ hiển thị, checkout/thanh toán vẫn kiểm tra database. Cache loại mục cũ trong vùng riêng khi đủ dung lượng, giữ `noeviction` cho toàn Redis để không xóa bộ đếm Token Bucket. Lỗi riêng ở cache dùng cache RAM có giới hạn; lỗi Redis ở bộ giới hạn request vẫn trả 503. Có thể đặt `REDIS_CACHE_ENABLED=false` và restart API để chỉ dùng Redis cho rate limit.

Sau khi deploy bản mã có `server/token-bucket.js` và `server/public-cache.js`, **tự chạy trên VPS bằng tài khoản có sudo/root** (đã cài Redis theo cấu hình này thì cache tự bật khi deploy, không cần cài lại):

```bash
sudo bash /opt/keynest/current/deploy/redis/install.sh
sudo systemctl status keynest-redis keynest --no-pager
sudo redis-cli -s /run/keynest-redis/redis.sock ping
curl -fsS http://127.0.0.1:3001/api/health
```

Installer dành cho Ubuntu/Debian cài Redis từ kho hệ điều hành, tạo service tự khởi động `keynest-redis`, chỉ mở Unix socket `/run/keynest-redis/redis.sock` cho nhóm `keynest`. `maxmemory 32mb`, `noeviction`, `MemoryHigh=64M`, `MemoryMax=96M`, tối đa 128 client. Chỉ số `maxmemory` không phải tổng RSS của tiến trình; giới hạn systemd bao gồm phần overhead. Cấu hình này dành cho bộ đếm và cache công khai tạm thời, không lưu tài khoản/phiên/thanh toán; tắt RDB/AOF nên restart Redis sẽ reset ngân sách và làm rỗng cache. Không cần mở cổng 6379.

Installer sao lưu `.env`, chỉ cập nhật `REDIS_ENABLED=true` và `REDIS_SOCKET`, rồi restart API và kiểm tra health; lỗi kích hoạt thì khôi phục `.env` trước đó. Redis được cài mới sẽ tắt instance TCP mặc định để tránh chạy hai bản; instance Redis có từ trước được giữ nguyên. Không cần migration Supabase. Theo dõi RAM/lỗi bằng `sudo systemctl show keynest-redis -p MemoryCurrent -p MemoryMax` và `sudo journalctl -u keynest-redis -n 50 --no-pager`. Trạng thái store/thuật toán và `public_cache_store`, `public_cache_limits` nằm trong API quản trị `/api/admin/bank-payments/status`.

CI chạy thử trên Redis thật: nhiều client đồng thời, nạp lại token, TTL, mất script cache, reconnect và hết bộ nhớ; thêm cache chung, xóa cache, chặn kết quả cũ, giới hạn mục/byte và tách ngân sách rate limit. Để chạy riêng trên Linux với **Redis test dùng một lần**, đặt `REDIS_TEST_SOCKET=/duong/dan/redis-test.sock` trước từng lệnh `node --test tests/token-bucket-redis.test.js` và `node --test tests/public-cache-redis.test.js`, chạy lần lượt. Bộ test có `SCRIPT FLUSH` và tạm đổi `maxmemory`, không trỏ vào Redis production.

<a id="realtime"></a>
## Chat và cập nhật trực tiếp

Chat đơn, sản phẩm, seller-support, ticket và kênh hộp thư chỉ đọc dùng `/api/chat/live`. `POST /api/chat/live-ticket` cấp vé một lần hạn 30 giây, gắn topic/quyền người xem, kèm lịch sử để hiển thị trước khi socket mở. Sau khi Upgrade xác minh lại phiên, tín hiệu sẵn sàng cho phép dùng lịch sử đã cấp; server vẫn đồng bộ lại để nhận tin phát sinh trong khoảng chuyển tiếp. Lệnh gửi trả lại snapshot đã có từ giao dịch, tránh đọc lại cả cuộc trò chuyện cho người gửi.

Vé qua subprotocol, không đặt bearer/refresh token trong URL. Origin phải khớp; kiểm tra phiên/MFA/OTP/quyền khi gửi/cập nhật. Ping và tín hiệu liveness 25 giây không đọc DB; gia hạn 5 phút; reconnect tăng dần khoảng 0,5–8 giây có jitter và tuân thủ thời gian chờ từ rate limit. Xin vé chờ tối đa 10 giây, mở socket chờ 8 giây; phát hiện socket im lặng quá 45 giây khi tab hoạt động. Thử lại khi có mạng/trở lại tab và nút kết nối lại; giữ bản nháp, không tự gửi lại lệnh chưa xác nhận. Snapshot chat đơn tối đa 200 tin gần nhất; không GET chat định kỳ.

Header chat có chấm xanh **Đang hoạt động** của người đối thoại và **Hoạt động … trước** khi đã ghi nhận họ rời đi. Presence dùng lại WebSocket chat/hộp thông báo trên toàn trang: tab đang hiển thị báo active, tab nền không giữ online; nhiều tab được gộp theo tài khoản. Chờ 5 giây khi mất tab cuối để tránh nhấp nháy lúc gia hạn/kết nối lại; máy mất mạng không gửi close sẽ được loại qua heartbeat tối đa khoảng 50 giây rồi áp dụng khoảng chờ. Chỉ người có quyền xem cuộc trò chuyện nhận trạng thái hai bên, không có API tra trạng thái tùy ý theo user ID. Mỗi lần gửi trạng thái xác minh lại phiên/quyền; heartbeat không đọc DB hay tải lại lịch sử. Thời điểm rời đi nằm trong RAM một API process, giữ tối đa 24 giờ và 10.000 mục offline; restart không có lịch sử sẽ hiện **Hiện không hoạt động**, không suy đoán lần truy cập. Mất kết nối phía mình sẽ ẩn chấm online và hiện trạng thái kết nối lại. Không cần migration SQL mới.

Khi đăng nhập, một kết nối `inbox` riêng nhận số chưa đọc và preview tối đa 20 thông báo gần nhất, giới hạn theo đúng người nhận và kiểm tra lại thành viên cuộc trò chuyện trước khi trả tên/ảnh/nội dung. Tin mới trong chat đơn hoặc sản phẩm hiện popup trong web với nút mở đúng cuộc trò chuyện; gộp theo cuộc trò chuyện, tối đa ba popup, bỏ qua tồn đọng lúc đăng nhập và chat đang nhìn thấy. Đóng popup không ghi nhận đã đọc. Đây là popup trong tab web đang mở, không phải thông báo hệ điều hành khi đã đóng trình duyệt. HTTP cập nhật mỗi 10 giây vẫn là phương án dự phòng cho badge khi socket gián đoạn. Trang `/messages` và tab tin nhắn seller dùng danh sách có avatar, preview và badge; máy tính đọc/trả lời trong khung bên cạnh, điện thoại mở toàn màn hình. Đổi kích thước giữ bản nháp đang soạn. Tin nằm sau modal khác không tự được đánh dấu đã đọc.

Áp dụng [074_order_chat_receipts.sql](supabase/migrations/074_order_chat_receipts.sql) sau 073 để bật bộ đếm tin chưa đọc trên nút chat của cả người mua và seller. Nút chuyển đỏ khi có tin mới; hiển thị tối đa `99+`, còn số đầy đủ giữ trong nhãn hỗ trợ đọc màn hình. Các nút dùng chung lượt cập nhật hộp thông báo mỗi 10 giây và sau thao tác, không tạo polling riêng cho từng sản phẩm. Khi người dùng xem tin đến trong cửa sổ chat đang hoạt động, backend đánh dấu đúng thông báo của các ID tin đã hiển thị; huy hiệu tài khoản và hộp thông báo cập nhật theo cùng trạng thái. Đọc hai tin thì giảm hai thông báo tương ứng, giữ nguyên tin từ cuộc trò chuyện khác và thông báo đơn hàng, kể cả cùng đơn. Tin đến sau snapshot, nội dung ngoài vùng nhìn hoặc tab nền không tự được đánh dấu. Trạng thái được lưu trong DB qua RPC chỉ dành cho service role, không phụ thuộc bộ nhớ trình duyệt. Thiếu 074 vẫn đọc được hộp thông báo, nhưng bộ đếm theo cuộc trò chuyện chưa khả dụng và thao tác ghi nhận đã đọc trả lỗi.

Phản hồi ghi nhận đã đọc trả luôn hộp thông báo mới sau khi commit. Giao diện áp dụng trực tiếp bộ đếm này và hủy lượt tải cũ còn chờ, giúp huy hiệu giảm mà không phải đợi một vòng HTTP tải thông báo nữa; lỗi ghi nhận không giả đánh dấu thành công. Các truy vấn đọc bộ đếm độc lập chạy song song ở backend.

Áp dụng [075_product_chat.sql](supabase/migrations/075_product_chat.sql) sau 074 **trước khi triển khai backend**. Trang sản phẩm của seller có nút **Chat trước khi mua** cho tài khoản đã đăng nhập, không cần tạo đơn hay thanh toán. Khách xem lại tại `/messages` hoặc Tài khoản → Tin nhắn với người bán; seller có tab **Tin nhắn trước mua**. Mỗi khách có cuộc trò chuyện riêng theo sản phẩm/người bán; server tự lấy seller từ sản phẩm đang bán và đã duyệt, không tin seller ID do khách gửi. Tối đa 20 cuộc trò chuyện mới/24 giờ cho mỗi tài khoản, có giới hạn gửi tin và tệp. Hội thoại dùng socket riêng `product:<uuid>`, lưu DB, thông báo `product-chat:<message uuid>` và biên nhận theo đúng ID tin. Admin được theo dõi khi hỗ trợ, không gửi thay hai bên. Bảng/RPC riêng chỉ cấp service role; ảnh/tệp dùng bucket private và chung hạn mức 40 tệp/100 MB trong 24 giờ với chat đơn hàng. Không có nút giao dịch hay hoàn tiền trong chat trước mua. Giao diện nhắc chỉ thanh toán trên KEYNEST để đơn được ghi nhận và admin có căn cứ hỗ trợ bảo hành; chat không tạo cam kết bảo hành cho giao dịch bên ngoài.

Ảnh JPG/PNG/WebP trong cả hai loại chat được chuyển về ảnh tĩnh và quét QR tại backend bằng [jsQR](https://github.com/cozmo/jsQR), trong worker riêng có giới hạn số tác vụ, bộ nhớ và thời gian. Mọi loại QR nhận diện được đều bị chặn trước khi lưu/gắn vào tin; ảnh vi phạm bị gỡ khỏi bản nháp, giữ lại phần chữ và tệp khác. Upload cũ được kiểm lại trước khi đính kèm hoặc trả ảnh; ảnh cũ phát hiện QR bị thu hồi quyền xem (`ready=false`), giữ tin nhắn và bằng chứng private. Bộ quét lỗi/bận không tự cho qua; không mở URL hay ghi nội dung QR ra log, không gửi ảnh cho dịch vụ ngoài. Cơ chế này chỉ kiểm ảnh: không quét QR nhúng trong PDF/ZIP/Office và không bảo đảm nhận diện mọi QR bị cắt, che hoặc làm mờ. Không có lượt quét hàng loạt toàn bộ ảnh cũ; kiểm tra khi ảnh được dùng hoặc truy cập. Cần triển khai migration và backend cùng phiên bản để cleanup không xóa nhầm tệp chat sản phẩm đã gắn tin.

Giới hạn 6 kết nối/tài khoản, 500/process, frame 16 KiB, kèm giới hạn lệnh/hàng đợi. Hub/vé ở RAM của **một API process**. Nhiều process/replica cần chia sẻ vé/phát sự kiện phù hợp; payment worker không làm nhiệm vụ này. Ghi trực tiếp DB ngoài ứng dụng không tự phát sự kiện chat.

Danh mục công khai dùng SSE, lượt đọc dùng chung và fingerprint; client có fallback khi mất kết nối. Đơn/thông báo/thanh toán có lịch cập nhật riêng. Không cần bật Supabase Realtime cho chat này.

<a id="assets"></a>
## Ảnh và tài nguyên

Backend kiểm tra/chuẩn hóa ảnh bằng Sharp, phục vụ `/api/media/...`. Ảnh sản phẩm JPG/PNG/WebP tối đa 8 MB theo giao diện; avatar 4 MB, đổi WebP tối đa 512px, bỏ metadata. Proxy cần giới hạn body phù hợp. Supabase dùng bucket `store-assets`, hồ sơ lưu đường dẫn. URL ảnh hiển thị công khai không phải cách giữ bí mật dữ liệu.

**Tệp trong chat đơn hàng:** áp dụng [072_order_chat_attachments.sql](supabase/migrations/072_order_chat_attachments.sql) bằng `supabase_admin` trên self-host trước khi triển khai bản có gửi tệp. Migration sửa cấu trúc tin nhắn, tạo metadata/quota riêng và bucket private `order-chat-attachments`; cần quyền quản trị cả policy của `storage.objects`, không chỉ quyền owner schema ứng dụng trong SQL Editor. Các bước 001–071 phải có trước. Có thể tiếp tục gửi tin chữ khi backend mới chưa có migration, nhưng gửi tệp sẽ báo chưa sẵn sàng; không dùng bucket ảnh sản phẩm thay thế.

Chat hỗ trợ JPG/PNG/WebP, PDF, TXT/CSV UTF-8, ZIP, DOCX và XLSX: tối đa **4 tệp/tin nhắn, 8 MiB/tệp**. Ảnh được kiểm định, bỏ metadata và đổi WebP tối đa 2400px; tài liệu giữ nguyên byte và được tải xuống với `attachment`, `nosniff`, CSP sandbox. Kiểm tra chữ ký/định dạng không phải quét virus. Tệp đi qua API xác thực cùng quyền cuộc trò chuyện; frontend lấy blob bằng bearer hiện tại, không tạo URL Storage công khai hoặc đưa token lên URL. Admin quan sát chỉ tải tệp đã gửi, không được upload thay người tham gia. Browser roles không được đọc metadata hoặc truy cập trực tiếp bucket, kể cả khi có policy Storage rộng khác.

Quota được giữ nguyên tử tại DB: 40 tệp và 100 MiB/tài khoản trong 24 giờ; tệp chỉ được gắn vào một tin nhắn, cùng transaction, retry cùng request không tạo bản gửi mới. Tệp chờ chưa gắn tin quá 24 giờ được dọn tối đa 20 tệp mỗi lượt upload tiếp theo; không có lịch dọn riêng khi ứng dụng không có upload. Lưu cả byte của bucket private khi backup Storage. Trình duyệt gửi `multipart/form-data`, một trường `file` mỗi request; backend giới hạn tệp 8 MiB và envelope thêm tối đa 16 KiB. Hai proxy WEB và Supabase/Tunnel cần cho phép body 8 MiB cùng overhead; mẫu Nginx WEB cho `9m`. Cập nhật giới hạn trên VPS nếu đang dùng `8m` để gửi được tệp đủ 8 MiB. Kiểm tra trên bản chạy thật trước khi ghi nhận hỗ trợ production. Demo lưu byte bên cạnh snapshot local, không kết nối Storage thật.

Giữ ảnh tĩnh `public/images/`, favicon và `src/assets/campaigns/` vì website sử dụng. URL cũ có thể lưu trong DB, không xóa chỉ vì thiếu import. Ảnh UI/biểu đồ báo cáo/preview ngoài thư mục tài nguyên là local.

Banner Elden Ring (`1245620`), Black Myth: Wukong (`2358720`), Cyberpunk 2077 (`1091500`) từ Steam public artwork CDN ngày 06/11/2026, mẫu `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/APP_ID/library_hero.jpg`. Mỗi game có WebP 640/1280px và preview 48px. Sharp không phóng lớn, quality 77/effort 6; preview blur 0.5/quality 45. Quyền ảnh/thương hiệu thuộc chủ sở hữu tương ứng.

<a id="api"></a>
## Nhóm API

API dưới `/api`; dữ liệu riêng cần phiên hợp lệ, mutation từ browser cần header chống CSRF. Actor/role không lấy từ client tự khai. Route cụ thể ở [server/index.js](server/index.js) và các module gắn tại đó.

| Nhóm | Route tiêu biểu |
| --- | --- |
| Công khai | `GET /api/health`, `/api/config`, `/api/region`, `/api/products`, `/api/products/:id`, danh mục/tìm kiếm/khuyến mãi |
| Auth | `/api/auth/password-key`, `/api/auth/login`, `/api/auth/register`, `/api/auth/refresh`, `/api/auth/logout`; OAuth/MFA/OTP/recovery theo module |
| Tài khoản | `GET/PATCH /api/me`, avatar, mật khẩu, quản lý phiên |
| Giỏ/đơn | `GET/PUT /api/cart`, `GET/POST /api/orders`, chi tiết/hủy/bảo hành/thông tin giao dịch |
| Ví/thanh toán | `GET /api/wallet`, tạo nạp, trạng thái; webhook Pay2S/SePay xác thực provider |
| Hỗ trợ | Ticket, phản hồi, đánh giá sau mua; `/api/chat/live-ticket`, `/api/chat/live` |
| Seller | Sản phẩm/gói/kho, giao đơn, thu nhập/rút tiền, hồ sơ/đổi tên/hỗ trợ |
| Admin | Kho/sản phẩm, giao/hoàn, tài khoản, coupon/banner/danh mục, đối soát/log, xét duyệt |

Admin yêu cầu role cùng xác minh bổ sung áp dụng. Tiền là số nguyên VND, không gửi chuỗi có dấu phân cách làm số API. Giữ idempotency/request ID cho cùng thao tác thử lại theo client hiện có. Tạo QR thành công không thay trạng thái quyết toán DB.

<a id="deployment"></a>
## Triển khai GitHub Actions → VPS

Production dùng Supabase, HTTPS, một API process. Node phục vụ `dist/` và `/api`, Nginx reverse proxy. Website không cần Docker; GitHub build/test để VPS không phải build frontend.

### Chuẩn bị lần đầu

Trên Ubuntu cài Node.js 24/npm, Nginx, Certbot/plugin Nginx. Tạo user `keynest`, `/opt/keynest/releases`, `/opt/keynest/incoming`, cấp quyền user đó. Sau deploy:

```text
/opt/keynest/
  .env                # cấu hình thật ngoài release
  incoming/           # upload/checksum
  releases/           # code mỗi bản
  current -> releases/RELEASE_ID
```

Tạo `.env` từ mẫu **chỉ nếu chưa có**, quyền 600, owner `keynest`. Giữ khóa kho nếu đang vận hành. Đặt production/Supabase/origin HTTPS và thông tin thanh toán/SMTP thực tế; chỉ bật provider đã cấu hình. Chặn truy cập Internet trực tiếp cổng 3001; mở SSH/80/443 theo hạ tầng.

Cài [keynest.service](deploy/keynest.service) vào `/etc/systemd/system/`, `sudo systemctl daemon-reload`, `sudo systemctl enable keynest`. Chạy user `keynest`, workdir `current`, heap 384 MB, restart khi lỗi. Bản đầu tạo `current` rồi start service. Worker tùy chọn [keynest-payments.service](deploy/keynest-payments.service), chỉ bật nếu cần và đủ cấu hình.

SSH deploy key riêng, public key vào `authorized_keys` user deploy. Cấp sudo giới hạn cho lệnh service mà [release.sh](deploy/release.sh) dùng: restart/stop `keynest`, thêm worker tương ứng nếu bật; không cấp sudo toàn quyền. Đối chiếu fingerprint host key từ console/VPS đáng tin trước khi lưu GitHub. `ssh-keyscan` một mình không xác minh server.

### Nginx, HTTPS và WebSocket

[deploy/nginx.conf](deploy/nginx.conf) là mẫu; thay `shop.example.com`. Site đã có Certbot thì sửa đúng block hoạt động, giữ chứng chỉ. Location sau phải ở **block HTTPS**, không chỉ port 80:

```nginx
location = /api/chat/live {
    proxy_pass http://127.0.0.1:3001;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_read_timeout 75s;
    proxy_send_timeout 75s;
    proxy_buffering off;
}
```

```bash
sudo nginx -t
sudo systemctl reload nginx
# Lần đầu khi domain trỏ đúng và HTTP hoạt động:
sudo certbot --nginx -d TEN-MIEN
sudo certbot renew --dry-run
```

`TRUST_PROXY=1` chỉ khi tin đúng một proxy theo topology thực tế. Có Cloudflare thì thiết lập Nginx/real IP/proxy tin cậy phù hợp, không tin mọi `X-Forwarded-For`. Workflow không tự chép cấu hình mẫu vào Nginx.

### Secrets và workflow

Settings → Secrets and variables → Actions:

| Loại | Tên |
| --- | --- |
| Secrets | `VPS_HOST`, `VPS_PORT` (thường 22), `VPS_USER`, `VPS_SSH_KEY`, `VPS_KNOWN_HOSTS` |
| Variable deploy | `VPS_DEPLOY_ENABLED=true` |
| Variables công khai | `VITE_DISCORD_URL`, `VITE_FACEBOOK_URL` để thay liên kết build mặc định |

Supabase/service role/encryption key giữ trong `.env` VPS; CI không cần secret production. Push `main`: cài dependency → kiểm tra repo → audit production → test API/SQL → build → kiểm tra release script → đóng gói/checksum → SSH upload/kích hoạt. PR chỉ kiểm tra. Deploy chỉ main khi bật biến; có thể chạy Actions → Test and deploy KEYNEST → Run workflow.

Release script khóa triển khai đồng thời, kiểm tra đường dẫn/checksum, cài production dependency, chuyển symlink `current`, restart và kiểm tra health/commit. Lỗi thì thử khôi phục code trước; thành công giữ bản hiện tại và rollback. Giữ `.env` ngoài release. Restart có gián đoạn ngắn; rollback code không rollback DB.

```bash
sudo systemctl status keynest --no-pager
curl -f http://127.0.0.1:3001/api/health
curl -f http://127.0.0.1:3001/release.txt
sudo journalctl -u keynest -n 100 --no-pager
readlink -f /opt/keynest/current
```

Sau deploy thử HTTPS/login/OTP/ảnh/giỏ/chat 101/đơn/thanh toán/thông báo. Health chỉ chứng minh API chạy, không chứng minh email/DB/ngân hàng. Sửa `.env` restart API/worker; sửa `VITE_*` cần build lại.

### Cloudflare giới hạn Việt Nam

Worker sinh từ [cloudflare-country-handler.js](deploy/cloudflare-country-handler.js) và nội dung dùng chung:

```powershell
node scripts/build-country-worker.js
```

Dán toàn bộ [cloudflare-vietnam-worker.js](deploy/cloudflare-vietnam-worker.js) vào Worker rồi Deploy, gắn route `keynest.store/*` gồm `/api`. Git push không tự cập nhật Worker. Bản hiện tại `vietnam-region-v6` lấy `request.cf.country`: VN đến origin, ngoài VN thấy giới hạn, vẫn đọc `/privacy`/`/terms`. POST Pay2S/SePay đến backend vẫn phải xác thực provider; header/User-Agent không có ngoại lệ quốc gia.

Sửa chính sách thì build/deploy lại Worker. WAF chặn trước Worker có thể chặn cả trang chính sách; kiểm tra thứ tự/ngoại lệ. Bảo vệ origin khỏi truy cập vòng qua edge. Giới hạn vùng có thể ảnh hưởng bot kiểm tra trang chủ; deploy code không chứng minh Google đã duyệt thương hiệu.

<a id="verification"></a>
### Cuộc trò chuyện mua–bán và bảo hành

Mỗi cặp người mua/người bán dùng một cuộc trò chuyện tại `/messages`. Tư vấn trước mua, tin nhắn từ các sản phẩm cũ và thẻ đơn đã thanh toán xuất hiện trong cùng lịch sử; tệp riêng tư và thông báo đã đọc giữ nguyên. Đơn mới gửi thông báo chat cho người bán. Chỉ thông báo của những tin đang được xem được đánh dấu đã đọc.

Với database đã chạy đến 075, chạy lần lượt [076_buyer_seller_threads.sql](supabase/migrations/076_buyer_seller_threads.sql) và [077_thread_warranty_refunds.sql](supabase/migrations/077_thread_warranty_refunds.sql) trong SQL Editor. Không chạy lại các migration cũ. Chúng không tự hoàn tiền đơn nào; 076 thêm lịch sử và đổi liên kết chat cũ, 077 thêm giao dịch bảo hành. Backend tự nhận schema mới trong tối đa 30 giây; trước đó giao diện tiếp tục dùng luồng cũ.

Phần Đơn hàng & bảo hành dùng số ngày bảo hành đã lưu trong từng dòng sản phẩm lúc mua, tính từ thời điểm giao. Seller có thể xác nhận hoàn từ 1 đến 50 dòng sản phẩm đủ điều kiện, kể cả từ nhiều đơn của cùng người mua; người mua gửi yêu cầu để seller xử lý. Mỗi lựa chọn hoàn toàn bộ số tiền thực trả của dòng đó, gồm số lượng đã mua. Sản phẩm hết hạn, không có bảo hành, đã hoàn hoặc thuộc người bán khác bị loại. Hệ thống xác minh lại danh tính khi seller hoàn tiền, khóa các bản ghi và xử lý cả lựa chọn trong một transaction; mã xác nhận chống hoàn trùng khi thử lại. Tiền đã giải ngân được thu hồi từ seller, hủy khoản rút đang chờ để đối soát và ghi nợ phần doanh thu chưa thu hồi theo sổ cái hiện có. Admin tiếp tục giải quyết yêu cầu hợp lệ gửi trong hạn qua màn hình xử lý tranh chấp.

## Kiểm tra

```powershell
npm run check:repo
npm test
npm run test:db
npm run build
```

| Lệnh | Phạm vi |
| --- | --- |
| `check:repo` | Git index: README chính, báo cáo/ảnh phụ/secret theo tên, liên kết README và tính nhất quán của SQL |
| `npm test` | Nghiệp vụ/API/bảo mật/thanh toán/chat/recovery/seller/công cụ với dữ liệu tạm |
| `test:db` | Nạp **SQL gộp** vào PostgreSQL qua PGlite RAM; transaction/RPC/RLS/grants/kho/tiền/hoàn/phê duyệt |
| `build` | TypeScript/Vite tạo `dist/` |
| `test:ui` | Playwright, chỉ demo; có thể tạo dữ liệu vào demo đang chạy |
| `check:config` | Hình thức cấu hình production, không gọi dịch vụ thật |
| `db:sql -- --list` | Liệt kê bước SQL, không gọi Supabase |

Máy hạn chế RAM: `node --test --test-concurrency=2 tests/*.test.js`. Browser theo [playwright.config.ts](playwright.config.ts); máy chưa có cần `npx playwright install chromium`. [scripts/check-built.js](scripts/check-built.js) kiểm tra build qua Node với demo tạm riêng.

PGlite mô phỏng `auth.users`/`auth.uid()`, không thay kiểm thử Auth/Storage thật, nhiều kết nối PostgreSQL, SMTP/ngân hàng. Lọc tên file không thay rà soát nội dung secret. CI không chạy SQL lên DB thật.

<a id="backup"></a>
## Sao lưu và khôi phục

Cần ba nhóm riêng: **database có dữ liệu**, **tệp Storage**, **khóa mã hóa/cấu hình**. `database.sql` chỉ tái tạo cấu trúc, không chứa đơn/người dùng/ảnh production.

Bộ mã tại [deploy/backup](deploy/backup/) chạy trên VPS Ubuntu/Debian bằng `systemd`, xuất toàn bộ database PostgreSQL **không lọc schema/bảng**, xuất role không kèm mật khẩu, mã hóa bằng `age`, tải lên Google Drive qua `rclone`. Timer đặt **03:00 hằng ngày, múi giờ `Asia/Ho_Chi_Minh`**, kể cả khi VPS dùng UTC. `Persistent=true` cho phép chạy bù một lượt khi VPS hoạt động lại sau giờ đã lỡ. Lịch hẹn không đảm bảo VPS/mạng luôn sẵn sàng.

Script không tự bỏ qua bảng thiếu quyền. Bất kỳ lỗi dump, role, giải mã cấu trúc archive, upload hoặc SHA-256 đều làm lượt backup thất bại. Mỗi thư mục Drive chỉ được công nhận hoàn tất khi có `COMPLETE.json`, sau khi tải lại bản mã để so SHA-256. Bước này kiểm tra file, chưa phải diễn tập restore database. Giữ bản mã cục bộ 7 ngày và không tự xóa bản trên Drive; theo dõi dung lượng Drive và lần thành công gần nhất. Lỗi được ghi vào journal và `last-failure.json`; chưa cấu hình gửi cảnh báo email/Telegram.

**1. Cài công cụ trên VPS.** Trong Supabase SQL Editor chạy `show server_version;` để biết phiên bản chính, ví dụ 17. Cài client cùng phiên bản; không cài một PostgreSQL server mới trên VPS chỉ để backup.

Các lệnh `sudo`, `apt-get`, `systemctl` và `rclone config` bên dưới chạy trong SSH trên VPS. Lệnh PowerShell/SCP và bước cấp quyền Google bằng trình duyệt chạy trên máy Windows. Nếu đang mắc ở link OAuth cũ, nhấn Ctrl+C trước khi nâng cấp rclone. Không cần xóa database hoặc xóa khóa/cấu hình đã nhập để làm lại.

```bash
sudo apt-get update
sudo apt-get install -y age rclone python3 util-linux ca-certificates curl tzdata postgresql-common
# Bản rclone trong apt có thể quá cũ cho Google OAuth; cập nhật bản stable chính thức:
curl -fsSL https://rclone.org/install.sh | sudo bash
hash -r
rclone version
# Thêm kho chính thức PostgreSQL nếu apt chưa có client cần dùng:
sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh
sudo apt-get update
sudo apt-get install -y postgresql-client-17
```

Chỉ dùng phiên bản chính: SQL trả `17.11` thì vẫn dùng `17`, không dùng `17.11` trong tên gói hoặc đối số installer. Kho PostgreSQL chính thức: https://www.postgresql.org/download/linux/ubuntu/ . Dùng rclone stable hiện tại từ https://rclone.org/install/ ; installer từ chối bản dưới 1.60 vì có thể gặp luồng OAuth OOB đã bị Google chặn. Trên VPS có repo, chạy từ thư mục gốc; hoặc chép riêng cả thư mục `deploy/backup` sang VPS rồi chạy `install.sh` tại đó:

```bash
sudo bash deploy/backup/install.sh 17
sudo /usr/local/lib/keynest-backup/configure-db.sh
```

Nếu dùng gói ZIP thay cho repo, chép `keynest-backup-vps.zip` lên `/root/` bằng SCP/SFTP. Trên VPS chạy `sudo unzip -o /root/keynest-backup-vps.zip -d /root/keynest-backup-setup`, rồi `sudo bash /root/keynest-backup-setup/install.sh 17`. Gói `unzip` có thể cài bằng `sudo apt-get install -y unzip`. Chạy lại installer cập nhật mã nhưng giữ nguyên cấu hình đã có trong `/etc/keynest-backup` và token trong `/var/lib/keynest-backup/rclone.conf`.

Trình cấu hình hỏi host, port, database, user và mật khẩu. Lấy từ Supabase → Connect → **Session pooler, port 5432**; user thường là `postgres.PROJECT_REF`. Có thể dùng direct connection nếu VPS hỗ trợ IPv6. Mật khẩu nhập ẩn và được escape theo `.pgpass`, không đưa vào dòng lệnh/lịch sử shell. Không dùng transaction pooler port 6543 cho bộ backup này. Installer giữ nguyên cấu hình có sẵn, tạo user hệ thống riêng và chưa bật timer.

Trong Supabase Cloud → Database → Settings → SSL Configuration, chọn **Download certificate** để tải CA (thường tên `prod-ca-2021.crt`). Chép file này lên VPS, rồi chạy:

```bash
sudo /usr/local/lib/keynest-backup/configure-tls.sh /root/prod-ca-2021.crt
```

Script thử kết nối chỉ đọc bằng tài khoản backup, dùng `sslmode=verify-full` để kiểm tra cả CA và hostname. Chỉ khi thành công mới lưu CA riêng tại `/etc/keynest-backup/supabase-ca.crt` và cập nhật `PGSSLROOTCERT`; không sửa trust store toàn hệ thống. Nếu lỗi, giữ cấu hình cũ. Không thay bằng `sslmode=require` để bỏ kiểm tra chứng chỉ. [Hướng dẫn SSL của Supabase](https://supabase.com/docs/guides/platform/ssl-enforcement).

Trong Connect chọn Direct/Connection string, đổi Method/Connection method sang Session pooler. Chỉ nhập hostname ở ô Host, không có `https://`, `:5432` hay `/postgres`. Với chuỗi `postgresql://postgres.PROJECT_REF:[YOUR-PASSWORD]@POOLER_HOST:5432/postgres`, host là `POOLER_HOST`, user là `postgres.PROJECT_REF`, database là `postgres`; mật khẩu là mật khẩu database, không nhập nguyên chữ `[YOUR-PASSWORD]`. Nếu quên, đặt lại ở Supabase → Database → Settings → Database password rồi chạy lại `configure-db.sh`.

**2. Tạo khóa mã hóa.** Lần đầu chạy:

```bash
sudo install -d -m 700 /root/keynest-backup-keys
if ! sudo test -e /root/keynest-backup-keys/recovery.agekey; then
  sudo sh -c 'umask 077; age-keygen -o /root/keynest-backup-keys/recovery.agekey'
fi
sudo age-keygen -y /root/keynest-backup-keys/recovery.agekey
sudo nano /etc/keynest-backup/backup.conf
```

Dán **public key** `age1...` vào `AGE_RECIPIENT`. Giữ `RCLONE_DEST=gdrive:KEYNEST-Backups/database` hoặc chọn thư mục riêng. Chép private key `recovery.agekey` ra nơi cất giữ độc lập với VPS; không đưa private key vào repo, Drive backup hay chat. Public key có thể nằm trên VPS để mã hóa tự động; private key cần lúc khôi phục. Không tạo đè/đổi khóa trước khi lưu khóa mở các bản đã có. Cất riêng `INVENTORY_ENCRYPTION_KEY` hiện tại của KEYNEST và cấu hình dịch vụ; khóa `age` không thay khóa mã hóa hàng của ứng dụng.

**3. Kết nối Google Drive một lần.** Tạo OAuth client riêng trước theo https://rclone.org/drive/#making-your-own-client-id ; client dùng chung của rclone đang bị ngừng hỗ trợ trong năm 2026, không dựa vào việc để trống Client ID/secret. Thực hiện trong trình duyệt trên Windows:

1. Mở https://console.cloud.google.com/ bằng tài khoản quản trị Google của bạn. Chọn bộ chọn project trên thanh trên cùng → New project, đặt tên `KEYNEST Backup` → Create, sau đó chọn đúng project đó.
2. Mở APIs & Services → Library, tìm **Google Drive API** → Enable.
3. Mở Google Auth Platform → Branding → Get started nếu chưa cấu hình. App name: `KEYNEST Backup`; User support email và Contact email: email của bạn. Gmail cá nhân chọn Audience **External**, đồng ý điều khoản được yêu cầu và Create.
4. Mở Data Access → Add or remove scopes. Thêm `https://www.googleapis.com/auth/drive.file`, chọn Update/Save. Đây là quyền dùng cho thư mục/file backup do rclone tạo.
5. Mở Clients → Create client → Application type **Desktop app**, tên `KEYNEST Backup VPS` → Create. Lưu Client ID và Client secret; hai giá trị này được nhập ở prompt của rclone. Không nhập một OAuth client loại Web application vào bước này.
6. Mở Audience. Nếu còn Testing, thêm email tài khoản Drive cần dùng vào Test users để thử đăng nhập. Với backup hằng ngày lâu dài, chuyển Publishing status sang **In production** trước khi cấp token cuối cùng; quyền Drive khi để Testing có thể hết hạn sau 7 ngày. Hoàn thành thông tin Branding mà Google yêu cầu để Publish. Nếu Console yêu cầu trang chủ/chính sách bảo mật/domain, cung cấp các trang và domain do bạn quản lý; không dùng URL mẫu.

Không gửi Client secret/token vào chat và không lưu trong repo. Nếu máy cần đăng nhập Google có màn hình cảnh báo ứng dụng chưa xác minh, kiểm tra đúng OAuth app do chính bạn tạo và tài khoản dự định cấp quyền; không xác nhận cho một app không nhận ra.

**Cách A — mở link trên Windows bằng SSH tunnel, không cài rclone trên Windows.** Dùng rclone mới trên VPS và OAuth client Desktop app đã tạo. Trong PowerShell Windows mở phiên SSH mới có chuyển tiếp cổng (thay IP_VPS và user/port SSH nếu cần):

```powershell
ssh -o ExitOnForwardFailure=yes -L 127.0.0.1:53682:127.0.0.1:53682 root@IP_VPS
```

Giữ cửa sổ này mở. Sau khi SSH đăng nhập, chạy lệnh cấu hình rclone ngay trong phiên đó:

```bash
sudo -u keynest-backup -H rclone --config /var/lib/keynest-backup/rclone.conf config
```

Chọn new remote, tên **`gdrive`**, storage **`drive`**; nếu remote đã tồn tại thì chọn Edit. Điền Client ID/secret của OAuth client Desktop app vừa tạo. Chọn scope **`drive.file`** để thao tác các tệp do ứng dụng tạo. Để các trường khác mặc định; Shared Drive chọn No nếu dùng My Drive cá nhân. Với cách A, câu hỏi dùng browser/auto config chọn **Yes**. Rclone hiện link `http://127.0.0.1:53682/auth?...`; sao chép nguyên link thật vào trình duyệt Windows trong khi phiên SSH vẫn mở. Đăng nhập/cấp quyền Google xong, token tự trở về rclone trên VPS, không cần chép token thủ công. Xác nhận Keep this remote → Yes và Quit. Không mở port 53682 công khai trên VPS; kết nối đi qua SSH. Nếu port SSH khác 22, thêm `-p PORT` vào lệnh SSH. Đây là cách SSH Tunnel trong https://rclone.org/remote_setup/#configuring-using-ssh-tunnel .

Các câu hỏi rclone: root_folder_id để trống; service_account_file để trống; advanced config chọn No; nếu hỏi thay token cũ thì chọn Yes; Shared Drive chọn No cho Drive cá nhân; cuối cùng Keep this remote chọn Yes rồi Quit. Số thứ tự storage/scope thay đổi theo bản rclone, nên nhập `drive` và `drive.file` trực tiếp thay vì nhớ số. Nếu VPS đưa link chứa `urn:ietf:wg:oauth:2.0:oob` thì Ctrl+C, nâng cấp rclone rồi cấu hình lại. Không đặt mật khẩu mã hóa riêng cho `rclone.conf` nếu chưa cấu hình cơ chế mở khóa không tương tác.

**Cách B — dùng rclone authorize nếu không dùng SSH tunnel.** Với cách B, browser/auto config trên VPS chọn **No**. Chạy đúng lệnh `rclone authorize ...` mà VPS hiển thị trên máy có trình duyệt, đăng nhập Google và dán token trở lại VPS tại `config_token>`. Windows có thể tải `rclone.exe` từ https://rclone.org/downloads/ ; nên dùng cùng phiên bản với VPS. Token chỉ nhập vào rclone, không dán vào chat. Tải bản Windows Intel/AMD 64-bit, giải nén, đặt `rclone.exe` tại `%USERPROFILE%\Tools\rclone\rclone.exe`. Trong PowerShell kiểm tra:

```powershell
& "$env:USERPROFILE\Tools\rclone\rclone.exe" version
```

Khi VPS hiện `rclone authorize "drive" "CHUOI_CONFIG"`, chạy cùng các đối số đó trong PowerShell nhưng thay tên chương trình bằng đường dẫn executable:

```powershell
& "$env:USERPROFILE\Tools\rclone\rclone.exe" authorize "drive" "CHUOI_CONFIG_VPS_HIEN_THI"
```

`CHUOI_CONFIG_VPS_HIEN_THI` là chỗ giữ chỗ phải thay bằng toàn bộ chuỗi thật VPS cung cấp, không tự bỏ/cắt chuỗi đó. Windows mở trình duyệt Google; cấp quyền bằng tài khoản Drive muốn lưu backup. Sau khi thành công, PowerShell in khối token giữa các dòng hướng dẫn; chỉ dán khối token vào `config_token>` trên VPS, không dán cả log và không đăng token lên mạng. Nếu VPS hiển thị lệnh với dạng đối số khác, giữ đúng tất cả đối số VPS yêu cầu.

```bash
sudo chmod 600 /var/lib/keynest-backup/rclone.conf
sudo chown keynest-backup:keynest-backup /var/lib/keynest-backup/rclone.conf
```

**4. Chạy thử trước khi bật lịch.**

```bash
sudo systemctl start keynest-backup.service
sudo journalctl -u keynest-backup.service -n 100 --no-pager
sudo cat /var/lib/keynest-backup/last-success.json
```

Chỉ tiếp tục nếu service kết thúc thành công và `last-success.json` có thời điểm mới, `download_verified: true`. Trên Drive xuất hiện `KEYNEST-Backups/database/keynest-db-.../backup.tar.age` và `COMPLETE.json`. Không lấy một `last-success.json` từ lượt cũ để kết luận lượt mới thành công. Nếu có `permission denied`, sửa quyền/xác định giới hạn managed schema trước, không thêm exclude để làm file backup trông như đầy đủ.

**5. Bật lịch 03:00 giờ Việt Nam.**

```bash
sudo systemctl enable --now keynest-backup.timer
systemctl list-timers --all keynest-backup.timer
systemd-analyze calendar '*-*-* 03:00:00 Asia/Ho_Chi_Minh'
```

Không cần đổi múi giờ hệ thống. Lệnh `list-timers` có thể hiển thị UTC theo VPS; biểu thức timer vẫn định nghĩa giờ Việt Nam. Dừng lịch bằng `sudo systemctl disable --now keynest-backup.timer`. Script có khóa chống hai lượt chạy đồng thời. Đọc nhật ký và thời điểm `last-success.json` thường xuyên; backup hằng ngày có thể mất khoảng một ngày dữ liệu nếu sự cố xảy ra trước lượt kế tiếp, và lâu hơn nếu các lượt đã thất bại.

**6. Tải về và kiểm tra khôi phục.** Trên máy quản trị có private key và quyền Drive, tải thư mục một lượt **có `COMPLETE.json`**. Trên VPS có thể dùng:

```bash
sudo install -d -o keynest-backup -g keynest-backup -m 700 /var/lib/keynest-backup/restore-download
# Thay RUN_ID bằng tên thư mục lượt backup đã chọn.
sudo -u keynest-backup -H rclone copy 'gdrive:KEYNEST-Backups/database/RUN_ID' /var/lib/keynest-backup/restore-download \
  --config /var/lib/keynest-backup/rclone.conf
sudo install -d -m 700 /root/keynest-restore-check
sudo cp /var/lib/keynest-backup/restore-download/backup.tar.age /var/lib/keynest-backup/restore-download/COMPLETE.json /root/keynest-restore-check/
sudo -i
cd /root/keynest-restore-check
python3 - <<'PY'
import hashlib, json
with open('COMPLETE.json', encoding='utf-8') as f:
    expected = json.load(f)['sha256']
h = hashlib.sha256()
with open('backup.tar.age', 'rb') as f:
    for chunk in iter(lambda: f.read(1024 * 1024), b''):
        h.update(chunk)
assert h.hexdigest() == expected, 'Encrypted archive checksum mismatch'
print('Encrypted archive checksum OK')
PY
mkdir -m 700 extracted
set -o pipefail
age --decrypt -i /root/keynest-backup-keys/recovery.agekey backup.tar.age | tar -xf - -C extracted
cd extracted
sha256sum -c SHA256SUMS
/usr/lib/postgresql/17/bin/pg_restore --list database.dump
exit
```

Để xem dữ liệu trong bản dump dưới dạng SQL sau khi giải mã, dùng `pg_restore --file=database-readable.sql database.dump` ở thư mục `extracted`, rồi `less database-readable.sql` (nhấn `q` để thoát). Không truyền `--dbname` khi chỉ muốn xuất SQL ra tệp; lệnh này không kết nối/khôi phục vào database đang chạy. File SQL giải mã có dữ liệu nhạy cảm, giữ trong thư mục private của quản trị viên. Dùng rclone với user `keynest-backup` khi tải từ Drive để việc làm mới token vẫn giữ đúng quyền sở hữu cấu hình.

Cách đơn giản nhất: chạy `python scripts/decrypt-backup.py`, nhập đường dẫn backup `.age` và file khóa; script tự giải mã, tạo thư mục `<tên-backup>-decrypted` cạnh backup và xuất toàn bộ cấu trúc/dữ liệu thành `database-readable.sql`, cùng SQL cho các database phụ. Có thể truyền sẵn file bằng `python scripts/decrypt-backup.py backup.tar.age --key recovery.agekey`. Script tự tìm `age` trên PATH, cạnh file Python hoặc trong bộ công cụ local hiện có; tự tìm `pg_restore` 17+ trên PATH/thư mục cài PostgreSQL. Nếu thiếu trên Windows x64, nó tải bộ portable chính thức từ EDB một lần (~370 MiB), xác minh SHA-256 rồi chỉ giữ công cụ và DLL trong cache riêng của tài khoản. Không cài dịch vụ database hay cần thư viện Python ngoài. Xem [hướng dẫn chi tiết sử dụng và lấy khóa gốc từ VPS WEB](deploy/decrypt-selfhost-backup.md).

Script nhận cả Cloud v1 và self-host v2, cần **khóa riêng gốc `recovery.agekey`**, kiểm tra SHA-256 trong `COMPLETE.json` nếu file này nằm cạnh bản mã và kiểm tra toàn bộ `SHA256SUMS` sau giải mã. Nó từ chối đường dẫn/link lạ và giữ nguyên output đã có; các tar Storage/cấu hình của v2 được giữ nguyên. Khi không có `COMPLETE.json`, script thông báo bỏ qua checksum bản tải xuống nhưng vẫn kiểm tra age và nội dung. Public key `age1...` hoặc key mới không mở được backup mã hóa cho identity cũ.

```bash
python3 scripts/decrypt-backup.py /root/keynest-restore-check/backup.tar.age \
  --key /root/keynest-backup-keys/recovery.agekey \
  --output /root/keynest-backup-view --sql \
  --pg-restore /usr/lib/postgresql/17/bin/pg_restore
```

Kết quả nằm trong thư mục `--output`, mặc định có `database-readable.sql`; `--sql` vẫn được nhận để tương thích lệnh cũ. Không kết nối database hay chạy SQL. Nếu chỉ cần giải mã và lấy `database.dump`, dùng `--no-sql`. Trên Windows dùng `python` thay `python3`, chọn thư mục chỉ tài khoản của bạn truy cập được; có thể chọn rõ `age.exe` qua `--age-bin`, `pg_restore.exe` qua `--pg-restore`. Không chia sẻ khóa riêng hoặc file SQL đã giải mã.

Bản giải mã gồm `database.dump`, `roles.sql`, `contents.list`, `manifest.json`, `SHA256SUMS`. Role không có mật khẩu nên custom role có `LOGIN` cần đặt lại mật khẩu khi phục hồi. Dump logic không chứa toàn bộ dịch vụ Supabase: Auth/OAuth/SMTP, signing/encryption keys và extension settings có thể cần cấu hình lại; phục hồi vào Supabase project mới cần xét các đối tượng nền tảng đã tồn tại, không chạy `pg_restore --clean` mù vào production. Chọn PostgreSQL client tương ứng khi đọc archive. Định kỳ restore thật vào môi trường tách biệt, kiểm tra tài khoản/số dư/đơn/tồn kho và giải mã mẫu; chặn email/webhook/thanh toán thật ở môi trường thử.

**Ảnh và khóa:** bộ script này backup database và Storage **metadata**, chưa tải byte ảnh trong `store-assets`; sao lưu tệp Storage riêng nếu cần phục hồi ảnh. `INVENTORY_ENCRYPTION_KEY`, `.env`, private key `age`, cấu hình/token rclone và khóa nền tảng phải có bản giữ an toàn độc lập. Không lưu chúng vào Git hay artifact CI công khai. Dump/ảnh tiêu thụ quota egress của Supabase; kiểm tra Usage thực tế. Bộ script không gọi API gửi email/thay đổi dữ liệu, không chạy SQL migration lên database thật.

<a id="troubleshooting"></a>
## Xử lý lỗi

| Hiện tượng | Kiểm tra |
| --- | --- |
| 403 mutation | Origin/cổng, header CSRF, phiên/role/MFA/OTP và Worker quốc gia |
| Login/reset 503 | Bước SQL nonce/recovery thiếu, Supabase hoặc Redis đã bật nhưng lỗi |
| Recovery đã dùng/hết hạn | Email mới từ website, `recovery_id`, template/redirect, click tracking; không xác minh link nhiều lần |
| Admin không có OTP | SMTP/quota/template Magic Link/log; không tắt OTP để vượt qua |
| Chat chậm/không nối | Ticket/history và handshake 101, Upgrade ở HTTPS, proxy/timeout/Origin/bản build |
| QR lỗi/sai cổng | Config/VA/quyền Tingee; `payment_routes.provider/qr_kind/state/bill_id/last_error`; QR cũ giữ cổng |
| Đã chuyển chưa ghi nhận | Payment/ngân hàng/provider/log/đối soát; không chuyển thêm để thử |
| Ảnh lỗi/413 | Storage/path `/api/media`, quyền, proxy body limit, định dạng |
| Key không giải mã | Đúng khóa lúc nhập kho; không sinh khóa mới/sửa ciphertext để thử |
| Doanh thu khác số dư | Kỳ thống kê, phần hoàn, phí, giữ 48 giờ, tranh chấp/rút/bù trừ |
| Deploy lỗi/502 | Status/journalctl/release.txt/current, RAM/đĩa/Nginx; không paste `.env` |

<a id="repository"></a>
## Quy tắc GitHub và giới hạn

Giữ code/test/package lock/config mẫu/deploy/tài nguyên website/HTML email và SQL cài đặt. Markdown được theo dõi gồm `README.md`, [bảng bảo mật](deploy/security-evidence.md) và [hướng dẫn giải mã backup](deploy/decrypt-selfhost-backup.md). Markdown phụ khác, screenshot/biểu đồ báo cáo, DOCX/PPTX/PDF, archive, output, dump, `.env` thật và private key được bỏ qua bởi [.gitignore](.gitignore).

File phụ trên máy có thể giữ local. Bỏ theo dõi không xóa bản local đang thao tác hoặc lịch sử commit trước trên GitHub. Checkout khác có thể loại file đã bỏ khỏi phiên bản mới; lưu báo cáo cá nhân riêng nếu cần giữ lâu dài. Không dùng GitHub làm backup dữ liệu/secret. Chọn file cụ thể và kiểm tra `git diff --cached` trước push.

Giới hạn: chat một process API; không phải mọi nhà cung cấp nạp game/proxy đã tích hợp tự động; đầu ra ngân hàng/rút tiền xử lý bên ngoài. Kafka/Redis/email/CAPTCHA/OAuth chỉ có tác dụng khi bật và cấu hình đúng. Quota theo tài khoản/gói đang dùng. Test/build/deploy thành công không chứng minh toàn bộ dịch vụ bên ngoài hoặc backup đã hoạt động.
