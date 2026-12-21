# IAQ • Bản thử sau khi nộp báo cáo

Giải nén sang thư mục mới. Không ghi đè thư mục đã chạy ổn định.
Giữ lại bản sao database, firmware cũ, .env và include/secrets.h ở máy cá nhân.

## Máy đã có SQL Server và dữ liệu

1. Dùng database thử riêng. Không chạy 2-khoi-phuc-csdl.bat nếu đã có dữ liệu.
2. Tại thư mục có package.json chạy npm ci và npm test với Node.js 22.9 trở lên. 52 bài, gồm 6 bài mới. Dòng "mock rollback" trong bài API mô phỏng lỗi có chủ đích.
3. Tạo .env từ env.example hoặc dùng cấu hình cục bộ của mình. Đặt APP_PASSWORD, kiểm tra tên DB, địa chỉ, cổng và R0 của thiết bị. Chỉ thử trên mạng nội bộ tin cậy. Dừng server cũ trước khi npm start. Tải lại trang bằng Ctrl+F5. Nếu cài trên máy mới, xem README_CAI_DAT.md.
4. Mở IoT/IoTAirQuality trong PlatformIO. Dùng secrets.h riêng hoặc sao chép include/secrets.example.h thành include/secrets.h rồi cấu hình. Kiểm tra COM7 và SERVER_URL. Build trước khi nạp. Ghi lại log Serial 115200. Không để bí mật trong gói nộp.
5. So sánh R0 trong dbo.devices với calibration.h. Không tự đổi hệ số 1,5 khi chưa thay mạch và hiệu chuẩn. AOUT trên 3,75 V có thể vượt dải đo 2,5 V sau chia áp theo cấu hình này. Cần kiểm tra điện áp thực với người phụ trách phần cứng.

## Đối chiếu ngưỡng trước buổi demo

Mục 8 của README_CAI_DAT.md ghi bản sao SQL lưu ngưỡng gas 250/800 ppm. Đối chiếu GET /api/thresholds hoặc trang Cài đặt trên máy thực tế. Nếu cần trình diễn ngưỡng mặc định, ghi lại cấu hình hiện tại trước. Chỉ dùng "Về ngưỡng chuẩn" trên bản thử khi chấp nhận đặt lại toàn bộ ngưỡng. Không tự thay đổi DB gốc.

## Khác biệt cần nhớ

- Khi khởi động nguồn hoặc brownout, phần khí chờ 180 giây. DHT lỗi gửi hai giá trị null và giữ nguyên mức cảnh báo nhiệt cũ. Hai đèn có thể cùng tắt nếu thiếu tín hiệu và không có cảnh báo.
- networkTask gửi HTTP, hàng đợi một phần tử. Không gửi bù toàn bộ khi mất kết nối. peak_lpg là đỉnh ước lượng sau lọc trong kỳ ghi Serial, -1 khi chưa có dữ liệu. max_gap tính bằng ms. Lệnh T chỉ thử cơ cấu đèn/còi và tạm ngừng lấy mẫu.
- /api/latest-data trả mẫu thiết bị mới nhất, bỏ bản ghi import. Mức vùng trễ chỉ có trong bộ nhớ theo thiết bị và mã mẫu. Khởi động lại server sẽ mất trạng thái trước đó. Các điểm lịch sử và demo dùng so sánh tức thời.
- Website theo ngưỡng server. Mạch dùng ngưỡng riêng. Không kỳ vọng hai bên đồng thời khi khác chu kỳ, ngưỡng, dữ liệu hoặc kênh cảnh báo. CO2 tại mạch chỉ bật đèn.
- Khi nhận 0 mV, giữ mức cũ của kênh đó. CO2 ngoài phạm vi tin cậy vẫn xét cảnh báo, có thể phát sinh cảnh báo giả. Dữ liệu DHT thiếu bỏ qua bước mô hình. Không suy diễn hiệu quả AI mới từ kết quả 5 sự kiện cũ.
- Qua Cloudflare, việc thay đổi cấu hình, xác nhận cảnh báo, huấn luyện và import bị hạn chế. Cơ chế localOnly chỉ nhận diện qua header như bản cũ, chưa phải phân quyền nhiều người. Không mở cổng trực tiếp ra Internet.
- Không xả gas để thử. Hệ thống là mô hình học tập, không dùng làm căn cứ duy nhất để đánh giá an toàn.
- Muốn quay lại, dừng server thử, mở lại thư mục gốc và nạp firmware cũ. Thao tác này không xóa dữ liệu đã ghi.
