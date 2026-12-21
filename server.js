const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const db = require('./db/db');
const { THRESHOLDS, levelWithHysteresis } = require('./thresholds');
const { derive, IAQ_BANDS, CO2_OUTDOOR_PPM, LPG_LEL_PPM } = require('./sensors');
const { createNotifier } = require('./notify');
const { validateReading } = require('./validate');
const { READING_COLUMNS, ALERT_COLUMNS, LEVEL_TEXT, toVnString, parseVnTime, toCsv, toXlsx, readImportFile } = require('./datafile');
const { sendTelegram, telegramEnabled } = require('./telegram');
const { createAuth } = require('./auth');
const { createSettings } = require('./settings');
const { createDetector, trainForest, trainingSet, LABELS: AI_LABELS, FEATURES: AI_FEATURES, MODEL_FILE } = require('./anomaly');
const { dailyReport, summarize, strip, dayRange } = require('./report');
const { createAssistant } = require('./assistant');

// Cài đặt chỉnh trên web (ngưỡng, Telegram) — settings.js, lưu bảng dbo.settings
const settings = createSettings(db);

// Thông báo ra điện thoại (Telegram). Gửi sau khi đã lưu DB, không chờ, lỗi gửi không ảnh hưởng việc lưu.
// allow: tôn trọng cài đặt tắt tin / giờ yên lặng (gas nguy hiểm luôn gửi).
const notifier = createNotifier({ send: sendTelegram, allow: (kind, info, t) => settings.allowTelegram(kind, info, t) });

// AI phát hiện bất thường (anomaly.js): nạp mô hình đã huấn luyện (npm run ai:train)
const detector = createDetector();
const auth = createAuth();
const assistant = createAssistant({ db, settings });

// Kết nối SQL Server lấy từ biến môi trường MSSQL_* trong .env (xem env.example), dùng một pool chung.
// Không ghi tài khoản/mật khẩu vào code.
if (require.main === module) db.checkDbEnv();

const app = express();
app.use(cors());
app.use(express.json());

// Đăng nhập bằng mật khẩu chung (auth.js). Đặt trước mọi route; mạch ESP32 được miễn.
auth.routes(app);
app.use(auth.guard);

// ---------- Chỉ nhận GHI dữ liệu từ mạng nội bộ ----------
// Web được đưa lên internet qua Cloudflare Tunnel (cloudflared chạy trên cùng máy, nên mọi request
// từ internet đều có địa chỉ nguồn 127.0.0.1). Cloudflare luôn gắn header Cf-Connecting-IP / Cf-Ray
// vào request đi qua nó, nên dựa vào header để nhận biết. Mạch ESP32 gửi thẳng qua Wi-Fi nhà
// (không có các header này) nên không bị ảnh hưởng. Ngăn người ngoài gửi số đo giả -> cảnh báo
// gas / Telegram giả, và nhập dữ liệu rác vào CSDL (dù đã qua lớp đăng nhập Cloudflare Access).
function fromInternet(req) {
    return Boolean(req.headers['cf-connecting-ip'] || req.headers['cf-ray']);
}
function localOnly(req, res, next) {
    if (fromInternet(req)) {
        return res.status(403).json({ error: 'Chỉ thực hiện được từ mạng nội bộ (máy chạy server).' });
    }
    next();
}

// Ngoại lệ duy nhất: mạch gửi số đo qua internet (ví dụ phát 4G từ điện thoại khi demo xa nhà)
// được nhận nếu kèm đúng khóa thiết bị (header X-Device-Key = biến DEVICE_KEY trong .env).
// Không đặt DEVICE_KEY (hoặc khóa < 16 ký tự) thì giữ nguyên luật chặn như localOnly.
// Lớp trước đó: Cloudflare Access chỉ cho qua request có Service Token của mạch.
const DEVICE_KEY = process.env.DEVICE_KEY || '';
const remoteDeviceEnabled = DEVICE_KEY.length >= 16;
function deviceKeyOk(req) {
    if (!remoteDeviceEnabled) return false;
    const got = Buffer.from(String(req.headers['x-device-key'] || ''));
    const want = Buffer.from(DEVICE_KEY);
    return got.length === want.length && crypto.timingSafeEqual(got, want);
}
function localOrDevice(req, res, next) {
    if (!fromInternet(req) || deviceKeyOk(req)) return next();
    return res.status(403).json({ error: 'Chỉ thực hiện được từ mạng nội bộ hoặc từ thiết bị có khóa.' });
}

// Kiểm tra dữ liệu ESP32 gửi lên: validate.js (dùng chung với nhập file)

// Đọc tham số số nguyên từ query string, có giá trị mặc định và giới hạn.
function intParam(value, def, min, max) {
    const n = parseInt(value, 10);
    if (Number.isNaN(n)) return def;
    return Math.min(Math.max(n, min), max);
}

// Các giá trị dùng để xét cảnh báo cho một số đo.
// Khí: dùng ppm ước lượng nếu thiết bị đã hiệu chuẩn và có mV, nếu không thì dùng ngưỡng RAW.
// Trong lúc cảm biến MQ làm nóng (warming_up) không xét khí, tránh báo động giả lúc mới cấp điện.
function alertInputs(data, d) {
    const THRESHOLDS = settings.thresholds();   // ngưỡng đang dùng (có thể đã chỉnh trên web)
    const list = [
        { metric: 'temperature', value: data.temperature, t: THRESHOLDS.temperature },
        { metric: 'humidity', value: data.humidity, t: THRESHOLDS.humidity },
    ];
    if (!data.warming_up) {
        list.push(d.co2_ppm != null
            ? { metric: 'mq135_value', value: d.co2_ppm, t: THRESHOLDS.mq135_value }
            : { metric: 'mq135_value', value: data.mq135_value, t: THRESHOLDS.mq135_value.raw });
        list.push(d.lpg_ppm != null
            ? { metric: 'mq2_value', value: d.lpg_ppm, t: THRESHOLDS.mq2_value }
            : { metric: 'mq2_value', value: data.mq2_value, t: THRESHOLDS.mq2_value.raw });
    }
    return list;
}

