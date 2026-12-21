// Đánh giá định lượng hệ thống từ dữ liệu trong CSDL (Chương 3). Phép tính ở evaluation.js.
//
// Chạy:  npm run -s evaluate                 (in kết quả ra màn hình)
//        npm run -s evaluate -- --write      (in và cập nhật mục "Đánh giá định lượng" trong docs/ket-qua-m6.md)
// Tùy chọn: --device 1   --from "2026-11-13 16:00"   --to "2026-11-14 17:00"   (giờ Việt Nam)
// Chỉ dùng số đo ESP32 gửi trực tiếp (source = 'device'), không dùng dữ liệu nhập từ file.
const fs = require('fs');
const path = require('path');
const db = require('./db');
const E = require('../evaluation');
const { toVnString, parseVnTime } = require('../datafile');
const { THRESHOLDS } = require('../thresholds');

const DOC = path.join(__dirname, '..', 'docs', 'ket-qua-m6.md');
const BEGIN = '<!-- DANH_GIA_DINH_LUONG:BAT_DAU (tự sinh bởi npm run -s evaluate -- --write, đừng sửa tay) -->';
const END = '<!-- DANH_GIA_DINH_LUONG:KET_THUC -->';

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : def;
}
const nf = (d) => new Intl.NumberFormat('vi-VN', { minimumFractionDigits: d, maximumFractionDigits: d });
const fmt = (v, d = 0) => (v === null || v === undefined || Number.isNaN(v) ? '–' : nf(d).format(v));
const pct = (v, d = 2) => `${fmt(v * 100, d)} %`;
const t16 = (d) => toVnString(d).slice(0, 16);

async function spaceUsed(table) {
  const r = (await db.query(`EXEC sp_spaceused N'dbo.${table}'`))[0];
  const kb = (s) => parseInt(String(s).replace(/\D/g, ''), 10) || 0;
  return { rows: parseInt(r.rows, 10), reserved_kb: kb(r.reserved), data_kb: kb(r.data), index_kb: kb(r.index_size) };
}

