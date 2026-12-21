Hệ thống giám sát chất lượng không khí trong nhà và cảnh báo an toàn ứng dụng IoT
Đồ án tốt nghiệp của Trần Hồ Quang Vinh – MSSV 1150080082
Khoa Công nghệ thông tin, Trường Đại học Tài nguyên và Môi trường TP.HCM
Giới thiệu
Hệ thống sử dụng ESP32-C3 để đọc nhiệt độ, độ ẩm từ DHT22 và tín hiệu khí từ MQ-2, MQ-135. Mạch gửi dữ liệu về máy chủ mỗi 3 giây để lưu vào SQL Server và hiển thị trên trang web.
Chức năng chính
- Xem số đo hiện tại và biểu đồ lịch sử.
- Cảnh báo bằng đèn, còi và tin nhắn Telegram.
- Nhập và xuất dữ liệu bằng file CSV hoặc Excel.
- Phát hiện số đo bất thường và hỗ trợ hỏi đáp về dữ liệu.
Cách chạy trang web
Cài Node.js 24, SQL Server 2022 và SQL Server Management Studio (SSMS).
1. Mở db/create-db.sql trong SSMS, thay <MAT_KHAU> bằng mật khẩu tự chọn rồi chạy một lần để tạo tài khoản và cơ sở dữ liệu.
2. Sao chép env.example thành .env. Điền thông tin kết nối SQL Server ở các dòng MSSQL_* và dùng mật khẩu vừa tạo.
3. Mở Terminal tại thư mục chứa package.json và chạy lần lượt các lệnh sau.
    npm install
    npm run db:init
    npm start
Mở http://localhost:3000 để xem trang web. Nếu chưa có mạch, có thể dùng chế độ demo để xem dữ liệu mô phỏng.
Cách nạp code cho ESP32-C3
1. Mở thư mục IoT/IoTAirQuality bằng VS Code đã cài PlatformIO.
2. Trong thư mục include, sao chép secrets.example.h thành secrets.h.
3. Điền tên và mật khẩu Wi-Fi 2,4 GHz. Trong SERVER_URL, thay 192.168.1.x bằng địa chỉ IP của máy chạy server. Máy tính và ESP32 cần kết nối cùng mạng nội bộ.
4. Kết nối ESP32-C3 với máy tính bằng cáp USB và chọn Upload trong PlatformIO.
Lưu ý
- Không đưa file .env và secrets.h lên GitHub.
- Nồng độ LPG và CO₂ tương đương là giá trị ước lượng từ cảm biến MQ.
