-- Tạo tài khoản và database cho ứng dụng trên SQL Server. Chạy MỘT LẦN trong SSMS
-- (đăng nhập bằng Windows Authentication hoặc tài khoản quản trị), New Query -> dán -> Execute (F5).
--
-- Thay <MAT_KHAU> bằng mật khẩu bạn tự chọn NGAY TRONG SSMS (ít nhất 8 ký tự, có chữ hoa, chữ thường, số).
-- KHÔNG lưu mật khẩu thật vào file này (file này được commit).
-- Sau đó ghi đúng mật khẩu đó vào dòng MSSQL_PASSWORD= trong file .env.

CREATE LOGIN iot_app WITH PASSWORD = N'<MAT_KHAU>', CHECK_POLICY = ON, DEFAULT_DATABASE = master;
GO
CREATE DATABASE iot_air_quality COLLATE Vietnamese_100_CI_AS;
GO
USE iot_air_quality;
GO
CREATE USER iot_app FOR LOGIN iot_app;
ALTER ROLE db_owner ADD MEMBER iot_app;   -- quyền trên DB này thôi, không có quyền trên các DB khác
GO
