// Kiểm tra phép tính đánh giá định lượng bằng dữ liệu dựng sẵn (biết trước đáp án)
const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../evaluation');

const T0 = Date.UTC(2026, 10, 13, 9, 0, 0);
const row = (sec, extra = {}) => ({
  created_at: new Date(T0 + sec * 1000), temperature: 30, humidity: 60,
  mq2_mv: 185, mq135_mv: 102, mq2_value: 250, mq135_value: 140, warming_up: false, ...extra,
});

test('Tách đợt chạy: ngắt quá 10 phút thì là đợt mới', () => {
  const rows = [row(0), row(3), row(6), row(6 + 601), row(6 + 604)];
  const runs = E.splitRuns(rows);
  assert.equal(runs.length, 2);
  assert.equal(runs[0].rows.length, 3);
  assert.equal(runs[1].rows.length, 2);
});

test('Truyền dữ liệu: tỉ lệ nhận, mất gói, gián đoạn', () => {
  // 0..297 s đều 3 s (100 mẫu), mất 2 mẫu (nhảy 9 s), rồi gián đoạn 90 s có làm nóng sau đó
  const rows = [];
  for (let s = 0; s <= 297; s += 3) rows.push(row(s));
  rows.push(row(306));                      // khoảng 9 s: mất gói (mất 6 s so với chu kỳ)
  rows.push(row(396, { warming_up: true })); // khoảng 90 s: gián đoạn do mất điện
  const t = E.transmission(rows);
  assert.equal(t.samples, 102);
  assert.equal(t.expected, Math.floor(396 / 3) + 1);   // 133
  assert.equal(t.lost_events, 2);
  assert.equal(t.lost_seconds, (9 - 3) + (90 - 3));
  assert.equal(t.interval_max, 90);
  assert.equal(t.interval_p50, 3);
  // Độ đều chu kỳ không bị lần gián đoạn 90 s kéo lệch: chỉ tính 99 khoảng 3 s và 1 khoảng 9 s
  assert.ok(Math.abs(t.interval_mean - (99 * 3 + 9) / 100) < 1e-9);
  assert.ok(t.interval_std < 1);
  assert.equal(t.outages.length, 1);
  assert.match(t.outages[0].kind, /mất điện/);
  assert.ok(Math.abs(t.coverage - 102 / 133) < 1e-12);
});

test('Nhiễu: độ lệch chuẩn trong từng phút, bỏ mẫu làm nóng và mẫu DHT22 lỗi', () => {
  const rows = [];
  // phút 0: mq2_mv xen kẽ 184/186 (độ lệch chuẩn ~1), có 1 mẫu DHT lỗi và 1 mẫu làm nóng bị bỏ
  for (let i = 0; i < 20; i++) rows.push(row(i * 3, { mq2_mv: i % 2 ? 186 : 184 }));
  rows.push(row(59, { temperature: 0, humidity: 0, mq2_mv: 999 }));
  rows.push(row(58, { warming_up: true, mq2_mv: 2000 }));
  const n = E.noise(rows);
  assert.equal(n.mq2_mv.minutes, 1);
  assert.ok(Math.abs(n.mq2_mv.median - 1.026) < 0.01);   // sd mẫu của 10 số 184 và 10 số 186
  assert.equal(n.temperature.median, 0);
});

test('Sức khỏe cảm biến: đếm lỗi DHT22, số lần làm nóng, bão hòa ADC', () => {
  const rows = [row(0, { warming_up: true }), row(3, { warming_up: true }), row(6),
    row(9, { temperature: 0, humidity: 0 }), row(12, { warming_up: true }), row(15, { mq2_mv: 2480 })];
  const h = E.sensorHealth(rows);
  assert.equal(h.dht_errors, 1);
  assert.equal(h.warmup_episodes, 2);
  assert.equal(h.warmup_samples, 3);
  assert.equal(h.adc_saturated, 1);
});

test('Phân bố IAQ: đủ 6 mức theo thứ tự, tổng 100 %', () => {
  const device = { r0_mq2: 2.3032, r0_mq135: 49.4758 };
  const rows = [row(0), row(3), row(6, { mq135_mv: 140 }), row(9, { warming_up: true, mq135_mv: 300 })];
  const d = E.iaqDistribution(rows, device);
  assert.equal(d.levels.length, 6);
  assert.equal(d.levels[0].level, 'Tốt');
  assert.equal(d.total, 3);
  assert.ok(Math.abs(d.levels.reduce((s, l) => s + l.share, 0) - 1) < 1e-12);
});
