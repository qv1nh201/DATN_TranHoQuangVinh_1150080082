// Kiểm tra các tính năng thêm 07/12/2026: AI phát hiện bất thường, đăng nhập, cài đặt, bộ lọc Telegram.
const test = require('node:test');
const assert = require('node:assert/strict');
const AI = require('../anomaly');
const { createAuth } = require('../auth');
const { validateThresholds, validateTelegram, inQuiet, createSettings } = require('../settings');
const { createNotifier } = require('../notify');
const { dayRange } = require('../report');

// ---------- AI ----------
// Chuỗi số đo bình thường có dao động nhỏ, tái lập được
function normalSeries(n, seed = 1) {
  let a = seed;
  const rnd = () => { a = (a * 1103515245 + 12345) % 2147483648; return a / 2147483648; };
  return Array.from({ length: n }, () => ({
    mq2_mv: Math.round(180 + rnd() * 20), mq135_mv: Math.round(120 + rnd() * 10),
    temperature: 28 + rnd(), humidity: 70 + rnd() * 2, warming_up: false,
  }));
}
const co2Of = () => 500;
const model = AI.trainForest(AI.trainingSet(normalSeries(3000), co2Of), { trees: 60 });

test('luật vật lý: 0 mV là hở mạch, CO2 > 40.000 ppm là vượt dải; lúc làm nóng thì bỏ qua', () => {
  assert.equal(AI.ruleCheck({ mq2_mv: 180, mq135_mv: 0 }, 500), 'open_circuit');
  assert.equal(AI.ruleCheck({ mq2_mv: 180, mq135_mv: 1300 }, 24500000), 'out_of_range');
  assert.equal(AI.ruleCheck({ mq2_mv: 180, mq135_mv: 0, warming_up: true }, null), null);
  assert.equal(AI.ruleCheck({ mq2_mv: 180, mq135_mv: 125 }, 500), null);
});

test('Isolation Forest: số đo bình thường có điểm dưới ngưỡng, số đo lạ có điểm cao hơn', () => {
  const det = AI.createDetector({ modelFile: '' });
  det.setModel(model);
  let flagged = 0;
  for (const r of normalSeries(500, 7)) if (det.evaluate(1, r, 500).anomaly) flagged++;
  assert.ok(flagged / 500 < 0.03, `bình thường bị gắn cờ quá nhiều: ${flagged}`);
  const odd = det.evaluate(1, { mq2_mv: 900, mq135_mv: 125, temperature: 28.5, humidity: 71 }, 500);
  assert.ok(odd.anomaly, 'giá trị vượt xa dải huấn luyện phải bị gắn cờ');
});

test('gas thật (chỉ MQ-2 tăng) -> gas_event, KHÔNG phải lỗi, không bỏ cảnh báo', () => {
  const det = AI.createDetector({ modelFile: '' });
  det.setModel(model);
  for (const r of normalSeries(20, 3)) det.evaluate(1, r, 500);
  const r = det.evaluate(1, { mq2_mv: 1400, mq135_mv: 126, temperature: 28.5, humidity: 71 }, 500);
  assert.equal(r.anomaly, 'gas_event');
  assert.equal(r.fault, false);
  assert.equal(r.suppressCo2, false);
});

test('hai cảm biến nhảy ngược chiều cùng lúc -> nhiễu điện', () => {
  const det = AI.createDetector({ modelFile: '' });
  det.setModel(model);
  for (const r of normalSeries(20, 5)) det.evaluate(1, r, 500);
  const r = det.evaluate(1, { mq2_mv: 400, mq135_mv: 40, temperature: 28.5, humidity: 71 }, 500);
  assert.equal(r.anomaly, 'electrical');
  assert.equal(r.fault, true);
});

test('số đo lỗi không lọt vào cửa sổ nền', () => {
  const det = AI.createDetector({ modelFile: '' });
  det.setModel(model);
  for (const r of normalSeries(20, 9)) det.evaluate(1, r, 500);
  for (let i = 0; i < 30; i++) assert.equal(det.evaluate(1, { mq2_mv: 185, mq135_mv: 0, temperature: 28, humidity: 70 }, 500).anomaly, 'open_circuit');
  // sau chuỗi 0 mV, số đo bình thường vẫn được coi là bình thường (nền không bị kéo về 0)
  assert.equal(det.evaluate(1, { mq2_mv: 188, mq135_mv: 124, temperature: 28.5, humidity: 71 }, 500).anomaly, null);
});

test('huấn luyện lặp lại được (cùng seed -> cùng ngưỡng)', () => {
  const X = AI.trainingSet(normalSeries(1000, 2), co2Of);
  assert.equal(AI.trainForest(X, { trees: 20 }).threshold, AI.trainForest(X, { trees: 20 }).threshold);
});

// ---------- Đăng nhập ----------
function fakeReq(cookie = '', extra = {}) { return { headers: { cookie, ...extra }, socket: { remoteAddress: '1.2.3.4' }, path: '/', method: 'GET', ...extra }; }

