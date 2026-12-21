// Quyết định KHI NÀO gửi thông báo ra điện thoại và NỘI DUNG tin (không biết gì về Telegram).
// Tách riêng để kiểm thử được bằng hàm send giả và đồng hồ giả (test/notify.test.js).
//
// Quy tắc (người dùng chọn 15/11/2026):
// - Mọi cảnh báo mới (mức 1, mức 2) đều gửi, nhưng cùng (thiết bị, chỉ số, mức) tối đa 1 tin / 10 phút
//   để không bị dội tin khi chỉ số lên xuống quanh ngưỡng. Riêng gas mức 2 (nguy cơ cháy nổ) luôn gửi ngay.
// - Tin "hết cảnh báo" chỉ gửi khi chỉ số đã từng được báo qua điện thoại, để không có tin hết cảnh báo lẻ loi.
// - Tin "mất kết nối" khi quá OFFLINE_MS không nhận dữ liệu từ mạch; tin "kết nối lại" khi có dữ liệu trở lại.

const COOLDOWN_MS = 10 * 60 * 1000;
const OFFLINE_MS = 60 * 1000;

const ADVICE = {
  mq2_value: 'Rời khu vực nghi rò rỉ, tránh tạo tia lửa và không bật/tắt thiết bị điện. Gọi trợ giúp từ nơi an toàn. Chỉ quay lại khi người có chuyên môn xác nhận an toàn.',
  temperature: 'Kiểm tra nguồn nhiệt, khả năng cháy; chuẩn bị bình chữa cháy và lối thoát.',
  mq135_value: 'Mở cửa thông gió, giảm số người trong phòng, tránh đốt nhang/nấu ăn trong phòng kín.',
  humidity: 'Bật hút ẩm hoặc thông gió để tránh nấm mốc.',
};

function fmtTime(ms) {
  return new Date(ms).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour12: false });
}

function fmtValue(v, unit) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return String(v);
  const digits = unit === '°C' || unit === '%' ? 1 : 0;
  return `${v.toFixed(digits)} ${unit}`;
}

function deviceText(d) {
  return d.location ? `${d.name} – ${d.location}` : d.name;
}

// allow(kind, info): bộ lọc từ cài đặt web (tắt tin, giờ yên lặng — settings.js); mặc định gửi hết.
function createNotifier({ send, now = Date.now, cooldownMs = COOLDOWN_MS, offlineMs = OFFLINE_MS, allow = () => true }) {
  const lastSent = new Map();   // "dev:metric:level" -> thời điểm gửi gần nhất
  const notified = new Set();   // "dev:metric" đã báo qua điện thoại, chưa báo hết
  const devices = new Map();    // id -> { name, location, lastSeen, offline, offlineSince }

  function deliver(text) {
    // Không bao giờ để lỗi gửi tin làm hỏng việc lưu số đo
    Promise.resolve().then(() => send(text)).catch((e) => console.warn('⚠️ Gửi thông báo lỗi:', e.message));
  }

  function onAlert(device, a) {
    const key = `${device.id}:${a.metric}:${a.level}`;
    const urgent = a.metric === 'mq2_value' && a.level === 2;
    const t = now();
    if (!urgent && lastSent.has(key) && t - lastSent.get(key) < cooldownMs) return false;
    if (!allow('alert', a, t)) return false;
    lastSent.set(key, t);
    notified.add(`${device.id}:${a.metric}`);
    const head = a.level === 2 ? '🚨 NGUY HIỂM' : '⚠️ CẢNH BÁO';
    deliver(
      `${head} – ${a.label}\n` +
      `Giá trị: ${fmtValue(a.value, a.unit)} (ngưỡng ${fmtValue(a.threshold, a.unit)})\n` +
      `Thiết bị: ${deviceText(device)}\n` +
      `Lúc: ${fmtTime(t)}\n` +
      `→ ${ADVICE[a.metric] || ''}` +
      (a.note ? `
🤖 AI: ${a.note}` : '')
    );
    return true;
  }

  function onRecover(device, r) {
    const key = `${device.id}:${r.metric}`;
    if (!notified.has(key)) return false;
    notified.delete(key);
    if (!allow('recover', r, now())) return false;
    deliver(
      `Chỉ số đã hạ dưới ngưỡng kết thúc cảnh báo – ${r.label}\n` +
      `Giá trị: ${fmtValue(r.value, r.unit)}\n` +
      `Thiết bị: ${deviceText(device)}\n` +
      `Lúc: ${fmtTime(now())}`
    );
    return true;
  }

  // Gọi mỗi khi nhận một số đo hợp lệ; seenAt cho phép nạp thời điểm cũ từ DB lúc server khởi động
  function onReading(device, seenAt = now()) {
    const d = devices.get(device.id) || {};
    const wasOffline = d.offline;
    devices.set(device.id, { name: device.name, location: device.location, lastSeen: seenAt, offline: false });
    if (wasOffline && allow('reconnect', device, seenAt)) {
      const mins = Math.max(1, Math.round((seenAt - d.offlineSince) / 60000));
      deliver(`🔌 Đã kết nối lại – ${deviceText(device)}\nMất dữ liệu khoảng ${mins} phút.\nLúc: ${fmtTime(seenAt)}`);
      return 'reconnected';
    }
    return null;
  }

  // Gọi định kỳ (vài giây một lần)
  function checkOffline() {
    const t = now();
    const changed = [];
    for (const [id, d] of devices) {
      if (!d.offline && t - d.lastSeen > offlineMs) {
        d.offline = true;
        d.offlineSince = d.lastSeen;
        changed.push(id);
        if (allow('offline', d, t)) deliver(
          `📡 Mất kết nối – ${deviceText(d)}\n` +
          `Không nhận được dữ liệu từ ${fmtTime(d.lastSeen)}.\n` +
          `Có thể mất điện, mất Wi-Fi hoặc mạch bị treo. Đèn/còi tại chỗ vẫn hoạt động nếu mạch còn điện.`
        );
      }
    }
    return changed;
  }

  return { onAlert, onRecover, onReading, checkOffline };
}

module.exports = { createNotifier, COOLDOWN_MS, OFFLINE_MS };
