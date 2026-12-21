# Đồ án: Hệ thống giám sát chất lượng không khí trong nhà (IoT)
ESP32-C3 (C++/Arduino, PlatformIO) → HTTP → Web server Node/Express → SQL Server 2022 → Web dashboard (HTML/CSS/JS).
Đề cương: docs/de-cuong.md (đọc khi cần đối chiếu yêu cầu, không đọc lại mỗi phiên). Hạn nộp: tháng 12/2026.
CSDL: SQL Server (từ 25/11/2026, theo yêu cầu GVHD) qua thư viện `mssql` (ghim 12.7.12), lớp dùng chung db/db.js; kết nối lấy từ biến MSSQL_* trong .env (mẫu: env.example). Schema T-SQL: db/schema.sql. PostgreSQL cũ chỉ còn để db:migrate-pg đọc.

## Tiết kiệm token
- Đọc đúng file/đoạn cần; dùng Grep trước khi Read cả file. Không đọc node_modules/, .pio/.
- Không dán lại nguyên file trong câu trả lời; chỉ nêu đoạn đổi + 1–2 dòng ngữ cảnh.
- Tìm kiếm rộng nhiều file: dùng subagent Explore, chỉ trả kết luận.

## Cấu trúc
- server.js — API Express: POST /api/sensor-data (kiểm tra đầu vào, lưu số đo + ghi cảnh báo khi mức tăng), GET /api/latest-data, /api/history?minutes=|from=&to=(ISO/ms, ≤92 ngày; >4 giờ thì gộp theo phút, ≤1500 điểm)&device_id=, /api/alerts?limit=&device_id=
- GET /api/import-template?format=xlsx|csv (file mẫu nhập); biểu đồ dashboard bỏ điểm nhiễu điện (CO2 > 40.000, LPG > 18.000 ppm)
- GET /api/export?kind=readings|alerts&from=&to=(YYYY-MM-DD giờ VN)&step=raw|1m|5m|1h&format=csv|xlsx; POST /api/import?device_id=&filename=[&commit=1] (thân = file; không commit = chỉ kiểm tra; dữ liệu nhập có source='import', không tạo cảnh báo)
- datafile.js — đọc/ghi CSV (BOM, dấu phẩy) và Excel (exceljs 4.4.0 ghim; giờ VN, làm tròn giây); validate.js — validateReading dùng chung cho API ESP32 và nhập file
- thresholds.js — ngưỡng cảnh báo có căn cứ (TCVN 13521, UBA, EN 50194, EN 54-5), vùng trễ 10 % khớp firmware; GET /api/thresholds
- notify.js — khi nào gửi tin điện thoại (cooldown 10 phút, gas mức 2 luôn gửi, tin hết cảnh báo, mất kết nối >60 s); telegram.js — gửi qua Telegram Bot API (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID trong .env, thiếu thì tắt)
- anomaly.js — AI phát hiện bất thường: tầng luật (0 mV = hở mạch, CO2 > 40.000 ppm = vượt dải) + Isolation Forest 6 đặc trưng / cửa sổ 20 số đo; chỉ lỗi tầng luật mới bỏ cảnh báo CO2, KHÔNG bao giờ bỏ cảnh báo gas. Mô hình models/anomaly-model.json; GET /api/ai/status, POST /api/ai/train
- auth.js — đăng nhập mật khẩu chung APP_PASSWORD (trống = tắt), cookie ký HMAC 12 h, 5 lần sai/5 phút; miễn /login và POST /api/sensor-data
- settings.js — bảng dbo.settings: ngưỡng ghi đè phía server (có BOUNDS, firmware không đổi), Telegram bật/tắt + giờ yên lặng (gas mức 2 luôn gửi). API /api/settings, /api/settings/thresholds, /api/settings/telegram[/test]; xác nhận cảnh báo POST|DELETE /api/alerts/:id/ack, POST /api/alerts/ack-all
- report.js — GET /api/report (theo ngày giờ VN, ≤31 ngày, bỏ làm nóng/lỗi DHT/lỗi cảm biến)
- assistant.js — POST /api/assistant: Google Gemini (@google/genai 3.7.0 ghim, mặc định gemini-3.8-flash) + 6 hàm chỉ đọc get_*, tự chạy vòng function calling (tắt AFC); cần GEMINI_API_KEY (tạo miễn phí ở Google AI Studio; AI_MODEL tùy chọn), thiếu thì 503; 30 câu/10 phút; lỗi 429/5xx thì chuyển ngay AI_FALLBACK_MODELS (mặc định gemini-3.6-flash, gemini-3.1-flash-lite) và tạm bỏ qua mô hình lỗi 2 phút; gửi kèm sẵn số đo mới nhất; giới hạn 25 s mỗi lần gọi, 60 s cả câu (Cloudflare cắt ở ~100 s = lỗi 524); dự phòng Groq (GROQ_API_KEY, GROQ_MODEL mặc định openai/gpt-oss-120b, gọi bằng fetch tới api.groq.com/openai/v1/chat/completions): Gemini lỗi bất kỳ thì chuyển Groq, khi đó Gemini tối đa 35 s, cả câu 85 s; mỗi câu in dòng "💬 Trợ lý: x s (mô hình…, tra CSDL…)"
- sensors.js — quy đổi mV -> Rs/R0 -> ppm ước lượng, chỉ số IAQ 0–500 (thang VN_AQI); hằng số phải khớp firmware calibration.h
- db/ — db.js (pool, query @tham_số, transaction), schema.sql (T-SQL, tách khối bằng GO: devices + R0, sensor_readings + mV/warming_up, alerts + unit; số thực FLOAT, thời gian DATETIMEOFFSET), init.js, query.js, calibrate.js, env.js, create-db.sql (tạo login/DB trong SSMS), migrate-from-pg.js
- test/ — node:test cho công thức và ngưỡng
- index.html — dashboard (HTML/CSS/JS thuần, không framework): lấy ngưỡng từ /api/thresholds, lịch sử /api/history, cảnh báo /api/alerts; còi Web Audio (người dùng phải bấm bật); chế độ demo (mô phỏng, nạp CSV/JSON) không ghi DB. public/ đang trống
- IoT/IoTAirQuality/ — firmware PlatformIO (src/main.cpp, platformio.ini), có CLAUDE.md riêng
- docs/de-cuong.md — đề cương

