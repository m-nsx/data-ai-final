@echo off
REM One-step install + launch for Windows.
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 20.11 or newer is required: https://nodejs.org
  pause
  exit /b 1
)
if not exist node_modules (
  echo Installing dependencies ^(first run only, needs internet^)...
  call npm install
  if errorlevel 1 ( echo npm install failed & pause & exit /b 1 )
)
call node scripts\doctor.mjs
if errorlevel 1 ( pause & exit /b 1 )
call npm start
