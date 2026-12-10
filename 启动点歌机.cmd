@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
node -e "process.exit(Number(process.versions.node.split('.')[0]) >= 24 ? 0 : 1)" >nul 2>nul
if errorlevel 1 (
  echo 请先安装包含 npm 的 Node.js 24 或更高版本，详见 README.md。
  pause
  exit /b 1
)
if not exist "node_modules\express\package.json" goto install
if not exist "node_modules\ws\package.json" goto install
if not exist "node_modules\qrcode\package.json" goto install
if not exist "node_modules\@music163\ncm-cli\dist\index.js" goto install
goto run
:install
call npm ci --omit=dev --ignore-scripts --no-audit --no-fund
if errorlevel 1 (
  pause
  exit /b 1
)
:run
node src/server.js --open
if errorlevel 1 pause
