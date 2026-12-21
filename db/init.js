// Tạo bảng trong SQL Server từ db/schema.sql (tách khối theo dòng "GO").
// Chạy: npm run db:init  (đọc kết nối từ biến MSSQL_* trong .env)
const fs = require('fs');
const path = require('path');
const db = require('./db');

async function main() {
  db.checkDbEnv();
  const text = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  const batches = text.split(/^\s*GO\s*$/im).map((b) => b.trim()).filter(Boolean);
  try {
    for (const b of batches) await db.query(b);
    const rows = await db.query(
      `SELECT TABLE_NAME AS name FROM INFORMATION_SCHEMA.TABLES
       WHERE TABLE_TYPE = 'BASE TABLE' AND TABLE_SCHEMA = 'dbo' ORDER BY TABLE_NAME`
    );
    console.log(`Đã áp dụng db/schema.sql (${batches.length} khối). Bảng hiện có:`, rows.map((r) => r.name).join(', '));
  } finally {
    await db.close();
  }
}

main().catch((err) => {
  console.error('Lỗi khởi tạo CSDL:', err.message);
  process.exit(1);
});