// Bỏ R0 khỏi dữ liệu trả cho web, thêm các giá trị ước lượng
function present(row) {
    const { r0_mq2, r0_mq135, ...rest } = row;
    return { ...rest, ...derive(row, { r0_mq2, r0_mq135 }), anomaly_label: row.anomaly ? AI_LABELS[row.anomaly] : null };
}

// ---------- Ghi cảnh báo khi chỉ số chuyển lên mức cao hơn ----------
// Nhớ mức gần nhất của từng (thiết bị, chỉ số). Chỉ ghi cảnh báo khi mức TĂNG
// (0 -> 1, 0 -> 2, 1 -> 2), để không ghi một cảnh báo mỗi 3 giây khi chỉ số đứng yên ở mức cao.
// Khi chỉ số về bình thường, mức được đặt lại 0, lần vượt ngưỡng sau sẽ ghi cảnh báo mới.
// Lưu trong bộ nhớ: khởi động lại server thì lần vượt ngưỡng đầu tiên sẽ được ghi lại.
const lastLevel = new Map();
const live = new Map(); // Chỉ gắn mức đã commit cho đúng id mẫu của thiết bị.


// 1. API Nhận dữ liệu từ ESP32 gửi lên
app.post('/api/sensor-data', localOrDevice, async (req, res) => {
    const { errors, data } = validateReading(req.body || {});
    if (errors.length) {
        console.warn("⚠️ Dữ liệu không hợp lệ:", errors.join('; '));
        return res.status(400).json({ error: "Dữ liệu không hợp lệ", details: errors });
    }
    console.log("📥 Đã nhận dữ liệu từ ESP32:", data);

    try {
        const dev = await db.query('SELECT name, location, r0_mq2, r0_mq135 FROM dbo.devices WHERE id = @id', { id: data.device_id });
        if (!dev.length) {
            return res.status(400).json({ error: `Thiết bị ${data.device_id} chưa được đăng ký` });
        }
        const derived = derive(data, dev[0]);
        // AI đánh giá số đo trước khi lưu: mất tín hiệu MQ-135 -> giữ mức CO2 trước đó;
        // gas KHÔNG BAO GIỜ bị bỏ, chỉ gắn nhãn nghi ngờ.
        const ai = detector.evaluate(data.device_id, data, derived.co2_ppm);

        const levels = {};
        const newAlerts = [];
        const recovered = [];   // chỉ số vừa hạ hẳn về bình thường (chỉ xét chỉ số có đánh giá ở lần này)

        // Số đo và cảnh báo được lưu cùng một transaction, lỗi thì không lưu gì
        const readingId = await db.transaction(async (q) => {
            const ins = await q(
                `INSERT INTO dbo.sensor_readings
                   (device_id, temperature, humidity, mq2_value, mq135_value, mq2_mv, mq135_mv, warming_up, anomaly, anomaly_score)
                 OUTPUT INSERTED.id
                 VALUES (@device_id, @temperature, @humidity, @mq2_value, @mq135_value, @mq2_mv, @mq135_mv, @warming_up, @anomaly, @anomaly_score)`,
                {
                    device_id: data.device_id, temperature: [db.sql.Float, data.temperature], humidity: [db.sql.Float, data.humidity],
                    mq2_value: data.mq2_value, mq135_value: data.mq135_value,
                    mq2_mv: [db.sql.Int, data.mq2_mv], mq135_mv: [db.sql.Int, data.mq135_mv],
                    warming_up: [db.sql.Bit, data.warming_up],
                    anomaly: [db.sql.NVarChar(20), ai.anomaly], anomaly_score: [db.sql.Float, ai.score],
                }
            );
            const id = ins[0].id;

            for (const { metric, value, t } of alertInputs(data, derived)) {
                const prev = lastLevel.get(`${data.device_id}:${metric}`) || 0;
                if (value == null || (metric === 'mq2_value' && data.mq2_mv === 0) ||
                    (metric === 'mq135_value' && ai.suppressCo2)) { levels[metric] = prev; continue; }   // giữ nguyên trạng thái
                const level = levelWithHysteresis(value, t, prev);   // cùng vùng trễ 10 % với firmware
                levels[metric] = level;
                if (level > prev) {
                    const threshold = level === 2 ? t.danger : t.warn;
                    const suspect = ai.fault;
                    await q(
                        `INSERT INTO dbo.alerts (device_id, reading_id, metric, level, value, threshold, unit, suspect)
                         VALUES (@device_id, @reading_id, @metric, @level, @value, @threshold, @unit, @suspect)`,
                        { device_id: data.device_id, reading_id: [db.sql.BigInt, id], metric, level,
                          value: [db.sql.Float, value], threshold: [db.sql.Float, threshold], unit: t.unit,
                          suspect: [db.sql.Bit, suspect] }
                    );
                    const note = suspect ? `nghi do nhiễu/lỗi cảm biến (${ai.label}). Dữ liệu cần xác minh, không tự quay lại khu vực nghi rò rỉ.`
                        : (ai.anomaly === 'gas_event' && metric === 'mq2_value') ? 'dáng tăng giống khí gas thật (chỉ MQ-2 tăng).' : null;
                    newAlerts.push({ metric, level, value, threshold, unit: t.unit, label: THRESHOLDS[metric].label, suspect, note });
                } else if (prev >= 1 && level === 0) {
                    recovered.push({ metric, value, unit: t.unit, label: THRESHOLDS[metric].label });
                }
            }
            return id;
        });

        const device = { id: data.device_id, name: dev[0].name, location: dev[0].location };
        live.set(data.device_id, { id: String(readingId), levels });
        notifier.onReading(device);
        for (const a of newAlerts) notifier.onAlert(device, a);
        for (const r of recovered) notifier.onRecover(device, r);

        // Chỉ cập nhật mức đã nhớ sau khi lưu thành công (khí không xét khi làm nóng -> coi như 0)
        for (const metric of Object.keys(THRESHOLDS)) {
            lastLevel.set(`${data.device_id}:${metric}`, levels[metric] || 0);
        }
        if (newAlerts.length) console.warn("🚨 Cảnh báo mới:", newAlerts);

        if (ai.anomaly) console.warn(`🤖 AI: ${ai.label}${ai.score != null ? ` (điểm ${ai.score.toFixed(3)})` : ''}`);

        res.status(201).json({ message: "Đã lưu vào CSDL", id: readingId, alerts: newAlerts, ...derived, anomaly: ai.anomaly });
    } catch (err) {
        if (err.number === db.ERR.FOREIGN_KEY) { // vi phạm khóa ngoại: device_id chưa có trong bảng devices
            return res.status(400).json({ error: `Thiết bị ${data.device_id} chưa được đăng ký` });
        }
        console.error("❌ Lỗi Database:", err.message);
        res.status(500).json({ error: "Lỗi Server" });
    }
});

