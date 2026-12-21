// Mẫu cấu hình Wi-Fi và địa chỉ server cho firmware.
// Cách dùng: sao chép file này thành include/secrets.h (cùng thư mục) rồi điền giá trị thật.
// include/secrets.h đã nằm trong .gitignore nên không bị commit; file mẫu này thì được commit,
// vì vậy KHÔNG điền giá trị thật vào đây.
#pragma once

const char* WIFI_SSID     = "TEN_WIFI";                                   // Tên Wi-Fi (bắt buộc băng tần 2.4GHz)
const char* WIFI_PASSWORD = "MAT_KHAU_WIFI";                              // Mật khẩu Wi-Fi
const char* SERVER_URL    = "http://192.168.1.x:3000/api/sensor-data";    // IP máy tính chạy server Node.js

// ---- Tùy chọn: gửi số đo qua internet (ví dụ phát 4G từ điện thoại khi demo xa nhà) ----
// 1) Đổi SERVER_URL thành "https://iaq.tranhoquangvinh.id.vn/api/sensor-data"
// 2) Bỏ dấu // ở 3 dòng dưới và điền: Service Token tạo trên Cloudflare Zero Trust
//    (Access > Service Auth) và DEVICE_KEY trùng với DEVICE_KEY trong .env của server.
// Để nguyên (còn dấu //) thì mạch chỉ gửi trong mạng nội bộ như trước.
// #define CF_ACCESS_CLIENT_ID     "xxxx.access"
// #define CF_ACCESS_CLIENT_SECRET "xxxx"
// #define DEVICE_KEY              "xxxx"
