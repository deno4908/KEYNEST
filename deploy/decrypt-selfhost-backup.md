# Giải mã backup KEYNEST — làm lần lượt trên máy Windows

Bạn sẽ lấy **file khóa gốc**, tải **file backup `.age`**, rồi chạy Python một lần để giải mã và xuất **file SQL đọc được của toàn bộ database**. Làm toàn bộ trong **PowerShell trên máy tính** theo các bước bên dưới.

## Bước 1 — Mở đúng cửa sổ PowerShell

Mở thư mục `C:\Users\The vinh\Downloads\MMO_WEB` bằng File Explorer.

Bấm vào **thanh địa chỉ của File Explorer**, gõ `powershell`, nhấn **Enter**. Cửa sổ mở ra cần có dòng bắt đầu như sau:

```text
PS C:\Users\The vinh\Downloads\MMO_WEB>
```

Nếu đang ở thư mục khác, dán lệnh này rồi nhấn Enter:

```powershell
cd "C:\Users\The vinh\Downloads\MMO_WEB"
```

Giữ cửa sổ này để làm các bước tiếp theo.

## Bước 2 — Lấy file khóa giải mã về máy

Dán nguyên lệnh này vào cửa sổ PowerShell vừa mở, nhấn Enter:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File ".\.data\keynest-migration-20261209\get-backup-recovery-key.ps1"
```

Khi hiện:

```text
root@110.172.29.103's password:
```

Nhập **mật khẩu SSH/root của VPS WEB `110.172.29.103`**, rồi Enter. Khi gõ không hiện ký tự là bình thường. Nếu nhập sai và được hỏi lại, nhập lại mật khẩu của đúng VPS đó.

Thành công sẽ hiện:

```text
KEYNEST_ORIGINAL_RECOVERY_KEY_DOWNLOADED
```

File khóa được lưu tại:

```text
C:\Users\The vinh\KEYNEST-Recovery-Private\recovery.agekey
```

**Nếu báo đã có `recovery.agekey` trên máy:** giữ nguyên file đó và sang bước 3.

**Nếu báo không tìm thấy khóa trên VPS:** dừng ở đây, tìm lại bản khóa gốc đã lưu khi cài backup. Vị trí nguồn đã dùng là `/root/keynest-backup-keys/recovery.agekey` trên VPS WEB. Không tạo key mới để mở backup cũ.

## Bước 3 — Đặt file backup vào thư mục vừa tạo

1. Mở Drive chứa backup của bạn, vào thư mục backup **selfhost**.
2. Chọn lượt backup muốn mở, tải file có đuôi **`.age`**, ví dụ `backup.tar.age`.
3. Nhấn **Windows + R**, dán dòng dưới rồi Enter để mở thư mục recovery:

   ```text
   %USERPROFILE%\KEYNEST-Recovery-Private
   ```

4. Chép file `.age` vừa tải vào thư mục này, giữ nguyên tên file.

Lúc này trong thư mục sẽ có:

```text
recovery.agekey       ← khóa lấy ở bước 2
backup.tar.age       ← ví dụ file backup tải từ Drive
```

Nếu cùng lượt backup có `COMPLETE.json`, tải file đó và đặt cạnh `.age` để công cụ kiểm tra thêm bản tải về. Bạn vẫn chạy được khi chỉ có `.age` và khóa gốc.

## Bước 4 — Chạy Python để giải mã

Quay lại **cửa sổ PowerShell ở bước 1**, dán lệnh này rồi Enter:

```powershell
python .\scripts\decrypt-backup.py
```

Nếu bạn đã chép `decrypt-backup.py` vào thư mục riêng như `sb_test\decoded`, mở PowerShell tại thư mục đó và chạy `python .\decrypt-backup.py`.

Chương trình hỏi:

```text
File backup .age:
```

Để nhập đúng đường dẫn:

1. Trong File Explorer, nhấp chuột phải vào file backup `.age` → **Copy as path / Sao chép dưới dạng đường dẫn**. Nếu chưa thấy, giữ **Shift** khi nhấp chuột phải.
2. Quay về PowerShell, nhấn **Ctrl + V**, rồi **Enter**. Đường dẫn có dấu nháy hai đầu vẫn dùng được.

Ví dụ sau khi dán:

```text
File backup .age: "C:\Users\The vinh\KEYNEST-Recovery-Private\backup.tar.age"
```

Tiếp theo chương trình hiện:

```text
File khoa goc .agekey (khong dan noi dung key) [C:\Users\The vinh\KEYNEST-Recovery-Private\recovery.agekey]:
```

**Chỉ nhấn Enter** để dùng khóa đã tải ở bước 2. Nếu không hiện đường dẫn trong ngoặc vuông, dán đường dẫn sau rồi Enter:

```text
C:\Users\The vinh\KEYNEST-Recovery-Private\recovery.agekey
```

Chờ đến dòng:

```text
Done: C:\Users\The vinh\KEYNEST-Recovery-Private\backup-decrypted
```

Tool tự giải mã backup, kiểm tra checksum, rồi xuất cấu trúc và dữ liệu database sang SQL. Bạn không cần chạy lệnh chuyển `.dump` riêng hay thêm tham số `--sql`.

Tool tự tìm `pg_restore` 17+ trên máy. Nếu chưa có, trên Windows x64 nó tự tải bộ portable chính thức từ [EDB](https://www.enterprisedb.com/download-postgresql-binaries), kiểm tra SHA-256 rồi giữ riêng `pg_restore.exe` và các DLL cần thiết. **Lần đầu tải khoảng 370 MiB**, hãy giữ cửa sổ mở và chờ; những lần sau dùng lại công cụ tại `%LOCALAPPDATA%\KEYNEST\backup-tools`. Không cài dịch vụ PostgreSQL, không cần quyền admin và không hỏi mật khẩu database.

## Bước 5 — Mở thư mục kết quả

Mở lại `KEYNEST-Recovery-Private` trong File Explorer. Mở thư mục mới có tên kết thúc bằng **`-decrypted`**, ví dụ `backup-decrypted`.

**Mở `database-readable.sql` bằng VS Code** để đọc toàn bộ cấu trúc và dữ liệu database chính của web. Trong đó `CREATE TABLE` là cấu trúc bảng, `COPY ... FROM stdin` là dữ liệu; các hàm, trigger, RLS và quyền cũng được xuất theo bản backup. Dữ liệu đã mã hóa bên trong database vẫn giữ dạng mã hóa.

Nếu chạy lại sẽ có `backup-decrypted-2`, `backup-decrypted-3`… Tên thư mục dựa trên tên file backup thực tế.

| File bên trong | Dùng để làm gì? |
| --- | --- |
| **`database-readable.sql`** | **Toàn bộ cấu trúc và dữ liệu database chính, mở đọc bằng VS Code** |
| `database.dump` | Bản dump gốc của database chính `postgres`, giữ để phục hồi |
| `databases/_supabase-readable.sql` | SQL đọc được của database nội bộ `_supabase`, nếu có trong backup |
| `databases/*.dump` | Các bản dump gốc của database phụ |
| `storage.tar.gz` | Tệp Storage của bản self-host |
| `configuration.tar.gz` | Cấu hình Supabase |
| `web.env.age` | Cấu hình WEB còn được mã hóa riêng |
| `roles.sql`, `contents.list`, `manifest.json`, `SHA256SUMS` | Role, mục lục, thông tin backup và checksum |

Các file `.tar.gz` bên trong được giữ dạng nén. Python chỉ mở backup vào thư mục trên máy, không tự ghi vào database hay thay cấu hình web đang chạy. Backup Cloud cũ có ít file hơn bản self-host.

Nếu chỉ muốn lấy các file backup gốc, có thể chạy thêm `--no-sql`. Mặc định luôn xuất SQL cho database chính và mọi database phụ trong backup.

## Nếu gặp lỗi

| Bạn thấy gì? | Làm gì tiếp? |
| --- | --- |
| `Permission denied` khi lấy khóa | Nhập lại mật khẩu root của **VPS WEB `110.172.29.103`** |
| `A recovery key already exists` | Khóa đã có trên máy; sang bước 3 |
| Không tìm thấy file backup | Dùng **Copy as path** ở đúng file `.age` và dán lại khi Python hỏi |
| `no identity matched` | File khóa không khớp backup; cần đúng khóa gốc lúc tạo backup |
| `checksum mismatch` | Tải lại file `.age` và `COMPLETE.json` của cùng lượt backup |
| `age is missing` | Chạy `winget install --id FiloSottile.age --exact --source winget`, đóng rồi mở lại PowerShell; hoặc tải [age bản Windows chính thức](https://github.com/FiloSottile/age/releases) và đặt `age.exe` cạnh file Python |
| Tải PostgreSQL bị ngắt/lỗi mạng | Giữ nguyên backup và khóa; kiểm tra mạng rồi chạy lại Python để tải công cụ và xuất SQL |
| `pg_restore 17+ is missing` trên hệ điều hành khác Windows x64 | Cài PostgreSQL client 17+; tool tự tìm, hoặc chỉ rõ đường dẫn bằng `--pg-restore` |
| `python was not found` | Cài [Python](https://www.python.org/downloads/windows/), bật **Add Python to PATH**, mở lại PowerShell rồi làm bước 1 và 4 |

Giữ file `recovery.agekey` và thư mục đã giải mã ở nơi riêng tư. Không gửi nội dung khóa vào chat hoặc đưa lên Git. Mật khẩu SSH chỉ dùng để tải khóa; khóa Supabase/Brevo và public recipient `age1...` không thay thế được file `.agekey` gốc.
