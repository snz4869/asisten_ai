@echo off
cd /d "%~dp0"
if not exist "node_modules\electron\install.js" (
  echo Electron belum terpasang. Menjalankan npm install...
  call npm install
)
if not exist "node_modules\electron\dist\electron.exe" (
  echo Mengunduh binary Electron untuk perangkat ini...
  node "node_modules\electron\install.js"
)
start "" "node_modules\electron\dist\electron.exe" .