## Lệnh
- Chạy backend: `npm start` (tự nạp .env; không gõ tên file .env trong lệnh vì hook sẽ chặn)
- Tạo/cập nhật bảng: `npm run db:init` (chạy lại an toàn)
- Chạy SQL kiểm tra (cú pháp T-SQL: TOP, DATEADD, SYSDATETIMEOFFSET()): `npm run -s db:query -- "SELECT ..."` (thử nghiệm thì dùng thiết bị test riêng rồi xóa, đừng ghi vào device 1; thêm thiết bị có id cố định phải bật SET IDENTITY_INSERT trong CÙNG câu lệnh)
- Thử ghi dữ liệu mà không gửi Telegram: chạy server thứ hai `PORT=3999 TELEGRAM_BOT_TOKEN= TELEGRAM_CHAT_ID= npm start`
- Chuyển dữ liệu từ PostgreSQL: `npm run -s db:migrate-pg` (đã chuyển 25/11; khi SQL Server đã có dữ liệu thì chỉ so sánh nội dung)
- Đưa web lên internet: `npm run tunnel` (sau `npm start`) -> https://iaq.tranhoquangvinh.id.vn. cloudflared 2026.10.7 (SHA-256 đã kiểm) + cấu hình ở ../tools/ (ngoài repo); khóa tunnel ở %USERPROFILE%\.cloudflared (không đọc). Cloudflare Access (email OTP, team twilight-rice-25c9) chặn cả hostname; server chặn POST sensor-data/import có header Cf-Connecting-IP/Cf-Ray (403)
- Khởi động lại server trên Windows: tắt tiến trình node đang giữ cổng 3000 (tắt npm không tắt node con)
- sqlcmd (Windows auth, quyền quản trị): `sqlcmd -S localhost -E -C -Q "..."`
- Build firmware: `~/.platformio/penv/Scripts/pio.exe run -d IoT/IoTAirQuality`
- Nạp firmware: `... run -d IoT/IoTAirQuality -t upload` (hỏi trước — cần board cắm COM7)
- Serial monitor: `... device monitor -d IoT/IoTAirQuality`
- Đánh giá định lượng (Chương 3): `npm run -s evaluate [-- --from "YYYY-MM-DD HH:mm" --to ... --write]` — evaluation.js tính (tách đợt khi ngắt > 10 phút, mất gói > 4,5 s, gián đoạn > 60 s, nhiễu theo phút, lỗi DHT, phân bố IAQ, dung lượng); --write cập nhật mục 7 giữa 2 dấu <!-- DANH_GIA_DINH_LUONG --> trong docs/ket-qua-m6.md (mục 7.7 viết tay, không bị ghi đè)
- Huấn luyện lại AI: `npm run -s ai:train` (thêm `--write` để ghi nhãn vào sensor_readings và cờ suspect vào alerts; `-- --eval` chỉ đánh giá mô hình đang lưu, không huấn luyện lại); in kết quả 5 sự kiện đã biết
- Test backend: `npm test`   Test firmware: <chưa có> (build bằng pio là kiểm tra tối thiểu)
- Hiệu chuẩn R0 (sau ≥24 h nung, đặt mạch ở nơi thông thoáng ≥10 phút): `npm run -s calibrate -- --minutes 10` (thêm `--yes` để lưu), rồi dán R0 vào IoT/IoTAirQuality/include/calibration.h và nạp lại firmware. Nên hiệu chuẩn NGOÀI TRỜI (15/11: R0 MQ-2 trong phòng thấp hơn 42 % -> báo gas muộn)
- Telegram: `npm run -s telegram:test` (chưa có chat_id thì in chat_id, có rồi thì gửi tin thử). Thử cảnh báo bằng thiết bị test 99 rồi xóa; sẽ có thêm tin "mất kết nối" của thiết bị test sau 60 s

