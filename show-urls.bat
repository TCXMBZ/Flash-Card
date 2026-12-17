@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"

set "APP_PORT=8080"
set "DB_UI_PORT=8081"
if exist ".env" (
  for /f "usebackq tokens=1,* delims==" %%A in (".env") do (
    if "%%A"=="APP_PORT" set "APP_PORT=%%B"
    if "%%A"=="DB_UI_PORT" set "DB_UI_PORT=%%B"
  )
)

for /f "delims=" %%i in ('powershell -NoProfile -Command "$l = docker logs flash-card-tunnel 2>&1; $m = ($l | Select-String -Pattern 'https://[a-z0-9-]+\.trycloudflare\.com' | Select-Object -Last 1); if ($m) { $m.Matches.Value } else { 'NOT_FOUND' }"') do set "PUBLIC_URL=%%i"

echo ========================================
echo  Student Vocab - Service URLs
echo ========================================
echo  App (Local) : http://localhost:%APP_PORT%/app/
echo  DB UI       : http://localhost:%DB_UI_PORT%/
if "%PUBLIC_URL%"=="NOT_FOUND" (
  echo  Public URL  : [Not ready yet - run again in a few seconds]
) else (
  echo  Public URL  : %PUBLIC_URL%/app/
)
echo ========================================

(
  echo [%date% %time%] App: http://localhost:%APP_PORT%/app/ ^| DB: http://localhost:%DB_UI_PORT%/ ^| Public: %PUBLIC_URL%/app/
) >> urls.log

if /i not "%~1"=="--no-pause" pause
