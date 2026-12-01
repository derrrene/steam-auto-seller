@echo off
title Steam Market Auto-Seller
cd /d "%~dp0"

where node >nul 2>&1
if %errorlevel% neq 0 (
  echo.
  echo [ERROR] Node.js is not installed or not in your PATH.
  echo Please install Node.js LTS from https://nodejs.org/
  echo Or run in PowerShell: winget install OpenJS.NodeJS.LTS
  echo.
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo Installing dependencies for the first time...
  call npm install
  if %errorlevel% neq 0 (
    echo [ERROR] npm install failed.
    pause
    exit /b 1
  )
)

echo Starting Steam Market Auto-Seller Dashboard at http://127.0.0.1:3456 ...
start "" http://127.0.0.1:3456
call npm start
pause
