@echo off
rem Double-click this file to start ReelPilot on Windows.
rem It installs what is missing the first time, starts the app and opens it in your browser.
rem Keep this window open while you use ReelPilot; close it to stop.
cd /d "%~dp0"
title ReelPilot
if "%PORT%"=="" set PORT=4747
where node >nul 2>nul
if errorlevel 1 (
  echo ReelPilot needs Node.js, version 20 or newer, which is not installed yet.
  echo Install the LTS version from https://nodejs.org then double-click this file again.
  start "" "https://nodejs.org/en/download"
  pause
  exit /b 1
)
if not exist node_modules (
  echo First start: installing the parts ReelPilot needs. This takes a minute or two.
  call npm install --no-fund --no-audit
  if errorlevel 1 (
    echo The install did not finish. Check your internet connection and try again.
    pause
    exit /b 1
  )
)
echo Starting ReelPilot at http://127.0.0.1:%PORT% - keep this window open, close it to stop.
start "" /min cmd /c "timeout /t 4 /nobreak >nul & start http://127.0.0.1:%PORT%"
node server\index.js
pause
