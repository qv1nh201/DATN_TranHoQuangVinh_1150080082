// Báo cáo theo ngày và so sánh hai khoảng thời gian (07/12/2026).
//
// Cách tính: SQL gộp số đo theo từng PHÚT (trung bình mV, nhiệt độ, độ ẩm) rồi JavaScript quy đổi
// mV -> ppm bằng sensors.derive cho từng phút và gộp theo NGÀY giờ Việt Nam. Không quy đổi trung bình
// mV của cả ngày vì đường cong ppm phi tuyến (trung bình của ppm ≠ ppm của trung bình mV).
// Loại khỏi thống kê: số đo lúc làm nóng, mẫu DHT22 lỗi (0 °C và 0 % cùng lúc), số đo AI đánh dấu
// là lỗi cảm biến (open_circuit, out_of_range, electrical) để một lần lỏng dây không làm sai trung bình.
const { derive } = require('./sensors');

const VN = 7 * 3600000;
const FAULTS = "N'open_circuit', N'out_of_range', N'electrical'";
const dayOf = (d) => new Date(d.getTime() + VN).toISOString().slice(0, 10);
const r1 = (v) => (v == null ? null : Math.round(v * 10) / 10);

// 'YYYY-MM-DD' (giờ VN) -> khoảng [from, to)
function dayRange(fromDay, toDay) {
  const ok = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s || '') && !Number.isNaN(new Date(`${s}T00:00:00+07:00`).getTime());
  if (!ok(fromDay) || !ok(toDay)) return null;
  const from = new Date(`${fromDay}T00:00:00+07:00`), to = new Date(new Date(`${toDay}T00:00:00+07:00`).getTime() + 86400000);
  return to > from ? { from, to, days: Math.round((to - from) / 86400000) } : null;
}

function emptyDay(date) {
  return { date, minutes: 0, samples: 0, t: [], h: [], co2: [], lpg: [], good: 0, iaqN: 0,
    alerts: { warn: 0, danger: 0, suspect: 0, acked: 0 }, anomalies: {} };
}

async function dailyReport(db, deviceId, from, to) {
  const devRows = await db.query('SELECT r0_mq2, r0_mq135 FROM dbo.devices WHERE id = @id', { id: deviceId });
  const dev = devRows[0] || {};
  const p = { id: deviceId, from: [db.sql.DateTimeOffset, from], to: [db.sql.DateTimeOffset, to] };
  const minutes = await db.query(
    `SELECT DATEADD(MINUTE, DATEDIFF(MINUTE, '2020-01-01', CAST(SWITCHOFFSET(created_at, '+00:00') AS DATETIME2)), CAST('2020-01-01' AS DATETIME2)) AS m,
            COUNT(*) AS n,
            AVG(CASE WHEN NOT (temperature = 0 AND humidity = 0) THEN temperature END) AS temperature,
            AVG(CASE WHEN NOT (temperature = 0 AND humidity = 0) THEN humidity END) AS humidity,
            AVG(CASE WHEN warming_up = 0 AND (anomaly IS NULL OR anomaly NOT IN (${FAULTS})) THEN CAST(mq2_mv AS FLOAT) END) AS mq2_mv,
            AVG(CASE WHEN warming_up = 0 AND (anomaly IS NULL OR anomaly NOT IN (${FAULTS})) THEN CAST(mq135_mv AS FLOAT) END) AS mq135_mv
       FROM dbo.sensor_readings
      WHERE device_id = @id AND created_at >= @from AND created_at < @to
      GROUP BY DATEDIFF(MINUTE, '2020-01-01', CAST(SWITCHOFFSET(created_at, '+00:00') AS DATETIME2))`, p);
  const alerts = await db.query(
    `SELECT level, CAST(suspect AS INT) AS suspect, CASE WHEN ack_at IS NULL THEN 0 ELSE 1 END AS acked, created_at
       FROM dbo.alerts WHERE device_id = @id AND created_at >= @from AND created_at < @to`, p);
  const anomalies = await db.query(
    `SELECT anomaly, created_at FROM dbo.sensor_readings
      WHERE device_id = @id AND created_at >= @from AND created_at < @to AND anomaly IS NOT NULL`, p);

  const days = new Map();
  for (let t = from.getTime(); t < to.getTime(); t += 86400000) { const d = dayOf(new Date(t)); days.set(d, emptyDay(d)); }
  const get = (d) => days.get(dayOf(d)) || (() => { const x = emptyDay(dayOf(d)); days.set(x.date, x); return x; })();

  for (const row of minutes) {
    // m là thời điểm UTC không kèm múi giờ (DATETIME2) -> tedious trả về Date đúng mốc UTC
    const day = get(row.m);
    day.minutes++; day.samples += row.n;
    if (row.temperature != null) day.t.push(row.temperature);
    if (row.humidity != null) day.h.push(row.humidity);
    const dv = derive({ mq2_mv: row.mq2_mv == null ? null : Math.round(row.mq2_mv), mq135_mv: row.mq135_mv == null ? null : Math.round(row.mq135_mv) }, dev);
    if (dv.co2_ppm != null) { day.co2.push(dv.co2_ppm); day.iaqN++; if (dv.iaq_level === 'Tốt') day.good++; }
    if (dv.lpg_ppm != null) day.lpg.push(dv.lpg_ppm);
  }
  for (const a of alerts) {
    const day = get(a.created_at);
    day.alerts[a.level === 2 ? 'danger' : 'warn']++;
    day.alerts.suspect += a.suspect; day.alerts.acked += a.acked;
  }
  for (const a of anomalies) { const day = get(a.created_at); day.anomalies[a.anomaly] = (day.anomalies[a.anomaly] || 0) + 1; }

  return [...days.values()].sort((a, b) => a.date.localeCompare(b.date)).map(finish);
}

