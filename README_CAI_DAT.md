> Bản thử sau khi nộp báo cáo. Đọc HUONG_DAN_BAN_THU.md trước, tránh khôi phục đè dữ liệu.

# Cài đặt và chạy hệ thống trên laptop khác

Hệ thống giám sát chất lượng không khí trong nhà và cảnh báo an toàn (IoT)
Sinh viên: Trần Hồ Quang Vinh – 1150080082 · GVHD: ThS. Nguyễn Thanh Truyền

Làm lần lượt 3 file `.bat` theo thứ tự số là chạy được web với toàn bộ dữ liệu cũ
(55.312 số đo, 125 cảnh báo, mô hình AI đã huấn luyện). Nạp firmware mới để thử các thay đổi ở ESP32 (xem HUONG_DAN_BAN_THU.md).

## 1. Gói này có gì

| Thư mục / file | Nội dung |
| --- | --- |
| `server.js` và các file `.js` ở thư mục gốc | Web server Node.js (API, cảnh báo, AI, trợ lý, đăng nhập…) |
| `index.html` | Giao diện dashboard |
| `db/` | Kết nối SQL Server, tạo bảng, các script hiệu chuẩn, đánh giá, huấn luyện AI |
| `models/anomaly-model.json` | Mô hình AI phát hiện bất thường đã chốt (16:48 ngày 07/12/2026) |
| `test/` | Script kiểm tra tự động (`npm test`, 52 bài) |
| `IoT/IoTAirQuality/` | Firmware ESP32-C3 (PlatformIO) |
| `csdl/iot_air_quality.bak` | Bản sao lưu CSDL SQL Server (toàn bộ dữ liệu, số đo cuối lúc 16:57 ngày 07/12/2026) |
| `csdl/khoi-phuc.sql` | Script khôi phục CSDL, được file `.bat` gọi |
| `1-cai-dat.bat`, `2-khoi-phuc-csdl.bat`, `3-chay-web.bat` | Ba bước cài đặt và chạy |

Gói **không** chứa: file cấu hình bí mật `.env` (mật khẩu, token), file `include/secrets.h`
của firmware (Wi-Fi), thư mục `node_modules` (tự tải lại ở bước 1), công cụ Cloudflare Tunnel.

## 2. Phần mềm cần cài trên laptop mới

| Phần mềm | Bắt buộc? | Ghi chú |
| --- | --- | --- |
| Node.js 22 LTS (từ 22.9 trở lên) | Có | https://nodejs.org – chọn bản LTS 22.x mới nhất, cài mặc định |
| SQL Server 2022 Developer (miễn phí) | Có | Phải là bản **2022 trở lên** (file sao lưu tạo từ bản 2022). Cài kiểu "Basic" là đủ |
| sqlcmd | Có | Thường đi kèm SQL Server; nếu thiếu thì cài "sqlcmd" của Microsoft |
| SSMS (SQL Server Management Studio) | Nên có | Để bật chế độ đăng nhập, xem dữ liệu |
| VS Code + extension PlatformIO | Chỉ khi nạp lại firmware | |

## 3. Cấu hình SQL Server (làm một lần, rất hay quên)

Server Node.js kết nối SQL Server bằng **tài khoản SQL (iot_app) qua TCP**. Bản cài mặc định
thường **tắt cả hai**, nên phải bật:

1. **Bật đăng nhập bằng tài khoản SQL**: mở SSMS → chuột phải tên server → Properties → Security →
   chọn **SQL Server and Windows Authentication mode** → OK.
2. **Bật TCP/IP**: mở **SQL Server 2022 Configuration Manager** → SQL Server Network Configuration →
   Protocols for MSSQLSERVER → **TCP/IP → Enable**. Mở Properties → tab IP Addresses → kéo xuống
   **IPAll**: xem `TCP Port` (thường là 1433; máy cũ của em dùng **14333**).
3. **Khởi động lại dịch vụ**: trong Configuration Manager → SQL Server Services → chuột phải
   SQL Server (MSSQLSERVER) → Restart.
4. Ghi nhớ số cổng ở bước 2 để điền vào `MSSQL_PORT` trong file `.env`.

## 4. Ba bước chạy

**Bước 1 – `1-cai-dat.bat`** (cần internet): kiểm tra Node.js, tải thư viện (`npm ci`),
tạo file `.env` từ mẫu `env.example`, chạy `npm test` (phải ra 52/52).

**Bước 2 – `2-khoi-phuc-csdl.bat`**: khôi phục CSDL `iot_air_quality` và tạo tài khoản `iot_app`.
Script hỏi mật khẩu cho `iot_app`; ghi nhớ mật khẩu đó. Script **không ghi đè** nếu máy đã có CSDL
cùng tên. Nếu cài bản Express (tên `SQLEXPRESS`), chạy trong cửa sổ cmd: `2-khoi-phuc-csdl.bat .\SQLEXPRESS`.

**Điền file `.env`** (mở bằng Notepad), tối thiểu:

```
MSSQL_SERVER=localhost
MSSQL_PORT=1433            <- đúng số cổng ở mục 3
MSSQL_DATABASE=iot_air_quality
MSSQL_USER=iot_app
MSSQL_PASSWORD=...         <- mật khẩu vừa nhập ở bước 2
```

Cách nhanh nhất: chép file `.env` từ laptop cũ sang (nó đã có token Telegram, mật khẩu web,
khóa Gemini/Groq), rồi chỉ sửa `MSSQL_PASSWORD` và `MSSQL_PORT` cho đúng máy mới.

**Bước 3 – `3-chay-web.bat`**: chạy server và mở http://localhost:3000. Cửa sổ đen phải hiện
`Web Server đang chạy` và **không có dòng `❌ Lỗi Database`**. Tắt cửa sổ = tắt server.
Lần đầu chạy, Windows hỏi tường lửa: chọn **Allow** cho mạng Private (để mạch gửi được số đo vào).

## 5. Cho mạch ESP32 gửi số đo vào laptop mới

Mạch gửi tới địa chỉ IP ghi trong firmware. Laptop mới thường có IP khác nên phải chọn một trong hai:

- **Cách A (không nạp lại mạch)**: đặt IP tĩnh cho laptop mới **trùng IP laptop cũ** trong mạng Wi-Fi đó.
- **Cách B (nạp lại mạch)**:
  1. Mở cmd, gõ `ipconfig`, lấy IPv4 của laptop (ví dụ 192.168.1.6).
  2. Trong `IoT/IoTAirQuality/include/`, chép `secrets.example.h` thành `secrets.h`, điền tên Wi-Fi
     (băng tần 2,4 GHz), mật khẩu Wi-Fi, và `SERVER_URL = "http://<IP laptop>:3000/api/sensor-data"`.
  3. Cắm mạch, mở thư mục `IoT/IoTAirQuality` bằng VS Code (PlatformIO), bấm **Upload**;
     hoặc gõ `pio run -d IoT/IoTAirQuality -t upload`. Nếu báo không thấy cổng COM: giữ nút BOOT,
     bấm RESET rồi nạp; nạp xong bấm RESET. Sửa `upload_port`/`monitor_port` trong `platformio.ini`
     nếu cổng không phải COM7.

Mạch và laptop phải **cùng một mạng Wi-Fi**. Đèn xanh nhấp nháy 3 phút đầu là đang làm nóng cảm biến.

## 6. Xem từ xa qua internet (tùy chọn)

Cần `cloudflared.exe` và cấu hình tunnel ở thư mục `..\tools\` cạnh thư mục code, cùng thư mục
`%USERPROFILE%\.cloudflared` (chứa khóa tunnel) chép từ laptop cũ. Khóa này là bí mật, tự chép tay,
không gửi cho ai. Sau đó `npm start` rồi `npm run tunnel`. Không làm bước này thì hệ thống vẫn chạy
đầy đủ trong mạng nội bộ.

## 7. Lỗi thường gặp

| Thông báo | Nguyên nhân | Cách sửa |
| --- | --- | --- |
| `Failed to connect to localhost:1433 - Could not connect (sequence)` | TCP/IP chưa bật hoặc sai cổng | Làm lại mục 3, sửa `MSSQL_PORT` |
| `Login failed for user 'iot_app'` | Chưa bật SQL Authentication hoặc sai mật khẩu | Mục 3 bước 1; kiểm tra `MSSQL_PASSWORD` |
| `Thiếu biến môi trường: MSSQL_PASSWORD` | Chưa điền `.env` | Điền theo mục 4 |
| `EADDRINUSE :3000` | Server cũ còn chạy | Tắt tiến trình node đang giữ cổng 3000 (Task Manager → Node.js) |
| Dashboard không có số đo mới | Mạch gửi sai IP, khác Wi-Fi, hoặc tường lửa chặn | Mục 5; cho phép Node.js qua tường lửa |
| Trợ lý AI báo 503 | Chưa có `GEMINI_API_KEY` / `GROQ_API_KEY` | Điền khóa vào `.env` |

## 8. Lưu ý trước buổi bảo vệ

- **Không bấm "Huấn luyện lại" AI**: các con số trong báo cáo gắn với mô hình đã chốt.
- Dữ liệu khôi phục mang theo cả **cài đặt đang lưu trong CSDL**: ngưỡng gas hiện đang ghi đè
  thành 250 / 800 ppm (mặc định theo báo cáo là 900 / 1800 ppm). Muốn trở về mặc định: trên dashboard,
  khối cài đặt ngưỡng → bấm **Về ngưỡng chuẩn**.
- Các lệnh hữu ích: `npm test` (kiểm tra), `npm run -s ai:train -- --eval` (đánh giá AI, không huấn luyện lại),
  `npm run -s evaluate` (đánh giá định lượng), `npm run -s telegram:test` (gửi tin Telegram thử).
