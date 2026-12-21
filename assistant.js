// Trợ lý hỏi đáp bằng tiếng Việt về dữ liệu của hệ thống (07/12/2026), dùng Google Gemini API
// (khóa tạo miễn phí ở Google AI Studio; thư viện chính thức @google/genai).
//
// Vì sao "tool use" mà không nhét số liệu vào câu hỏi: mô hình tự chọn cần dữ liệu gì (số đo mới nhất,
// thống kê N giờ, cảnh báo, bất thường, ngưỡng) và gọi hàm của server để lấy SỐ THẬT từ SQL Server,
// nên câu trả lời có căn cứ, không bịa số. Các hàm đều CHỈ ĐỌC — trợ lý không thể đổi ngưỡng hay xóa dữ liệu.
// Khóa API đọc từ GEMINI_API_KEY; GROQ_API_KEY (tùy chọn) là nhà cung cấp DỰ PHÒNG: Gemini quá tải, hết hạn mức,
// treo hoặc lỗi thì tự chuyển sang Groq (API kiểu OpenAI, gọi bằng fetch, không thêm thư viện).
// Không có khóa nào thì tính năng tự tắt, phần còn lại của hệ thống chạy bình thường.
const { GoogleGenAI } = require('@google/genai');
const { dailyReport, summarize } = require('./report');
const { LABELS } = require('./anomaly');

const MODEL = process.env.AI_MODEL || 'gemini-3.8-flash';
// Mô hình dự phòng khi mô hình chính quá tải (503) hoặc hết hạn mức (429) — gói miễn phí hay gặp lúc đông người dùng
const FALLBACKS = (process.env.AI_FALLBACK_MODELS ?? 'gemini-3.6-flash,gemini-3.1-flash-lite')
  .split(',').map((m) => m.trim()).filter((m) => m && m !== MODEL);
const RETRY_STATUS = new Set([429, 500, 503, 504]);
const RETRY_DELAY_MS = Number(process.env.AI_RETRY_DELAY_MS ?? 300);
const COOLDOWN_MS = 2 * 60 * 1000;   // mô hình vừa quá tải thì tạm bỏ qua 2 phút cho các câu hỏi sau
// Giới hạn thời gian: Cloudflare cắt yêu cầu sau ~100 s (lỗi 524), nên trả lời (hoặc báo lỗi) trước 60 s
const CALL_TIMEOUT_MS = Number(process.env.AI_CALL_TIMEOUT_MS ?? 25000);   // mỗi lần gọi mô hình
const DEADLINE_MS = Number(process.env.AI_DEADLINE_MS ?? 60000);           // cả câu hỏi khi chỉ có một nhà cung cấp
const GEMINI_BUDGET_MS = 35000;   // có Groq dự phòng: Gemini tối đa 35 s, phần còn lại cho Groq
const TOTAL_MS = 85000;           // có cả hai: cả câu hỏi tối đa 85 s (< 100 s của Cloudflare)
const isTimeout = (e) => e?.name === 'AbortError' || e?.name === 'TimeoutError' || /abort|timed? ?out/i.test(e?.message || '');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MAX_TURNS = 6;            // tối đa 6 vòng gọi tool cho một câu hỏi
const MAX_Q = 1000, MAX_HISTORY = 10;
const RATE = { max: 30, windowMs: 10 * 60 * 1000 };   // giữ trong hạn mức miễn phí: 30 câu / 10 phút
const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';
const GROQ_MODEL = process.env.GROQ_MODEL || 'openai/gpt-oss-120b';   // mô hình production có tool use, có gói miễn phí

