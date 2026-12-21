// Cài đặt chỉnh trên web (07/12/2026), lưu bảng dbo.settings (k, v JSON), giữ bản sao trong bộ nhớ.
//
// 1) "thresholds": ngưỡng cảnh báo do người dùng đặt, đè lên ngưỡng chuẩn của thresholds.js.
//    Chỉ áp dụng cho cảnh báo phía SERVER (ghi CSDL, Telegram, màu trên dashboard). Đèn/còi trên mạch
//    vẫn dùng ngưỡng chuẩn trong firmware (calibration.h) — an toàn tại chỗ không phụ thuộc mạng/web.
//    Giới hạn chỉnh (BOUNDS) chặn đặt ngưỡng vô nghĩa, ví dụ gas nguy hiểm vượt 50 %LEL.
// 2) "telegram": bật/tắt tin nhắn, giờ yên lặng. Gas mức NGUY HIỂM luôn được gửi, kể cả lúc tắt/yên lặng.
const { THRESHOLDS } = require('./thresholds');

const BOUNDS = {
  temperature: { min: 25, max: 70 },
  humidity: { min: 50, max: 98 },
  mq135_value: { min: 600, max: 5000 },
  mq2_value: { min: 200, max: 9000 },   // 9.000 ppm = 50 %LEL (LEL giả định 18.000 ppm)
};
const DEFAULT_TELEGRAM = { enabled: true, quiet: false, quiet_from: '22:00', quiet_to: '06:00' };

function validateThresholds(input) {
  const out = {}, errors = [];
  for (const [metric, v] of Object.entries(input || {})) {
    const t = THRESHOLDS[metric], b = BOUNDS[metric];
    if (!t || !b) { errors.push(`Chỉ số không hỗ trợ: ${metric}`); continue; }
    const warn = Number(v.warn), danger = v.danger == null || v.danger === '' ? null : Number(v.danger);
    if (!Number.isFinite(warn) || warn < b.min || warn > b.max) { errors.push(`${t.label}: ngưỡng cảnh báo phải trong ${b.min}–${b.max} ${t.unit}`); continue; }
    if (t.danger != null) {
      if (!Number.isFinite(danger) || danger < b.min || danger > b.max) { errors.push(`${t.label}: ngưỡng nguy hiểm phải trong ${b.min}–${b.max} ${t.unit}`); continue; }
      if (danger <= warn) { errors.push(`${t.label}: ngưỡng nguy hiểm phải lớn hơn ngưỡng cảnh báo`); continue; }
      out[metric] = { warn, danger };
    } else out[metric] = { warn };
  }
  return { errors, value: out };
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
function validateTelegram(input) {
  const v = { ...DEFAULT_TELEGRAM, ...(input || {}) };
  const errors = [];
  if (!HHMM.test(v.quiet_from) || !HHMM.test(v.quiet_to)) errors.push('Giờ yên lặng phải dạng HH:MM');
  return { errors, value: { enabled: Boolean(v.enabled), quiet: Boolean(v.quiet), quiet_from: v.quiet_from, quiet_to: v.quiet_to } };
}

// Phút trong ngày theo giờ Việt Nam (UTC+7, không có giờ mùa hè)
const vnMinutes = (ms) => { const d = new Date(ms + 7 * 3600000); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
const toMin = (s) => { const [h, m] = s.split(':').map(Number); return h * 60 + m; };
function inQuiet(tg, ms) {
  if (!tg.quiet) return false;
  const t = vnMinutes(ms), a = toMin(tg.quiet_from), b = toMin(tg.quiet_to);
  return a <= b ? t >= a && t < b : t >= a || t < b;   // khoảng qua nửa đêm, ví dụ 22:00–06:00
}

function createSettings(db) {
  let overrides = {}, telegram = { ...DEFAULT_TELEGRAM };

  async function load() {
    const rows = await db.query('SELECT k, v FROM dbo.settings');
    for (const r of rows) {
      const v = JSON.parse(r.v);
      if (r.k === 'thresholds') overrides = validateThresholds(v).value;
      if (r.k === 'telegram') telegram = validateTelegram(v).value;
    }
  }
  async function save(k, v) {
    await db.query(`MERGE dbo.settings AS t USING (SELECT @k AS k) s ON t.k = s.k
      WHEN MATCHED THEN UPDATE SET v = @v, updated_at = SYSDATETIMEOFFSET()
      WHEN NOT MATCHED THEN INSERT (k, v) VALUES (@k, @v);`, { k, v: JSON.stringify(v) });
  }

  // Ngưỡng đang dùng: bản chuẩn + phần người dùng đặt (giữ label, unit, raw)
  function thresholds() {
    const out = {};
    for (const [m, t] of Object.entries(THRESHOLDS)) out[m] = { ...t, ...(overrides[m] || {}), custom: Boolean(overrides[m]) };
    return out;
  }

  // Quyết định có gửi tin Telegram hay không (notify.js gọi trước khi gửi)
  function allowTelegram(kind, info = {}, ms = Date.now()) {
    const critical = kind === 'alert' && info.metric === 'mq2_value' && info.level === 2;
    if (critical) return true;
    if (!telegram.enabled) return false;
    return !inQuiet(telegram, ms);
  }

  return {
    load, thresholds, allowTelegram,
    get: () => ({ thresholds: thresholds(), overrides, defaults: THRESHOLDS, bounds: BOUNDS, telegram }),
    async setThresholds(input) {
      const { errors, value } = validateThresholds(input);
      if (errors.length) return { errors };
      overrides = value; await save('thresholds', value); return { errors: [] };
    },
    async resetThresholds() { overrides = {}; await save('thresholds', {}); },
    async setTelegram(input) {
      const { errors, value } = validateTelegram(input);
      if (errors.length) return { errors };
      telegram = value; await save('telegram', value); return { errors: [] };
    },
  };
}

module.exports = { createSettings, validateThresholds, validateTelegram, inQuiet, BOUNDS };
