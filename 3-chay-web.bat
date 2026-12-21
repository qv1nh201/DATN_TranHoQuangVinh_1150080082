@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo === BUOC 3: Chay web server (dung cua so nay = tat server) ===
if not exist node_modules ( echo [LOI] Chua chay 1-cai-dat.bat & pause & exit /b 1 )
if not exist .env ( echo [LOI] Chua co file .env. Chay 1-cai-dat.bat truoc. & pause & exit /b 1 )
rem Mo trinh duyet sau 3 giay, cho server khoi dong xong
start "" /b cmd /c "timeout /t 3 >nul & start http://localhost:3000"
call npm start
pause
