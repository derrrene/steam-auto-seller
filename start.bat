@echo off
setlocal EnableExtensions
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
  call npm install --no-audit --no-fund
  if %errorlevel% neq 0 (
    echo [ERROR] npm install failed.
    pause
    exit /b 1
  )
)

set "NO_BROWSER=0"
set "IS_JOB=0"
call :parse_args %*

if "%IS_JOB%"=="1" (
  node src\server.js %*
  exit /b %errorlevel%
)

echo Starting Steam Market Auto-Seller Dashboard at http://127.0.0.1:3456 ...
if "%NO_BROWSER%"=="0" (
  start "" /b powershell -NoProfile -WindowStyle Hidden -Command "for($i=0;$i -lt 50;$i++){try{$c=New-Object System.Net.Sockets.TcpClient;$r=$c.BeginConnect('127.0.0.1',3456,$null,$null);$ok=$r.AsyncWaitHandle.WaitOne(200);$r.AsyncWaitHandle.Close();if($ok -and $c.Connected){$c.EndConnect($r);$c.Close();Start-Process 'http://127.0.0.1:3456';break};$c.Close()}catch{};Start-Sleep -Milliseconds 300}"
)

set /a RESTARTS=0
:run_loop
node src\server.js %*
set "EXIT_CODE=%errorlevel%"
if "%EXIT_CODE%"=="42" goto handle_restart
if not "%EXIT_CODE%"=="0" (
  echo.
  echo Steam Auto-Seller exited with code %EXIT_CODE%.
  pause
)
exit /b %EXIT_CODE%

:handle_restart
set /a RESTARTS+=1
if %RESTARTS% gtr 5 (
  echo [ERROR] Restart limit reached. Stopping auto-restart.
  pause
  exit /b 1
)
echo.
echo Update installed. Restarting Steam Auto-Seller...
ping -n 3 127.0.0.1 >nul
goto run_loop

:parse_args
if "%~1"=="" exit /b 0
if /I "%~1"=="--no-browser" set "NO_BROWSER=1"
if /I "%~1"=="--run-job" (
  set "NO_BROWSER=1"
  set "IS_JOB=1"
)
shift
goto parse_args
