// Chạy một câu T-SQL và in kết quả dạng bảng. Dùng để kiểm tra/dọn dữ liệu khi phát triển.
// Chạy: npm run -s db:query -- "SELECT COUNT(*) AS n FROM sensor_readings"
// Kết nối lấy từ biến MSSQL_* trong .env; không in thông tin đăng nhập.
const db = require('./db');

async function main() {
  const text = process.argv.slice(2).join(' ').trim();
  if (!text) {
    console.error('Cách dùng: npm run -s db:query -- "<câu T-SQL>"');
    process.exit(1);
  }
  db.checkDbEnv();
  try {
    const result = await db.query(text);
    for (const rs of result.recordsets) {
      if (rs.length) console.table(rs);
    }
    console.log(`Số dòng ảnh hưởng: ${(result.rowsAffected || []).join(', ') || 0}`);
  } finally {
    await db.close();
  }
}

main().catch((err) => {
  console.error('Lỗi SQL:', err.message);
  process.exit(1);
});
