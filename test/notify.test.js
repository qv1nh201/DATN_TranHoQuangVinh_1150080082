// Kiểm tra quy tắc gửi thông báo bằng hàm send giả và đồng hồ giả (không gọi Telegram thật)
const test = require('node:test');
const assert = require('node:assert/strict');
const { createNotifier } = require('../notify');

function setup() {
  let t = Date.UTC(2026, 10, 15, 9, 0, 0);
  const sent = [];
  const n = createNotifier({ send: async (text) => { sent.push(text); }, now: () => t });
  const tick = (ms) => { t += ms; };
  const flush = () => new Promise((r) => setImmediate(r)); // chờ các lần gửi bất đồng bộ
  return { n, sent, tick, flush };
}

const dev = { id: 1, name: 'ESP32-C3 #1', location: 'Phòng thử nghiệm' };
const co2 = (level, value) => ({ metric: 'mq135_value', level, value, threshold: level === 2 ? 2000 : 1000, unit: 'ppm', label: 'CO2 tương đương (MQ-135)' });
const gas2 = { metric: 'mq2_value', level: 2, value: 2100, threshold: 1800, unit: 'ppm', label: 'Khí gas LPG (MQ-2)' };

test('Cảnh báo cùng chỉ số, cùng mức: tối đa 1 tin / 10 phút', async () => {
  const { n, sent, tick, flush } = setup();
  assert.equal(n.onAlert(dev, co2(1, 1050)), true);
  tick(5 * 60 * 1000);
  assert.equal(n.onAlert(dev, co2(1, 1080)), false);  // mới 5 phút
  assert.equal(n.onAlert(dev, co2(2, 2100)), true);   // mức khác thì vẫn gửi
  tick(6 * 60 * 1000);
  assert.equal(n.onAlert(dev, co2(1, 1020)), true);   // đã quá 10 phút
  await flush();
  assert.equal(sent.length, 3);
  assert.match(sent[0], /CẢNH BÁO – CO2/);
  assert.match(sent[0], /1050 ppm \(ngưỡng 1000 ppm\)/);
  assert.match(sent[0], /Phòng thử nghiệm/);
  assert.match(sent[1], /NGUY HIỂM/);
});

test('Gas mức nguy hiểm luôn gửi ngay, không áp dụng giới hạn 10 phút', async () => {
  const { n, sent, tick, flush } = setup();
  assert.equal(n.onAlert(dev, gas2), true);
  tick(30 * 1000);
  assert.equal(n.onAlert(dev, gas2), true);
  await flush();
  assert.equal(sent.length, 2);
  assert.match(sent[0], /Rời khu vực nghi rò rỉ/);
});

test('Tin hết cảnh báo chỉ gửi khi đã từng báo chỉ số đó', async () => {
  const { n, sent, flush } = setup();
  const rec = { metric: 'mq135_value', value: 850, unit: 'ppm', label: 'CO2 tương đương (MQ-135)' };
  assert.equal(n.onRecover(dev, rec), false);  // chưa báo gì -> không gửi
  n.onAlert(dev, co2(1, 1050));
  assert.equal(n.onRecover(dev, rec), true);
  assert.equal(n.onRecover(dev, rec), false);  // đã báo hết rồi, không gửi lặp
  await flush();
  assert.equal(sent.length, 2);
  assert.match(sent[1], /Chỉ số đã hạ dưới ngưỡng/);
});

test('Mất kết nối sau 60 s không có dữ liệu, báo kết nối lại khi có dữ liệu', async () => {
  const { n, sent, tick, flush } = setup();
  n.onReading(dev);
  tick(59 * 1000);
  assert.deepEqual(n.checkOffline(), []);
  tick(2 * 1000);
  assert.deepEqual(n.checkOffline(), [1]);
  assert.deepEqual(n.checkOffline(), []);       // chỉ báo một lần
  tick(4 * 60 * 1000);
  assert.equal(n.onReading(dev), 'reconnected');
  assert.equal(n.onReading(dev), null);
  await flush();
  assert.equal(sent.length, 2);
  assert.match(sent[0], /Mất kết nối/);
  assert.match(sent[1], /Đã kết nối lại[\s\S]*khoảng 5 phút/);
});

test('Lỗi khi gửi tin không làm hỏng luồng xử lý', async () => {
  const n = createNotifier({ send: async () => { throw new Error('mất mạng'); } });
  const warn = console.warn;
  let warned = 0;
  console.warn = () => { warned++; };
  try {
    assert.equal(n.onAlert(dev, gas2), true);
    await new Promise((r) => setImmediate(r));
    assert.equal(warned, 1);
  } finally {
    console.warn = warn;
  }
});
