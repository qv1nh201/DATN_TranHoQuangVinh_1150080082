// Huấn luyện và đánh giá AI phát hiện bất thường (anomaly.js) từ dữ liệu thật trong SQL Server.
//
// Chạy:  npm run -s ai:train                 (huấn luyện, lưu models/anomaly-model.json, in đánh giá)
//        npm run -s ai:train -- --write      (thêm: ghi nhãn anomaly vào sensor_readings và đánh dấu
//                                              alerts.suspect cho cảnh báo sinh ra từ số đo lỗi)
//        npm run -s ai:train -- --eval       (chỉ đánh giá mô hình đang lưu, không huấn luyện lại)
// Tùy chọn: --device 1
const fs = require('fs');
const path = require('path');
const db = require('./db');
const { derive } = require('../sensors');
const AI = require('../anomaly');

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : d; };
const flag = (n) => process.argv.includes(`--${n}`);

// Các sự kiện đã biết, kiểm tra thủ công từ dữ liệu (giờ VN). expect: fault = phải bị nhận là lỗi;
// real = khí thật, KHÔNG được coi là lỗi (cảnh báo gas phải giữ nguyên).
const KNOWN = [
  { name: 'Hở mạch MQ-135 03/12 19:28', from: '2026-12-03T19:28:00+07:00', to: '2026-12-03T19:31:00+07:00', expect: 'fault' },
  { name: 'Nhiễu 1300 mV 05/12 22:22', from: '2026-12-05T22:22:00+07:00', to: '2026-12-05T22:24:00+07:00', expect: 'fault' },
  { name: 'Nhiễu ngược chiều 06/12 14:02', from: '2026-12-06T14:02:00+07:00', to: '2026-12-06T14:03:00+07:00', expect: 'fault' },
  { name: 'Nhiễu 1300 mV 06/12 15:23–15:32', from: '2026-12-06T15:23:00+07:00', to: '2026-12-06T15:33:00+07:00', expect: 'fault' },
  { name: 'Thử xả gas thật 15/11 17:28', from: '2026-11-15T17:27:00+07:00', to: '2026-11-15T17:35:00+07:00', expect: 'real' },
];

async function loadRows(deviceId) {
  const dev = (await db.query('SELECT r0_mq2, r0_mq135 FROM dbo.devices WHERE id = @id', { id: deviceId }))[0];
  if (!dev) throw new Error(`Không có thiết bị ${deviceId}`);
  const rows = await db.query(
    `SELECT id, device_id, temperature, humidity, mq2_mv, mq135_mv, CAST(warming_up AS INT) AS warming_up, created_at
       FROM dbo.sensor_readings WHERE device_id = @id AND source = N'device' ORDER BY created_at, id`, { id: deviceId });
  const co2 = new Map();
  for (const r of rows) { r.warming_up = r.warming_up === 1; co2.set(r, derive(r, dev).co2_ppm); }
  return { rows, co2Of: (r) => co2.get(r) };
}

