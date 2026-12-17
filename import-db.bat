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

echo [IMPORT] Stopping app and db-ui containers...
docker compose stop app db-ui
if errorlevel 1 goto :done

echo [IMPORT] Clearing WAL/SHM and copying %SRC% into volume...
docker compose run --rm --no-deps --entrypoint sh app -c "rm -f %DB_PATH%-wal %DB_PATH%-shm"
if errorlevel 1 goto :done

docker cp "%SRC%" "flash-card-app:%DB_PATH%"
if errorlevel 1 goto :done

echo [IMPORT] Starting app and db-ui containers...
docker compose start app db-ui

echo [OK] Database imported from %SRC%

:done
echo %* | find /i "--no-pause" >nul || pause
