// Hiệu chuẩn R0 cho MQ-2 và MQ-135 từ số đo trong KHÔNG KHÍ SẠCH.
//
// Điều kiện trước khi chạy:
//   1. Cảm biến đã được cấp điện liên tục ít nhất 24–48 giờ (nung lần đầu theo datasheet).
//   2. Đặt mạch ở nơi thông thoáng (gần cửa sổ mở / ngoài trời có mái che), không người hút thuốc,
//      không bếp gas, không xịt cồn/nước hoa, trong suốt khoảng thời gian lấy mẫu.
//   3. Firmware từ M3 trở lên (gửi mq2_mv, mq135_mv).
//
// Chạy:  npm run -s calibrate -- --minutes 10            (chỉ tính và in kết quả)
//        npm run -s calibrate -- --minutes 10 --yes      (tính và lưu R0 vào bảng devices)
// Tùy chọn: --device 1
const db = require('./db');
const { CIRCUIT, rsOverRl, r0FromCleanAirMq2, r0FromCleanAirMq135, CO2_OUTDOOR_PPM } = require('../sensors');

const MIN_SAMPLES = 60;       // ít nhất 3 phút dữ liệu (3 s/mẫu)
const MAX_CV_PERCENT = 5;     // độ dao động cho phép (hệ số biến thiên) để coi là ổn định

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : def;
}
const median = (a) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
function cvPercent(a) {
  const mean = a.reduce((s, v) => s + v, 0) / a.length;
  const sd = Math.sqrt(a.reduce((s, v) => s + (v - mean) ** 2, 0) / a.length);
  return (sd / mean) * 100;
}

async function main() {
  const minutes = parseInt(arg('minutes', '10'), 10);
  const deviceId = parseInt(arg('device', '1'), 10);
  const save = process.argv.includes('--yes');
  db.checkDbEnv();
  try {
    const rows = await db.query(
      `SELECT mq2_mv, mq135_mv FROM dbo.sensor_readings
       WHERE device_id = @device AND warming_up = 0 AND mq2_mv IS NOT NULL AND mq135_mv IS NOT NULL
         AND created_at >= DATEADD(MINUTE, -@minutes, SYSDATETIMEOFFSET())`,
      { device: deviceId, minutes }
    );
    console.log(`Thiết bị ${deviceId}: ${rows.length} mẫu hợp lệ trong ${minutes} phút gần nhất.`);
    if (rows.length < MIN_SAMPLES) {
      console.error(`Cần ít nhất ${MIN_SAMPLES} mẫu (firmware M3, không trong thời gian làm nóng). Dừng.`);
      process.exit(1);
    }
    const saturated = rows.filter((r) => r.mq2_mv >= CIRCUIT.adcMaxMv * 0.98 || r.mq135_mv >= CIRCUIT.adcMaxMv * 0.98);
    if (saturated.length) {
      console.error(`Có ${saturated.length} mẫu chạm giới hạn ADC (${CIRCUIT.adcMaxMv} mV): không khí không sạch hoặc mạch sai. Dừng.`);
      process.exit(1);
    }

    const result = {};
    for (const [name, field, toR0] of [['MQ-2', 'mq2_mv', r0FromCleanAirMq2], ['MQ-135', 'mq135_mv', r0FromCleanAirMq135]]) {
      const rs = rows.map((r) => rsOverRl(r[field])).filter((v) => v != null);
      const cv = cvPercent(rs);
      const rsMed = median(rs);
      result[name] = { rs_median: rsMed, cv_percent: cv, r0: toR0(rsMed), stable: cv <= MAX_CV_PERCENT };
    }
    console.table(Object.fromEntries(Object.entries(result).map(([k, v]) => [k, {
      'Rs/RL (trung vị)': Number(v.rs_median.toFixed(4)),
      'dao động %': Number(v.cv_percent.toFixed(2)),
      'R0 (đơn vị RL)': Number(v.r0.toFixed(4)),
      'ổn định': v.stable ? 'có' : 'KHÔNG',
    }])));
    console.log(`(MQ-135 hiệu chuẩn theo CO2 ngoài trời = ${CO2_OUTDOOR_PPM} ppm; MQ-2 theo Rs/R0 không khí sạch = 9.83)`);

    const unstable = Object.values(result).some((v) => !v.stable);
    if (unstable) console.warn(`⚠️ Dao động > ${MAX_CV_PERCENT}%: cảm biến chưa ổn định hoặc không khí thay đổi. Nên đo lại.`);

    console.log('\nDán vào IoT/IoTAirQuality/include/calibration.h rồi nạp lại firmware:');
    console.log(`const float R0_MQ2   = ${result['MQ-2'].r0.toFixed(4)}f;`);
    console.log(`const float R0_MQ135 = ${result['MQ-135'].r0.toFixed(4)}f;`);

    if (!save) {
      console.log('\nChưa lưu vào DB. Chạy lại với --yes để lưu.');
    } else if (unstable) {
      console.error('\nKhông lưu vì dữ liệu chưa ổn định.');
      process.exit(1);
    } else {
      await db.query(
        'UPDATE dbo.devices SET r0_mq2 = @r0mq2, r0_mq135 = @r0mq135, calibrated_at = SYSDATETIMEOFFSET() WHERE id = @device',
        { r0mq2: result['MQ-2'].r0, r0mq135: result['MQ-135'].r0, device: deviceId }
      );
      console.log(`\nĐã lưu R0 cho thiết bị ${deviceId}.`);
    }
  } finally {
    await db.close();
  }
}

main().catch((err) => {
  console.error('Lỗi hiệu chuẩn:', err.message);
  process.exit(1);
});