const avg = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : null);
const max = (a) => (a.length ? Math.max(...a) : null);
const min = (a) => (a.length ? Math.min(...a) : null);

function finish(d) {
  return {
    date: d.date, hours: r1(d.minutes / 60), samples: d.samples,
    temperature: { avg: r1(avg(d.t)), min: r1(min(d.t)), max: r1(max(d.t)) },
    humidity: { avg: r1(avg(d.h)), min: r1(min(d.h)), max: r1(max(d.h)) },
    co2_ppm: { avg: d.co2.length ? Math.round(avg(d.co2)) : null, max: max(d.co2) },
    lpg_ppm: { avg: d.lpg.length ? Math.round(avg(d.lpg)) : null, max: max(d.lpg) },
    iaq_good_pct: d.iaqN ? r1((d.good / d.iaqN) * 100) : null,
    alerts: d.alerts, anomalies: d.anomalies,
    _raw: { t: d.t, h: d.h, co2: d.co2, lpg: d.lpg, good: d.good, iaqN: d.iaqN },
  };
}

// Gộp nhiều ngày thành một dòng tổng (để so sánh hai khoảng)
function summarize(days) {
  const all = (k) => days.flatMap((d) => d._raw[k]);
  const sum = (f) => days.reduce((s, d) => s + f(d), 0);
  const good = sum((d) => d._raw.good), n = sum((d) => d._raw.iaqN);
  const anomalies = {};
  for (const d of days) for (const [k, v] of Object.entries(d.anomalies)) anomalies[k] = (anomalies[k] || 0) + v;
  const t = all('t'), h = all('h'), co2 = all('co2'), lpg = all('lpg');
  return {
    days: days.length, hours: r1(sum((d) => d.hours)), samples: sum((d) => d.samples),
    temperature: { avg: r1(avg(t)), min: r1(min(t)), max: r1(max(t)) },
    humidity: { avg: r1(avg(h)), min: r1(min(h)), max: r1(max(h)) },
    co2_ppm: { avg: co2.length ? Math.round(avg(co2)) : null, max: max(co2) },
    lpg_ppm: { avg: lpg.length ? Math.round(avg(lpg)) : null, max: max(lpg) },
    iaq_good_pct: n ? r1((good / n) * 100) : null,
    alerts: {
      warn: sum((d) => d.alerts.warn), danger: sum((d) => d.alerts.danger),
      suspect: sum((d) => d.alerts.suspect), acked: sum((d) => d.alerts.acked),
    },
    anomalies,
  };
}

const strip = (days) => days.map(({ _raw, ...rest }) => rest);

module.exports = { dailyReport, summarize, strip, dayRange, dayOf };
