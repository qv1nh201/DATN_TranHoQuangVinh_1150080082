// Xuất / nhập file CSV và Excel (.xlsx) cho số đo và cảnh báo (yêu cầu GVHD 16/11/2026).
// Chỉ chứa phần định dạng, đọc file và kiểm tra (không đụng CSDL) để kiểm thử được: test/datafile.test.js.
//
// Quy ước:
// - Thời gian trong file là GIỜ VIỆT NAM (UTC+7), dạng "YYYY-MM-DD HH:mm:ss", đúng như người dùng nhìn thấy.
// - CSV: dấu phẩy, số thập phân dùng dấu chấm, có BOM UTF-8 để Excel hiện đúng tiếng Việt.
// - File xuất ra nhập lại được (cùng tên cột); cột tính toán (ppm, IAQ) bị bỏ qua khi nhập vì tính lại từ mV + R0.
const ExcelJS = require('exceljs');
const { validateReading } = require('./validate');

const VN_OFFSET_MS = 7 * 3600 * 1000;
const MAX_IMPORT_ROWS = 100000;
const LEVEL_TEXT = { 1: 'Cảnh báo', 2: 'Nguy hiểm' };

// ---------- Cột ----------
// key: tên trường; header: tiêu đề cột trong file; num: số chữ số thập phân khi xuất; derived: tính ra, không nhập
const READING_COLUMNS = [
  { key: 'created_at', header: 'Thời gian (UTC+7)', width: 20 },
  { key: 'device_id', header: 'Thiết bị', width: 9 },
  { key: 'temperature', header: 'Nhiệt độ (°C)', num: 1 },
  { key: 'humidity', header: 'Độ ẩm (%)', num: 1 },
  { key: 'mq2_value', header: 'MQ-2 RAW', num: 0 },
  { key: 'mq2_mv', header: 'MQ-2 (mV)', num: 0 },
  { key: 'lpg_ppm', header: 'LPG ước lượng (ppm)', num: 0, derived: true },
  { key: 'mq135_value', header: 'MQ-135 RAW', num: 0 },
  { key: 'mq135_mv', header: 'MQ-135 (mV)', num: 0 },
  { key: 'co2_ppm', header: 'CO2 tương đương (ppm)', num: 0, derived: true },
  { key: 'iaq_index', header: 'Chỉ số IAQ', num: 0, derived: true },
  { key: 'iaq_level', header: 'Mức IAQ', derived: true, width: 14 },
  { key: 'warming_up', header: 'Đang làm nóng', width: 14 },
  { key: 'source', header: 'Nguồn', derived: true, width: 9 },
];
const ALERT_COLUMNS = [
  { key: 'created_at', header: 'Thời gian (UTC+7)', width: 20 },
  { key: 'device_id', header: 'Thiết bị', width: 9 },
  { key: 'label', header: 'Chỉ số', width: 26 },
  { key: 'level_text', header: 'Mức', width: 11 },
  { key: 'value', header: 'Giá trị', num: 1 },
  { key: 'threshold', header: 'Ngưỡng', num: 1 },
  { key: 'unit', header: 'Đơn vị', width: 8 },
];

// ---------- Thời gian ----------
const pad = (n, w = 2) => String(n).padStart(w, '0');

