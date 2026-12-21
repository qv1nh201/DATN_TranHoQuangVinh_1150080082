// AI phát hiện bất thường trong số đo cảm biến (07/12/2026).
//
// Vấn đề thực tế: mạch trên testboard đôi khi lỏng dây, tín hiệu MQ-135 rơi về 0 mV rồi bật lên
// ~1300 mV (= "24,5 triệu ppm"), tạo cảnh báo CO2 và tin Telegram giả (06/12/2026 14:02, 15:29).
// Ngược lại, khi thử xả gas (15/11/2026 17:28) MQ-2 cũng tăng vọt nhưng đó là khí THẬT.
// Mô-đun này phân biệt hai trường hợp bằng hai tầng:
//
// 1) Luật sàng lọc tín hiệu: 0 mV nghi mất kết nối, CO2 > 40.000 ppm cần xác minh.
// 2) Học máy không giám sát: Isolation Forest (Liu, Ting & Zhou, 2008) học "dáng" của số đo bình thường
//    từ dữ liệu thật trong CSDL, không cần gán nhãn. Mỗi số đo được mô tả bằng 6 đặc trưng so với
//    cửa sổ 20 số đo gần nhất; điểm càng gần 1 càng bất thường. Ngưỡng = phân vị 99,5 % điểm của
//    dữ liệu huấn luyện. Sau đó phân loại dáng bất thường: chỉ MQ-2 tăng, MQ-135 đứng yên -> sự kiện
//    khí thật; hai cảm biến nhảy NGƯỢC chiều cùng lúc -> nhiễu điện (dùng chung dây GND).
//
// Nguyên tắc an toàn: AI KHÔNG BAO GIỜ chặn cảnh báo gas. Giữ mức CO2 cũ khi MQ-135 mất tín hiệu; trường hợp còn lại chỉ gắn nhãn "nghi nhiễu" để người dùng tự xét.

const fs = require('fs');
const path = require('path');

const WINDOW = 20;
const CO2_MAX_PPM = 40000;
const MODEL_FILE = path.join(__dirname, 'models', 'anomaly-model.json');
const FEATURES = ['MQ-2 so với nền', 'MQ-135 so với nền', 'MQ-2 nhảy so với lần trước',
  'MQ-135 nhảy so với lần trước', 'Độ ẩm so với nền', 'Nhiệt độ so với nền'];

const median = (a) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const lr = (a, b) => Math.log((a + 1) / (b + 1));   // tỉ lệ log, +1 tránh chia 0

// ---------- Tầng 1: luật vật lý ----------
function ruleCheck(r, co2Ppm) {
  if (r.warming_up) return null;
  if (r.mq135_mv === 0 || r.mq2_mv === 0) return 'open_circuit';
  if (co2Ppm != null && co2Ppm > CO2_MAX_PPM) return 'out_of_range';
  return null;
}

// ---------- Đặc trưng ----------
// win: các số đo hợp lệ gần nhất (cũ -> mới), không gồm r
function features(r, win) {
  if (!win.length || r.mq2_mv == null || r.mq135_mv == null) return null;
  const prev = win[win.length - 1];
  const b2 = median(win.map((w) => w.mq2_mv)), b135 = median(win.map((w) => w.mq135_mv));
  const bh = median(win.map((w) => w.humidity)), bt = median(win.map((w) => w.temperature));
  return [
    lr(r.mq2_mv, b2), lr(r.mq135_mv, b135),
    lr(r.mq2_mv, prev.mq2_mv), lr(r.mq135_mv, prev.mq135_mv),
    (r.humidity ?? bh) - bh, (r.temperature ?? bt) - bt,
  ];
}

