// Đăng nhập bằng MỘT mật khẩu chung (07/12/2026) — đủ cho demo với hội đồng, không cần bảng người dùng.
//
// - Mật khẩu đặt ở biến APP_PASSWORD trong .env (không ghi trong code). Không đặt -> tắt đăng nhập (cảnh báo khi chạy).
// - Đăng nhập đúng -> cookie phiên "iaq_s" = hạn dùng + chữ ký HMAC-SHA256 bằng khóa ngẫu nhiên tạo mỗi lần
//   chạy server. Server không lưu phiên; khởi động lại server thì mọi phiên cũ hết hiệu lực.
//   Cookie: HttpOnly (JavaScript không đọc được -> chống đánh cắp qua XSS), SameSite=Lax (trang lạ không
//   gửi POST kèm cookie -> chống CSRF), Secure khi đi qua HTTPS (Cloudflare Tunnel).
// - So sánh mật khẩu bằng timingSafeEqual trên băm SHA-256 (không lộ độ dài/ký tự qua thời gian phản hồi).
// - Sai 5 lần trong 5 phút từ một địa chỉ -> khóa địa chỉ đó 5 phút (chống dò mật khẩu).
// - Mạch ESP32 không đăng nhập: POST /api/sensor-data được miễn (đã có lớp localOrDevice + khóa thiết bị).
const crypto = require('crypto');

const COOKIE = 'iaq_s';
const SESSION_MS = 12 * 3600 * 1000;
const MAX_FAILS = 5, FAIL_WINDOW_MS = 5 * 60 * 1000;

function createAuth({ password = process.env.APP_PASSWORD || '', now = () => Date.now() } = {}) {
  const enabled = password.length > 0;
  const secret = crypto.randomBytes(32);
  const want = crypto.createHash('sha256').update(password).digest();
  const fails = new Map();   // ip -> [thời điểm sai]

  const sign = (exp) => crypto.createHmac('sha256', secret).update(String(exp)).digest('base64url');
  const issue = () => { const exp = now() + SESSION_MS; return `${exp}.${sign(exp)}`; };
  function verify(token) {
    const m = /^(\d+)\.([\w-]+)$/.exec(token || '');
    if (!m || Number(m[1]) < now()) return false;
    const a = Buffer.from(m[2]), b = Buffer.from(sign(m[1]));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }
  function checkPassword(p) {
    const got = crypto.createHash('sha256').update(String(p ?? '')).digest();
    return enabled && crypto.timingSafeEqual(got, want);
  }

  const ipOf = (req) => String(req.headers['cf-connecting-ip'] || req.socket.remoteAddress || '');
  function locked(ip) {
    const list = (fails.get(ip) || []).filter((t) => now() - t < FAIL_WINDOW_MS);
    fails.set(ip, list);
    return list.length >= MAX_FAILS;
  }
  function cookieOf(req) {
    for (const part of String(req.headers.cookie || '').split(';')) {
      const [k, ...v] = part.trim().split('=');
      if (k === COOKIE) return v.join('=');
    }
    return '';
  }
  const secure = (req) => req.secure || req.headers['x-forwarded-proto'] === 'https' || Boolean(req.headers['cf-ray']);
  function setCookie(res, req, value, maxAgeS) {
    res.setHeader('Set-Cookie', `${COOKIE}=${value}; Path=/; Max-Age=${maxAgeS}; HttpOnly; SameSite=Lax${secure(req) ? '; Secure' : ''}`);
  }

  const isLoggedIn = (req) => !enabled || verify(cookieOf(req));

  // Middleware chặn mọi thứ trừ trang đăng nhập và đường gửi số đo của mạch
  function guard(req, res, next) {
    if (!enabled || isLoggedIn(req)) return next();
    if (req.path === '/login' || req.path === '/api/login') return next();
    if (req.method === 'POST' && req.path === '/api/sensor-data') return next();
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Chưa đăng nhập' });
    return res.redirect(302, '/login');
  }

  function routes(app) {
    app.get('/login', (req, res) => {
      if (!enabled || isLoggedIn(req)) return res.redirect(302, '/');
      res.type('html').send(LOGIN_PAGE);
    });
    app.post('/api/login', (req, res) => {
      if (!enabled) return res.json({ ok: true, auth: false });
      const ip = ipOf(req);
      if (locked(ip)) return res.status(429).json({ error: 'Sai quá nhiều lần, thử lại sau 5 phút' });
      if (!checkPassword(req.body && req.body.password)) {
        fails.get(ip).push(now());
        return res.status(401).json({ error: 'Sai mật khẩu' });
      }
      fails.delete(ip);
      setCookie(res, req, issue(), SESSION_MS / 1000);
      res.json({ ok: true });
    });
    app.post('/api/logout', (req, res) => { setCookie(res, req, '', 0); res.json({ ok: true }); });
    app.get('/api/me', (req, res) => res.json({ auth: enabled, logged_in: isLoggedIn(req) }));
  }

  return { enabled, guard, routes, verify, issue, checkPassword, isLoggedIn };
}

const LOGIN_PAGE = `<!doctype html><html lang="vi"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Đăng nhập · Giám sát không khí</title>
<style>
:root{color-scheme:light dark;--bg:#f4f7f6;--card:#fff;--ink:#14211f;--muted:#5b6b68;--acc:#0f8b7d;--line:#d8e2df;--crit:#c62828}
@media (prefers-color-scheme:dark){:root{--bg:#0f1716;--card:#17211f;--ink:#e6eeec;--muted:#9aaba7;--line:#2a3734}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,Segoe UI,sans-serif}
form{width:min(360px,92vw);background:var(--card);border:1px solid var(--line);border-radius:14px;padding:28px}
h1{font-size:20px;margin:0 0 4px}p{margin:0 0 20px;color:var(--muted);font-size:14px}
label{display:block;font-size:14px;margin-bottom:6px}
input{width:100%;padding:11px 12px;border:1px solid var(--line);border-radius:8px;background:transparent;color:inherit;font-size:16px}
input:focus{outline:2px solid var(--acc);outline-offset:1px}
button{margin-top:16px;width:100%;padding:11px;border:0;border-radius:8px;background:var(--acc);color:#fff;font-size:16px;font-weight:600;cursor:pointer}
button:disabled{opacity:.6}.err{color:var(--crit);font-size:14px;min-height:21px;margin-top:10px}
</style></head><body>
<form id="f"><h1>Giám sát chất lượng không khí</h1><p>Nhập mật khẩu để xem bảng điều khiển.</p>
<label for="pw">Mật khẩu</label><input id="pw" type="password" autocomplete="current-password" required autofocus>
<button id="b">Đăng nhập</button><div class="err" id="e" role="alert"></div></form>
<script>
document.getElementById('f').onsubmit=async(ev)=>{ev.preventDefault();const b=document.getElementById('b'),e=document.getElementById('e');
b.disabled=true;e.textContent='';try{const r=await fetch('/api/login',{method:'POST',headers:{'Content-Type':'application/json'},
body:JSON.stringify({password:document.getElementById('pw').value})});const j=await r.json().catch(()=>({}));
if(r.ok){location.href='/';return}e.textContent=j.error||'Lỗi '+r.status}catch(x){e.textContent='Không kết nối được server'}b.disabled=false};
</script></body></html>`;

module.exports = { createAuth, COOKIE, SESSION_MS };
