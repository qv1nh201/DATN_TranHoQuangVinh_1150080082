// Kiểm thử công thức quy đổi cảm biến và ngưỡng. Chạy: npm test
const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../sensors');
const { THRESHOLDS, levelFor, levelWithHysteresis } = require('../thresholds');

const near = (a, b, tol) => assert.ok(Math.abs(a - b) <= tol, `${a} không gần ${b} (±${tol})`);

test('Rs/RL từ điện áp ADC', () => {
  assert.equal(S.rsOverRl(0), null);                 // không có tín hiệu
  assert.equal(S.rsOverRl(undefined), null);         // dữ liệu cũ không có mV
  assert.equal(S.rsOverRl(3400), null);              // V_out = 5100 mV >= Vc: ngoài khoảng
  near(S.rsOverRl(1000), (5000 - 1500) / 1500, 1e-9); // V_out = 1000 × 1,5 = 1500 mV
});

test('Hiệu chuẩn MQ-135: tại không khí sạch phải cho đúng CO2 ngoài trời', () => {
  const rsClean = 3.2;
  const r0 = S.r0FromCleanAirMq135(rsClean);
  near(S.ppmFromRatio(rsClean / r0, S.CURVES.mq135_co2), S.CO2_OUTDOOR_PPM, 1e-6);
  // Rs giảm (khí bẩn hơn) thì ppm tăng
  assert.ok(S.ppmFromRatio((rsClean * 0.6) / r0, S.CURVES.mq135_co2) > S.CO2_OUTDOOR_PPM);
});

test('Hiệu chuẩn MQ-2: không khí sạch cho LPG rất thấp, Rs giảm thì ppm tăng', () => {
  const rsClean = 9.0;
  const r0 = S.r0FromCleanAirMq2(rsClean);
  near(rsClean / r0, S.MQ2_CLEAN_AIR_RATIO, 1e-9);
  const clean = S.ppmFromRatio(rsClean / r0, S.CURVES.mq2_lpg);
  assert.ok(clean < 10, `LPG trong không khí sạch = ${clean} ppm`);
  near(S.ppmFromRatio(1.0, S.CURVES.mq2_lpg), S.CURVES.mq2_lpg.a, 1e-9);           // Rs/R0 = 1 -> đúng hệ số a
  assert.ok(S.ppmFromRatio(0.5, S.CURVES.mq2_lpg) > S.ppmFromRatio(1.0, S.CURVES.mq2_lpg)); // Rs giảm -> ppm tăng
});

test('Chỉ số IAQ theo các mốc CO2', () => {
  assert.equal(S.iaqFromCo2(300).index, 0);    // thấp hơn nền ngoài trời -> 0
  assert.equal(S.iaqFromCo2(425).index, 0);
  assert.equal(S.iaqFromCo2(700).index, 50);
  assert.equal(S.iaqFromCo2(1000).index, 100); // giới hạn TCVN 13521:2022
  assert.equal(S.iaqFromCo2(1000).level, 'Trung bình');
  assert.equal(S.iaqFromCo2(1001).level, 'Kém');
  assert.equal(S.iaqFromCo2(2000).index, 200);
  assert.equal(S.iaqFromCo2(5000).index, 300);
  assert.equal(S.iaqFromCo2(40000).index, 500);
  assert.equal(S.iaqFromCo2(90000).index, 500); // chặn trên
  assert.equal(S.iaqFromCo2(null), null);
});

test('Mức cảnh báo theo ngưỡng', () => {
  assert.equal(levelFor(999, THRESHOLDS.mq135_value), 0);
  assert.equal(levelFor(1000, THRESHOLDS.mq135_value), 1);
  assert.equal(levelFor(2000, THRESHOLDS.mq135_value), 2);
  assert.equal(levelFor(1799, THRESHOLDS.mq2_value), 1);
  assert.equal(levelFor(1800, THRESHOLDS.mq2_value), 2);
  assert.equal(levelFor(99, THRESHOLDS.humidity), 1);   // độ ẩm không có mức nguy hiểm
  assert.equal(levelFor(54, THRESHOLDS.temperature), 2);
  assert.equal(levelFor(NaN, THRESHOLDS.temperature), 0);
  // 900/1800 ppm đúng là 5 % và 10 % LEL của butan
  near((THRESHOLDS.mq2_value.warn / S.LPG_LEL_PPM) * 100, 5, 1e-9);
  near((THRESHOLDS.mq2_value.danger / S.LPG_LEL_PPM) * 100, 10, 1e-9);
});

test('derive: chưa hiệu chuẩn hoặc thiếu mV thì không bịa số', () => {
  const r = { mq2_mv: 800, mq135_mv: 600 };
  const none = S.derive(r, { r0_mq2: null, r0_mq135: null });
  assert.equal(none.calibrated, false);
  assert.equal(none.co2_ppm, null);
  assert.equal(none.lpg_ppm, null);
  const old = S.derive({ mq2_mv: null, mq135_mv: null }, { r0_mq2: 1, r0_mq135: 1 });
  assert.equal(old.co2_ppm, null);
  const ok = S.derive(r, { r0_mq2: 0.9, r0_mq135: 4.6 });
  assert.equal(ok.calibrated, true);
  assert.ok(ok.co2_ppm > 0 && ok.iaq_index >= 0 && ok.lel_percent > 0);
  assert.equal(S.derive({ mq2_mv: 2490, mq135_mv: 100 }, {}).mq2_saturated, true);
});

test('Vùng trễ 10 %: không ghi cảnh báo lặp khi CO2 dao động quanh ngưỡng', () => {
  const t = THRESHOLDS.mq135_value;
  // Chuỗi gần giống dữ liệu thật 15/11/2026 15:45–15:50 (ppm)
  const seq = [1080, 990, 1013, 960, 1080, 1035, 995, 1057, 1035, 950, 880, 1010];
  let prev = 0, risesNoH = 0, risesH = 0, prevNoH = 0;
  for (const v of seq) {
    const l = levelWithHysteresis(v, t, prev);
    if (l > prev) risesH++;
    prev = l;
    const l0 = levelFor(v, t);
    if (l0 > prevNoH) risesNoH++;
    prevNoH = l0;
  }
  assert.equal(risesNoH, 5);  // không có vùng trễ: 5 cảnh báo
  assert.equal(risesH, 2);    // có vùng trễ: lần đầu + lần sau khi đã xuống dưới 900 (880)
  // Biên: hạ mức chỉ khi < ngưỡng × 0,9
  assert.equal(levelWithHysteresis(900, t, 1), 1);
  assert.equal(levelWithHysteresis(899, t, 1), 0);
  assert.equal(levelWithHysteresis(1800, t, 2), 2);
  assert.equal(levelWithHysteresis(1799, t, 2), 1);
  assert.equal(levelWithHysteresis(1799, t, 0), 1);  // đi lên vẫn theo ngưỡng thường
  assert.equal(levelWithHysteresis(85, THRESHOLDS.humidity, 1), 1); // độ ẩm không có mức 2
  assert.equal(levelWithHysteresis(NaN, t, 2), 0);
});
