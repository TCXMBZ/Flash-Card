@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"

set "DB_PATH=/data/flashcard.db"
if exist ".env" (
  for /f "usebackq tokens=1,* delims==" %%A in (".env") do (
    if "%%A"=="DB_PATH" set "DB_PATH=%%B"
  )
)

if not exist "backups" mkdir "backups"
for /f "delims=" %%T in ('powershell -NoProfile -Command "Get-Date -Format yyyyMMdd-HHmmss"') do set "TS=%%T"
set "OUT_FILE=backups\flashcard-%TS%.db"

echo [EXPORT] Flushing SQLite WAL and exporting %DB_PATH%...
docker exec flash-card-app node -e "const {DatabaseSync}=require('node:sqlite'); const db=new DatabaseSync(process.env.DB_PATH); db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); db.close();"
if errorlevel 1 (
  echo [ERROR] Failed to checkpoint database. Is flash-card-app running?
  goto :done
)

docker cp "flash-card-app:%DB_PATH%" "%OUT_FILE%"
if errorlevel 1 (
  echo [ERROR] Failed to copy database from container.
  goto :done
)

echo [OK] Database exported to %OUT_FILE%

:done
if /i not "%~1"=="--no-pause" pause