async function main() {
  db.checkDbEnv();
  const deviceId = parseInt(arg('device', '1'), 10);
  const from = arg('from') ? parseVnTime(arg('from')) : null;
  const to = arg('to') ? parseVnTime(arg('to')) : null;
  if ((arg('from') && !from) || (arg('to') && !to)) throw new Error('--from/--to dạng "YYYY-MM-DD HH:mm" (giờ Việt Nam)');

  try {
    const device = (await db.query('SELECT id, name, r0_mq2, r0_mq135 FROM dbo.devices WHERE id = @id', { id: deviceId }))[0];
    if (!device) throw new Error(`Không có thiết bị ${deviceId}`);
    const range = { device: deviceId, from: [db.sql.DateTimeOffset, from], to: [db.sql.DateTimeOffset, to] };
    const rows = await db.query(
      `SELECT created_at, temperature, humidity, mq2_value, mq135_value, mq2_mv, mq135_mv, warming_up
       FROM dbo.sensor_readings
       WHERE device_id = @device AND source = N'device'
         AND (@from IS NULL OR created_at >= @from) AND (@to IS NULL OR created_at < @to)
       ORDER BY created_at`, range);
    if (rows.length < 2) throw new Error('Không đủ dữ liệu');
    const alerts = await db.query(
      `SELECT metric, level, COUNT(*) AS n FROM dbo.alerts
       WHERE device_id = @device AND (@from IS NULL OR created_at >= @from) AND (@to IS NULL OR created_at < @to)
       GROUP BY metric, level ORDER BY metric, level`, range);
    const space = { readings: await spaceUsed('sensor_readings'), alerts: await spaceUsed('alerts') };

    // ---- Tính ----
    const runs = E.splitRuns(rows).map((r) => ({ ...r, tx: E.transmission(r.rows) }));
    const totalSamples = runs.reduce((s, r) => s + r.tx.samples, 0);
    const totalExpected = runs.reduce((s, r) => s + r.tx.expected, 0);
    const totalHours = runs.reduce((s, r) => s + r.tx.duration_h, 0);
    const lostEvents = runs.reduce((s, r) => s + r.tx.lost_events, 0);
    const lostSeconds = runs.reduce((s, r) => s + r.tx.lost_seconds, 0);
    const outages = runs.flatMap((r) => r.tx.outages);
    const longest = runs.reduce((a, b) => (b.tx.duration_h > a.tx.duration_h ? b : a));
    const noise = E.noise(rows);
    const health = E.sensorHealth(rows);
    const iaq = E.iaqDistribution(rows, device);
    const bytesPerRow = (space.readings.reserved_kb * 1024) / Math.max(1, space.readings.rows);
    const rowsPerDay = 86400 / E.PERIOD_S;
    const mbPerDay = (bytesPerRow * rowsPerDay) / 1048576;

    // ---- Markdown ----
    const L = [];
    L.push(BEGIN);
    L.push('## 7. Đánh giá định lượng');
    L.push('');
    L.push(`Cập nhật ${t16(new Date())} · thiết bị ${device.id} (${device.name}) · dữ liệu ${t16(rows[0].created_at)} → ${t16(rows[rows.length - 1].created_at)} · chỉ số đo gửi trực tiếp từ ESP32.`);
    L.push(`Quy ước: chu kỳ thiết kế ${E.PERIOD_S} s; khoảng cách > ${fmt(E.PERIOD_S * 1.5, 1)} s là mất gói; > ${E.OUTAGE_S} s là gián đoạn; > ${E.SPLIT_S / 60} phút là hệ thống được tắt có chủ đích (tách đợt, không tính lỗi). Chu kỳ TB, độ lệch, P95, P99 chỉ tính trên khoảng cách ≤ ${E.OUTAGE_S} s (độ đều khi đang chạy); gián đoạn liệt kê riêng.`);
    L.push('');
    L.push('### 7.1. Độ tin cậy truyền dữ liệu');
    L.push('');
    L.push('| Đợt | Từ | Đến | Thời lượng (giờ) | Mẫu nhận / lý thuyết | Tỉ lệ nhận | Chu kỳ TB ± độ lệch (s) | P95 (s) | Trống dài nhất (s) | Mất gói (lần · giây) | Gián đoạn > 60 s |');
    L.push('|---|---|---|---|---|---|---|---|---|---|---|');
    runs.forEach((r, i) => {
      const x = r.tx;
      L.push(`| ${i + 1} | ${t16(r.start)} | ${t16(r.end)} | ${fmt(x.duration_h, 1)} | ${fmt(x.samples)} / ${fmt(x.expected)} | ${pct(x.coverage)} | ${fmt(x.interval_mean, 3)} ± ${fmt(x.interval_std, 3)} | ${fmt(x.interval_p95, 2)} | ${fmt(x.interval_max, 1)} | ${fmt(x.lost_events)} · ${fmt(x.lost_seconds, 0)} | ${fmt(x.outages.length)} |`);
    });
    L.push(`| **Tổng** | | | **${fmt(totalHours, 1)}** | **${fmt(totalSamples)} / ${fmt(totalExpected)}** | **${pct(totalSamples / totalExpected)}** | | | | **${fmt(lostEvents)} · ${fmt(lostSeconds, 0)}** | **${fmt(outages.length)}** |`);
    L.push('');
    L.push(`Đợt dài nhất (${fmt(longest.tx.duration_h, 1)} giờ liên tục): nhận ${pct(longest.tx.coverage)} số mẫu, chu kỳ ${fmt(longest.tx.interval_mean, 3)} ± ${fmt(longest.tx.interval_std, 3)} s, P99 ${fmt(longest.tx.interval_p99, 2)} s, mất ${fmt(longest.tx.lost_seconds, 0)} s dữ liệu (${pct(longest.tx.lost_seconds / (longest.tx.duration_h * 3600))} thời gian).`);
    if (outages.length) {
      L.push('');
      L.push('Các lần gián đoạn > 60 s:');
      L.push('');
      L.push('| Lúc | Thời gian (s) | Phân loại (theo cờ làm nóng của mẫu kế tiếp) |');
      L.push('|---|---|---|');
      for (const o of outages) L.push(`| ${toVnString(o.at)} | ${fmt(o.seconds, 1)} | ${o.kind} |`);
    }
    L.push('');
    L.push('### 7.2. Nhiễu đo (độ lệch chuẩn trong từng phút)');
    L.push('');
    L.push('Trong 1 phút, không khí gần như không đổi nên dao động chủ yếu là nhiễu đo. Bỏ mẫu đang làm nóng và mẫu DHT22 lỗi.');
    L.push('');
    L.push('| Đại lượng | Số phút | Trung vị | P90 |');
    L.push('|---|---|---|---|');
    for (const [k, label, unit, d] of [['temperature', 'Nhiệt độ', '°C', 3], ['humidity', 'Độ ẩm', '%RH', 3], ['mq2_mv', 'MQ-2', 'mV', 2], ['mq135_mv', 'MQ-135', 'mV', 2]]) {
      const n = noise[k];
      L.push(`| ${label} (${unit}) | ${fmt(n.minutes)} | ${fmt(n.median, d)} | ${fmt(n.p90, d)} |`);
    }
    L.push('');
    L.push('Lưu ý: dữ liệu trước 15/11/2026 16:03 dùng firmware đọc ADC một lần (chưa lọc trung vị), nên nhiễu MQ của toàn bộ dữ liệu cao hơn nhiễu của firmware hiện tại (xem mục 3, 0b).');
    L.push('');
    L.push('### 7.3. Sự cố cảm biến và khởi động');
    L.push('');
    L.push('| Chỉ tiêu | Giá trị |');
    L.push('|---|---|');
    L.push(`| Mẫu DHT22 lỗi (0 °C và 0 % cùng lúc) | ${fmt(health.dht_errors)} (${pct(health.dht_error_rate)}) |`);
    L.push(`| Số lần làm nóng (khởi động do cấp điện) | ${fmt(health.warmup_episodes)} lần, ${fmt(health.warmup_samples)} mẫu |`);
    L.push(`| Mẫu MQ chạm trần ADC (≥ 2450 mV) | ${fmt(health.adc_saturated)} |`);
    L.push('');
    L.push('### 7.4. Cảnh báo đã ghi');
    L.push('');
    if (alerts.length) {
      L.push('| Chỉ số | Mức | Số lần |');
      L.push('|---|---|---|');
      for (const a of alerts) L.push(`| ${THRESHOLDS[a.metric].label} | ${a.level === 2 ? 'Nguy hiểm' : 'Cảnh báo'} | ${fmt(a.n)} |`);
    } else L.push('Không có cảnh báo trong khoảng này.');
    L.push('');
    L.push('### 7.5. Phân bố chất lượng không khí (theo R0 hiện tại)');
    L.push('');
    L.push(`R0: MQ-2 = ${fmt(device.r0_mq2, 4)}, MQ-135 = ${fmt(device.r0_mq135, 4)}. Tính lại cho toàn bộ ${fmt(iaq.total)} mẫu (bỏ mẫu làm nóng), nên dữ liệu trước ngày hiệu chuẩn cũng theo R0 này.`);
    L.push('');
    L.push('| Mức IAQ | Số mẫu | Tỉ lệ thời gian |');
    L.push('|---|---|---|');
    for (const l of iaq.levels) L.push(`| ${l.level} | ${fmt(l.n)} | ${pct(l.share, 1)} |`);
    L.push('');
    L.push('### 7.6. Dung lượng lưu trữ (SQL Server)');
    L.push('');
    L.push('| Bảng | Số dòng | Dung lượng (KB) | Byte / dòng |');
    L.push('|---|---|---|---|');
    L.push(`| sensor_readings | ${fmt(space.readings.rows)} | ${fmt(space.readings.reserved_kb)} | ${fmt(bytesPerRow, 0)} |`);
    L.push(`| alerts | ${fmt(space.alerts.rows)} | ${fmt(space.alerts.reserved_kb)} | ${fmt((space.alerts.reserved_kb * 1024) / Math.max(1, space.alerts.rows), 0)} |`);
    L.push('');
    L.push(`Ước tính một thiết bị gửi ${E.PERIOD_S} s/lần: ${fmt(rowsPerDay)} dòng/ngày ≈ ${fmt(mbPerDay, 1)} MB/ngày ≈ ${fmt(mbPerDay * 365 / 1024, 2)} GB/năm (gồm chỉ mục).`);
    L.push(END);
    const md = L.join('\n');

    console.log(md.split('\n').filter((l) => !l.startsWith('<!--')).join('\n'));

    if (process.argv.includes('--write')) {
      let doc = fs.readFileSync(DOC, 'utf8');
      const a = doc.indexOf(BEGIN.slice(0, 30));
      const b = doc.indexOf(END);
      doc = a >= 0 && b > a ? doc.slice(0, a) + md + doc.slice(b + END.length) : `${doc.trimEnd()}\n\n${md}\n`;
      fs.writeFileSync(DOC, doc);
      console.log(`\nĐã cập nhật ${path.relative(process.cwd(), DOC)}`);
    }
  } finally {
    await db.close();
  }
}

main().catch((err) => {
  console.error('Lỗi đánh giá:', err.message);
  process.exit(1);
});
