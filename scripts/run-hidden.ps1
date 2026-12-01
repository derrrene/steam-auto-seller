$ErrorActionPreference = 'Stop'

$appDir = Split-Path -Parent $PSScriptRoot
Set-Location $appDir

# Refresh PATH so Node.js is always found even when launched from Explorer
$machinePath = [System.Environment]::GetEnvironmentVariable('Path', 'Machine')
$userPath = [System.Environment]::GetEnvironmentVariable('Path', 'User')
$env:Path = "$machinePath;$userPath"
if (-not (Get-Command node -ErrorAction SilentlyContinue) -and (Test-Path 'C:\Program Files\nodejs\node.exe')) {
    $env:Path = "C:\Program Files\nodejs;$env:Path"
}

$dataDir = Join-Path $appDir 'data'
if (-not (Test-Path $dataDir)) {
    New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
}
$logFile = Join-Path $dataDir 'server.log'

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    "$(Get-Date -Format o) [ERROR] Node.js not found in PATH." | Out-File -FilePath $logFile -Encoding utf8
    exit 1
}

if (-not (Test-Path (Join-Path $appDir 'node_modules'))) {
    "$(Get-Date -Format o) [INFO] Installing dependencies..." | Out-File -FilePath $logFile -Encoding utf8
    & npm install --no-audit --no-fund *>> $logFile
}

# Run server loop (exit code 42 = automatic restart after in-app update)
while ($true) {
    "$(Get-Date -Format o) [INFO] Starting Steam Auto-Seller server..." | Out-File -FilePath $logFile -Encoding utf8 -Append
    $proc = Start-Process -FilePath 'node' -ArgumentList 'src/server.js' -WorkingDirectory $appDir -NoNewWindow -PassThru -Wait -RedirectStandardOutput (Join-Path $dataDir 'server.out.log') -RedirectStandardError (Join-Path $dataDir 'server.err.log')
    if ($proc.ExitCode -eq 42) {
        "$(Get-Date -Format o) [INFO] Update applied. Restarting..." | Out-File -FilePath $logFile -Encoding utf8 -Append
        Start-Sleep -Seconds 1
        continue
    }
    break
}
