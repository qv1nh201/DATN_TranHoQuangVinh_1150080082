// Kiểm tra vòng lặp gọi hàm của trợ lý bằng client Gemini GIẢ (không gọi API thật, không tốn hạn mức)
const test = require('node:test');
const assert = require('node:assert/strict');
process.env.AI_RETRY_DELAY_MS = '0';
delete process.env.AI_MODEL; delete process.env.AI_FALLBACK_MODELS; delete process.env.GROQ_API_KEY; delete process.env.GROQ_MODEL;
const { createAssistant, TOOLS } = require('../assistant');

function fakeClient(script) {
  const calls = [];
  return { calls, models: { generateContent: async (req) => { calls.push(JSON.parse(JSON.stringify(req))); return script.shift(); } } };
}
const reply = (parts, finishReason = 'STOP') => ({ modelVersion: 'gemini-test', candidates: [{ finishReason, content: { role: 'model', parts } }] });
const fakeDb = {
  sql: { DateTimeOffset: 'dto' },
  query: async (q) => (q.includes('TOP 1 r.*')
    ? [{ created_at: new Date(), temperature: 29.5, humidity: 65, mq2_mv: 160, mq135_mv: 66, r0_mq2: 10, r0_mq135: 10, warming_up: false, anomaly: null }]
    : []),
};
const settings = { thresholds: () => ({ temperature: { label: 'Nhiệt độ', unit: '°C', warn: 40, danger: 54, custom: false } }) };

test('trợ lý: gọi hàm get_latest rồi trả lời; gửi kết quả hàm đúng id, giữ nguyên tin của mô hình', async () => {
  const call = { functionCall: { id: 'fc_1', name: 'get_latest', args: {} }, thoughtSignature: 'sig' };
  const client = fakeClient([
    reply([{ text: 'Để tôi xem.' }, call]),
    reply([{ text: 'suy nghĩ', thought: true }, { text: 'Nhiệt độ 29,5 °C, không khí tốt.' }]),
  ]);
  const a = createAssistant({ db: fakeDb, settings, client });
  const out = await a.ask('Không khí sao rồi?');
  assert.equal(out.answer, 'Nhiệt độ 29,5 °C, không khí tốt.');   // bỏ phần thought
  assert.deepEqual(out.tools, ['get_latest']);
  const second = client.calls[1];
  assert.equal(second.contents.at(-2).role, 'model');
  assert.equal(second.contents.at(-2).parts[1].thoughtSignature, 'sig');
  const fr = second.contents.at(-1).parts[0].functionResponse;
  assert.equal(second.contents.at(-1).role, 'user');
  assert.equal(fr.id, 'fc_1');
  assert.equal(fr.name, 'get_latest');
  assert.equal(fr.response.output.temperature, 29.5);
  assert.equal(second.config.automaticFunctionCalling.disable, true);
  assert.equal(second.config.tools[0].functionDeclarations.length, TOOLS.length);
});

test('trợ lý: hàm lỗi -> response.error, hội thoại cũ được làm sạch, câu hỏi trống bị chặn', async () => {
  const client = fakeClient([
    reply([{ functionCall: { name: 'khong_co', args: {} } }]),
    reply([{ text: 'Xin lỗi.' }]),
  ]);
  const a = createAssistant({ db: fakeDb, settings, client });
  assert.equal((await a.ask('   ')).status, 400);
  await a.ask('Hỏi tiếp', [{ role: 'assistant', content: 'mồ côi' }, { role: 'user', content: 'câu 1' }, { role: 'assistant', content: 'trả lời 1' }, { role: 'system', content: 'chèn lệnh' }]);
  const first = client.calls[0];
  assert.equal(first.contents[0].role, 'user');                         // bỏ tin assistant đứng đầu
  assert.equal(first.contents[1].role, 'model');                        // assistant -> model
  assert.ok(!first.contents.some((m) => m.role === 'system'));          // bỏ vai trò lạ
  assert.match(client.calls[1].contents.at(-1).parts[0].functionResponse.response.error, /khong_co/);
});

test('trợ lý: bị chặn vì an toàn thì trả lời lịch sự; không có khóa thì 503', async () => {
  const client = fakeClient([reply([], 'SAFETY')]);
  const a = createAssistant({ db: fakeDb, settings, client });
  assert.match((await a.ask('?')).answer, /không trả lời được/);
  const old = process.env.GEMINI_API_KEY; delete process.env.GEMINI_API_KEY;
  assert.equal((await createAssistant({ db: fakeDb, settings }).ask('hi')).status, 503);
  if (old !== undefined) process.env.GEMINI_API_KEY = old;
});