## Cách làm việc
- Chỉ sửa đúng chỗ được yêu cầu; không tự refactor, đổi tên, đổi thư viện.
- Yêu cầu mơ hồ hoặc mâu thuẫn đề cương → hỏi trước, không đoán.
- Giải thích đủ để tôi hiểu và bảo vệ đồ án: nêu lý do chọn cách làm, phương án đã bỏ và vì sao, ảnh hưởng tới hệ thống. Viết tiếng Việt, thuật ngữ giữ tiếng Anh.
- Trước khi báo "xong": chạy build/lệnh kiểm tra thật và nêu kết quả; phân biệt rõ "đã biên dịch" và "đã chạy trên phần cứng".
- Không tạo file tài liệu (GLOSSARY, ADR, plan...) khi chưa hỏi.

## Bí mật
- Không đọc/in .env, .env.*, *.pem, *.key, secrets/, include/secrets.h. Cần biến mới → thêm tên vào env.example, tôi tự điền giá trị.
- Không hardcode mật khẩu Wi-Fi, chuỗi kết nối DB, token trong code. Server đọc biến môi trường; firmware đọc include/secrets.h.
- Hook .claude/hooks/block-secrets.js chặn đọc file bí mật; tự kiểm tra: `node .claude/hooks/test-block-secrets.js`.

## Định tuyến skill
- Lỗi/hành vi lạ → systematic-debugging; sắp báo xong → verification-before-completion
- Firmware ESP32 (crash, Wi-Fi, cảm biến, FreeRTOS) → esp32-expert
- Giao diện dashboard, biểu đồ, màu cảnh báo → ui-ux-pro-max (hỏi trước khi dùng --persist)
- Quyết định kiến trúc cần ghi lại (ADR) → domain-modeling (hỏi trước khi tạo file)
- Review trước khi chốt → /code-review; kiểm tra bảo mật → /security-review

## Chọn model
- Opus: lập kế hoạch, thiết kế kiến trúc/DB, debug khó. Sonnet: sửa code thường ngày. Haiku: tra cứu, tìm file đơn giản.
