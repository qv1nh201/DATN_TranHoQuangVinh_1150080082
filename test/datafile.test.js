// Kiểm tra xuất / nhập file: định dạng thời gian, CSV, Excel và xuất ra rồi nhập lại (không cần CSDL)
const test = require('node:test');
const assert = require('node:assert/strict');
const F = require('../datafile');

const NOW = Date.UTC(2026, 10, 25, 9, 0, 0); // 25/11/2026 16:00 giờ VN

test('Thời gian: chuyển qua lại giờ Việt Nam', () => {
  const d = new Date('2026-11-25T09:15:48Z');
  assert.equal(F.toVnString(d), '2026-11-25 16:15:48');
  assert.equal(F.parseVnTime('2026-11-25 16:15:48').getTime(), d.getTime());
  assert.equal(F.parseVnTime('25/11/2026 16:15:48').getTime(), d.getTime());
  assert.equal(F.parseVnTime('2026-11-25 16:15').getTime(), d.getTime() - 48000);
  assert.equal(F.parseVnTime('2026-11-25T09:15:48Z').getTime(), d.getTime());
  assert.equal(F.parseVnTime('2026-11-25T16:15:48+07:00').getTime(), d.getTime());
  assert.equal(F.parseVnTime('2026-02-31 10:00:00'), null);   // ngày không có thật
  assert.equal(F.parseVnTime('2026-11-25 25:00:00'), null);
  assert.equal(F.parseVnTime('hôm qua'), null);
  // Qua nửa đêm: 00:30 giờ VN là 17:30 UTC ngày hôm trước
  assert.equal(F.parseVnTime('2026-11-26 00:30:00').toISOString(), '2026-11-25T17:30:00.000Z');
});

const sample = [
  { created_at: new Date('2026-11-25T09:00:00Z'), device_id: 1, temperature: 33.5, humidity: 61, mq2_value: 250, mq2_mv: 185,
    lpg_ppm: 7.4, mq135_value: 140, mq135_mv: 102, co2_ppm: 425.2, iaq_index: 0, iaq_level: 'Tốt', warming_up: false, source: 'device' },
  { created_at: new Date('2026-11-25T09:00:03Z'), device_id: 1, temperature: 33.4, humidity: 60.9, mq2_value: 1919, mq2_mv: 1401,
    lpg_ppm: 1794, mq135_value: 141, mq135_mv: null, co2_ppm: null, iaq_index: null, iaq_level: null, warming_up: true, source: 'device' },
];

test('CSV: có BOM, tiêu đề tiếng Việt, xuất ra rồi nhập lại đúng', () => {
  const csv = F.toCsv(F.READING_COLUMNS, sample);
  assert.ok(csv.startsWith('﻿Thời gian (UTC+7),Thiết bị,Nhiệt độ (°C)'));
  assert.match(csv, /2026-11-25 16:00:03,1,33\.4,60\.9,1919,1401,1794,141,,,,,Có,device/);
  const { rows } = F.parseCsv(csv);
  const { records, errors } = F.readTable(rows, 7, { now: NOW });
  assert.deepEqual(errors, []);
  assert.equal(records.length, 2);
  assert.equal(records[0].time.getTime(), sample[0].created_at.getTime());
  assert.deepEqual(records[1].data, {
    device_id: 7, temperature: 33.4, humidity: 60.9, mq2_value: 1919, mq135_value: 141,
    mq2_mv: 1401, mq135_mv: null, warming_up: true,
  });
});

test('Excel: xuất ra rồi nhập lại giữ đúng giờ Việt Nam và giá trị', async () => {
  const buf = await F.toXlsx(F.READING_COLUMNS, sample, { sheet: 'Số đo' });
  assert.equal(buf[0], 0x50); // file zip "PK"
  const { rows } = await F.parseXlsx(buf);
  assert.equal(rows[0][0], 'Thời gian (UTC+7)');
  const { records, errors } = F.readTable(rows, 1, { now: NOW });
  assert.deepEqual(errors, []);
  assert.equal(records.length, 2);
  assert.equal(F.toVnString(records[0].time), '2026-11-25 16:00:00');
  assert.equal(records[0].data.temperature, 33.5);
  assert.equal(records[1].data.warming_up, true);
});

test('Excel: thời gian có phần nghìn giây vẫn về đúng giây như CSV', async () => {
  // Nhiều thời điểm kiểu dữ liệu ESP32 thật (có ms); Excel lưu bằng số thực nên dễ lệch 1 ms
  const rows = [];
  for (let i = 0; i < 300; i++) {
    rows.push({ ...sample[0], created_at: new Date(Date.UTC(2026, 10, 15, 8, 38, 14) + i * 3007 + (i % 7) * 123) });
  }
  const { rows: xr } = await F.parseXlsx(await F.toXlsx(F.READING_COLUMNS, rows, { sheet: 'x' }));
  const fromXlsx = F.readTable(xr, 1, { now: NOW }).records.map((r) => F.toVnString(r.time));
  const fromCsv = F.readTable(F.parseCsv(F.toCsv(F.READING_COLUMNS, rows)).rows, 1, { now: NOW }).records.map((r) => F.toVnString(r.time));
  assert.equal(fromXlsx.length, 300);
  assert.deepEqual(fromXlsx, fromCsv);
});

test('Nhập: báo lỗi từng dòng, nhận dấu ";" và dấu phẩy thập phân', () => {
  const csv = [
    'Thời gian;Nhiệt độ;Độ ẩm;MQ-2;MQ-135',
    '25/11/2026 15:00:00;33,5;61;250;140',     // hợp lệ (kiểu Excel tiếng Việt)
    '25/11/2026 15:00:03;120;61;250;140',      // nhiệt độ ngoài khoảng
    '31/02/2026 15:00:06;33;61;250;140',       // ngày không có thật
    '25/11/2027 15:00:09;33;61;250;140',       // tương lai
    '25/11/2026 15:00:12;33;61;250.5;140',     // RAW phải là số nguyên
  ].join('\n');
  const { rows, delim } = F.parseCsv(csv);
  assert.equal(delim, ';');
  const { records, errors } = F.readTable(rows, 1, { now: NOW });
  assert.equal(records.length, 1);
  assert.equal(records[0].data.temperature, 33.5);
  assert.deepEqual(errors.map((e) => e.line), [3, 4, 5, 6]);
  assert.match(errors[0].message, /temperature ngoài khoảng/);
  assert.match(errors[2].message, /tương lai/);
});

test('Nhập: thiếu cột bắt buộc thì từ chối cả file', () => {
  const { rows } = F.parseCsv('Thời gian (UTC+7),Nhiệt độ (°C)\n2026-11-25 15:00:00,33\n');
  const { records, errors } = F.readTable(rows, 1, { now: NOW });
  assert.equal(records.length, 0);
  assert.match(errors[0].message, /Thiếu cột: Độ ẩm \(%\), MQ-2 RAW, MQ-135 RAW/);
});

test('CSV: ô có dấu phẩy, dấu ngoặc kép được bọc đúng', () => {
  const cols = [{ key: 'label', header: 'Chỉ số' }];
  const csv = F.toCsv(cols, [{ label: 'Khí "gas", LPG' }]);
  assert.match(csv, /"Khí ""gas"", LPG"/);
  assert.deepEqual(F.parseCsv(csv).rows[1], ['Khí "gas", LPG']);
});