// 2. API Cho Web Dashboard lấy dữ liệu mới nhất (kèm giá trị ước lượng nếu đã hiệu chuẩn)
app.get('/api/latest-data', async (req, res) => {
    try {
        const rows = await db.query(
            `SELECT TOP 1 r.*, d.r0_mq2, d.r0_mq135, d.name AS device_name, d.location AS device_location
             FROM dbo.sensor_readings r JOIN dbo.devices d ON d.id = r.device_id
             WHERE r.source = N'device' ORDER BY r.id DESC`
        );
        if (!rows.length) return res.json({});
        const row = rows[0], cached = live.get(row.device_id);
        res.json({ ...present(row), levels: cached?.id === String(row.id) ? cached.levels : null });
    } catch (err) {
        console.error("❌ Lỗi Database:", err.message);
        res.status(500).json({ error: "Lỗi lấy dữ liệu" });
    }
});

// Gộp số đo theo từng `step` phút: trung bình từng cột; khí chỉ lấy mẫu ngoài thời gian làm nóng,
// nhiệt độ/độ ẩm bỏ mẫu DHT22 lỗi (0 °C và 0 % cùng lúc, dây lỏng 15/11/2026).
// Dùng chung cho xuất file gộp, biểu đồ khoảng dài và so sánh hai khoảng.
async function aggregateReadings(deviceId, from, to, step) {
    return db.query(
        `SELECT DATEADD(MINUTE, (DATEDIFF(MINUTE, '2020-01-01', CAST(SWITCHOFFSET(created_at, '+00:00') AS DATETIME2)) / @step) * @step,
                        CAST('2020-01-01' AS DATETIME2)) AS created_at,
                AVG(CASE WHEN NOT (temperature = 0 AND humidity = 0) THEN temperature END) AS temperature,
                AVG(CASE WHEN NOT (temperature = 0 AND humidity = 0) THEN humidity END) AS humidity,
                AVG(CASE WHEN warming_up = 0 THEN CAST(mq2_value AS FLOAT) END) AS mq2_value,
                AVG(CASE WHEN warming_up = 0 THEN CAST(mq2_mv AS FLOAT) END) AS mq2_mv,
                AVG(CASE WHEN warming_up = 0 THEN CAST(mq135_value AS FLOAT) END) AS mq135_value,
                AVG(CASE WHEN warming_up = 0 THEN CAST(mq135_mv AS FLOAT) END) AS mq135_mv,
                MAX(CAST(warming_up AS INT)) AS warming_up, COUNT(*) AS samples
         FROM dbo.sensor_readings
         WHERE device_id = @device AND created_at >= @from AND created_at < @to
         GROUP BY DATEDIFF(MINUTE, '2020-01-01', CAST(SWITCHOFFSET(created_at, '+00:00') AS DATETIME2)) / @step
         ORDER BY created_at`,
        { device: deviceId, from: [db.sql.DateTimeOffset, from], to: [db.sql.DateTimeOffset, to], step });
}

// Thời điểm trong query: số mili giây hoặc chuỗi ISO 8601; null nếu sai
function timeParam(v) {
    if (v === undefined || v === '') return null;
    const d = /^\d+$/.test(String(v)) ? new Date(Number(v)) : new Date(String(v));
    return Number.isNaN(d.getTime()) ? null : d;
}

const HISTORY_RAW_MAX_MIN = 240;     // tới 4 giờ trả số đo thô (≈ 4800 dòng); dài hơn thì gộp
const HISTORY_MAX_POINTS = 1500;     // đủ mịn cho biểu đồ rộng ~1500 px
const HISTORY_MAX_DAYS = 92;
const HISTORY_STEPS = [1, 2, 5, 10, 15, 30, 60, 180, 360, 720, 1440];

