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

    # 0. Detect Windows version & capabilities (handles Windows 11, Windows 10, and legacy Windows)
    $osVer = [System.Environment]::OSVersion.Version
    $winLabel = if ($osVer.Major -gt 10 -or ($osVer.Major -eq 10 -and $osVer.Build -ge 22000)) {
        "Windows 11 (Build $($osVer.Build))"
    } elseif ($osVer.Major -eq 10) {
        "Windows 10 (Build $($osVer.Build))"
    } else {
        "Legacy Windows ($($osVer.Major).$($osVer.Minor) Build $($osVer.Build))"
    }
    $isLegacyWin = ($osVer.Major -lt 10)
    Write-Host "Detected OS : $winLabel" -ForegroundColor Gray
    Write-Host "Scheduler   : Windows Task Scheduler (schtasks.exe)" -ForegroundColor Gray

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

            # Record installed commit SHA so the in-app updater works on non-Git ZIP installs too
            try {
                $commitInfo = Invoke-RestMethod -Uri "https://api.github.com/repos/$repoSlug/commits/main" -Headers @{ 'User-Agent' = 'steam-auto-seller' } -TimeoutSec 10
                if ($commitInfo.sha) {
                    $dataDirInit = Join-Path $targetDir 'data'
                    if (-not (Test-Path $dataDirInit)) { New-Item -ItemType Directory -Path $dataDirInit -Force | Out-Null }
                    Set-Content -LiteralPath (Join-Path $dataDirInit '.installed-commit') -Value ($commitInfo.sha.Substring(0, 7)) -NoNewline
                }
            } catch {}
        }
    }

    # 1b. Auto-restore saved settings & encrypted accounts if a prior uninstall backed them up
    $backupDir = Join-Path $env:LOCALAPPDATA 'SteamAutoSeller-Backup'
    if (Test-Path $backupDir) {
        $restoreFiles = @('config.json', 'secrets.json', '.key', 'history.json')
        $dataTarget = Join-Path $targetDir 'data'
        $restoredCount = 0
        foreach ($fname in $restoreFiles) {
            $bFile = Join-Path $backupDir $fname
            if (Test-Path $bFile) {
                if (-not (Test-Path $dataTarget)) {
                    New-Item -ItemType Directory -Path $dataTarget -Force | Out-Null
                }
                $destFile = Join-Path $dataTarget $fname
                if (-not (Test-Path $destFile)) {
                    Copy-Item -LiteralPath $bFile -Destination $destFile -Force
                    $restoredCount += 1
                }
            }
        }
        if ($restoredCount -gt 0) {
            Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue
            Write-Host "Restored $restoredCount saved settings/account file(s) from previous uninstall backup." -ForegroundColor Green
        }
    }

    # 2. Check for Node.js LTS
    Write-Step "Checking for Node.js..."
    Refresh-SessionPath

    if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
        if ($isLegacyWin -or (-not (Get-Command winget -ErrorAction SilentlyContinue))) {
            Write-Host "ERROR: Node.js 18+ is required (winget is unavailable on this Windows version)." -ForegroundColor Red
            Write-Host "Download and install Node.js LTS from https://nodejs.org/ and run this installer again." -ForegroundColor Yellow
            return
        }
        Write-Host "Node.js not found. Installing Node.js LTS via winget..." -ForegroundColor Yellow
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

    # 4. Build native Windows Tray App (SteamAutoSeller.exe) using built-in .NET csc.exe
    Write-Step "Building SteamAutoSeller.exe tray app..."
    $exePath = Join-Path $targetDir 'SteamAutoSeller.exe'
    $csPath = Join-Path $targetDir 'tray\SteamAutoSellerTray.cs'
    $iconFile = Join-Path $targetDir 'assets\icon.ico'

    # Stop any running tray instance so SteamAutoSeller.exe can be updated cleanly
    Get-Process -Name 'SteamAutoSeller' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 300

    $cscCandidates = @(
        'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe',
        'C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe'
    )
    $cscExe = $cscCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1

    $builtExe = $false
    if ($cscExe -and (Test-Path $csPath)) {
        $cscArgs = @(
            '/nologo',
            '/target:winexe',
            '/optimize+',
            '/r:System.Windows.Forms.dll',
            '/r:System.Drawing.dll',
            '/r:System.dll',
            "/out:$exePath"
        )
        if (Test-Path $iconFile) {
            $cscArgs += "/win32icon:$iconFile"
        }
        $cscArgs += $csPath

        & $cscExe @cscArgs
        if ($LASTEXITCODE -eq 0 -and (Test-Path $exePath)) {
            $builtExe = $true
            Write-Host "Built native tray launcher: $exePath" -ForegroundColor Green
        } else {
            Write-Host "WARNING: Failed to compile SteamAutoSeller.exe (exit $LASTEXITCODE)." -ForegroundColor Yellow
        }
    } else {
        Write-Host "WARNING: .NET Framework csc.exe not found; falling back to start.bat." -ForegroundColor Yellow
    }

    # 5. Create Desktop and Start Menu app shortcuts
    if (-not $NoShortcut) {
        Write-Step "Creating Desktop and Start Menu app icons..."
        try {
            $shell = New-Object -ComObject WScript.Shell
            $shortcutTargets = @(
                (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Steam Auto-Seller.lnk'),
                (Join-Path ([Environment]::GetFolderPath('Programs')) 'Steam Auto-Seller.lnk')
            )

            foreach ($scPath in $shortcutTargets) {
                $shortcut = $shell.CreateShortcut($scPath)
                if ($builtExe) {
                    $shortcut.TargetPath = $exePath
                    $shortcut.Arguments = ''
                } else {
                    $shortcut.TargetPath = Join-Path $targetDir 'start.bat'
                    $shortcut.Arguments = ''
                }
                $shortcut.WorkingDirectory = $targetDir
                $shortcut.Description = 'Steam Market Auto-Seller'
                if (Test-Path $iconFile) {
                    $shortcut.IconLocation = "$iconFile,0"
                }
                $shortcut.Save()
                Write-Host "Created icon shortcut: $scPath" -ForegroundColor Green
            }

            # Start Menu Uninstall shortcut
            $uninstallPs1 = Join-Path $targetDir 'uninstall.ps1'
            if (Test-Path $uninstallPs1) {
                $unScPath = Join-Path ([Environment]::GetFolderPath('Programs')) 'Uninstall Steam Auto-Seller.lnk'
                $unSc = $shell.CreateShortcut($unScPath)
                $unSc.TargetPath = 'powershell.exe'
                $unSc.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$uninstallPs1`""
                $unSc.WorkingDirectory = $env:TEMP
                $unSc.Description = 'Uninstall Steam Auto-Seller'
                $unSc.IconLocation = 'shell32.dll,31'
                $unSc.Save()
                Write-Host "Created uninstall shortcut: $unScPath" -ForegroundColor Green
            }
        } catch {
            Write-Host "Skipped app shortcut: $($_.Exception.Message)" -ForegroundColor Yellow
        }
    }

    # 6. Register in Windows Installed Apps (Current User - no admin needed)
    $uninstallScript = Join-Path $targetDir 'uninstall.ps1'
    if (Test-Path $uninstallScript) {
        try {
            $appVer = '1.0.0'
            $pkgFile = Join-Path $targetDir 'package.json'
            if (Test-Path $pkgFile) {
                $pkgJson = Get-Content -LiteralPath $pkgFile -Raw | ConvertFrom-Json
                if ($pkgJson.version) { $appVer = [string]$pkgJson.version }
            }
            $regPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\SteamAutoSeller'
            if (-not (Test-Path $regPath)) {
                New-Item -Path $regPath -Force | Out-Null
            }
            $iconRef = if ($builtExe -and (Test-Path $exePath)) { "$exePath,0" } elseif (Test-Path $iconFile) { "$iconFile,0" } else { '' }
            Set-ItemProperty -Path $regPath -Name 'DisplayName' -Value 'Steam Auto-Seller'
            Set-ItemProperty -Path $regPath -Name 'DisplayVersion' -Value $appVer
            Set-ItemProperty -Path $regPath -Name 'Publisher' -Value 'Steam Auto-Seller'
            Set-ItemProperty -Path $regPath -Name 'InstallLocation' -Value $targetDir
            if ($iconRef) {
                Set-ItemProperty -Path $regPath -Name 'DisplayIcon' -Value $iconRef
            }
            Set-ItemProperty -Path $regPath -Name 'UninstallString' -Value "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$uninstallScript`""
            Set-ItemProperty -Path $regPath -Name 'NoModify' -Type DWord -Value 1
            Set-ItemProperty -Path $regPath -Name 'NoRepair' -Type DWord -Value 1
            Write-Host "Registered in Windows Installed Apps (Add or Remove Programs)." -ForegroundColor Green
        } catch {
            Write-Host "Skipped Installed Apps registration: $($_.Exception.Message)" -ForegroundColor Yellow
        }
    }

    Write-Host ""
    Write-Host "====================================================" -ForegroundColor Green
    Write-Host "   Installation Complete                            " -ForegroundColor Green
    Write-Host "====================================================" -ForegroundColor Green
    Write-Host "Location : $targetDir"
    if ($builtExe) {
        Write-Host "Desktop  : Steam Auto-Seller app icon (runs in Windows system tray)"
    } else {
        Write-Host "Launcher : $targetDir\start.bat"
    }
    Write-Host "Dashboard: http://127.0.0.1:3456"
    Write-Host ""

    if (-not $NoLaunch) {
        $answer = Read-Host "Launch Steam Auto-Seller now? (Y/n)"
        if ($answer -eq '' -or $answer -match '^[Yy]') {
            if ($builtExe) {
                Start-Process -FilePath $exePath -WorkingDirectory $targetDir
            } else {
                Start-Process -FilePath (Join-Path $targetDir 'start.bat') -WorkingDirectory $targetDir
            }
        }
    }
}

Install-SteamAutoSeller