const SYSTEM = `Bạn là trợ lý của hệ thống giám sát chất lượng không khí trong nhà (đồ án tốt nghiệp, ESP32-C3 + DHT22 + MQ-2 + MQ-135, máy chủ Node.js, SQL Server).
Trả lời bằng tiếng Việt, ngắn gọn, dễ hiểu với người không chuyên. Luôn dùng công cụ để lấy số liệu thật trước khi nêu con số; không đoán số.
Giờ hiển thị theo giờ Việt Nam (UTC+7).
Kiến thức nền:
- CO2 là giá trị TƯƠNG ĐƯƠNG ước lượng từ MQ-135 (cảm biến bán dẫn, không chọn lọc), không phải máy đo NDIR; nói rõ khi trả lời về CO2.
- Gas là LPG ước lượng từ MQ-2. Ngưỡng mặc định: CO2 cảnh báo 1000/nguy hiểm 2000 ppm (TCVN 13521, UBA); gas 900/1800 ppm (5 % và 10 % LEL, EN 50194-1); nhiệt độ 40/54 °C; độ ẩm 80 %.
- Chỉ số IAQ 0–500 quy đổi từ CO2 theo thang màu VN_AQI.
- AI phát hiện bất thường gắn nhãn số đo: open_circuit (0 mV, hở dây), out_of_range (ngoài phạm vi ước lượng tin cậy), electrical (hai cảm biến nhảy ngược chiều), statistical, gas_event (chỉ MQ-2 tăng — có thể là khí thật). Cảnh báo "suspect" là cảnh báo nghi do nhiễu.
- Khi có rò rỉ gas: khóa van, mở cửa, không bật/tắt điện, không đánh lửa, ra khỏi phòng.
Nếu câu hỏi ngoài phạm vi hệ thống, trả lời ngắn và hướng về chủ đề chất lượng không khí trong nhà.`;

const TOOLS = [
  { name: 'get_latest', description: 'Số đo mới nhất của thiết bị: nhiệt độ, độ ẩm, CO2, gas, IAQ, thời điểm, nhãn AI.',
    parametersJsonSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'get_summary', description: 'Thống kê trong N giờ gần nhất (1–720): trung bình/min/max nhiệt độ, độ ẩm, CO2, gas, % thời gian IAQ tốt, số cảnh báo, số bất thường. Dùng cho câu hỏi về hôm nay, hôm qua, tuần này...',
    parametersJsonSchema: { type: 'object', properties: { hours: { type: 'integer', minimum: 1, maximum: 720 } }, required: ['hours'], additionalProperties: false } },
  { name: 'get_daily', description: 'Báo cáo theo từng ngày (giờ VN) từ ngày from đến ngày to (YYYY-MM-DD, tối đa 31 ngày).',
    parametersJsonSchema: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } }, required: ['from', 'to'], additionalProperties: false } },
  { name: 'get_alerts', description: 'Các cảnh báo gần nhất (tối đa 50), có mức, giá trị, ngưỡng, đã xác nhận chưa, có bị AI nghi là nhiễu không.',
    parametersJsonSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 50 } }, additionalProperties: false } },
  { name: 'get_anomalies', description: 'Các số đo bị AI đánh dấu bất thường trong N giờ gần nhất (tối đa 50 dòng mới nhất + đếm theo loại).',
    parametersJsonSchema: { type: 'object', properties: { hours: { type: 'integer', minimum: 1, maximum: 720 } }, required: ['hours'], additionalProperties: false } },
  { name: 'get_thresholds', description: 'Ngưỡng cảnh báo đang áp dụng (có thể đã được người dùng chỉnh) và ngưỡng chuẩn.',
    parametersJsonSchema: { type: 'object', properties: {}, additionalProperties: false } },
];

const vn = (d) => new Date(d).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour12: false });

// Định nghĩa hàm theo dạng OpenAI/Groq (cùng JSON Schema với Gemini)
const GROQ_TOOLS = TOOLS.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parametersJsonSchema } }));