// 3. API lịch sử số đo cho biểu đồ:
//    /api/history?minutes=60&device_id=1            khoảng gần nhất, minutes 1..1440 (mặc định 60)
//    /api/history?from=<ISO|ms>&to=<ISO|ms>&device_id=1   khoảng tùy chọn, tối đa 92 ngày
//    Khoảng ≤ 4 giờ: số đo thô (tối đa 5000 dòng). Dài hơn: gộp theo bước phút sao cho ≤ ~1500 điểm,
//    mỗi dòng có agg_minutes và samples. Cũ -> mới.
app.get('/api/history', async (req, res) => {
    const deviceId = intParam(req.query.device_id, 1, 1, 2147483647);
    let from, to, minutes;
    if (req.query.from !== undefined || req.query.to !== undefined) {
        from = timeParam(req.query.from);
        to = timeParam(req.query.to) || new Date();
        if (!from || to <= from) return res.status(400).json({ error: 'Khoảng thời gian không hợp lệ ("từ" phải trước "đến")' });
        if (to - from > HISTORY_MAX_DAYS * 86400000) return res.status(400).json({ error: `Tối đa ${HISTORY_MAX_DAYS} ngày` });
        minutes = Math.ceil((to - from) / 60000);
    } else {
        minutes = intParam(req.query.minutes, 60, 1, 1440);
        to = new Date();
        from = new Date(to.getTime() - minutes * 60000);
    }
    try {
        const devs = await db.query('SELECT id, r0_mq2, r0_mq135 FROM dbo.devices WHERE id = @id', { id: deviceId });
        if (!devs.length) return res.status(404).json({ error: `Không có thiết bị ${deviceId}` });
        const dev = devs[0];
        if (minutes <= HISTORY_RAW_MAX_MIN) {
            const rows = await db.query(
                `SELECT TOP 5000 id, device_id, temperature, humidity, mq2_value, mq135_value,
                        mq2_mv, mq135_mv, warming_up, created_at
                 FROM dbo.sensor_readings
                 WHERE device_id = @device AND created_at >= @from AND created_at < @to
                 ORDER BY created_at ASC`,
                { device: deviceId, from: [db.sql.DateTimeOffset, from], to: [db.sql.DateTimeOffset, to] }
            );
            return res.json({ device_id: deviceId, minutes, step: 0, count: rows.length,
                data: rows.map((r) => ({ ...r, ...derive(r, dev) })) });
        }
        const step = HISTORY_STEPS.find((s) => minutes / s <= HISTORY_MAX_POINTS) || 1440;
        const list = await aggregateReadings(deviceId, from, to, step);
        // Khí của dòng gộp chỉ tính từ mẫu ngoài thời gian làm nóng, nên không đánh dấu làm nóng
        // trừ khi cả khoảng gộp đều đang làm nóng (không có mV).
        const data = list.map((r) => ({
            ...r, device_id: deviceId, agg_minutes: step,
            warming_up: r.warming_up === 1 && r.mq2_mv == null,
            ...derive(r, dev),
        }));
        res.json({ device_id: deviceId, minutes, step, count: data.length, data });
    } catch (err) {
        console.error("❌ Lỗi Database:", err.message);
        res.status(500).json({ error: "Lỗi lấy lịch sử" });
    }
});

// 4. API lịch sử cảnh báo: /api/alerts?limit=20&device_id=1&status=all|open|acked (device_id không bắt buộc)
//    limit: 1..200 (mặc định 20), mới nhất trước
app.get('/api/alerts', async (req, res) => {
    const limit = intParam(req.query.limit, 20, 1, 200);
    const deviceId = req.query.device_id === undefined ? null : intParam(req.query.device_id, null, 1, 2147483647);
    try {
        const rows = await db.query(
            `SELECT TOP (@limit) id, device_id, reading_id, metric, level, value, threshold, unit, created_at,
                    ack_at, ack_note, CAST(suspect AS BIT) AS suspect
             FROM dbo.alerts
             WHERE (@device IS NULL OR device_id = @device)
               AND (@status = 'all' OR (@status = 'open' AND ack_at IS NULL) OR (@status = 'acked' AND ack_at IS NOT NULL))
             ORDER BY created_at DESC`,
            { device: [db.sql.Int, deviceId], limit, status: ['open', 'acked'].includes(req.query.status) ? req.query.status : 'all' }
        );
        const data = rows.map((a) => ({ ...a, label: THRESHOLDS[a.metric].label }));
        res.json({ count: data.length, data });
    } catch (err) {
        console.error("❌ Lỗi Database:", err.message);
        res.status(500).json({ error: "Lỗi lấy cảnh báo" });
    }
});

// 5. Ngưỡng và thang chỉ số đang dùng (web lấy từ đây để hiển thị đúng như server)
app.get('/api/thresholds', (req, res) => {
    res.json({ thresholds: settings.thresholds(), defaults: THRESHOLDS, iaq_bands: IAQ_BANDS, co2_outdoor_ppm: CO2_OUTDOOR_PPM, lpg_lel_ppm: LPG_LEL_PPM });
});

// ---------- Xuất / nhập file CSV, Excel ----------
const EXPORT_MAX_ROWS = 100000;    // ~3,5 ngày dữ liệu thô (3 s/mẫu); dài hơn thì chọn gộp theo phút/giờ
const EXPORT_MAX_DAYS = 92;
const STEPS = { raw: 0, '1m': 1, '5m': 5, '1h': 60 };

// "YYYY-MM-DD" (giờ VN) -> Date lúc 00:00 giờ VN; null nếu sai
function vnDay(s) {
    return typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) ? parseVnTime(`${s} 00:00:00`) : null;
}

