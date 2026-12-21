// Kết nối SQL Server dùng chung cho server và các script (thư viện mssql, driver tedious thuần JavaScript).
// Thông tin kết nối đọc từ biến MSSQL_* trong .env (xem env.example), không ghi vào code.
//
// Cách dùng:
//   const db = require('./db/db');
//   const rows = await db.query('SELECT * FROM dbo.devices WHERE id = @id', { id: 1 });
//   await db.transaction(async (q) => { await q('INSERT ...', {...}); await q('INSERT ...', {...}); });
// Tham số luôn truyền qua @tên (parameterized query), không ghép chuỗi -> chống SQL injection.
const sql = require('mssql');

const REQUIRED = ['MSSQL_DATABASE', 'MSSQL_USER', 'MSSQL_PASSWORD'];

// Kiểm tra đủ biến môi trường. Chỉ in TÊN biến thiếu, không bao giờ in giá trị.
function checkDbEnv() {
  const missing = REQUIRED.filter((k) => !process.env[k]);
  if (missing.length) {
    console.error(`Thiếu biến môi trường: ${missing.join(', ')}. Thêm vào file .env (xem mẫu env.example) rồi chạy lại.`);
    process.exit(1);
  }
}

function config() {
  const env = process.env;
  return {
    server: env.MSSQL_SERVER || 'localhost',
    port: Number(env.MSSQL_PORT) || 1433,
    database: env.MSSQL_DATABASE,
    user: env.MSSQL_USER,
    password: env.MSSQL_PASSWORD,
    pool: { max: 10, min: 0, idleTimeoutMillis: 30000 },
    options: {
      encrypt: env.MSSQL_ENCRYPT !== 'false',                       // mã hóa kết nối (mặc định bật)
      trustServerCertificate: env.MSSQL_TRUST_SERVER_CERT !== 'false', // máy cá nhân dùng chứng chỉ tự ký
    },
  };
}

let poolPromise = null;
function getPool() {
  if (!poolPromise) {
    poolPromise = new sql.ConnectionPool(config()).connect().catch((err) => {
      poolPromise = null; // lần sau thử kết nối lại
      throw err;
    });
  }
  return poolPromise;
}

// BIGINT được tedious trả về dạng chuỗi; đổi sang số (an toàn vì id còn rất xa 2^53)
function normalize(recordset) {
  if (!recordset || !recordset.columns) return recordset || [];
  const bigCols = Object.values(recordset.columns).filter((c) => c.type === sql.BigInt).map((c) => c.name);
  if (bigCols.length) {
    for (const row of recordset) {
      for (const c of bigCols) if (row[c] != null) row[c] = Number(row[c]);
    }
  }
  return recordset;
}

function bind(request, params) {
  for (const [name, value] of Object.entries(params || {})) {
    if (Array.isArray(value)) request.input(name, value[0], value[1]); // [kiểu, giá trị] khi cần chỉ rõ kiểu
    else request.input(name, value);
  }
  return request;
}

async function run(request, text, params) {
  const result = await bind(request, params).query(text);
  const recordsets = (result.recordsets || []).map(normalize);
  // Bản sao để gắn thêm thuộc tính mà không làm bẩn recordsets[0] (cùng một mảng với recordset)
  const rows = Array.from(result.recordset ? normalize(result.recordset) : []);
  return Object.assign(rows, { recordsets, rowsAffected: result.rowsAffected });
}

// Một câu truy vấn, trả về mảng dòng (kèm .recordsets, .rowsAffected)
async function query(text, params) {
  const pool = await getPool();
  return run(pool.request(), text, params);
}

// Nhiều câu trong một transaction: lỗi ở bất kỳ câu nào thì hủy toàn bộ
async function transaction(fn) {
  const pool = await getPool();
  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    // fn(q, tx): q chạy câu lệnh trong transaction; tx dùng khi cần new sql.Request(tx).bulk(...)
    const out = await fn((text, params) => run(new sql.Request(tx), text, params), tx);
    await tx.commit();
    return out;
  } catch (err) {
    await tx.rollback().catch(() => {});
    throw err;
  }
}

async function close() {
  if (poolPromise) {
    const pool = await poolPromise.catch(() => null);
    poolPromise = null;
    if (pool) await pool.close();
  }
}

// Mã lỗi SQL Server hay gặp
const ERR = { FOREIGN_KEY: 547, UNIQUE: 2627, UNIQUE_INDEX: 2601 };

module.exports = { sql, query, transaction, close, checkDbEnv, ERR };
