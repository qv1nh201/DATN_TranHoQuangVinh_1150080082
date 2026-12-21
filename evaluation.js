// Đánh giá định lượng hệ thống từ dữ liệu đã ghi (dùng cho Chương 3).
// Chỉ có phép tính, không đụng CSDL -> kiểm thử được bằng test/evaluation.test.js. Đọc CSDL: db/evaluate.js.
//
// Quy ước:
// - Chu kỳ gửi thiết kế: 3 s. Một khoảng cách > 1,5 chu kỳ (4,5 s) được tính là MẤT GÓI.
// - Khoảng cách > 60 s là GIÁN ĐOẠN (khởi động lại, mất điện, mất Wi-Fi...).
// - Khoảng cách > 10 phút: coi là hệ thống được TẮT CÓ CHỦ ĐÍCH (tắt server / rút mạch), tách thành ĐỢT
//   chạy riêng, không tính vào mất gói. Nhờ vậy các lần tắt máy để nghỉ không bị tính là lỗi.
const { derive, IAQ_BANDS } = require('./sensors');

const PERIOD_S = 3;
const LOST_FACTOR = 1.5;
const OUTAGE_S = 60;
const SPLIT_S = 600;

function quantile(sorted, q) {
  if (!sorted.length) return null;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}
function meanStd(a) {
  if (!a.length) return { mean: null, std: null };
  const mean = a.reduce((s, v) => s + v, 0) / a.length;
  const std = a.length > 1 ? Math.sqrt(a.reduce((s, v) => s + (v - mean) ** 2, 0) / (a.length - 1)) : 0;
  return { mean, std };
}

// rows sắp theo thời gian -> các đợt chạy liên tục [{ start, end, rows }]
function splitRuns(rows, splitS = SPLIT_S) {
  const runs = [];
  let cur = null;
  for (const r of rows) {
    const t = r.created_at.getTime();
    if (!cur || t - cur.last > splitS * 1000) {
      cur = { rows: [], last: t };
      runs.push(cur);
    }
    cur.rows.push(r);
    cur.last = t;
  }
  return runs.map((r) => ({ start: r.rows[0].created_at, end: r.rows[r.rows.length - 1].created_at, rows: r.rows }));
}

// Độ tin cậy truyền dữ liệu của một đợt
function transmission(rows, { periodS = PERIOD_S } = {}) {
  const gaps = [];
  const outages = [];
  for (let i = 1; i < rows.length; i++) {
    const g = (rows[i].created_at - rows[i - 1].created_at) / 1000;
    gaps.push(g);
    if (g > OUTAGE_S) {
      outages.push({
        at: rows[i - 1].created_at, seconds: g,
        // Mẫu đầu tiên sau gián đoạn đang làm nóng => chip khởi động do cấp điện (mất điện / rút nguồn)
        kind: rows[i].warming_up ? 'mất điện (khởi động nguội)' : 'gián đoạn (mất mạng / khởi động lại)',
      });
    }
  }
  // Độ đều của chu kỳ (jitter) chỉ tính trên khoảng cách bình thường (≤ 60 s): một lần gián đoạn
  // vài trăm giây làm độ lệch chuẩn tăng gấp chục lần, che mất độ đều thật. Gián đoạn được liệt kê riêng.
  const normal = gaps.filter((g) => g <= OUTAGE_S);
  const sorted = [...normal].sort((a, b) => a - b);
  const { mean, std } = meanStd(normal);
  const lost = gaps.filter((g) => g > periodS * LOST_FACTOR);
  const durationS = rows.length > 1 ? (rows[rows.length - 1].created_at - rows[0].created_at) / 1000 : 0;
  const expected = Math.floor(durationS / periodS) + 1;
  return {
    samples: rows.length,
    expected,
    coverage: rows.length / expected,
    duration_h: durationS / 3600,
    interval_mean: mean, interval_std: std,
    interval_p50: quantile(sorted, 0.5), interval_p95: quantile(sorted, 0.95), interval_p99: quantile(sorted, 0.99),
    interval_max: gaps.length ? Math.max(...gaps) : null,
    lost_events: lost.length,
    lost_seconds: lost.reduce((s, g) => s + (g - periodS), 0),
    outages,
  };
}

// Nhiễu của từng đại lượng: độ lệch chuẩn trong mỗi phút (trong 1 phút không khí gần như không đổi,
// nên dao động chủ yếu là nhiễu đo), rồi lấy trung vị và phân vị 90 % qua các phút.
// Bỏ mẫu đang làm nóng và mẫu DHT22 lỗi (0 °C và 0 % cùng lúc).
function noise(rows, fields = ['temperature', 'humidity', 'mq2_mv', 'mq135_mv']) {
  const byMinute = new Map();
  for (const r of rows) {
    if (r.warming_up) continue;
    const k = Math.floor(r.created_at.getTime() / 60000);
    if (!byMinute.has(k)) byMinute.set(k, []);
    byMinute.get(k).push(r);
  }
  const out = {};
  for (const f of fields) {
    const stds = [];
    for (const list of byMinute.values()) {
      const vals = list.filter((r) => !(r.temperature === 0 && r.humidity === 0)).map((r) => r[f]).filter((v) => typeof v === 'number');
      if (vals.length >= 10) stds.push(meanStd(vals).std);
    }
    stds.sort((a, b) => a - b);
    out[f] = { minutes: stds.length, median: quantile(stds, 0.5), p90: quantile(stds, 0.9) };
  }
  return out;
}

// Các sự cố cảm biến / khởi động phát hiện được từ dữ liệu
function sensorHealth(rows) {
  let dhtErrors = 0, warmupSamples = 0, warmupEpisodes = 0, saturated = 0;
  let prevWarm = false;
  for (const r of rows) {
    if (r.temperature === 0 && r.humidity === 0) dhtErrors++;
    if (r.warming_up) { warmupSamples++; if (!prevWarm) warmupEpisodes++; }
    prevWarm = r.warming_up;
    if ((r.mq2_mv ?? 0) >= 2450 || (r.mq135_mv ?? 0) >= 2450) saturated++;
  }
  return { dht_errors: dhtErrors, dht_error_rate: rows.length ? dhtErrors / rows.length : 0, warmup_episodes: warmupEpisodes, warmup_samples: warmupSamples, adc_saturated: saturated };
}

// Phần trăm thời gian ở từng mức IAQ (theo R0 hiện tại của thiết bị), bỏ mẫu làm nóng
function iaqDistribution(rows, device) {
  const counts = new Map();
  let total = 0;
  for (const r of rows) {
    if (r.warming_up) continue;
    const d = derive(r, device);
    if (!d.iaq_level) continue;
    counts.set(d.iaq_level, (counts.get(d.iaq_level) || 0) + 1);
    total++;
  }
  // Đủ 6 mức theo thứ tự thang VN_AQI (mức không xuất hiện = 0 %)
  return { total, levels: IAQ_BANDS.map((b) => ({ level: b.level, n: counts.get(b.level) || 0, share: total ? (counts.get(b.level) || 0) / total : 0 })) };
}

module.exports = { PERIOD_S, OUTAGE_S, SPLIT_S, quantile, meanStd, splitRuns, transmission, noise, sensorHealth, iaqDistribution };