// 7. Xuất file: /api/export?kind=readings|alerts&from=YYYY-MM-DD&to=YYYY-MM-DD&device_id=1&step=raw|1m|5m|1h&format=csv|xlsx
//    from/to là ngày theo giờ Việt Nam, lấy trọn cả hai ngày.
app.get('/api/export', async (req, res) => {
    const kind = req.query.kind === 'alerts' ? 'alerts' : 'readings';
    const format = req.query.format === 'csv' ? 'csv' : 'xlsx';
    const step = STEPS[req.query.step] ?? 0;
    const deviceId = intParam(req.query.device_id, 1, 1, 2147483647);
    const today = toVnString(new Date()).slice(0, 10);
    const fromDay = req.query.from || today;
    const toDay = req.query.to || fromDay;
    const from = vnDay(fromDay);
    const toStart = vnDay(toDay);
    if (!from || !toStart || toStart < from) return res.status(400).json({ error: 'Ngày không hợp lệ (dạng YYYY-MM-DD, "từ" không sau "đến")' });
    const to = new Date(toStart.getTime() + 24 * 3600 * 1000);
    if ((to - from) / 86400000 > EXPORT_MAX_DAYS) return res.status(400).json({ error: `Tối đa ${EXPORT_MAX_DAYS} ngày mỗi lần xuất` });

    try {
        const devs = await db.query('SELECT id, name, location, r0_mq2, r0_mq135 FROM dbo.devices WHERE id = @id', { id: deviceId });
        if (!devs.length) return res.status(404).json({ error: `Không có thiết bị ${deviceId}` });
        const dev = devs[0];
        const range = { device: deviceId, from: [db.sql.DateTimeOffset, from], to: [db.sql.DateTimeOffset, to] };
        let columns, rows, sheet;

        if (kind === 'alerts') {
            const list = await db.query(
                `SELECT created_at, device_id, metric, level, value, threshold, unit FROM dbo.alerts
                 WHERE device_id = @device AND created_at >= @from AND created_at < @to ORDER BY created_at`, range);
            rows = list.map((a) => ({ ...a, label: THRESHOLDS[a.metric].label, level_text: LEVEL_TEXT[a.level] }));
            columns = ALERT_COLUMNS;
            sheet = 'Cảnh báo';
        } else if (step === 0) {
            const list = await db.query(
                `SELECT TOP (@max) created_at, device_id, temperature, humidity, mq2_value, mq2_mv,
                        mq135_value, mq135_mv, warming_up, source
                 FROM dbo.sensor_readings
                 WHERE device_id = @device AND created_at >= @from AND created_at < @to ORDER BY created_at`,
                { ...range, max: EXPORT_MAX_ROWS + 1 });
            if (list.length > EXPORT_MAX_ROWS) {
                return res.status(400).json({ error: `Quá ${EXPORT_MAX_ROWS} dòng dữ liệu thô. Chọn khoảng ngắn hơn hoặc gộp theo phút/giờ.` });
            }
            rows = list.map((r) => ({ ...r, ...derive(r, dev) }));
            columns = READING_COLUMNS;
            sheet = 'Số đo';
        } else {
            // Gộp theo khoảng thời gian (aggregateReadings). ppm/IAQ của dòng gộp tính từ mV trung bình
            // (gần đúng, vì quan hệ mV -> ppm không tuyến tính).
            const list = await aggregateReadings(deviceId, from, to, step);
            rows = list.map((r) => ({ ...r, device_id: deviceId, warming_up: r.warming_up === 1, ...derive(r, dev) }));
            columns = [...READING_COLUMNS.filter((c) => c.key !== 'source'), { key: 'samples', header: 'Số mẫu gộp', num: 0 }];
            sheet = `Số đo (gộp ${req.query.step})`;
        }

        const name = `${kind === 'alerts' ? 'canh-bao' : 'so-do'}_thietbi${deviceId}_${fromDay}_${toDay}${step ? `_gop${req.query.step}` : ''}.${format}`;
        res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
        if (format === 'csv') {
            res.type('text/csv; charset=utf-8').send(toCsv(columns, rows));
        } else {
            const buf = await toXlsx(columns, rows, { sheet, title: `${dev.name} ${fromDay} – ${toDay}` });
            res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(buf);
        }
    } catch (err) {
        console.error("❌ Lỗi xuất file:", err.message);
        res.status(500).json({ error: "Lỗi xuất file" });
    }
});

// 8. Nhập file số đo: POST /api/import?device_id=1&filename=ten.xlsx[&commit=1], thân request là nội dung file.
//    Không có commit=1: chỉ kiểm tra và trả về tóm tắt (không ghi gì). Có commit=1: ghi các dòng hợp lệ, không trùng.
//    Dữ liệu nhập được đánh dấu source = 'import', không tạo cảnh báo và không gửi Telegram (là dữ liệu quá khứ).
app.post('/api/import', localOnly, express.raw({ type: () => true, limit: '10mb' }), async (req, res) => {
    const deviceId = intParam(req.query.device_id, 1, 1, 2147483647);
    const commit = req.query.commit === '1';
    const filename = String(req.query.filename || '');
    if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Chưa có nội dung file' });
    try {
        const devs = await db.query('SELECT id FROM dbo.devices WHERE id = @id', { id: deviceId });
        if (!devs.length) return res.status(404).json({ error: `Không có thiết bị ${deviceId}` });

        const parsed = await readImportFile(req.body, filename, deviceId);
        // Trùng trong file (cùng thời điểm) và trùng với dữ liệu đã có trong CSDL
        const seen = new Set();
        let dupFile = 0;
        const unique = [];
        for (const r of parsed.records) {
            const k = r.time.getTime();
            if (seen.has(k)) { dupFile++; continue; }
            seen.add(k); unique.push(r);
        }
        let dupDb = 0;
        let toInsert = unique;
        if (unique.length) {
            const times = unique.map((r) => r.time.getTime());
            // Thời gian trong file tròn đến giây (…:06.000), trong CSDL có phần nghìn giây (…:06.366):
            // cận dưới tròn xuống giây, cận trên lấy tới HẾT giây cuối (+999 ms), nếu không số đo của giây cuối
            // bị bỏ sót và bị nhập trùng (lỗi phát hiện khi viết Chương 3, 27/11/2026).
            const lo = Math.floor(Math.min(...times) / 1000) * 1000;
            const hi = Math.floor(Math.max(...times) / 1000) * 1000 + 999;
            const existing = await db.query(
                `SELECT created_at FROM dbo.sensor_readings WHERE device_id = @device AND created_at BETWEEN @a AND @b`,
                { device: deviceId, a: [db.sql.DateTimeOffset, new Date(lo)], b: [db.sql.DateTimeOffset, new Date(hi)] });
            // So đến giây: dữ liệu ESP32 có phần nghìn giây, file xuất ra chỉ còn đến giây
            const have = new Set(existing.map((e) => Math.floor(e.created_at.getTime() / 1000)));
            toInsert = unique.filter((r) => !have.has(Math.floor(r.time.getTime() / 1000)));
            dupDb = unique.length - toInsert.length;
        }
        const summary = {
            format: parsed.format,
            total_rows: parsed.records.length + parsed.errors.filter((e) => e.line > 1).length,
            valid: parsed.records.length,
            invalid: parsed.errors.length,
            duplicate_in_file: dupFile,
            duplicate_in_db: dupDb,
            to_insert: toInsert.length,
            from: toInsert.length ? toVnString(new Date(Math.min(...toInsert.map((r) => r.time.getTime())))) : null,
            to: toInsert.length ? toVnString(new Date(Math.max(...toInsert.map((r) => r.time.getTime())))) : null,
            errors: parsed.errors.slice(0, 50),
            committed: false,
        };
        if (!commit || !toInsert.length) return res.json(summary);

        await db.transaction(async (q, tx) => {
            const t = new db.sql.Table('[dbo].[sensor_readings]');
            t.create = false;
            t.columns.add('device_id', db.sql.Int, { nullable: false });
            t.columns.add('temperature', db.sql.Float, { nullable: true });
            t.columns.add('humidity', db.sql.Float, { nullable: true });
            t.columns.add('mq2_value', db.sql.Int, { nullable: true });
            t.columns.add('mq135_value', db.sql.Int, { nullable: true });
            t.columns.add('mq2_mv', db.sql.Int, { nullable: true });
            t.columns.add('mq135_mv', db.sql.Int, { nullable: true });
            t.columns.add('warming_up', db.sql.Bit, { nullable: false });
            t.columns.add('created_at', db.sql.DateTimeOffset(7), { nullable: false });
            t.columns.add('source', db.sql.NVarChar(10), { nullable: false });
            for (const { time, data: d } of toInsert) {
                t.rows.add(deviceId, d.temperature, d.humidity, d.mq2_value, d.mq135_value,
                    d.mq2_mv, d.mq135_mv, d.warming_up, time, 'import');
            }
            await new db.sql.Request(tx).bulk(t);
        });
        console.log(`📂 Đã nhập ${toInsert.length} số đo từ file (${parsed.format}) vào thiết bị ${deviceId}`);
        res.json({ ...summary, committed: true });
    } catch (err) {
        console.error("❌ Lỗi nhập file:", err.message);
        res.status(500).json({ error: "Lỗi nhập file (không có dòng nào được ghi)" });
    }
});

