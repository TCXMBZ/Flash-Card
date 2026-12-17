@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"

echo === Flash-Card Setup ===

docker info >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Docker Desktop is not running. Please start Docker Desktop first.
  goto :done
)

if exist ".env" (
  echo [SKIP] .env already exists.
) else (
  echo [SETUP] Creating .env from .env.example...
  copy /Y ".env.example" ".env" >nul
  for /f "delims=" %%S in ('powershell -NoProfile -Command "$b = New-Object byte[] 32; [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); ($b | ForEach-Object { $_.ToString('x2') }) -join ''" ') do set "RAND_JWT=%%S"
  powershell -NoProfile -Command "$c = (Get-Content '.env') -replace '^JWT_SECRET=.*', ('JWT_SECRET=' + $env:RAND_JWT); [System.IO.File]::WriteAllLines((Resolve-Path '.env'), $c, [System.Text.UTF8Encoding]::new($false))"
  echo [OK] .env created with random JWT_SECRET. Edit .env if you want Gmail SMTP.
)

docker image inspect flash-card-app >nul 2>&1
if errorlevel 1 (
  echo [SETUP] First-time build and start...
  docker compose up -d --build
) else (
  echo [SKIP] Image already built. Ensuring containers are running...
  docker compose up -d
)

if errorlevel 1 (
  echo [ERROR] docker compose failed.
  goto :done
)

set "APP_PORT=8080"
set "DB_UI_PORT=8081"
for /f "usebackq tokens=1,* delims==" %%A in (".env") do (
  if "%%A"=="APP_PORT" set "APP_PORT=%%B"
  if "%%A"=="DB_UI_PORT" set "DB_UI_PORT=%%B"
)

echo.
echo [READY]
echo   App:   http://localhost:%APP_PORT%
echo   DB UI: http://localhost:%DB_UI_PORT%
for /f "delims=" %%U in ('powershell -NoProfile -Command "(docker logs flash-card-tunnel 2>&1 | Select-String -Pattern 'https://[a-z0-9-]+\.trycloudflare\.com' | Select-Object -Last 1).Matches.Value"') do set "PUB_URL=%%U"
if defined PUB_URL (
  echo   Public: !PUB_URL!
) else (
  echo   Public: run "docker logs flash-card-tunnel" in a few seconds
)

:done
if /i not "%~1"=="--no-pause" pause