// ---------- Isolation Forest ----------
function rng(seed) {   // mulberry32: kết quả huấn luyện lặp lại được
  let a = seed >>> 0;
  return () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
// Độ dài đường đi trung bình của một tìm kiếm không thành công trong cây nhị phân n nút
const cFactor = (n) => (n > 2 ? 2 * (Math.log(n - 1) + 0.5772156649) - (2 * (n - 1)) / n : n === 2 ? 1 : 0);

function buildTree(data, depth, maxDepth, rand) {
  if (depth >= maxDepth || data.length <= 1) return { s: data.length };
  const dims = data[0].length;
  for (let tries = 0; tries < dims; tries++) {
    const f = Math.floor(rand() * dims);
    let lo = Infinity, hi = -Infinity;
    for (const x of data) { if (x[f] < lo) lo = x[f]; if (x[f] > hi) hi = x[f]; }
    if (hi > lo) {
      const v = lo + rand() * (hi - lo);
      const L = [], R = [];
      for (const x of data) (x[f] < v ? L : R).push(x);
      return { f, v, l: buildTree(L, depth + 1, maxDepth, rand), r: buildTree(R, depth + 1, maxDepth, rand) };
    }
  }
  return { s: data.length };
}

function pathLen(x, node, d = 0) {
  while (node.s === undefined) { node = x[node.f] < node.v ? node.l : node.r; d++; }
  return d + cFactor(node.s);
}

function trainForest(X, { trees = 100, sample = 256, seed = 2026, quantile = 0.995 } = {}) {
  const rand = rng(seed);
  const n = Math.min(sample, X.length);
  const maxDepth = Math.ceil(Math.log2(n));
  const forest = [];
  for (let t = 0; t < trees; t++) {
    const s = [];
    for (let i = 0; i < n; i++) s.push(X[Math.floor(rand() * X.length)]);
    forest.push(buildTree(s, 0, maxDepth, rand));
  }
  // Vùng bao từng đặc trưng: [q0,1% - độ rộng, q99,9% + độ rộng]. Isolation Forest chỉ cắt trong dải dữ liệu
  // huấn luyện nên điểm "bão hòa" ở biên: giá trị vượt xa dải không được điểm cao hơn giá trị ở sát biên.
  // Vùng bao bù điểm yếu này: rơi ra ngoài là bất thường dù điểm chưa vượt ngưỡng.
  const env = X[0].map((_, f) => {
    const col = X.map((x) => x[f]).sort((a, b) => a - b);
    const lo = col[Math.floor(0.001 * (col.length - 1))], hi = col[Math.ceil(0.999 * (col.length - 1))];
    const span = Math.max(hi - lo, 1e-6);
    return [lo - span, hi + span];
  });
  const model = { trees: forest, n, threshold: 1, env };
  const scores = X.map((x) => scoreOf(model, x)).sort((a, b) => a - b);
  model.threshold = scores[Math.min(scores.length - 1, Math.floor(quantile * scores.length))];
  return model;
}

const outside = (model, x) => Boolean(model.env && x.some((v, f) => v < model.env[f][0] || v > model.env[f][1]));

function scoreOf(model, x) {
  let sum = 0;
  for (const t of model.trees) sum += pathLen(x, t);
  return Math.pow(2, -(sum / model.trees.length) / cFactor(model.n));
}

// ---------- Phân loại dáng bất thường ----------
function classify(f) {
  const [, , j2, j135] = f;
  if (Math.abs(j2) > 0.25 && Math.abs(j135) > 0.25 && Math.sign(j2) !== Math.sign(j135)) return 'electrical';
  if (f[0] > 0.4 && Math.abs(f[1]) < 0.15) return 'gas_event';   // chỉ MQ-2 tăng: khí gas thật
  return 'statistical';
}

const LABELS = {
  open_circuit: 'Mất tín hiệu cảm biến (0 mV, nghi hở dây)',
  out_of_range: 'Ngoài phạm vi ước lượng tin cậy, cần xác minh',
  electrical: 'Nhiễu điện: hai cảm biến nhảy ngược chiều',
  statistical: 'Bất thường thống kê (chưa rõ nguyên nhân)',
  gas_event: 'Nghi có khí: chỉ MQ-2 tăng',
};
const IS_FAULT = (k) => k === 'open_circuit' || k === 'out_of_range' || k === 'electrical';

// ---------- Bộ phát hiện dùng trong server ----------
function createDetector({ modelFile = MODEL_FILE } = {}) {
  let model = null, info = null;
  const windows = new Map();   // device_id -> các số đo hợp lệ gần nhất

  function loadModel() {
    try {
      const j = JSON.parse(fs.readFileSync(modelFile, 'utf8'));
      model = j.model; info = j.info;
      return true;
    } catch { return false; }
  }
  function setModel(m, i) { model = m; info = i; }

  function seed(deviceId, rows) { windows.set(deviceId, rows.slice(-WINDOW)); }

  // Đánh giá một số đo; gọi trước khi lưu. Trả { anomaly, score, label, fault, suppressCo2 }
  function evaluate(deviceId, r, co2Ppm) {
    const win = windows.get(deviceId) || [];
    const rule = ruleCheck(r, co2Ppm);
    let anomaly = rule, score = null;
    const complete = r.temperature != null && r.humidity != null;
    if (complete && !rule && !r.warming_up && model) {
      const f = features(r, win);
      if (f) {
        score = scoreOf(model, f);
        if (score > model.threshold || outside(model, f)) anomaly = classify(f);
      }
    }
    // Chỉ đưa số đo không lỗi vào cửa sổ nền, để một chuỗi 0 mV không thành "nền mới"
    if (complete && !r.warming_up && !(anomaly && IS_FAULT(anomaly))) {
      win.push({ mq2_mv: r.mq2_mv, mq135_mv: r.mq135_mv, humidity: r.humidity, temperature: r.temperature });
      if (win.length > WINDOW) win.shift();
      windows.set(deviceId, win);
    }
    return {
      anomaly, score, label: anomaly ? LABELS[anomaly] : null,
      fault: Boolean(anomaly && IS_FAULT(anomaly)),
      suppressCo2: r.mq135_mv === 0, // lỗi MQ-2 không làm mất đánh giá CO2
    };
  }

  return { loadModel, setModel, seed, evaluate, status: () => ({ ready: Boolean(model), ...(info || {}) }) };
}

// Chạy tuần tự trên danh sách số đo (cũ -> mới) như server sẽ thấy; dùng cho huấn luyện và đánh giá
function replay(rows, co2Of, model) {
  const det = createDetector({ modelFile: '' });
  if (model) det.setModel(model);
  return rows.map((r) => ({ r, ...det.evaluate(r.device_id || 1, r, co2Of(r)) }));
}

// Tập đặc trưng huấn luyện: bỏ số đo đang làm nóng và số đo luật vật lý đã xác định là lỗi
function trainingSet(rows, co2Of) {
  const X = [], win = [];
  for (const r of rows) {
    if (r.warming_up || r.temperature == null || r.humidity == null || r.mq2_mv == null || r.mq135_mv == null) continue;
    if (ruleCheck(r, co2Of(r))) continue;
    const f = features(r, win);
    if (f) X.push(f);
    win.push(r); if (win.length > WINDOW) win.shift();
  }
  return X;
}

module.exports = {
  createDetector, trainForest, scoreOf, outside, features, ruleCheck, classify, replay, trainingSet,
  LABELS, FEATURES, MODEL_FILE, WINDOW, CO2_MAX_PPM, IS_FAULT,
};