// Date -> "YYYY-MM-DD HH:mm:ss" giờ Việt Nam
function toVnString(d) {
  const t = new Date(d.getTime() + VN_OFFSET_MS);
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())} ` +
    `${pad(t.getUTCHours())}:${pad(t.getUTCMinutes())}:${pad(t.getUTCSeconds())}`;
}

// Excel không có múi giờ: ô ngày giờ lưu "giờ trên đồng hồ". exceljs coi Date là UTC,
// nên cộng 7 giờ khi ghi và trừ 7 giờ khi đọc để ô hiện đúng giờ Việt Nam.
// Excel lưu thời gian là số thực (số ngày), đọc lại có thể lệch 1 ms (…:14.000 thành …:13.999):
// ghi tròn đến giây (giống CSV) và đọc thì làm tròn về giây gần nhất.
const toExcelDate = (d) => new Date(Math.floor(d.getTime() / 1000) * 1000 + VN_OFFSET_MS);
const fromExcelDate = (d) => new Date(Math.round(d.getTime() / 1000) * 1000 - VN_OFFSET_MS);

// Đọc thời gian trong file: Date của ô Excel, "YYYY-MM-DD HH:mm[:ss]", "DD/MM/YYYY HH:mm[:ss]" (giờ VN),
// hoặc chuỗi ISO có múi giờ ("...Z", "+07:00"). Trả về Date hoặc null.
function parseVnTime(v) {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : fromExcelDate(v);
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(s) && /\d{4}-\d{2}-\d{2}T/.test(s)) {
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/);
  let y, mo, da, h, mi, se, ms;
  if (m) [, y, mo, da, h, mi, se, ms] = m;
  else {
    m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (!m) return null;
    [, da, mo, y, h, mi, se] = m;
  }
  const parts = [y, mo, da, h, mi, se || 0, (ms || '0').padEnd(3, '0')].map(Number);
  if (parts[1] < 1 || parts[1] > 12 || parts[2] < 1 || parts[2] > 31 || parts[3] > 23 || parts[4] > 59 || parts[5] > 59) return null;
  const utc = Date.UTC(parts[0], parts[1] - 1, parts[2], parts[3], parts[4], parts[5], parts[6]) - VN_OFFSET_MS;
  const d = new Date(utc);
  // Loại ngày không có thật (31/02 bị Date tự chuyển sang tháng 3)
  return toVnString(d).slice(0, 10) === `${parts[0]}-${pad(parts[1])}-${pad(parts[2])}` ? d : null;
}

// ---------- Dòng xuất ----------
function cellValue(col, row, forExcel) {
  const v = row[col.key];
  if (v === null || v === undefined) return forExcel ? null : '';
  if (col.key === 'created_at') return forExcel ? toExcelDate(v) : toVnString(v);
  if (col.key === 'warming_up') return v ? 'Có' : 'Không';
  if (typeof v === 'number' && col.num !== undefined) return Number(v.toFixed(col.num));
  return v;
}

function csvEscape(v) {
  const s = String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// Mảng dòng -> nội dung CSV (có BOM UTF-8 để Excel nhận đúng tiếng Việt)
function toCsv(columns, rows) {
  const lines = [columns.map((c) => csvEscape(c.header)).join(',')];
  for (const r of rows) lines.push(columns.map((c) => csvEscape(cellValue(c, r, false))).join(','));
  return '﻿' + lines.join('\r\n') + '\r\n';
}

// Mảng dòng -> Buffer .xlsx (cột có định dạng, dòng tiêu đề cố định, có bộ lọc)
async function toXlsx(columns, rows, { sheet, title }) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'Hệ thống giám sát không khí trong nhà';
  wb.created = new Date();
  const ws = wb.addWorksheet(sheet, { views: [{ state: 'frozen', ySplit: 1 }] });
  ws.columns = columns.map((c) => ({
    header: c.header, key: c.key, width: c.width || Math.max(12, c.header.length + 2),
    style: c.key === 'created_at' ? { numFmt: 'yyyy-mm-dd hh:mm:ss' }
      : c.num !== undefined ? { numFmt: c.num ? `0.${'0'.repeat(c.num)}` : '0' } : {},
  }));
  ws.getRow(1).font = { bold: true };
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };
  for (const r of rows) {
    ws.addRow(Object.fromEntries(columns.map((c) => [c.key, cellValue(c, r, true)])));
  }
  if (title) wb.title = title;
  return Buffer.from(await wb.xlsx.writeBuffer());
}

// ---------- Đọc file nhập ----------
// Tiêu đề cột -> khóa so sánh: chữ thường, bỏ dấu, bỏ ký tự đặc biệt ("Nhiệt độ (°C)" -> "nhietdoc")
function headerKey(h) {
  return String(h ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/gi, 'd')
    .toLowerCase().replace(/[^a-z0-9]/g, '');
}
const IMPORT_FIELDS = ['created_at', 'temperature', 'humidity', 'mq2_value', 'mq135_value', 'mq2_mv', 'mq135_mv', 'warming_up'];
const HEADER_MAP = new Map();
for (const c of READING_COLUMNS) {
  if (IMPORT_FIELDS.includes(c.key)) {
    HEADER_MAP.set(headerKey(c.header), c.key);
    HEADER_MAP.set(headerKey(c.key), c.key);
  }
}
for (const [alias, key] of [['thoigian', 'created_at'], ['time', 'created_at'], ['timestamp', 'created_at'],
  ['nhietdo', 'temperature'], ['doam', 'humidity'], ['mq2', 'mq2_value'], ['mq135', 'mq135_value']]) {
  HEADER_MAP.set(alias, key);
}

// Bộ đọc CSV nhỏ: hỗ trợ dấu ngoặc kép, xuống dòng trong ô, tự nhận dấu phân cách "," hoặc ";"
function parseCsv(text) {
  const src = text.replace(/^﻿/, '');
  const firstLine = src.split(/\r?\n/, 1)[0] || '';
  const delim = (firstLine.match(/;/g) || []).length > (firstLine.match(/,/g) || []).length ? ';' : ',';
  const rows = [];
  let row = [], field = '', inQuotes = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"' && src[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') inQuotes = false;
      else field += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === delim) { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && src[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += ch;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return { rows: rows.filter((r) => r.some((c) => c.trim() !== '')), delim };
}

async function parseXlsx(buffer) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  const ws = wb.worksheets[0];
  if (!ws) return { rows: [] };
  const rows = [];
  ws.eachRow({ includeEmpty: false }, (r) => {
    const vals = [];
    for (let c = 1; c <= r.cellCount; c++) {
      let v = r.getCell(c).value;
      if (v && typeof v === 'object' && !(v instanceof Date)) v = v.result ?? v.text ?? v.richText?.map((t) => t.text).join('') ?? '';
      vals.push(v);
    }
    rows.push(vals);
  });
  return { rows };
}

function toNumber(v) {
  if (v === null || v === undefined || v === '') return undefined;
  if (typeof v === 'number') return v;
  const s = String(v).trim().replace(/\s/g, '');
  // Chấp nhận dấu phẩy thập phân kiểu Việt Nam khi không có dấu chấm ("33,5")
  const n = Number(/^-?\d+,\d+$/.test(s) ? s.replace(',', '.') : s);
  return Number.isFinite(n) ? n : NaN;
}
function toBool(v) {
  if (v === null || v === undefined || v === '') return undefined;
  if (typeof v === 'boolean') return v;
  const s = headerKey(v);
  if (['1', 'true', 'co', 'yes', 'x'].includes(s)) return true;
  if (['0', 'false', 'khong', 'no'].includes(s)) return false;
  return 'invalid';
}

// Bảng (mảng các mảng) -> { records: [{ line, time, data }], errors: [{ line, message }], columns }
// Mỗi dòng được kiểm tra bằng đúng validateReading của API ESP32.
function readTable(rows, deviceId, { now = Date.now() } = {}) {
  if (!rows.length) return { records: [], errors: [{ line: 1, message: 'File trống' }], columns: [] };
  const header = rows[0].map((h) => HEADER_MAP.get(headerKey(h)) || null);
  const missing = ['created_at', 'temperature', 'humidity', 'mq2_value', 'mq135_value'].filter((k) => !header.includes(k));
  if (missing.length) {
    const names = missing.map((k) => READING_COLUMNS.find((c) => c.key === k).header);
    return { records: [], errors: [{ line: 1, message: `Thiếu cột: ${names.join(', ')}` }], columns: header };
  }
  if (rows.length - 1 > MAX_IMPORT_ROWS) {
    return { records: [], errors: [{ line: 1, message: `Quá ${MAX_IMPORT_ROWS} dòng, hãy chia nhỏ file` }], columns: header };
  }
  const records = [];
  const errors = [];
  const earliest = Date.UTC(2020, 0, 1);
  for (let i = 1; i < rows.length; i++) {
    const line = i + 1;
    const raw = {};
    header.forEach((k, idx) => { if (k) raw[k] = rows[i][idx]; });
    const time = parseVnTime(raw.created_at instanceof Date ? raw.created_at : String(raw.created_at ?? ''));
    if (!time) { errors.push({ line, message: 'Thời gian không đọc được (dạng YYYY-MM-DD HH:mm:ss, giờ Việt Nam)' }); continue; }
    if (time.getTime() > now + 5 * 60 * 1000) { errors.push({ line, message: 'Thời gian ở tương lai' }); continue; }
    if (time.getTime() < earliest) { errors.push({ line, message: 'Thời gian trước năm 2020' }); continue; }
    const body = { device_id: deviceId };
    for (const k of ['temperature', 'humidity', 'mq2_value', 'mq135_value', 'mq2_mv', 'mq135_mv']) {
      const n = toNumber(raw[k]);
      if (n !== undefined) body[k] = n;
    }
    if (body.temperature === undefined && body.humidity === undefined)
      body.temperature = body.humidity = null;
    const w = toBool(raw.warming_up);
    if (w === 'invalid') { errors.push({ line, message: 'Cột "Đang làm nóng" chỉ nhận Có/Không, 1/0' }); continue; }
    if (w !== undefined) body.warming_up = w;
    const { errors: errs, data } = validateReading(body);
    if (errs.length) { errors.push({ line, message: errs.join('; ') }); continue; }
    records.push({ line, time, data });
  }
  return { records, errors, columns: header };
}

async function readImportFile(buffer, filename, deviceId, opts) {
  const isXlsx = /\.xlsx$/i.test(filename || '') || (buffer[0] === 0x50 && buffer[1] === 0x4b); // "PK" = file zip
  const { rows } = isXlsx ? await parseXlsx(buffer) : parseCsv(buffer.toString('utf8'));
  return { format: isXlsx ? 'xlsx' : 'csv', ...readTable(rows, deviceId, opts) };
}

module.exports = {
  READING_COLUMNS, ALERT_COLUMNS, LEVEL_TEXT, MAX_IMPORT_ROWS,
  toVnString, parseVnTime, toCsv, toXlsx, parseCsv, parseXlsx, readTable, readImportFile, headerKey,
};