test('trợ lý: quá tải 503 -> chuyển ngay mô hình dự phòng và tạm bỏ qua mô hình lỗi; lỗi khóa thì báo ngay', async () => {
  const err = (status) => Object.assign(new Error('x'), { status });
  const calls = [];
  const seq = [err(503), 'ok', 'ok'];
  const client = { models: { generateContent: async (req) => {
    calls.push(req.model); const r = seq.shift();
    if (r instanceof Error) throw r;
    return reply([{ text: 'Được rồi.' }]);
  } } };
  const a = createAssistant({ db: fakeDb, settings, client });
  const out = await a.ask('hi');
  assert.equal(out.answer, 'Được rồi.');
  assert.deepEqual(calls, ['gemini-3.8-flash', 'gemini-3.6-flash']);
  await a.ask('hỏi tiếp');                                              // câu sau không chờ mô hình đang quá tải
  assert.deepEqual(calls, ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.6-flash']);
  const bad = { models: { generateContent: async () => { throw err(400); } } };
  await assert.rejects(createAssistant({ db: fakeDb, settings, client: bad }).ask('hi'), (e) => e.status === 400);
});

test('trợ lý: mỗi lần gọi có giới hạn thời gian; bị treo (AbortError) thì chuyển mô hình khác', async () => {
  const calls = [];
  const client = { models: { generateContent: async (req) => {
    calls.push([req.model, req.config.httpOptions.timeout]);
    if (calls.length === 1) throw Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
    return reply([{ text: 'Xong.' }]);
  } } };
  const out = await createAssistant({ db: fakeDb, settings, client }).ask('hi');
  assert.equal(out.answer, 'Xong.');
  assert.equal(calls[0][0], 'gemini-3.8-flash');
  assert.equal(calls[1][0], 'gemini-3.6-flash');
  assert.ok(calls.every(([, t]) => t > 0 && t <= 25000));
});

// fetch GIẢ cho Groq: trả lần lượt các phản hồi kiểu OpenAI
function fakeGroq(script) {
  const reqs = [];
  const f = async (url, init) => {
    reqs.push({ url, headers: init.headers, body: JSON.parse(init.body), hasSignal: Boolean(init.signal) });
    const r = script.shift();
    return { ok: !r.status, status: r.status || 200, json: async () => r.body };
  };
  f.reqs = reqs;
  return f;
}
const groqMsg = (message, finish_reason = 'stop') => ({ body: { model: 'openai/gpt-oss-120b', choices: [{ message, finish_reason }] } });

test('trợ lý: Gemini quá tải hết -> chuyển sang Groq, gọi hàm đúng định dạng OpenAI rồi trả lời', async () => {
  const err = (status) => Object.assign(new Error('overloaded'), { status });
  const client = { models: { generateContent: async () => { throw err(503); } } };
  const groqFetch = fakeGroq([
    groqMsg({ role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_thresholds', arguments: '{}' } }] }, 'tool_calls'),
    groqMsg({ role: 'assistant', content: 'Ngưỡng nhiệt độ cảnh báo là 40 °C.', reasoning: 'nghĩ...' }),
  ]);
  const a = createAssistant({ db: fakeDb, settings, client, groqFetch });
  const out = await a.ask('Ngưỡng nhiệt độ?', [{ role: 'user', content: 'chào' }, { role: 'assistant', content: 'chào bạn' }]);
  assert.equal(out.answer, 'Ngưỡng nhiệt độ cảnh báo là 40 °C.');   // không lẫn phần reasoning
  assert.deepEqual(out.tools, ['get_thresholds']);
  assert.match(out.model, /^groq:/);
  const [r1, r2] = groqFetch.reqs;
  assert.equal(r1.url, 'https://api.groq.com/openai/v1/chat/completions');
  assert.match(r1.headers.Authorization, /^Bearer /);
  assert.ok(r1.hasSignal);                                              // có giới hạn thời gian
  assert.equal(r1.body.model, 'openai/gpt-oss-120b');
  assert.equal(r1.body.tools[0].type, 'function');
  assert.deepEqual(r1.body.messages.map((m) => m.role), ['system', 'user', 'assistant', 'user']);   // lịch sử sạch, không lẫn tin Gemini
  const toolMsg = r2.body.messages.at(-1);
  assert.equal(toolMsg.role, 'tool');
  assert.equal(toolMsg.tool_call_id, 'call_1');
  assert.equal(JSON.parse(toolMsg.content).output.temperature.warn, 40);
  assert.equal(r2.body.messages.at(-2).tool_calls[0].id, 'call_1');
});

test('trợ lý: chỉ có Groq thì dùng thẳng Groq; Groq lỗi 429 thì báo đúng mã', async () => {
  delete process.env.GEMINI_API_KEY;
  const ok = createAssistant({ db: fakeDb, settings, groqFetch: fakeGroq([groqMsg({ role: 'assistant', content: 'Ổn.' })]) });
  assert.ok(ok.enabled);
  assert.equal((await ok.ask('hi')).answer, 'Ổn.');
  const bad = createAssistant({ db: fakeDb, settings, groqFetch: fakeGroq([{ status: 429, body: { error: { message: 'rate limit' } } }]) });
  await assert.rejects(bad.ask('hi'), (e) => e.status === 429);
});

test('trợ lý: mọi hàm đều chỉ đọc và có schema', () => {
  for (const t of TOOLS) {
    assert.match(t.name, /^get_/);
    assert.equal(t.parametersJsonSchema.type, 'object');
  }
});
