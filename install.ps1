$ErrorActionPreference = 'Stop'

function Install-SteamAutoSeller {
    param(
        [string]$InstallDir = "$env:USERPROFILE\Steam-Auto-Seller",
        [switch]$NoShortcut,
        [switch]$NoLaunch
    )

    $repoSlug = 'derrrene/steam-auto-seller'

    function Write-Step($msg) {
        Write-Host ""
        Write-Host "==> $msg" -ForegroundColor Cyan
    }

    function Refresh-SessionPath {
        $machinePath = [System.Environment]::GetEnvironmentVariable('Path', 'Machine')
        $userPath = [System.Environment]::GetEnvironmentVariable('Path', 'User')
        $env:Path = "$machinePath;$userPath"
    }

    Write-Host "====================================================" -ForegroundColor Blue
    Write-Host "   Steam Community Market Auto-Seller Installer     " -ForegroundColor White
    Write-Host "====================================================" -ForegroundColor Blue

    # 1. Use current folder if already inside the repo, otherwise download to $InstallDir
    $targetDir = $null
    $localPkg = Join-Path (Get-Location).Path 'package.json'
    if (Test-Path $localPkg) {
        $pkgContent = Get-Content $localPkg -Raw
        if ($pkgContent -match '"name"\s*:\s*"steam-auto-seller"') {
            $targetDir = (Get-Location).Path
            Write-Step "Using local folder: $targetDir"
        }
    }

    if (-not $targetDir) {
        $targetDir = $InstallDir
        Write-Step "Installing to: $targetDir"

        if (Get-Command git -ErrorAction SilentlyContinue) {
            if (Test-Path (Join-Path $targetDir '.git')) {
                Write-Host "Updating existing repo..." -ForegroundColor Gray
                Push-Location $targetDir
                try {
                    git pull --ff-only
                } finally {
                    Pop-Location
                }
            } else {
                if (-not (Test-Path $targetDir)) {
                    New-Item -ItemType Directory -Path $targetDir -Force | Out-Null
                }
                git clone "https://github.com/$repoSlug.git" $targetDir
            }
        } else {
            if (-not (Test-Path $targetDir)) {
                New-Item -ItemType Directory -Path $targetDir -Force | Out-Null
            }
            $zipPath = Join-Path $env:TEMP 'steam-auto-seller.zip'
            $extractDir = Join-Path $env:TEMP 'steam-auto-seller-extract'
            $zipUrl = "https://github.com/$repoSlug/archive/refs/heads/main.zip"

            Write-Host "Downloading $zipUrl ..." -ForegroundColor Gray
            Invoke-WebRequest -Uri $zipUrl -OutFile $zipPath -UseBasicParsing

            if (Test-Path $extractDir) { Remove-Item $extractDir -Recurse -Force }
            Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force

            $innerFolder = Get-ChildItem -Path $extractDir -Directory | Select-Object -First 1
            Copy-Item -Path (Join-Path $innerFolder.FullName '*') -Destination $targetDir -Recurse -Force

            Remove-Item $zipPath -Force -ErrorAction SilentlyContinue
            Remove-Item $extractDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    }

    # 2. Check for Node.js LTS
    Write-Step "Checking for Node.js..."
    Refresh-SessionPath

    if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
        Write-Host "Node.js not found. Installing Node.js LTS via winget..." -ForegroundColor Yellow
        if (-not (Get-Command winget -ErrorAction SilentlyContinue)) {
            Write-Host "ERROR: winget is not available. Install Node.js LTS from https://nodejs.org/ and run this again." -ForegroundColor Red
            return
        }
        winget install --id OpenJS.NodeJS.LTS -e --accept-package-agreements --accept-source-agreements
        Refresh-SessionPath

        if (-not (Get-Command node -ErrorAction SilentlyContinue) -and (Test-Path 'C:\Program Files\nodejs\node.exe')) {
            $env:Path = "C:\Program Files\nodejs;$env:Path"
        }

        if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
            Write-Host "Node.js was installed. Close this window and run start.bat inside: $targetDir" -ForegroundColor Yellow
            return
        }
    }

    $nodeVer = node -v
    Write-Host "Found Node.js $nodeVer" -ForegroundColor Green

    # 3. Install dependencies
    Write-Step "Installing npm dependencies..."
    Push-Location $targetDir
    try {
        npm install --no-audit --no-fund
    } finally {
        Pop-Location
    }

    # 4. Create Desktop shortcut
    if (-not $NoShortcut) {
        Write-Step "Creating Desktop shortcut..."
        try {
            $desktop = [Environment]::GetFolderPath('Desktop')
            $shortcutPath = Join-Path $desktop 'Steam Auto-Seller.lnk'
            $shell = New-Object -ComObject WScript.Shell
            $shortcut = $shell.CreateShortcut($shortcutPath)
            $shortcut.TargetPath = Join-Path $targetDir 'start.bat'
            $shortcut.WorkingDirectory = $targetDir
            $shortcut.Description = 'Steam Auto-Seller Dashboard'
            $shortcut.Save()
            Write-Host "Created shortcut: $shortcutPath" -ForegroundColor Green
        } catch {
            Write-Host "Skipped Desktop shortcut: $($_.Exception.Message)" -ForegroundColor Yellow
        }
    }

    Write-Host ""
    Write-Host "====================================================" -ForegroundColor Green
    Write-Host "   Installation Complete                            " -ForegroundColor Green
    Write-Host "====================================================" -ForegroundColor Green
    Write-Host "Location : $targetDir"
    Write-Host "Launcher : $targetDir\start.bat"
    Write-Host "Dashboard: http://127.0.0.1:3456"
    Write-Host ""

    if (-not $NoLaunch) {
        $answer = Read-Host "Launch Steam Auto-Seller now? (Y/n)"
        if ($answer -eq '' -or $answer -match '^[Yy]') {
            Start-Process -FilePath (Join-Path $targetDir 'start.bat') -WorkingDirectory $targetDir
        }
    }
}

Install-SteamAutoSeller
