@echo off
setlocal
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0setup\install-miku.ps1" %*
set "EXITCODE=%ERRORLEVEL%"
echo.
if not "%EXITCODE%"=="0" (
  echo [GAGAL] Setup berhenti dengan kode error %EXITCODE%.
  pause
  exit /b %EXITCODE%
)
if "%~1"=="" pause
exit /b 0
