@echo off
setlocal EnableDelayedExpansion
chcp 65001 >nul
cd /d "%~dp0"

:MENU
cls
echo ============================================================
echo   MIKU COMPANION — EMERGENCY FALLBACK ^& ROLLBACK RECOVERY
echo ============================================================
echo Folder: %CD%
echo.
git status -sb
echo.
echo --- 8 Commit Terakhir ---
git log -n 8 --oneline
echo.
echo --- Checkpoint / Auto-Backup (Stash) ---
git stash list -n 6
echo.
echo ============================================================
echo   [1] Rollback AMAN ke commit sebelumnya (HEAD~1) - auto-backup
echo   [2] Rollback ke commit tertentu (ketik hash) - auto-backup
echo   [3] Pulihkan Auto-Backup / Checkpoint terakhir (stash@{0})
echo   [4] Buka CMD Fallback dengan AGY CLI (tanpa Miku Companion)
echo   [5] Jalankan Miku Companion sekarang
echo   [0] Keluar
echo ============================================================
set "CHOICE="
set /p "CHOICE=Pilih menu [0-5]: "

if "%CHOICE%"=="1" goto ROLLBACK_PREV
if "%CHOICE%"=="2" goto ROLLBACK_HASH
if "%CHOICE%"=="3" goto RESTORE_STASH
if "%CHOICE%"=="4" goto FALLBACK_AGY
if "%CHOICE%"=="5" goto LAUNCH_MIKU
if "%CHOICE%"=="0" exit /b 0
goto MENU

:ROLLBACK_PREV
echo.
echo Mem-backup perubahan lokal (jika ada)...
for /f %%i in ('git status --porcelain') do (
  git stash push -u -m "miku-auto-backup: emergency rollback ke HEAD~1"
  goto DO_PREV_RESET
)
:DO_PREV_RESET
echo Mengembalikan file ke commit sebelumnya (HEAD~1)...
git read-tree --reset -u HEAD~1
if errorlevel 1 (
  echo [GAGAL] Tidak bisa mengembalikan ke HEAD~1.
  pause
  goto MENU
)
git reset --mixed HEAD >nul
echo.
echo [BERHASIL] Isi file sudah dikembalikan ke HEAD~1 (perubahan lama aman di stash).
echo Tekan tombol apa saja untuk kembali ke menu (atau pilih [5] untuk jalankan Miku).
pause
goto MENU

:ROLLBACK_HASH
echo.
set "TARGET="
set /p "TARGET=Masukkan hash commit tujuan (mis. 90abccd): "
if "%TARGET%"=="" goto MENU
git rev-parse --verify "%TARGET%^{commit}" >nul 2>&1
if errorlevel 1 (
  echo [GAGAL] Commit "%TARGET%" tidak ditemukan.
  pause
  goto MENU
)
echo Mem-backup perubahan lokal (jika ada)...
for /f %%i in ('git status --porcelain') do (
  git stash push -u -m "miku-auto-backup: emergency rollback ke %TARGET%"
  goto DO_HASH_RESTORE
)
:DO_HASH_RESTORE
echo Pilih mode rollback:
echo   [A] Kembalikan isi file saja (AMAN, riwayat commit tidak diubah)
echo   [B] Reset branch penuh (git reset --hard %TARGET%)
set "MODE="
set /p "MODE=Mode [A/B]: "
if /I "%MODE%"=="B" (
  git reset --hard "%TARGET%"
) else (
  git read-tree --reset -u "%TARGET%" && git reset --mixed HEAD >nul
)
if errorlevel 1 (
  echo [GAGAL] Rollback gagal.
  pause
  goto MENU
)
echo [BERHASIL] Rollback ke %TARGET% selesai!
pause
goto MENU

:RESTORE_STASH
echo.
git stash apply stash@{0}
if errorlevel 1 (
  echo [GAGAL] Tidak ada stash atau terjadi konflik saat apply stash@{0}.
) else (
  echo [BERHASIL] stash@{0} berhasil dipulihkan!
)
pause
goto MENU

:FALLBACK_AGY
start "MIKU Fallback AGY" cmd.exe /k "title MIKU Fallback AGY & agy"
goto MENU

:LAUNCH_MIKU
call "%~dp0Miku-Desktop.bat"
exit /b 0
