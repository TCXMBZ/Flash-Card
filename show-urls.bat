@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"

for /f "delims=" %%i in ('powershell -NoProfile -Command "$l = docker logs flash-card-tunnel 2>&1; $m = ($l | Select-String -Pattern 'https://[a-z0-9-]+\.trycloudflare\.com' | Select-Object -Last 1); if ($m) { $m.Matches.Value } else { 'NOT_FOUND' }"') do set "PUBLIC_URL=%%i"

echo ========================================
echo  Student Vocab - Service URLs
echo ========================================
echo  App (Local) : http://localhost:8080/app/
echo  DB UI       : http://localhost:8081/
if "%PUBLIC_URL%"=="NOT_FOUND" (
  echo  Public URL  : [Not ready yet - run again in a few seconds]
) else (
  echo  Public URL  : %PUBLIC_URL%/app/
)
echo ========================================

(
  echo [%date% %time%] App: http://localhost:8080/app/ ^| DB: http://localhost:8081/ ^| Public: %PUBLIC_URL%/app/
) >> urls.log

if /i not "%~1"=="--no-pause" pause
