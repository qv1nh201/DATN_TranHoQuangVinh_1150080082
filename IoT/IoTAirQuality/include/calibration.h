// Hằng số đo lường và ngưỡng cảnh báo tại chỗ của firmware.
// PHẢI KHỚP với sensors.js (hằng số mạch, đường cong) và thresholds.js (ngưỡng) phía server.
// File này không chứa bí mật nên được commit.
#pragma once

// ---------- Mạch đo ----------
const float VC_MV         = 5000.0f; // điện áp cấp cho module MQ (5 V)
const float DIVIDER_RATIO = 1.5f;    // cầu phân áp 1k/2k: V_out = V_adc × 1.5

// ---------- Đường cong datasheet: ppm = a × (Rs/R0)^b ----------
const float MQ135_CO2_A = 110.47f, MQ135_CO2_B = -2.862f; // MQ-135, CO2
const float MQ2_LPG_A   = 574.25f, MQ2_LPG_B   = -2.222f; // MQ-2, LPG

// ---------- R0 (đơn vị RL) ----------
// 0 = CHƯA hiệu chuẩn -> cảnh báo khí dùng ngưỡng RAW.
// Sau khi chạy "npm run -s calibrate -- --minutes 10" ở thư mục code, dán 2 dòng kết quả vào đây.
// Hiệu chuẩn NGOÀI TRỜI 02/12/2026 13:15–13:25, 34.1 °C / 57 %RH, 200 mẫu (dao động MQ-2 2,45 %, MQ-135 1,11 %),
// SAU KHI SỬA MẠCH 01/12: đã lắp cầu phân áp 1 kΩ + 2 kΩ cho cả hai MQ và chuyển MQ-135 sang 5 V
// (trước đó mạch thiếu cầu phân áp, MQ-135 cấp 3,3 V -> R0 cũ 2.3032 / 49.4758 không còn dùng được).
const float R0_MQ2   = 3.7084f;
const float R0_MQ135 = 111.9610f;

// ---------- Ngưỡng (khớp thresholds.js) ----------
const float TEMP_WARN = 40.0f, TEMP_DANGER = 54.0f;     // °C (54 = đầu báo nhiệt lớp A1, EN 54-5)
const float GAS_PPM_WARN = 900.0f, GAS_PPM_DANGER = 1800.0f;  // LPG: 5 % và 10 % LEL (LEL giả định 1,8 %, xem thresholds.js)
const int   GAS_RAW_WARN = 1000,   GAS_RAW_DANGER = 1500;     // khi chưa hiệu chuẩn
const float CO2_PPM_WARN = 1000.0f;  // TCVN 13521:2022
const int   CO2_RAW_WARN = 1200;     // khi chưa hiệu chuẩn
// CO2 chỉ bật đèn đỏ tại chỗ (không còi): còi dành cho nguy cơ tức thời (rò gas, nhiệt độ cháy).

// ---------- Hành vi cảnh báo ----------
const float HYSTERESIS = 0.10f;              // tắt cảnh báo khi giảm xuống dưới ngưỡng × 0,9
const unsigned long WARMUP_MS = 180000UL;    // 3 phút làm nóng sau khi CẤP ĐIỆN (không áp dụng khi chỉ reset chip)