// 9. File mẫu để nhập: /api/import-template?format=xlsx|csv
//    Đúng các cột nhập được (bỏ cột tính toán), kèm 3 dòng ví dụ của ngày hôm qua để người dùng sửa / điền tiếp.
app.get('/api/import-template', async (req, res) => {
    const format = req.query.format === 'csv' ? 'csv' : 'xlsx';
    const columns = READING_COLUMNS.filter((c) => !c.derived);
    const day = toVnString(new Date(Date.now() - 86400000)).slice(0, 10);
    const t0 = parseVnTime(`${day} 08:00:00`).getTime();
    const rows = [
        { temperature: 30.2, humidity: 62.5, mq2_value: 105, mq2_mv: 78, mq135_value: 74, mq135_mv: 55 },
        { temperature: 30.2, humidity: 62.6, mq2_value: 104, mq2_mv: 77, mq135_value: 74, mq135_mv: 55 },
        { temperature: 30.3, humidity: 62.6, mq2_value: 106, mq2_mv: 78, mq135_value: 75, mq135_mv: 56 },
    ].map((r, i) => ({ ...r, created_at: new Date(t0 + i * 3000), device_id: 1, warming_up: false }));
    res.setHeader('Content-Disposition', `attachment; filename="mau-nhap-so-do.${format}"`);
    if (format === 'csv') return res.type('text/csv; charset=utf-8').send(toCsv(columns, rows));
    try {
        const buf = await toXlsx(columns, rows, { sheet: 'Số đo', title: 'File mẫu nhập số đo' });
        res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(buf);
    } catch (err) {
        console.error("❌ Lỗi tạo file mẫu:", err.message);
        res.status(500).json({ error: "Lỗi tạo file mẫu" });
    }
});

// ---------- Tương tác thêm (07/12/2026) ----------
// 8. Xác nhận đã xử lý cảnh báo: POST /api/alerts/:id/ack {note}  (bỏ xác nhận: DELETE cùng đường dẫn)
app.post('/api/alerts/ack-all', localOnly, async (req, res) => {
    const note = String((req.body && req.body.note) || '').trim().slice(0, 200) || null;
    try {
        const r = await db.query(
            'UPDATE dbo.alerts SET ack_at = SYSDATETIMEOFFSET(), ack_note = @note WHERE ack_at IS NULL',
            { note: [db.sql.NVarChar(200), note] });
        res.json({ ok: true, count: r.rowsAffected[0] });
    } catch (err) {
        console.error("❌ Lỗi Database:", err.message);
        res.status(500).json({ error: 'Lỗi xác nhận cảnh báo' });
    }
});
app.post('/api/alerts/:id/ack', localOnly, async (req, res) => {
    const id = intParam(req.params.id, 0, 0, Number.MAX_SAFE_INTEGER);
    const note = String((req.body && req.body.note) || '').trim().slice(0, 200) || null;
    try {
        const r = await db.query(
            `UPDATE dbo.alerts SET ack_at = SYSDATETIMEOFFSET(), ack_note = @note OUTPUT INSERTED.ack_at WHERE id = @id`,
            { id: [db.sql.BigInt, id], note: [db.sql.NVarChar(200), note] });
        if (!r.length) return res.status(404).json({ error: 'Không có cảnh báo này' });
        res.json({ ok: true, ack_at: r[0].ack_at, ack_note: note });
    } catch (err) {
        console.error("❌ Lỗi Database:", err.message);
        res.status(500).json({ error: 'Lỗi xác nhận cảnh báo' });
    }
});
app.delete('/api/alerts/:id/ack', localOnly, async (req, res) => {
    const id = intParam(req.params.id, 0, 0, Number.MAX_SAFE_INTEGER);
    try {
        await db.query('UPDATE dbo.alerts SET ack_at = NULL, ack_note = NULL WHERE id = @id', { id: [db.sql.BigInt, id] });
        res.json({ ok: true });
    } catch (err) {
        console.error("❌ Lỗi Database:", err.message);
        res.status(500).json({ error: 'Lỗi bỏ xác nhận' });
    }
});

