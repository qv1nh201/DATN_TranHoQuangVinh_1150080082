-- Schema SQL Server (T-SQL) cho hệ thống giám sát chất lượng không khí.
-- Chạy bằng: npm run db:init  (chạy lại nhiều lần vẫn an toàn: mọi lệnh đều kiểm tra tồn tại trước).
-- Các khối được tách bằng dòng "GO" (db/init.js tự tách; dán vào SSMS cũng chạy được).
--
-- Mô hình (ERD):
--   devices 1 ── n sensor_readings 1 ── n alerts
--   devices 1 ── n alerts
--
-- Ghi chú khi chuyển từ PostgreSQL (16/11/2026):
-- - Số thực dùng FLOAT (8 byte) thay cho REAL: REAL (4 byte) trả về JavaScript thành 32.099998... thay vì 32.1.
-- - Thời gian dùng DATETIMEOFFSET (có múi giờ), tương đương TIMESTAMPTZ.
-- - alerts.device_id KHÔNG đặt ON DELETE CASCADE: SQL Server cấm hai đường xóa dây chuyền cùng tới một bảng
--   (devices -> alerts và devices -> sensor_readings -> alerts). Xóa thiết bị vẫn xóa hết cảnh báo
--   qua đường sensor_readings -> alerts.

-- 1. Thiết bị đo (mỗi mạch ESP32 là một thiết bị)
IF OBJECT_ID(N'dbo.devices', N'U') IS NULL
CREATE TABLE dbo.devices (
    id            INT IDENTITY(1,1) PRIMARY KEY,
    name          NVARCHAR(100)  NOT NULL,
    location      NVARCHAR(200)  NULL,
    r0_mq2        FLOAT          NULL,   -- R0 theo đơn vị RL (Rs/RL), do db/calibrate.js ghi; NULL = chưa hiệu chuẩn
    r0_mq135      FLOAT          NULL,
    calibrated_at DATETIMEOFFSET NULL,
    created_at    DATETIMEOFFSET NOT NULL CONSTRAINT devices_created_df DEFAULT SYSDATETIMEOFFSET()
);
GO

-- Thiết bị mặc định id = 1 (firmware gửi device_id = 1)
IF NOT EXISTS (SELECT 1 FROM dbo.devices WHERE id = 1)
BEGIN
    SET IDENTITY_INSERT dbo.devices ON;
    INSERT INTO dbo.devices (id, name, location) VALUES (1, N'ESP32-C3 #1', N'Phòng thử nghiệm');
    SET IDENTITY_INSERT dbo.devices OFF;
END
GO

-- 2. Số đo cảm biến (mỗi lần ESP32 gửi lên là một dòng)
IF OBJECT_ID(N'dbo.sensor_readings', N'U') IS NULL
CREATE TABLE dbo.sensor_readings (
    id          BIGINT IDENTITY(1,1) PRIMARY KEY,
    device_id   INT            NOT NULL
                CONSTRAINT sensor_readings_device_fk REFERENCES dbo.devices (id) ON DELETE CASCADE,
    temperature FLOAT          NULL,   -- °C, từ DHT22
    humidity    FLOAT          NULL,   -- %RH, từ DHT22
    mq2_value   INT            NULL,   -- giá trị ADC thô 0–4095 (gas/khói)
    mq135_value INT            NULL,   -- giá trị ADC thô 0–4095 (chất lượng không khí)
    mq2_mv      INT            NULL,   -- điện áp đã hiệu chuẩn tại chân ADC (mV), dùng để tính Rs
    mq135_mv    INT            NULL,
    warming_up  BIT            NOT NULL CONSTRAINT sensor_readings_warming_df DEFAULT 0,  -- 1 trong 3 phút đầu sau khi cấp điện
    created_at  DATETIMEOFFSET NOT NULL CONSTRAINT sensor_readings_created_df DEFAULT SYSDATETIMEOFFSET()  -- lúc server nhận
);
GO

-- Chỉ mục cho truy vấn lịch sử theo thiết bị và thời gian (API /api/history)
IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'sensor_readings_device_time_idx')
CREATE INDEX sensor_readings_device_time_idx ON dbo.sensor_readings (device_id, created_at);
GO

