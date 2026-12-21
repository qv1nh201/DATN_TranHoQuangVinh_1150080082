// Gửi tin qua Telegram Bot API. Token và chat_id đọc từ biến môi trường (.env), không ghi vào code.
// Thiếu một trong hai biến -> tắt Telegram, server vẫn chạy bình thường.
//
// Chạy riêng để cài đặt / thử: npm run -s telegram:test
//   - Chưa có TELEGRAM_CHAT_ID: in ra chat_id của những ai đã bấm Start với bot
//   - Đã có đủ: gửi một tin thử

const API = 'https://api.telegram.org';
const TIMEOUT_MS = 5000;

function config() {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  return { token, chatId, enabled: Boolean(token && chatId) };
}

async function call(token, method, body) {
  const res = await fetch(`${API}/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const json = await res.json().catch(() => ({}));
  // Chỉ báo mã lỗi và mô tả của Telegram, không in URL (URL có chứa token)
  if (!res.ok || !json.ok) throw new Error(`Telegram ${method} lỗi ${res.status}: ${json.description || ''}`);
  return json.result;
}

async function sendTelegram(text) {
  const { token, chatId, enabled } = config();
  if (!enabled) return false;
  await call(token, 'sendMessage', { chat_id: chatId, text });
  return true;
}

async function main() {
  const { token, chatId } = config();
  if (!token) {
    console.log('Thiếu TELEGRAM_BOT_TOKEN trong .env (xem env.example).');
    process.exitCode = 1;
    return;
  }
  if (!chatId) {
    const updates = await call(token, 'getUpdates');
    const chats = new Map();
    for (const u of updates) {
      const c = (u.message || u.my_chat_member || {}).chat;
      if (c) chats.set(c.id, c.title || [c.first_name, c.last_name].filter(Boolean).join(' ') || c.username);
    }
    if (!chats.size) {
      console.log('Chưa thấy ai nhắn bot. Mở bot trong Telegram, bấm Start (hoặc gửi một tin bất kỳ), rồi chạy lại.');
      return;
    }
    console.log('Điền một trong các giá trị sau vào TELEGRAM_CHAT_ID trong .env:');
    for (const [id, name] of chats) console.log(`  ${id}   (${name})`);
    return;
  }
  await sendTelegram('✅ Tin thử từ hệ thống giám sát không khí. Nếu bạn đọc được tin này, Telegram đã cài đặt xong.');
  console.log('Đã gửi tin thử. Kiểm tra Telegram trên điện thoại.');
}

if (require.main === module) {
  main().catch((e) => { console.error('❌', e.message); process.exitCode = 1; });
}

module.exports = { sendTelegram, telegramEnabled: () => config().enabled };
