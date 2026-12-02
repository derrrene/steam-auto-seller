@echo off
title Steam Auto-Seller - Installer
cd /d "%~dp0"
echo Running Steam Auto-Seller simple installer...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*
set "ERR=%errorlevel%"
if %ERR% neq 0 (
  echo.
  echo Installer encountered an error. See details above.
  pause
)
exit /b %ERR%