async function main() {
  const deviceId = parseInt(arg('device', '1'), 10);
  const t0 = Date.now();
  const { rows, co2Of } = await loadRows(deviceId);
  let model, info;
  if (flag('eval')) {   // chỉ đánh giá mô hình đang lưu (đang chạy trên server), không huấn luyện lại
    ({ info, model } = JSON.parse(fs.readFileSync(AI.MODEL_FILE, 'utf8')));
    const vn = new Date(info.trained_at).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour12: false });
    console.log(`Đánh giá mô hình đang lưu: huấn luyện ${vn} từ ${info.samples} số đo, ${info.trees} cây, ngưỡng điểm ${info.threshold}`);
  } else {
    const X = AI.trainingSet(rows, co2Of);
    model = AI.trainForest(X);
    info = {
      trained_at: new Date().toISOString(), device_id: deviceId, samples: X.length,
      trees: model.trees.length, subsample: model.n, threshold: Number(model.threshold.toFixed(4)),
      features: AI.FEATURES,
    };
    fs.mkdirSync(path.dirname(AI.MODEL_FILE), { recursive: true });
    fs.writeFileSync(AI.MODEL_FILE, JSON.stringify({ info, model }));
    console.log(`Huấn luyện: ${X.length} số đo hợp lệ / ${rows.length}, ${info.trees} cây, mẫu con ${info.subsample}, ngưỡng điểm ${info.threshold}, ${Date.now() - t0} ms`);
    console.log(`Lưu mô hình: ${path.relative(process.cwd(), AI.MODEL_FILE)} (${(fs.statSync(AI.MODEL_FILE).size / 1024).toFixed(0)} KB)`);
  }

  // Chạy lại tuần tự như server nhận từng gói
  const res = AI.replay(rows, co2Of, model);
  const count = {};
  for (const x of res) if (x.anomaly) count[x.anomaly] = (count[x.anomaly] || 0) + 1;
  const flagged = res.filter((x) => x.anomaly).length;
  console.log(`\nKết quả trên toàn bộ ${res.length} số đo: ${flagged} bất thường (${((flagged / res.length) * 100).toFixed(2)} %)`);
  for (const [k, v] of Object.entries(count)) console.log(`  ${k.padEnd(13)} ${String(v).padStart(5)}  ${AI.LABELS[k]}`);

  console.log('\nĐánh giá trên các sự kiện đã biết:');
  let pass = 0;
  for (const ev of KNOWN) {
    const a = new Date(ev.from), b = new Date(ev.to);
    const seg = res.filter((x) => x.r.created_at >= a && x.r.created_at < b);
    const faults = seg.filter((x) => x.fault), gas = seg.filter((x) => x.anomaly === 'gas_event');
    const ok = ev.expect === 'fault' ? faults.length > 0 : faults.length === 0;
    if (ok) pass++;
    console.log(`  ${ok ? 'ĐÚNG' : 'SAI '}  ${ev.name}: ${seg.length} số đo, ${faults.length} bị coi là lỗi, ${gas.length} là sự kiện khí` +
      (faults.length ? ` [${[...new Set(faults.map((x) => x.anomaly))].join(', ')}]` : ''));
  }
  console.log(`  => ${pass}/${KNOWN.length} sự kiện đúng`);

  // Cảnh báo CO2 trong CSDL sinh ra từ số đo mà AI khẳng định là lỗi
  const byId = new Map(res.map((x) => [String(x.r.id), x]));
  const alerts = await db.query('SELECT id, reading_id, metric FROM dbo.alerts WHERE device_id = @id', { id: deviceId });
  const susp = alerts.filter((al) => byId.get(String(al.reading_id))?.fault);   // chỉ lỗi cảm biến, như server
  const co2Fake = susp.filter((al) => al.metric === 'mq135_value' && byId.get(String(al.reading_id)).fault);
  console.log(`\nCảnh báo đã lưu: ${alerts.length}; gắn cờ nghi ngờ: ${susp.length} (CO2 do lỗi cảm biến: ${co2Fake.length})`);

  if (flag('write')) {
    await db.query('UPDATE dbo.sensor_readings SET anomaly = NULL, anomaly_score = NULL WHERE device_id = @id AND anomaly IS NOT NULL', { id: deviceId });
    const hits = res.filter((x) => x.anomaly);
    for (let i = 0; i < hits.length; i += 200) {
      const part = hits.slice(i, i + 200);
      const params = {}; const vals = [];
      part.forEach((x, j) => { params[`i${j}`] = [db.sql.BigInt, x.r.id]; params[`a${j}`] = x.anomaly; params[`s${j}`] = [db.sql.Float, x.score]; vals.push(`(@i${j}, @a${j}, @s${j})`); });
      await db.query(`UPDATE r SET anomaly = v.a, anomaly_score = v.s FROM dbo.sensor_readings r
        JOIN (VALUES ${vals.join(',')}) v(id, a, s) ON r.id = v.id`, params);
    }
    await db.query('UPDATE dbo.alerts SET suspect = 0 WHERE device_id = @id', { id: deviceId });
    for (let i = 0; i < susp.length; i += 500) {
      const ids = susp.slice(i, i + 500).map((al) => Number(al.id)).join(',');
      await db.query(`UPDATE dbo.alerts SET suspect = 1 WHERE id IN (${ids})`);
    }
    console.log(`Đã ghi nhãn cho ${hits.length} số đo và ${susp.length} cảnh báo.`);
  }
  await db.close?.();
}

main().catch((e) => { console.error(e.message); process.exit(1); });
