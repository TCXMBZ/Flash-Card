@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"

set "DB_PATH=/data/flashcard.db"
if exist ".env" (
  for /f "usebackq tokens=1,* delims==" %%A in (".env") do (
    if "%%A"=="DB_PATH" set "DB_PATH=%%B"
  )
)

set "SRC=%~1"
if "%SRC%"=="" (
  set /p "SRC=Enter path to .db backup file (e.g. backups\flashcard-20261217.db): "
)

if not exist "%SRC%" (
  echo [ERROR] File not found: %SRC%
  goto :done
)

echo [IMPORT] Stopping app container...
docker compose stop app
if errorlevel 1 goto :done

echo [IMPORT] Copying %SRC% into flash-card-app:%DB_PATH%...
docker cp "%SRC%" "flash-card-app:%DB_PATH%"
if errorlevel 1 goto :done

echo [IMPORT] Starting app container...
docker compose start app
docker exec flash-card-app sh -c "rm -f %DB_PATH%-wal %DB_PATH%-shm" >nul 2>&1

echo [OK] Database imported from %SRC%

:done
if /i not "%~1"=="--no-pause" pause
