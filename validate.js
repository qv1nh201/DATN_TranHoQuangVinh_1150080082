// Kiểm tra một số đo cảm biến. Dùng chung cho API ESP32 gửi lên (server.js) và nhập file (datafile.js),
// để dữ liệu vào CSDL bằng đường nào cũng theo cùng một quy tắc.
// Khoảng hợp lệ theo phần cứng: DHT22 đo -40..80 °C, 0..100 %RH; ADC 12 bit của ESP32-C3 cho 0..4095.
const RANGES = {
  temperature: { min: -40, max: 80, integer: false },
  humidity:    { min: 0,   max: 100, integer: false },
  mq2_value:   { min: 0,   max: 4095, integer: true },
  mq135_value: { min: 0,   max: 4095, integer: true },
};
// Trường không bắt buộc (firmware từ M3 mới gửi): điện áp mV tại chân ADC và cờ làm nóng
const OPTIONAL_MV = ['mq2_mv', 'mq135_mv'];

function validateReading(body) {
  const errors = [];
  const data = {};
  const deviceId = body.device_id === undefined ? 1 : body.device_id;
  if (!Number.isInteger(deviceId) || deviceId < 1) errors.push('device_id phải là số nguyên dương');
  data.device_id = deviceId;

  for (const [field, r] of Object.entries(RANGES)) {
    const v = body[field];
    // DHT22 lỗi: chỉ nhận cặp null tường minh, vẫn kiểm tra hai kênh MQ.
    if ((field === 'temperature' || field === 'humidity') &&
        body.temperature === null && body.humidity === null) {
      data[field] = null;
      continue;
    }
    if (typeof v !== 'number' || !Number.isFinite(v)) errors.push(`${field} thiếu hoặc không phải số`);
    else if (r.integer && !Number.isInteger(v)) errors.push(`${field} phải là số nguyên`);
    else if (v < r.min || v > r.max) errors.push(`${field} ngoài khoảng ${r.min}..${r.max}`);
    data[field] = v;
  }
  for (const field of OPTIONAL_MV) {
    const v = body[field];
    if (v === undefined || v === null) { data[field] = null; continue; }
    if (!Number.isInteger(v) || v < 0 || v > 3300) errors.push(`${field} phải là số nguyên 0..3300 (mV)`);
    data[field] = v;
  }
  if (body.warming_up !== undefined && typeof body.warming_up !== 'boolean') errors.push('warming_up phải là true/false');
  data.warming_up = body.warming_up === true;
  return { errors, data };
}

module.exports = { RANGES, OPTIONAL_MV, validateReading };