// 9. Cài đặt: GET /api/settings; PUT /api/settings/thresholds {metric:{warn,danger}}; DELETE = về mặc định;
//    PUT /api/settings/telegram {enabled, quiet, quiet_from, quiet_to}; POST /api/settings/telegram/test
app.get('/api/settings', (req, res) => {
    res.json({ ...settings.get(), telegram_configured: telegramEnabled() });
});
app.put('/api/settings/thresholds', localOnly, async (req, res) => {
    try {
        const { errors } = await settings.setThresholds(req.body || {});
        if (errors.length) return res.status(400).json({ error: errors.join('; ') });
        console.log('⚙️ Đã đổi ngưỡng cảnh báo:', JSON.stringify(settings.get().overrides));
        res.json({ ok: true, thresholds: settings.thresholds() });
    } catch (err) {
        console.error("❌ Lỗi lưu cài đặt:", err.message);
        res.status(500).json({ error: 'Lỗi lưu cài đặt' });
    }
});
app.delete('/api/settings/thresholds', localOnly, async (req, res) => {
    try {
        await settings.resetThresholds();
        res.json({ ok: true, thresholds: settings.thresholds() });
    } catch (err) {
        console.error("❌ Lỗi lưu cài đặt:", err.message);
        res.status(500).json({ error: 'Lỗi lưu cài đặt' });
    }
});
app.put('/api/settings/telegram', localOnly, async (req, res) => {
    try {
        const { errors } = await settings.setTelegram(req.body || {});
        if (errors.length) return res.status(400).json({ error: errors.join('; ') });
        res.json({ ok: true, telegram: settings.get().telegram });
    } catch (err) {
        console.error("❌ Lỗi lưu cài đặt:", err.message);
        res.status(500).json({ error: 'Lỗi lưu cài đặt' });
    }
});
let lastTestMs = 0;
app.post('/api/settings/telegram/test', localOnly, async (req, res) => {
    if (!telegramEnabled()) return res.status(400).json({ error: 'Chưa cấu hình Telegram (TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID)' });
    if (Date.now() - lastTestMs < 30000) return res.status(429).json({ error: 'Vừa gửi thử, đợi 30 giây' });
    lastTestMs = Date.now();
    try {
        await sendTelegram(`🧪 Tin thử từ bảng điều khiển\nLúc: ${toVnString(new Date())}\nNếu bạn nhận được tin này, kênh cảnh báo điện thoại đang hoạt động.`);
        res.json({ ok: true });
    } catch (err) {
        res.status(503).json({ error: `Gửi lỗi: ${err.message}` });   // 503: đi qua Cloudflare vẫn giữ câu thông báo
    }
});

// 10. Báo cáo ngày: /api/report?from=YYYY-MM-DD&to=YYYY-MM-DD&device_id=1 (giờ VN, tối đa 31 ngày)
//     Trả từng ngày + dòng tổng (summary) để so sánh hai khoảng.
app.get('/api/report', async (req, res) => {
    const deviceId = intParam(req.query.device_id, 1, 1, 2147483647);
    const today = toVnString(new Date()).slice(0, 10);
    const fromDay = req.query.from || today, toDay = req.query.to || fromDay;
    const r = dayRange(fromDay, toDay);
    if (!r) return res.status(400).json({ error: 'Ngày không hợp lệ (YYYY-MM-DD, "từ" không sau "đến")' });
    if (r.days > 31) return res.status(400).json({ error: 'Tối đa 31 ngày mỗi lần' });
    try {
        const days = await dailyReport(db, deviceId, r.from, r.to);
        res.json({ from: fromDay, to: toDay, summary: summarize(days), days: strip(days) });
    } catch (err) {
        console.error("❌ Lỗi báo cáo:", err.message);
        res.status(500).json({ error: 'Lỗi tạo báo cáo' });
    }
});

// 11. AI: trạng thái mô hình, huấn luyện lại từ dữ liệu trong CSDL
app.get('/api/ai/status', async (req, res) => {
    try {
        const counts = await db.query(
            `SELECT anomaly, COUNT(*) AS n FROM dbo.sensor_readings
             WHERE anomaly IS NOT NULL AND created_at > DATEADD(HOUR, -24, SYSDATETIMEOFFSET()) GROUP BY anomaly`);
        const recent = await db.query(
            `SELECT TOP 10 id, created_at, anomaly, anomaly_score, mq2_mv, mq135_mv FROM dbo.sensor_readings
             WHERE anomaly IS NOT NULL ORDER BY id DESC`);
        res.json({ model: detector.status(), labels: AI_LABELS, last24h: counts,
            recent: recent.map((r) => ({ ...r, label: AI_LABELS[r.anomaly] })),
            assistant: { enabled: assistant.enabled, model: assistant.model } });
    } catch (err) {
        console.error("❌ Lỗi Database:", err.message);
        res.status(500).json({ error: 'Lỗi lấy trạng thái AI' });
    }
});
let training = false;
async function trainModel(deviceId = 1) {
    const dev = (await db.query('SELECT r0_mq2, r0_mq135 FROM dbo.devices WHERE id = @id', { id: deviceId }))[0] || {};
    const rows = await db.query(
        `SELECT temperature, humidity, mq2_mv, mq135_mv, CAST(warming_up AS INT) AS warming_up
           FROM dbo.sensor_readings WHERE device_id = @id AND source = N'device' ORDER BY created_at, id`, { id: deviceId });
    const co2 = new Map();
    for (const r of rows) { r.warming_up = r.warming_up === 1; co2.set(r, derive(r, dev).co2_ppm); }
    const X = trainingSet(rows, (r) => co2.get(r));
    if (X.length < 500) throw new Error(`Chưa đủ dữ liệu để huấn luyện (${X.length} số đo hợp lệ, cần ≥ 500)`);
    const model = trainForest(X);
    const info = { trained_at: new Date().toISOString(), device_id: deviceId, samples: X.length,
        trees: model.trees.length, subsample: model.n, threshold: Number(model.threshold.toFixed(4)), features: AI_FEATURES };
    fs.mkdirSync(path.dirname(MODEL_FILE), { recursive: true });
    fs.writeFileSync(MODEL_FILE, JSON.stringify({ info, model }));
    detector.setModel(model, info);
    return info;
}
app.post('/api/ai/train', localOnly, async (req, res) => {
    if (training) return res.status(409).json({ error: 'Đang huấn luyện' });
    training = true;
    try {
        const info = await trainModel();
        console.log(`🤖 Đã huấn luyện lại mô hình AI: ${info.samples} số đo, ngưỡng ${info.threshold}`);
        res.json({ ok: true, model: info });
    } catch (err) {
        res.status(400).json({ error: err.message });
    } finally { training = false; }
});