-- 3. Cảnh báo: ghi lại khi một chỉ số chuyển lên mức cao hơn (bình thường -> cảnh báo -> nguy hiểm)
IF OBJECT_ID(N'dbo.alerts', N'U') IS NULL
CREATE TABLE dbo.alerts (
    id          BIGINT IDENTITY(1,1) PRIMARY KEY,
    device_id   INT            NOT NULL CONSTRAINT alerts_device_fk REFERENCES dbo.devices (id),
    reading_id  BIGINT         NOT NULL
                CONSTRAINT alerts_reading_fk REFERENCES dbo.sensor_readings (id) ON DELETE CASCADE,
    metric      NVARCHAR(20)   NOT NULL
                CONSTRAINT alerts_metric_ck CHECK (metric IN (N'temperature', N'humidity', N'mq2_value', N'mq135_value')),
    level       SMALLINT       NOT NULL CONSTRAINT alerts_level_ck CHECK (level IN (1, 2)),  -- 1 = cảnh báo, 2 = nguy hiểm
    value       FLOAT          NOT NULL,   -- giá trị đo lúc vượt ngưỡng
    threshold   FLOAT          NOT NULL,   -- ngưỡng đã bị vượt
    unit        NVARCHAR(10)   NULL,       -- ppm khi đã hiệu chuẩn, RAW khi chưa, °C, %
    created_at  DATETIMEOFFSET NOT NULL CONSTRAINT alerts_created_df DEFAULT SYSDATETIMEOFFSET()
);
GO

IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE name = N'alerts_time_idx')
CREATE INDEX alerts_time_idx ON dbo.alerts (created_at DESC);
GO

-- 4. (25/11/2026) Nguồn của số đo: 'device' = ESP32 gửi trực tiếp, 'import' = nhập từ file CSV/Excel.
--    Giúp phân biệt dữ liệu đo thật với dữ liệu nạp lại khi báo cáo, kiểm thử.
IF COL_LENGTH(N'dbo.sensor_readings', N'source') IS NULL
ALTER TABLE dbo.sensor_readings ADD source NVARCHAR(10) NOT NULL
    CONSTRAINT sensor_readings_source_df DEFAULT N'device'
    CONSTRAINT sensor_readings_source_ck CHECK (source IN (N'device', N'import'));
GO

-- 5. (07/12/2026) Kết quả AI phát hiện bất thường cho từng số đo (anomaly.js):
--    anomaly = mã loại (open_circuit: hở dây/0 mV, out_of_range: vượt dải đo vật lý,
--    electrical: nhiễu điện (hai cảm biến nhảy ngược chiều), statistical: bất thường thống kê,
--    gas_event: sự kiện khí thật); NULL = bình thường. anomaly_score = điểm Isolation Forest 0..1.
IF COL_LENGTH(N'dbo.sensor_readings', N'anomaly') IS NULL
ALTER TABLE dbo.sensor_readings ADD anomaly NVARCHAR(20) NULL, anomaly_score FLOAT NULL;
GO

-- 6. (07/12/2026) Người dùng xác nhận đã xử lý cảnh báo; suspect = AI nghi do nhiễu cảm biến.
IF COL_LENGTH(N'dbo.alerts', N'ack_at') IS NULL
ALTER TABLE dbo.alerts ADD ack_at DATETIMEOFFSET NULL, ack_note NVARCHAR(200) NULL,
    suspect BIT NOT NULL CONSTRAINT alerts_suspect_df DEFAULT 0;
GO

-- 7. (07/12/2026) Cài đặt chỉnh trên web: ngưỡng cảnh báo, Telegram (giá trị JSON theo khóa).
IF OBJECT_ID(N'dbo.settings', N'U') IS NULL
CREATE TABLE dbo.settings (
    k          NVARCHAR(50)   NOT NULL PRIMARY KEY,
    v          NVARCHAR(MAX)  NOT NULL CONSTRAINT settings_json_ck CHECK (ISJSON(v) = 1),
    updated_at DATETIMEOFFSET NOT NULL CONSTRAINT settings_updated_df DEFAULT SYSDATETIMEOFFSET()
);
GO
