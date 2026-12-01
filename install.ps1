# Steam Community Market Auto-Seller — Simple Windows Installer
# Works both locally (via install.bat) and remotely via:
#   irm https://raw.githubusercontent.com/derrrene/steam-auto-seller/main/install.ps1 | iex

param(
    [string]$InstallDir = "$env:USERPROFILE\Steam-Auto-Seller",
    [switch]$NoShortcut,
    [switch]$NoLaunch
)

$ErrorActionPreference = 'Stop'
$RepoSlug = 'derrrene/steam-auto-seller'

function Write-Step($msg) {
    Write-Host "`n==> $msg" -ForegroundColor Cyan
}

function Refresh-SessionPath {
    $machinePath = [System.Environment]::GetEnvironmentVariable('Path', 'Machine')
    $userPath = [System.Environment]::GetEnvironmentVariable('Path', 'User')
    $env:Path = "$machinePath;$userPath"
}

Write-Host "====================================================" -ForegroundColor Blue
Write-Host "   Steam Community Market Auto-Seller Installer     " -ForegroundColor White
Write-Host "====================================================" -ForegroundColor Blue

# 1. Determine whether we are already inside the project folder or running remotely
$targetDir = $null
if (Test-Path (Join-Path (Get-Location) 'package.json')) {
    $pkg = Get-Content (Join-Path (Get-Location) 'package.json') -Raw
    if ($pkg -match '"name"\s*:\s*"steam-auto-seller"') {
        $targetDir = (Get-Location).Path
        Write-Step "Detected local Steam Auto-Seller folder: $targetDir"
    }
}

if (-not $targetDir) {
    $targetDir = $InstallDir
    Write-Step "Downloading Steam Auto-Seller into: $targetDir"

    if (-not (Test-Path $targetDir)) {
        New-Item -ItemType Directory -Path $targetDir -Force | Out-Null
    }

    if (Get-Command git -ErrorAction SilentlyContinue) {
        if (Test-Path (Join-Path $targetDir '.git')) {
            Write-Host "Updating existing repository..." -ForegroundColor Gray
            Push-Location $targetDir
            git pull --ff-only
            Pop-Location
        } else {
            git clone "https://github.com/$RepoSlug.git" $targetDir
        }
    } else {
        $zipPath = Join-Path $env:TEMP "steam-auto-seller.zip"
        $extractDir = Join-Path $env:TEMP "steam-auto-seller-extract"
        $zipUrl = "https://github.com/$RepoSlug/archive/refs/heads/main.zip"

        Write-Host "Downloading release archive from $zipUrl ..." -ForegroundColor Gray
        Invoke-WebRequest -Uri $zipUrl -OutFile $zipPath -UseBasicParsing

        if (Test-Path $extractDir) { Remove-Item $extractDir -Recurse -Force }
        Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force

        $innerFolder = Get-ChildItem -Path $extractDir -Directory | Select-Object -First 1
        Copy-Item -Path (Join-Path $innerFolder.FullName '*') -Destination $targetDir -Recurse -Force

        Remove-Item $zipPath -Force -ErrorAction SilentlyContinue
        Remove-Item $extractDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# 2. Ensure Node.js LTS is installed
Write-Step "Checking for Node.js..."
Refresh-SessionPath

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    Write-Host "Node.js not found. Installing Node.js LTS automatically via winget..." -ForegroundColor Yellow
    if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
        Write-Host "ERROR: winget is not available on this PC." -ForegroundColor Red
        Write-Host "Please install Node.js LTS manually from https://nodejs.org/ and re-run this installer." -ForegroundColor Yellow
        exit 1
    }
    winget install --id OpenJS.NodeJS.LTS -e --accept-package-agreements --accept-source-agreements
    Refresh-SessionPath

    # Fallback check in standard Node install folder
    if (-not (Get-Command node -ErrorAction SilentlyContinue) -and (Test-Path 'C:\Program Files\nodejs\node.exe')) {
        $env:Path = "C:\Program Files\nodejs;$env:Path"
    }

    if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
        Write-Host "Node.js was installed, but PowerShell needs a fresh window to detect it." -ForegroundColor Yellow
        Write-Host "Please close this window and double-click start.bat inside: $targetDir" -ForegroundColor Green
        exit 0
    }
}

$nodeVer = node -v
Write-Host "Found Node.js $nodeVer" -ForegroundColor Green

# 3. Install npm packages
Write-Step "Installing dependencies (npm install)..."
Push-Location $targetDir
try {
    npm install --no-audit --no-fund
} finally {
    Pop-Location
}

# 4. Create Desktop Shortcut
if (-not $NoShortcut) {
    Write-Step "Creating Desktop shortcut..."
    try {
        $desktop = [Environment]::GetFolderPath('Desktop')
        $shortcutPath = Join-Path $desktop 'Steam Auto-Seller.lnk'
        $shell = New-Object -ComObject WScript.Shell
        $shortcut = $shell.CreateShortcut($shortcutPath)
        $shortcut.TargetPath = Join-Path $targetDir 'start.bat'
        $shortcut.WorkingDirectory = $targetDir
        $shortcut.Description = 'Launch Steam Community Market Auto-Seller Dashboard'
        $shortcut.Save()
        Write-Host "Created Desktop shortcut: $shortcutPath" -ForegroundColor Green
    } catch {
        Write-Host "Could not create Desktop shortcut (non-fatal): $($_.Exception.Message)" -ForegroundColor Yellow
    }
}

Write-Host "`n====================================================" -ForegroundColor Green
Write-Host "   Installation Complete!                           " -ForegroundColor Green
Write-Host "====================================================" -ForegroundColor Green
Write-Host "Location : $targetDir"
Write-Host "Launcher : $targetDir\start.bat"
Write-Host "Dashboard: http://127.0.0.1:3456`n"

if (-not $NoLaunch) {
    $answer = Read-Host "Launch Steam Auto-Seller now? (Y/n)"
    if ($answer -eq '' -or $answer -match '^[Yy]') {
        Start-Process -FilePath (Join-Path $targetDir 'start.bat') -WorkingDirectory $targetDir
    }
}
