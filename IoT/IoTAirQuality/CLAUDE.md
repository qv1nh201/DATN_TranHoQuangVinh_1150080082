# Firmware ESP32-C3 (PlatformIO, Arduino framework)

- Không đổi board, port (COM7) hay phiên bản platform trong platformio.ini khi chưa hỏi.
- Wi-Fi SSID/mật khẩu và URL server đặt trong include/secrets.h (bị gitignore), kèm include/secrets.example.h làm mẫu. Không ghi giá trị thật vào code. Claude không đọc/ghi secrets.h (hook chặn); người dùng tự tạo.
- Không dùng delay() dài trong loop(); định thời bằng millis() để còi/đèn cảnh báo không bị chặn.
- Không dùng GPIO18/19 (USB CDC của ESP32-C3) cho ngoại vi.
- Trước khi báo xong: build bằng `~/.platformio/penv/Scripts/pio.exe run` trong thư mục này và nêu kết quả.
- Không tự upload firmware; hỏi trước vì cần board cắm thật. Nạp lỗi "COM7 doesn't exist": giữ BOOT + bấm RESET rồi nạp; xong bấm RESET để chạy.
- Tự kiểm tra đèn/còi: gửi ký tự 'T' qua Serial 115200 (đỏ 1 s -> còi 3 tiếng -> xanh 1 s). Còi là loại chủ động (digitalWrite HIGH là kêu), đã kiểm tra trên mạch thật 13/11/2026.
- include/calibration.h (R0, hằng số mạch, ngưỡng) phải khớp sensors.js và thresholds.js phía server; sửa bên nào thì sửa cả hai.
