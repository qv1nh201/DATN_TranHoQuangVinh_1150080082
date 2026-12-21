@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo === BUOC 1: Cai thu vien cho server Node.js ===
where node >nul 2>nul
if errorlevel 1 (
  echo [LOI] Chua cai Node.js. Tai ban LTS 22 tai https://nodejs.org roi chay lai file nay.
  pause & exit /b 1
)
node -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a>22||(a===22&&b>=9)?0:1)"
if errorlevel 1 (
  echo [LOI] Can Node.js 22.9 tro len ^(lenh --env-file-if-exists^). May nay dang co:
  node -v
  pause & exit /b 1
)
echo Node.js:
node -v
call npm ci
if errorlevel 1 ( echo [LOI] npm ci that bai. & pause & exit /b 1 )

if not exist .env (
  copy env.example .env >nul
  echo Da tao file .env tu env.example. Mo .env bang Notepad va dien MSSQL_PASSWORD, cac khoa khac neu co.
) else (
  echo Da co file .env, giu nguyen.
)

echo.
echo === Chay script kiem tra (npm test) ===
call npm test
if errorlevel 1 ( echo [LOI] Co bai kiem tra that bai. & pause & exit /b 1 )
echo.
echo Xong buoc 1. Tiep theo: chay 2-khoi-phuc-csdl.bat
pause
