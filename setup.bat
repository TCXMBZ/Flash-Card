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
  for /f "delims=" %%S in ('powershell -NoProfile -Command "-join ((1..32) | ForEach-Object { '{0:x2}' -f (Get-Random -Maximum 256) })"') do set "RAND_JWT=%%S"
  powershell -NoProfile -Command "(Get-Content '.env') -replace '^JWT_SECRET=.*', ('JWT_SECRET=' + $env:RAND_JWT) | Set-Content '.env' -Encoding utf8"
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

echo.
echo [READY]
echo   App:   http://localhost:8080
echo   DB UI: http://localhost:8081
for /f "delims=" %%U in ('powershell -NoProfile -Command "(docker logs flash-card-tunnel 2>&1 | Select-String -Pattern 'https://[a-z0-9-]+\.trycloudflare\.com' | Select-Object -Last 1).Matches.Value"') do set "PUB_URL=%%U"
if defined PUB_URL (
  echo   Public: !PUB_URL!
) else (
  echo   Public: run "docker logs flash-card-tunnel" in a few seconds
)

:done
if /i not "%~1"=="--no-pause" pause
