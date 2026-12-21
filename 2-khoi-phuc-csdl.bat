@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo === BUOC 2: Khoi phuc CSDL iot_air_quality (55.000+ so do, 125 canh bao) ===
echo Yeu cau: da cai SQL Server 2022 (ban Developer hoac Express) va sqlcmd,
echo          dang dang nhap Windows bang tai khoan quan tri SQL Server.
echo.
where sqlcmd >nul 2>nul
if errorlevel 1 (
  echo [LOI] Khong tim thay sqlcmd. Cai SQL Server 2022 kem "Client Tools" hoac cai sqlcmd rieng.
  pause & exit /b 1
)
set SERVER=localhost
if not "%~1"=="" set SERVER=%~1
echo May chu SQL Server: %SERVER%   (ban SQLEXPRESS thi chay: 2-khoi-phuc-csdl.bat .\SQLEXPRESS)

rem SQL Server chi doc duoc file o thu muc ma dich vu cua no co quyen -> chep sang C:\Users\Public
copy /y "csdl\iot_air_quality.bak" "%PUBLIC%\iot_air_quality.bak" >nul
if errorlevel 1 ( echo [LOI] Khong chep duoc file sao luu. & pause & exit /b 1 )

echo.
echo Nhap mat khau cho tai khoan iot_app (it nhat 8 ky tu, co chu hoa, chu thuong, so; KHONG dung dau ' hoac ").
echo Ghi nho mat khau nay de dien vao dong MSSQL_PASSWORD= trong file .env
set /p MATKHAU=Mat khau:
if "%MATKHAU%"=="" ( echo [LOI] Chua nhap mat khau. & pause & exit /b 1 )

sqlcmd -S %SERVER% -E -C -b -f 65001 -i "csdl\khoi-phuc.sql" -v BAK="%PUBLIC%\iot_air_quality.bak" DB="iot_air_quality" MATKHAU="%MATKHAU%"
set KQ=%errorlevel%
set MATKHAU=
del "%PUBLIC%\iot_air_quality.bak" >nul 2>nul
if not "%KQ%"=="0" (
  echo [LOI] Khoi phuc that bai. Xem thong bao phia tren. Neu bao "Da co CSDL" thi may nay da khoi phuc roi.
  pause & exit /b 1
)
echo.
echo Xong buoc 2. Nho: dien mat khau vua nhap vao MSSQL_PASSWORD trong file .env,
echo bat che do dang nhap "SQL Server and Windows Authentication" va TCP/IP cong 1433 (xem README_CAI_DAT.md).
echo Tiep theo: chay 3-chay-web.bat
pause