// 12. Trợ lý hỏi đáp (Google Gemini API): POST /api/assistant {question, history:[{role, content}]}
app.post('/api/assistant', async (req, res) => {
    try {
        const body = req.body || {};
        const out = await assistant.ask(body.question, Array.isArray(body.history) ? body.history : []);
        if (out.error) return res.status(out.status || 400).json({ error: out.error });
        res.json(out);
    } catch (err) {
        console.error("❌ Lỗi trợ lý:", err.status || '', err.message);
        const msg = [400, 401, 403].includes(err.status) && /key/i.test(err.message) ? 'Khóa API không hợp lệ'
            : err.status === 429 ? 'Hết hạn mức gọi API miễn phí, thử lại sau'
            : err.status === 503 ? 'Dịch vụ AI đang quá tải, thử lại sau'
            : err.status === 504 ? 'Trợ lý AI phản hồi quá lâu (Google đang quá tải), thử lại sau ít phút' : 'Lỗi gọi trợ lý AI';
        // 503 chứ không phải 502/504: Cloudflare thay trang lỗi 502/504 của server bằng trang của nó, trình duyệt mất câu thông báo
        res.status(503).json({ error: msg });
    }
});

// 6. Trả về giao diện Dashboard Web
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

// Xử lý lỗi chung (đặt sau mọi route): body không phải JSON -> 400 gọn,
// không trả trang lỗi mặc định có stack trace làm lộ đường dẫn thư mục trên máy.
app.use((err, req, res, next) => {
    if (err.type === 'entity.too.large') {
        return res.status(413).json({ error: "File quá lớn (tối đa 10 MB), hãy chia nhỏ file" });
    }
    if (err.type === 'entity.parse.failed') {
        return res.status(400).json({ error: "Body không phải JSON hợp lệ" });
    }
    console.error("❌ Lỗi không xử lý:", err.message);
    res.status(500).json({ error: "Lỗi Server" });
});

const PORT = Number(process.env.PORT) || 3000;
module.exports = app;
if (require.main === module) {
app.listen(PORT, () => {
    console.log(`🚀 Web Server đang chạy tại http://localhost:${PORT}`);
    console.log(telegramEnabled()
        ? '📲 Telegram: BẬT'
        : '📲 Telegram: TẮT (chưa có TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID trong .env)');
    console.log(auth.enabled
        ? '🔒 Đăng nhập: BẬT (mật khẩu chung APP_PASSWORD)'
        : '🔓 Đăng nhập: TẮT (chưa đặt APP_PASSWORD) — ai mở được web đều xem/chỉnh được');
    console.log(assistant.enabled
        ? `💬 Trợ lý AI: BẬT (${assistant.model})`
        : '💬 Trợ lý AI: TẮT (chưa có GEMINI_API_KEY hoặc GROQ_API_KEY)');
    console.log(remoteDeviceEnabled
        ? '🔑 Nhận số đo qua internet: BẬT (chỉ thiết bị có DEVICE_KEY)'
        : '🔑 Nhận số đo qua internet: TẮT (chỉ mạng nội bộ)');
});

// Phát hiện mạch mất kết nối. Lúc khởi động nạp thời điểm nhận dữ liệu gần nhất (trong 10 phút)
// để khởi động lại server khi mạch đang mất kết nối vẫn báo được.
db.query(
    `SELECT r.device_id AS id, d.name, d.location, r.created_at
     FROM (SELECT device_id, MAX(created_at) AS created_at
           FROM dbo.sensor_readings
           WHERE created_at > DATEADD(MINUTE, -10, SYSDATETIMEOFFSET())
           GROUP BY device_id) r
     JOIN dbo.devices d ON d.id = r.device_id`
).then((rows) => {
    for (const r of rows) notifier.onReading(r, r.created_at.getTime());
}).catch((err) => console.error("❌ Lỗi Database:", err.message));
setInterval(() => notifier.checkOffline(), 10 * 1000);

// Nạp cài đặt, mô hình AI và cửa sổ nền 20 số đo gần nhất (để AI đánh giá ngay số đo đầu tiên sau khi khởi động)
settings.load().catch((err) => console.error("❌ Lỗi nạp cài đặt:", err.message));
(async () => {
    if (detector.loadModel()) {
        const st = detector.status();
        console.log(`🤖 AI phát hiện bất thường: đã nạp mô hình (${st.samples} số đo, huấn luyện ${st.trained_at})`);
    } else {
        try {
            const info = await trainModel();
            console.log(`🤖 AI phát hiện bất thường: chưa có mô hình, đã huấn luyện từ ${info.samples} số đo`);
        } catch (err) { console.warn(`🤖 AI phát hiện bất thường: chỉ dùng luật vật lý (${err.message})`); }
    }
    const devs = await db.query('SELECT id FROM dbo.devices');
    for (const d of devs) {
        const rows = await db.query(
            `SELECT TOP 20 temperature, humidity, mq2_mv, mq135_mv FROM dbo.sensor_readings
             WHERE device_id = @id AND warming_up = 0 AND temperature IS NOT NULL AND humidity IS NOT NULL AND mq2_mv > 0 AND mq135_mv > 0
               AND (anomaly IS NULL OR anomaly NOT IN (N'open_circuit', N'out_of_range', N'electrical'))
             ORDER BY id DESC`, { id: d.id });
        detector.seed(d.id, rows.reverse());
    }
})().catch((err) => console.error("❌ Lỗi khởi tạo AI:", err.message));

}