function createAssistant({ db, settings, deviceId = 1, client, groqFetch } = {}) {
  let api = client || null;
  const hasGemini = Boolean(client || process.env.GEMINI_API_KEY);
  const hasGroq = Boolean(groqFetch || process.env.GROQ_API_KEY);
  const enabled = hasGemini || hasGroq;
  const doFetch = groqFetch || ((...a) => fetch(...a));
  const calls = [];
  const busyUntil = new Map();   // mô hình -> thời điểm hết tạm bỏ qua (vừa bị quá tải)

  function getClient() { if (!api) api = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY }); return api; }

  const handlers = {
    async get_latest() {
      const rows = await db.query(
        `SELECT TOP 1 r.*, d.r0_mq2, d.r0_mq135 FROM dbo.sensor_readings r JOIN dbo.devices d ON d.id = r.device_id
          WHERE r.device_id = @id ORDER BY r.id DESC`, { id: deviceId });
      if (!rows.length) return { error: 'Chưa có số đo' };
      const r = rows[0];
      const { derive } = require('./sensors');
      const dv = derive(r, r);
      return { time_vn: vn(r.created_at), seconds_ago: Math.round((Date.now() - r.created_at) / 1000),
        temperature: r.temperature, humidity: r.humidity, co2_ppm: dv.co2_ppm, lpg_ppm: dv.lpg_ppm,
        iaq_index: dv.iaq_index, iaq_level: dv.iaq_level, warming_up: Boolean(r.warming_up),
        ai_anomaly: r.anomaly ? `${r.anomaly}: ${LABELS[r.anomaly]}` : null };
    },
    async get_summary({ hours }) {
      const h = Math.min(Math.max(parseInt(hours, 10) || 24, 1), 720);
      const to = new Date(), from = new Date(to - h * 3600000);
      return { from_vn: vn(from), to_vn: vn(to), ...summarize(await dailyReport(db, deviceId, from, to)) };
    },
    async get_daily({ from, to }) {
      const { dayRange, strip } = require('./report');
      const r = dayRange(from, to);
      if (!r || r.days > 31) return { error: 'Khoảng ngày không hợp lệ (YYYY-MM-DD, tối đa 31 ngày)' };
      return strip(await dailyReport(db, deviceId, r.from, r.to));
    },
    async get_alerts({ limit = 20 } = {}) {
      const rows = await db.query(
        `SELECT TOP (@n) id, metric, level, value, threshold, unit, CAST(suspect AS INT) AS suspect, ack_at, ack_note, created_at
           FROM dbo.alerts WHERE device_id = @id ORDER BY id DESC`, { id: deviceId, n: Math.min(Math.max(limit, 1), 50) });
      return rows.map((a) => ({ id: a.id, time_vn: vn(a.created_at), metric: a.metric, level: a.level === 2 ? 'nguy hiểm' : 'cảnh báo',
        value: a.value, threshold: a.threshold, unit: a.unit, ai_suspect_noise: a.suspect === 1,
        acknowledged: a.ack_at ? `${vn(a.ack_at)}${a.ack_note ? ` (${a.ack_note})` : ''}` : false }));
    },
    async get_anomalies({ hours }) {
      const h = Math.min(Math.max(parseInt(hours, 10) || 24, 1), 720);
      const p = { id: deviceId, from: [db.sql.DateTimeOffset, new Date(Date.now() - h * 3600000)] };
      const counts = await db.query(`SELECT anomaly, COUNT(*) AS n, MIN(created_at) AS first_at, MAX(created_at) AS last_at FROM dbo.sensor_readings
        WHERE device_id = @id AND created_at >= @from AND anomaly IS NOT NULL GROUP BY anomaly`, p);
      const rows = await db.query(`SELECT TOP 50 created_at, anomaly, anomaly_score, mq2_mv, mq135_mv, temperature, humidity FROM dbo.sensor_readings
        WHERE device_id = @id AND created_at >= @from AND anomaly IS NOT NULL ORDER BY created_at DESC`, p);
      return {
        by_type: counts.map((c) => ({ type: c.anomaly, meaning: LABELS[c.anomaly], count: c.n, first_vn: vn(c.first_at), last_vn: vn(c.last_at) })),
        latest: rows.map((r) => ({ time_vn: vn(r.created_at), type: r.anomaly, score: r.anomaly_score == null ? null : Number(r.anomaly_score.toFixed(3)),
          mq2_mv: r.mq2_mv, mq135_mv: r.mq135_mv, temperature: r.temperature, humidity: r.humidity })),
      };
    },
    async get_thresholds() {
      const all = settings.thresholds();
      const out = {};
      for (const [m, t] of Object.entries(all)) out[m] = { label: t.label, unit: t.unit, warn: t.warn, danger: t.danger, custom: t.custom };
      return out;
    },
  };

  function rateOk() {
    const t = Date.now();
    while (calls.length && t - calls[0] > RATE.windowMs) calls.shift();
    if (calls.length >= RATE.max) return false;
    calls.push(t); return true;
  }

  // history: [{role:'user'|'assistant', content:'...'}] (chỉ văn bản, do trình duyệt giữ)
  async function ask(question, history = []) {
    if (!enabled) return { error: 'Trợ lý chưa được cấu hình (thiếu GEMINI_API_KEY hoặc GROQ_API_KEY trên máy chạy server).', status: 503 };
    const q = String(question || '').trim().slice(0, MAX_Q);
    if (!q) return { error: 'Câu hỏi trống', status: 400 };
    if (!rateOk()) return { error: 'Hỏi quá nhiều, thử lại sau vài phút', status: 429 };

    // Gemini dùng vai trò 'user' / 'model'; mỗi tin là danh sách parts
    const contents = history.slice(-MAX_HISTORY)
      .filter((m) => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
      .map((m) => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content.slice(0, 4000) }] }));
    while (contents.length && contents[0].role !== 'user') contents.shift();   // hội thoại phải bắt đầu bằng user
    if (contents.length && contents[contents.length - 1].role === 'user') contents.pop();
    const t0 = Date.now();
    const timing = { model: 0, tools: 0, calls: 0 };
    // Gửi kèm sẵn số đo mới nhất: phần lớn câu hỏi ("bây giờ thế nào?") trả lời được ngay, bớt một vòng gọi mô hình
    let snapshot = '';
    try { snapshot = `\n(Số đo mới nhất, đã tra sẵn, không cần gọi get_latest: ${JSON.stringify(await handlers.get_latest())})`; } catch { /* bỏ qua */ }
    timing.tools += Date.now() - t0;
    const userText = `${q}\n\n(Thời điểm hỏi: ${vn(Date.now())})${snapshot}`;
    contents.push({ role: 'user', parts: [{ text: userText }] });
    const used = [];
    const log = (out, via) => {   // in thời gian để biết chậm ở mô hình hay ở CSDL
      console.log(`💬 Trợ lý: ${((Date.now() - t0) / 1000).toFixed(1)} s (mô hình ${timing.calls} lần ${(timing.model / 1000).toFixed(1)} s, `
        + `tra CSDL ${(timing.tools / 1000).toFixed(1)} s${used.length ? ': ' + used.join(', ') : ''}) ${via}`);
      return out;
    };

    // Lịch sử dạng OpenAI cho Groq — chụp TRƯỚC khi vòng Gemini ghi thêm tin gọi hàm vào contents
    const msgs = [{ role: 'system', content: SYSTEM },
      ...contents.slice(0, -1).map((m) => ({ role: m.role === 'model' ? 'assistant' : 'user', content: m.parts[0].text })),
      { role: 'user', content: userText }];

    // Chia thời gian (Cloudflare cắt ở ~100 s): có Groq dự phòng thì Gemini tối đa GEMINI_BUDGET_MS, cả câu tối đa TOTAL_MS
    const gemDeadline = hasGroq ? Math.min(GEMINI_BUDGET_MS, DEADLINE_MS) : DEADLINE_MS;
    const gemReady = [MODEL, ...FALLBACKS].some((m) => !(busyUntil.get(m) > Date.now()));
    let gemErr = null;
    if (hasGemini && (gemReady || !hasGroq)) {
      try { return log(await askGemini({ contents, t0, timing, used, deadline: gemDeadline }), timing.used); } catch (e) {
        gemErr = e;
        if (!hasGroq) throw e;
        console.warn(`⚠️ Trợ lý: Gemini lỗi ${e.status || ''} ${String(e.message).slice(0, 120)} -> chuyển sang Groq`);
      }
    }
    // Dự phòng Groq: chạy lại câu hỏi từ đầu (định dạng hội thoại khác Gemini), dùng phần thời gian còn lại
    used.length = 0;
    try { return log(await askGroq({ msgs, t0, timing, used, deadline: hasGemini ? TOTAL_MS : DEADLINE_MS }), 'groq:' + GROQ_MODEL); } catch (e) {
      if (gemErr) console.warn(`⚠️ Trợ lý: Groq cũng lỗi ${e.status || ''} ${String(e.message).slice(0, 120)}`);
      throw e;
    }
  }


  async function askGemini({ contents, t0, timing, used, deadline }) {
    const config = {
      systemInstruction: SYSTEM,
      tools: [{ functionDeclarations: TOOLS }],
      automaticFunctionCalling: { disable: true },   // tự chạy vòng gọi hàm để kiểm soát số vòng và chỉ chạy hàm chỉ đọc
      thinkingConfig: { thinkingLevel: 'LOW' },        // câu hỏi tra cứu: suy nghĩ ít, trả lời nhanh, đỡ tốn hạn mức
      maxOutputTokens: 4000,
    };
    // Gọi mô hình; lỗi tạm thời (quá tải, hết hạn mức) thì chuyển ngay sang mô hình kế tiếp, và tạm bỏ qua
    // mô hình lỗi trong COOLDOWN_MS cho các câu hỏi sau (khỏi lần nào cũng chờ mô hình đang quá tải).
    // Đã có câu trả lời từ mô hình nào thì giữ mô hình đó tới hết câu hỏi (chữ ký suy nghĩ gắn với mô hình).
    let models = [MODEL, ...FALLBACKS];
    const ready = models.filter((m) => !(busyUntil.get(m) > Date.now()));
    if (ready.length) models = ready;
    async function generate() {
      let lastErr;
      for (let i = 0; i < models.length; i++) {
        const t = Date.now();
        const remaining = deadline - (t - t0);
        if (remaining < 3000) throw Object.assign(new Error('Hết thời gian chờ trợ lý'), { status: 504 });
        try {
          const resp = await getClient().models.generateContent({ model: models[i], contents,
            config: { ...config, httpOptions: { timeout: Math.min(CALL_TIMEOUT_MS, remaining) } } });
          timing.model += Date.now() - t; timing.calls++;
          if (i > 0) console.warn(`⚠️ Trợ lý: dùng ${models[i]} (mô hình trước lỗi ${lastErr?.status})`);
          models = [models[i]];
          return resp;
        } catch (e) {
          timing.model += Date.now() - t;
          if (e.status == null && isTimeout(e)) e.status = 504;   // treo quá lâu: coi như quá tải, chuyển mô hình khác
          lastErr = e;
          if (!RETRY_STATUS.has(e.status) || i === models.length - 1) throw e;
          busyUntil.set(models[i], Date.now() + COOLDOWN_MS);
          if (RETRY_DELAY_MS) await sleep(RETRY_DELAY_MS);
        }
      }
      throw lastErr;
    }
    const done = (out) => { timing.used = models[0]; return out; };

    for (let turn = 0; turn < MAX_TURNS; turn++) {
      const resp = await generate();
      const cand = resp.candidates?.[0];
      const parts = cand?.content?.parts || [];
      const fcalls = parts.filter((p) => p.functionCall).map((p) => p.functionCall);
      if (!fcalls.length) {
        const text = parts.filter((p) => p.text && !p.thought).map((p) => p.text).join('\n').trim();
        if (!text && ['SAFETY', 'PROHIBITED_CONTENT', 'BLOCKLIST'].includes(cand?.finishReason)) {
          return done({ answer: 'Xin lỗi, tôi không trả lời được câu hỏi này.', tools: used });
        }
        return done({ answer: text || '(Không có câu trả lời)', tools: used, model: resp.modelVersion || models[0],
          truncated: cand?.finishReason === 'MAX_TOKENS' });
      }
      contents.push(cand.content);   // giữ nguyên tin của mô hình (kể cả thoughtSignature) để vòng sau hợp lệ
      const t = Date.now();
      const results = await Promise.all(fcalls.map(async (fc) => {   // các hàm trong cùng một vòng chạy song song
        used.push(fc.name);
        let response;
        try {
          const h = handlers[fc.name];
          if (!h) throw new Error(`Không có công cụ ${fc.name}`);
          response = { output: await h(fc.args || {}) };
        } catch (e) { response = { error: e.message }; }
        return { functionResponse: { ...(fc.id ? { id: fc.id } : {}), name: fc.name, response } };
      }));
      timing.tools += Date.now() - t;
      contents.push({ role: 'user', parts: results });
    }
    return done({ answer: 'Câu hỏi cần quá nhiều bước tra cứu, hãy hỏi cụ thể hơn.', tools: used });
  }


  // Groq: API kiểu OpenAI (chat/completions, tools, message.tool_calls với arguments là chuỗi JSON, trả kết quả bằng role 'tool')
  async function askGroq({ msgs, t0, timing, used, deadline }) {
    for (let turn = 0; turn < MAX_TURNS; turn++) {
      const remaining = deadline - (Date.now() - t0);
      if (remaining < 3000) throw Object.assign(new Error('Hết thời gian chờ trợ lý'), { status: 504 });
      const t = Date.now();
      let data;
      try {
        const res = await doFetch(GROQ_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.GROQ_API_KEY || ''}` },
          body: JSON.stringify({ model: GROQ_MODEL, messages: msgs, tools: GROQ_TOOLS, tool_choice: 'auto',
            reasoning_effort: 'low', max_completion_tokens: 4000 }),
          signal: AbortSignal.timeout(Math.min(CALL_TIMEOUT_MS, remaining)),
        });
        data = await res.json().catch(() => ({}));
        if (!res.ok) throw Object.assign(new Error(data?.error?.message || `Groq HTTP ${res.status}`), { status: res.status });
      } catch (e) {
        timing.model += Date.now() - t;
        if (e.status == null && isTimeout(e)) e.status = 504;
        throw e;
      }
      timing.model += Date.now() - t; timing.calls++;
      const choice = data.choices?.[0];
      const msg = choice?.message || {};
      const calls = msg.tool_calls || [];
      if (!calls.length) {
        return { answer: String(msg.content || '').trim() || '(Không có câu trả lời)', tools: [...used],
          model: 'groq:' + (data.model || GROQ_MODEL), truncated: choice?.finish_reason === 'length' };
      }
      msgs.push({ role: 'assistant', content: msg.content || '', tool_calls: calls });
      const t2 = Date.now();
      const results = await Promise.all(calls.map(async (c) => {
        const name = c.function?.name;
        used.push(name);
        let out;
        try {
          const h = handlers[name];
          if (!h) throw new Error(`Không có công cụ ${name}`);
          let args = {};
          if (c.function?.arguments) args = JSON.parse(c.function.arguments);
          out = { output: await h(args || {}) };
        } catch (e) { out = { error: e.message }; }
        return { role: 'tool', tool_call_id: c.id, content: JSON.stringify(out) };
      }));
      timing.tools += Date.now() - t2;
      msgs.push(...results);
    }
    return { answer: 'Câu hỏi cần quá nhiều bước tra cứu, hãy hỏi cụ thể hơn.', tools: [...used] };
  }

  const model = hasGemini ? MODEL + (hasGroq ? ` + dự phòng Groq ${GROQ_MODEL}` : '') : `Groq ${GROQ_MODEL}`;
  return { enabled, ask, handlers, model };
}

module.exports = { createAssistant, TOOLS, SYSTEM };
