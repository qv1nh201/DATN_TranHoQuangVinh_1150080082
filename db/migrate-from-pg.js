// Chuyển dữ liệu cũ từ PostgreSQL sang SQL Server (chạy MỘT LẦN, sau npm run db:init).
// Giữ nguyên id của thiết bị, số đo, cảnh báo để liên kết reading_id/device_id còn đúng.
//
// Chạy:  npm run -s db:migrate-pg            (chỉ đếm và so sánh, không ghi gì)
//        npm run -s db:migrate-pg -- --yes   (chuyển thật, trong một transaction: lỗi thì không ghi gì)
// Cần cả biến PG* (nguồn) và MSSQL_* (đích) trong .env. Không in thông tin đăng nhập.
const { Pool } = require('pg');
const db = require('./db');

const PAGE = 5000;   // số dòng đọc từ PostgreSQL mỗi lần
const BATCH = 500;   // số dòng mỗi câu INSERT (SQL Server cho tối đa 1000)

// Dữ liệu nguồn là số, boolean, thời gian do chính hệ thống ghi; vẫn kiểm tra kiểu trước khi đưa vào câu lệnh.
function lit(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (v instanceof Date) {
    if (Number.isNaN(v.getTime())) throw new Error('Thời gian không hợp lệ');
    return `SWITCHOFFSET(CAST('${v.toISOString()}' AS DATETIMEOFFSET), '+07:00')`;
  }
  if (typeof v === 'string') {
    // Chỉ có metric ('mq2_value'...) và unit ('ppm', 'RAW', '°C', '%'): chỉ cho chữ, số, _, %, °
    if (!/^[A-Za-z0-9_%°]{1,20}$/.test(v)) throw new Error(`Chuỗi không hợp lệ: ${v}`);
    return `N'${v}'`;
  }
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Giá trị không phải số: ${v}`);
  return String(n);
}

async function copyTable(pg, q, { table, columns, transform = (r) => r }) {
  let lastId = 0;
  let total = 0;
  for (;;) {
    const { rows } = await pg.query(
      `SELECT ${columns.join(', ')} FROM ${table} WHERE id > $1 ORDER BY id LIMIT ${PAGE}`, [lastId]);
    if (!rows.length) break;
    for (let i = 0; i < rows.length; i += BATCH) {
      const values = rows.slice(i, i + BATCH).map(transform)
        .map((r) => `(${columns.map((c) => lit(r[c])).join(', ')})`).join(',\n');
      // SET IDENTITY_INSERT phải nằm cùng câu lệnh: mssql chạy mỗi câu qua sp_executesql,
      // thiết lập SET trong đó hết hiệu lực khi câu lệnh kết thúc.
      await q(`SET IDENTITY_INSERT dbo.${table} ON;
               INSERT INTO dbo.${table} (${columns.join(', ')}) VALUES ${values};
               SET IDENTITY_INSERT dbo.${table} OFF;`);
    }
    total += rows.length;
    lastId = Number(rows[rows.length - 1].id);
    process.stdout.write(`\r  ${table}: ${total} dòng...`);
  }
  process.stdout.write('\n');
  return total;
}

async function counts(pg) {
  const src = {};
  const dst = {};
  for (const t of ['devices', 'sensor_readings', 'alerts']) {
    src[t] = Number((await pg.query(`SELECT COUNT(*) AS n FROM ${t}`)).rows[0].n);
    dst[t] = (await db.query(`SELECT COUNT(*) AS n FROM dbo.${t}`))[0].n;
  }
  return { src, dst };
}

// So sánh nội dung (không chỉ số dòng): tổng/min/max từng cột số và mốc thời gian ở hai bên
const CHECKS = [
  ['sensor_readings', ['id', 'device_id', 'temperature', 'humidity', 'mq2_value', 'mq135_value', 'mq2_mv', 'mq135_mv']],
  ['alerts', ['id', 'reading_id', 'level', 'value', 'threshold']],
];
async function verify(pg) {
  const out = [];
  for (const [table, cols] of CHECKS) {
    for (const c of cols) {
      const a = (await pg.query(`SELECT SUM(${c}::float8) AS s, MIN(${c})::float8 AS mn, MAX(${c})::float8 AS mx FROM ${table}`)).rows[0];
      const b = (await db.query(`SELECT CAST(SUM(CAST(${c} AS FLOAT)) AS FLOAT) AS s, CAST(MIN(${c}) AS FLOAT) AS mn, CAST(MAX(${c}) AS FLOAT) AS mx FROM dbo.${table}`))[0];
      const same = ['s', 'mn', 'mx'].every((k) => Math.abs((a[k] ?? 0) - (b[k] ?? 0)) <= 1e-6 * Math.max(1, Math.abs(a[k] ?? 0)));
      out.push({ bang: table, cot: c, tong_pg: a.s, tong_mssql: b.s, khop: same ? 'có' : 'KHÔNG' });
    }
    const ta = (await pg.query(`SELECT MIN(created_at) AS mn, MAX(created_at) AS mx, COUNT(*) FILTER (WHERE ${table === 'sensor_readings' ? 'warming_up' : 'level = 2'}) AS f FROM ${table}`)).rows[0];
    const tb = (await db.query(`SELECT MIN(created_at) AS mn, MAX(created_at) AS mx, SUM(CASE WHEN ${table === 'sensor_readings' ? 'warming_up = 1' : 'level = 2'} THEN 1 ELSE 0 END) AS f FROM dbo.${table}`))[0];
    const sameT = ta.mn.getTime() === tb.mn.getTime() && ta.mx.getTime() === tb.mx.getTime() && Number(ta.f) === tb.f;
    out.push({ bang: table, cot: 'created_at + ' + (table === 'sensor_readings' ? 'warming_up' : 'level=2'), tong_pg: Number(ta.f), tong_mssql: tb.f, khop: sameT ? 'có' : 'KHÔNG' });
  }
  console.table(out);
  return out.every((r) => r.khop === 'có');
}

async function main() {
  const save = process.argv.includes('--yes');
  db.checkDbEnv();
  for (const k of ['PGDATABASE', 'PGUSER', 'PGPASSWORD']) {
    if (!process.env[k]) { console.error(`Thiếu biến ${k} (kết nối PostgreSQL nguồn).`); process.exit(1); }
  }
  const pg = new Pool();
  try {
    const before = await counts(pg);
    console.table({ 'PostgreSQL (nguồn)': before.src, 'SQL Server (đích, hiện tại)': before.dst });

    if (before.dst.sensor_readings > 0 || before.dst.alerts > 0) {
      console.log('SQL Server đã có dữ liệu: không chuyển lại (tránh trùng), chỉ so sánh nội dung hai bên.');
      // Chỉ so được khi bên SQL Server chưa nhận thêm số đo mới sau lần chuyển
      const ok = await verify(pg);
      console.log(ok ? '✅ Nội dung khớp.' : '⚠️ Có cột không khớp (bình thường nếu server đã ghi thêm số đo mới vào SQL Server).');
      return;
    }
    if (!save) {
      console.log('Chưa chuyển gì. Chạy lại với --yes để chuyển.');
      return;
    }

    console.log('Đang chuyển (một transaction)...');
    await db.transaction(async (q) => {
      // Thiết bị: xóa dòng mặc định do db:init tạo rồi chép đủ từ PostgreSQL (tên/vị trí qua tham số)
      await q('DELETE FROM dbo.devices');
      const { rows: devices } = await pg.query(
        'SELECT id, name, location, r0_mq2, r0_mq135, calibrated_at, created_at FROM devices ORDER BY id');
      for (const d of devices) {
        await q(
          `SET IDENTITY_INSERT dbo.devices ON;
           INSERT INTO dbo.devices (id, name, location, r0_mq2, r0_mq135, calibrated_at, created_at)
           VALUES (@id, @name, @location, @r0a, @r0b,
                   SWITCHOFFSET(@cal, '+07:00'), SWITCHOFFSET(@created, '+07:00'));
           SET IDENTITY_INSERT dbo.devices OFF;`,
          { id: d.id, name: d.name, location: [db.sql.NVarChar(200), d.location],
            r0a: [db.sql.Float, d.r0_mq2], r0b: [db.sql.Float, d.r0_mq135],
            cal: [db.sql.DateTimeOffset, d.calibrated_at], created: [db.sql.DateTimeOffset, d.created_at] }
        );
      }
      console.log(`  devices: ${devices.length} dòng`);

      await copyTable(pg, q, {
        table: 'sensor_readings',
        columns: ['id', 'device_id', 'temperature', 'humidity', 'mq2_value', 'mq135_value',
                  'mq2_mv', 'mq135_mv', 'warming_up', 'created_at'],
      });
      await copyTable(pg, q, {
        table: 'alerts',
        columns: ['id', 'device_id', 'reading_id', 'metric', 'level', 'value', 'threshold', 'unit', 'created_at'],
      });
    });

    const after = await counts(pg);
    console.table({ 'PostgreSQL (nguồn)': after.src, 'SQL Server (đích)': after.dst });
    const ok = Object.keys(after.src).every((t) => after.src[t] === after.dst[t]);
    console.log(ok ? '✅ Số dòng khớp.' : '❌ Số dòng KHÔNG khớp, kiểm tra lại.');
    if (!ok) process.exitCode = 1;
  } finally {
    await pg.end();
    await db.close();
  }
}

main().catch((err) => {
  console.error('\nLỗi chuyển dữ liệu (không có gì được ghi):', err.message);
  process.exit(1);
});