test('đăng nhập: đúng mật khẩu, phiên ký HMAC, hết hạn sau 12 giờ, sửa chữ ký thì hỏng', () => {
  let now = 1_000_000;
  const a = createAuth({ password: 'hoi-dong-2026', now: () => now });
  assert.equal(a.checkPassword('hoi-dong-2026'), true);
  assert.equal(a.checkPassword('sai'), false);
  const tok = a.issue();
  assert.equal(a.verify(tok), true);
  assert.equal(a.verify(tok.slice(0, -2) + 'xx'), false);
  assert.equal(a.verify(`${Number(tok.split('.')[0]) + 999}.${tok.split('.')[1]}`), false);
  now += 12 * 3600 * 1000 + 1;
  assert.equal(a.verify(tok), false);
});

test('đăng nhập: chặn API chưa đăng nhập (401), chuyển trang về /login, miễn POST sensor-data', () => {
  const a = createAuth({ password: 'x' });
  const res = () => ({ code: 0, loc: '', status(c) { this.code = c; return this; }, json() { return this; }, redirect(c, l) { this.code = c; this.loc = l; } });
  let r = res(); a.guard({ ...fakeReq(), path: '/api/latest-data' }, r, () => { r.code = 200; }); assert.equal(r.code, 401);
  r = res(); a.guard({ ...fakeReq(), path: '/' }, r, () => { r.code = 200; }); assert.equal(r.loc, '/login');
  r = res(); a.guard({ ...fakeReq(), path: '/api/sensor-data', method: 'POST' }, r, () => { r.code = 200; }); assert.equal(r.code, 200);
  r = res(); a.guard({ ...fakeReq(`iaq_s=${a.issue()}`), path: '/api/latest-data' }, r, () => { r.code = 200; }); assert.equal(r.code, 200);
});

test('không đặt APP_PASSWORD -> tắt đăng nhập', () => {
  const a = createAuth({ password: '' });
  assert.equal(a.enabled, false);
  assert.equal(a.checkPassword(''), false);
  let ok = false; a.guard({ ...fakeReq(), path: '/api/x' }, {}, () => { ok = true; }); assert.ok(ok);
});

// ---------- Cài đặt ----------
test('ngưỡng: chặn giá trị ngoài giới hạn và nguy hiểm <= cảnh báo', () => {
  assert.equal(validateThresholds({ temperature: { warn: 35, danger: 50 } }).errors.length, 0);
  assert.ok(validateThresholds({ temperature: { warn: 50, danger: 45 } }).errors.length);
  assert.ok(validateThresholds({ mq2_value: { warn: 900, danger: 20000 } }).errors.length);   // > 50 %LEL
  assert.ok(validateThresholds({ abc: { warn: 1 } }).errors.length);
  assert.deepEqual(validateThresholds({ humidity: { warn: 85 } }).value, { humidity: { warn: 85 } });
});

test('giờ yên lặng qua nửa đêm (giờ VN)', () => {
  const tg = validateTelegram({ quiet: true, quiet_from: '22:00', quiet_to: '06:00' }).value;
  const vn = (h, m = 0) => Date.UTC(2026, 11, 7, h - 7, m);
  assert.equal(inQuiet(tg, vn(23)), true);
  assert.equal(inQuiet(tg, vn(5, 59)), true);
  assert.equal(inQuiet(tg, vn(6)), false);
  assert.equal(inQuiet(tg, vn(12)), false);
  assert.ok(validateTelegram({ quiet_from: '25:00' }).errors.length);
});

test('tắt Telegram vẫn gửi gas NGUY HIỂM; ngưỡng tùy chỉnh đè ngưỡng chuẩn', async () => {
  const fakeDb = { query: async () => [] };
  const s = createSettings(fakeDb);
  await s.setTelegram({ enabled: false });
  assert.equal(s.allowTelegram('alert', { metric: 'mq2_value', level: 2 }), true);
  assert.equal(s.allowTelegram('alert', { metric: 'mq2_value', level: 1 }), false);
  assert.equal(s.allowTelegram('offline', {}), false);
  await s.setThresholds({ temperature: { warn: 35, danger: 50 } });
  const t = s.thresholds();
  assert.equal(t.temperature.warn, 35);
  assert.equal(t.temperature.custom, true);
  assert.equal(t.mq135_value.warn, 1000);
  assert.ok(t.mq135_value.raw);
});

test('notifier tôn trọng bộ lọc allow và kèm ghi chú AI', async () => {
  const sent = [];
  let allow = true;
  const n = createNotifier({ send: async (x) => { sent.push(x); }, allow: () => allow });
  const dev = { id: 1, name: 'A' };
  allow = false;
  assert.equal(n.onAlert(dev, { metric: 'temperature', level: 1, value: 41, threshold: 40, unit: '°C', label: 'Nhiệt độ' }), false);
  allow = true;
  assert.equal(n.onAlert(dev, { metric: 'mq135_value', level: 1, value: 1500, threshold: 1000, unit: 'ppm', label: 'CO2', note: 'nghi nhiễu' }), true);
  await new Promise((r) => setImmediate(r));
  assert.equal(sent.length, 1);
  assert.match(sent[0], /AI: nghi nhiễu/);
});

test('báo cáo: khoảng ngày giờ VN', () => {
  const r = dayRange('2026-12-01', '2026-12-07');
  assert.equal(r.days, 7);
  assert.equal(r.from.toISOString(), '2026-11-30T17:00:00.000Z');
  assert.equal(dayRange('2026-12-07', '2026-12-01'), null);
  assert.equal(dayRange('x', '2026-12-01'), null);
});
