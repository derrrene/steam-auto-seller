@echo off
title Steam Auto-Seller - Installer
cd /d "%~dp0"
echo Running Steam Auto-Seller simple installer...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1"
if %errorlevel% neq 0 (
  echo.
  echo Installer encountered an error. See details above.
  pause
)
