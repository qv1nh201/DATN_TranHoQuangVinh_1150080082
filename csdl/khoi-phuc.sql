-- Khôi phục CSDL iot_air_quality từ file sao lưu và tạo tài khoản iot_app cho server.
-- Được gọi bởi 2-khoi-phuc-csdl.bat (sqlcmd -v BAK=... DB=... MATKHAU=...).
-- Chạy bằng tài khoản Windows có quyền quản trị SQL Server.
-- Không ghi đè: nếu đã có CSDL cùng tên thì dừng lại, không làm gì.
:on error exit

IF DB_ID(N'$(DB)') IS NOT NULL
    RAISERROR(N'Đã có CSDL $(DB) trên máy này. Script dừng để không ghi đè dữ liệu.', 16, 1);
GO

DECLARE @data nvarchar(400) = CAST(SERVERPROPERTY('InstanceDefaultDataPath') AS nvarchar(400));
DECLARE @log  nvarchar(400) = CAST(SERVERPROPERTY('InstanceDefaultLogPath')  AS nvarchar(400));
DECLARE @sql  nvarchar(max) =
    N'RESTORE DATABASE [$(DB)] FROM DISK = N''$(BAK)'' WITH ' +
    N'MOVE N''iot_air_quality'' TO N''' + @data + N'$(DB).mdf'', ' +
    N'MOVE N''iot_air_quality_log'' TO N''' + @log + N'$(DB)_log.ldf'', ' +
    N'RECOVERY, STATS = 25;';
EXEC (@sql);
GO

-- Tài khoản đăng nhập cho server Node.js (mật khẩu do người dùng nhập khi chạy script).
IF NOT EXISTS (SELECT 1 FROM sys.server_principals WHERE name = N'iot_app')
    EXEC (N'CREATE LOGIN iot_app WITH PASSWORD = N''$(MATKHAU)'', CHECK_POLICY = ON, DEFAULT_DATABASE = master;');
GO

-- Người dùng iot_app trong CSDL vừa khôi phục đang "mồ côi" (gắn với login của máy cũ): nối lại với login máy mới.
USE [$(DB)];
ALTER USER iot_app WITH LOGIN = iot_app;
GO

SELECT N'Khôi phục xong' AS ket_qua,
       (SELECT COUNT(*) FROM dbo.sensor_readings) AS so_do,
       (SELECT COUNT(*) FROM dbo.alerts) AS canh_bao,
       (SELECT COUNT(*) FROM dbo.devices) AS thiet_bi;
GO
