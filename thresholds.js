// Ngưỡng cảnh báo dùng chung cho server (một chỗ duy nhất để sửa).
// Firmware có bản sao trong IoT/IoTAirQuality/include/calibration.h: sửa ở đây thì sửa cả bên đó.
//
// Căn cứ:
// - CO2 tương đương (MQ-135): 1000 ppm = giới hạn TCVN 13521:2022; 2000 ppm = mức "không chấp nhận
//   được" theo Umweltbundesamt (Đức).
// - Khí gas LPG (MQ-2): báo động theo % giới hạn nổ dưới (LEL), như đầu báo gas dân dụng EN 50194-1
//   (ngưỡng báo động trong khoảng 3–20 %LEL). Đề tài chọn 5 %LEL (cảnh báo) và 10 %LEL (nguy hiểm),
//   tính theo LEL GIẢ ĐỊNH 1,8 % = 18000 ppm cho LPG (hỗn hợp propan–butan; LEL thành phần theo NIOSH:
//   propan 2,1 %, n-butan 1,6 %) -> 900 và 1800 ppm. Là giả định đơn giản hóa, ghi ở phần hạn chế (mục 3.7.6).
// - Nhiệt độ: 54 °C = nhiệt độ tác động tĩnh tối thiểu của đầu báo nhiệt lớp A1 theo EN 54-5;
//   40 °C là mốc cảnh báo do đề tài chọn (nóng bất thường trong nhà). TCVN 13521:2022 không quy định
//   nhiệt độ, độ ẩm.
// - Độ ẩm: chỉ cảnh báo (không có mức nguy hiểm), 80 %RH do đề tài chọn (nguy cơ nấm mốc).
// - Khi CHƯA hiệu chuẩn R0 (hoặc dữ liệu không có mV), cảm biến khí dùng ngưỡng RAW cũ (ADC 0–4095).
const THRESHOLDS = {
  temperature: { label: 'Nhiệt độ', unit: '°C', warn: 40, danger: 54 },
  humidity: { label: 'Độ ẩm', unit: '%', warn: 80, danger: null },
  mq135_value: {
    label: 'CO2 tương đương (MQ-135)', unit: 'ppm', warn: 1000, danger: 2000,
    raw: { unit: 'RAW', warn: 1200, danger: 2000 },
  },
  mq2_value: {
    label: 'Khí gas LPG (MQ-2)', unit: 'ppm', warn: 900, danger: 1800,
    raw: { unit: 'RAW', warn: 1000, danger: 1500 },
  },
};

// Mức của một giá trị theo một bộ ngưỡng: 0 = bình thường, 1 = cảnh báo, 2 = nguy hiểm
function levelFor(value, t) {
  if (!t || typeof value !== 'number' || !Number.isFinite(value)) return 0;
  if (t.danger != null && value >= t.danger) return 2;
  if (value >= t.warn) return 1;
  return 0;
}

// Vùng trễ, phải khớp HYSTERESIS trong calibration.h: lên mức ngay khi chạm ngưỡng,
// chỉ hạ mức khi giá trị giảm dưới ngưỡng × (1 − HYSTERESIS). Tránh ghi cảnh báo lặp lại
// khi giá trị dao động quanh ngưỡng (ví dụ CO2 999 -> 1003 -> 998 ...).
const HYSTERESIS = 0.10;

function levelWithHysteresis(value, t, prev = 0, h = HYSTERESIS) {
  if (!t || typeof value !== 'number' || !Number.isFinite(value)) return 0;
  if (t.danger != null && (value >= t.danger || (prev === 2 && value >= t.danger * (1 - h)))) return 2;
  if (value >= t.warn || (prev >= 1 && value >= t.warn * (1 - h))) return 1;
  return 0;
}

module.exports = { THRESHOLDS, HYSTERESIS, levelFor, levelWithHysteresis };
