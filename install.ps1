$ErrorActionPreference = 'Stop'

function Install-SteamAutoSeller {
    param(
        [string]$InstallDir = "$env:USERPROFILE\Steam-Auto-Seller",
        [switch]$NoShortcut,
        [switch]$NoLaunch
    )

    $repoSlug = 'derrrene/steam-auto-seller'

    # Enable TLS 1.2 for legacy Windows 7/8/8.1 and PowerShell 3/4/5.1
    try {
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    } catch {
        try {
            [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor 3072
        } catch {}
    }

    function Write-Step($msg) {
        Write-Host ""
        Write-Host "==> $msg" -ForegroundColor Cyan
    }

    function Refresh-SessionPath {
        $machinePath = [System.Environment]::GetEnvironmentVariable('Path', 'Machine')
        $userPath = [System.Environment]::GetEnvironmentVariable('Path', 'User')
        $env:Path = "$machinePath;$userPath"
    }

    function Expand-ZipArchiveCompat {
        param(
            [string]$ZipPath,
            [string]$DestinationPath
        )
        if (Get-Command Expand-Archive -ErrorAction SilentlyContinue) {
            Expand-Archive -LiteralPath $ZipPath -DestinationPath $DestinationPath -Force
        } else {
            Add-Type -AssemblyName System.IO.Compression.FileSystem
            [System.IO.Compression.ZipFile]::ExtractToDirectory($ZipPath, $DestinationPath)
        }
    }

    function Copy-TreePreservingUserData {
        param(
            [string]$SourceDir,
            [string]$DestDir
        )
        [System.IO.Directory]::CreateDirectory($DestDir) | Out-Null
        $items = Get-ChildItem -LiteralPath $SourceDir -Force
        foreach ($item in $items) {
            if (($item.Name -ieq 'data' -or $item.Name -ieq 'logs') -and (Test-Path -LiteralPath (Join-Path $DestDir $item.Name))) {
                continue
            }
            Copy-Item -LiteralPath $item.FullName -Destination $DestDir -Recurse -Force
        }
    }

    function Stop-RunningSteamAutoSeller {
        param([string]$AppDir)

        $trayPids = @()
        $trayProcs = @(Get-Process -Name 'SteamAutoSeller' -ErrorAction SilentlyContinue)
        foreach ($tp in $trayProcs) {
            $trayPids += [int]$tp.Id
            Stop-Process -Id $tp.Id -Force -ErrorAction SilentlyContinue
        }

        # Stop verified node.exe listening on port 3456 (locale-agnostic)
        $portPids = @()
        if (Get-Command Get-NetTCPConnection -ErrorAction SilentlyContinue) {
            try {
                $conns = Get-NetTCPConnection -LocalPort 3456 -State Listen -ErrorAction SilentlyContinue
                foreach ($c in $conns) {
                    if ($c.OwningProcess -gt 0 -and ($portPids -notcontains [int]$c.OwningProcess)) {
                        $portPids += [int]$c.OwningProcess
                    }
                }
            } catch {}
        }
        if ($portPids.Count -eq 0) {
            try {
                $netLines = netstat -ano -p TCP 2>$null
                foreach ($line in $netLines) {
                    if ($line -match '^\s*TCP\s+\S+:3456\s+(?:0\.0\.0\.0:0|\[::\]:0|\*:0)\s+\S+\s+(\d+)\s*$') {
                        $procId = [int]$Matches[1]
                        if ($procId -gt 0 -and ($portPids -notcontains $procId)) {
                            $portPids += $procId
                        }
                    }
                }
            } catch {}
        }
        foreach ($procId in $portPids) {
            try {
                $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
                if ($proc -and $proc.ProcessName -ieq 'node') {
                    Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
                }
            } catch {}
        }

        # Stop any child node.exe spawned by SteamAutoSeller or referencing $AppDir
        $nodeProcs = @()
        try {
            if (Get-Command Get-CimInstance -ErrorAction SilentlyContinue) {
                $nodeProcs = @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue)
            } elseif (Get-Command Get-WmiObject -ErrorAction SilentlyContinue) {
                $nodeProcs = @(Get-WmiObject Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue)
            }
        } catch {}

        foreach ($p in $nodeProcs) {
            $shouldStop = $false
            if ($trayPids.Count -gt 0 -and ($trayPids -contains [int]$p.ParentProcessId)) {
                $shouldStop = $true
            } elseif ($AppDir -and $p.CommandLine -and ($p.CommandLine.IndexOf($AppDir, [System.StringComparison]::OrdinalIgnoreCase) -ge 0)) {
                $shouldStop = $true
            }
            if ($shouldStop) {
                Stop-Process -Id ([int]$p.ProcessId) -Force -ErrorAction SilentlyContinue
            }
        }

        Start-Sleep -Milliseconds 500
    }

    function Set-PrivateFolderAcl {
        param([string]$DirPath)
        if (-not $DirPath) { return }
        try {
            [System.IO.Directory]::CreateDirectory($DirPath) | Out-Null
            & icacls.exe $DirPath /inheritance:r /grant:r "${env:USERNAME}:(OI)(CI)F" 2>$null | Out-Null
        } catch {
            Write-Host "WARNING: Could not apply NTFS ACLs to $DirPath : $($_.Exception.Message)" -ForegroundColor Yellow
        }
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
    $cwdPath = (Get-Location).Path
    $localPkg = Join-Path $cwdPath 'package.json'
    if (Test-Path -LiteralPath $localPkg -PathType Leaf) {
        $pkgContent = Get-Content -LiteralPath $localPkg -Raw
        if ($pkgContent -match '"name"\s*:\s*"steam-auto-seller"') {
            $targetDir = $cwdPath
            Write-Step "Using local folder: $targetDir"
        }
    }

    if (-not $targetDir) {
        $targetDir = $InstallDir
        Write-Step "Installing to: $targetDir"

        if (Get-Command git -ErrorAction SilentlyContinue) {
            if (Test-Path -LiteralPath (Join-Path $targetDir '.git') -PathType Container) {
                Write-Host "Updating existing repo..." -ForegroundColor Gray
                Push-Location -LiteralPath $targetDir
                try {
                    & git pull --ff-only
                    if ($LASTEXITCODE -ne 0) {
                        throw "git pull --ff-only failed with exit code $LASTEXITCODE."
                    }
                } finally {
                    Pop-Location
                }
            } elseif ((Test-Path -LiteralPath $targetDir -PathType Container) -and ((Get-ChildItem -LiteralPath $targetDir -Force -ErrorAction SilentlyContinue | Measure-Object).Count -gt 0)) {
                # Existing non-git directory: clone into a unique temp directory and merge while preserving data/ & logs/
                Write-Host "Existing non-git folder detected; updating files while preserving data/..." -ForegroundColor Gray
                $tmpCloneDir = Join-Path $env:TEMP ("steam-auto-seller-clone-" + [Guid]::NewGuid().ToString('N'))
                try {
                    & git clone "https://github.com/$repoSlug.git" $tmpCloneDir
                    if ($LASTEXITCODE -ne 0) {
                        throw "git clone failed with exit code $LASTEXITCODE."
                    }
                    Copy-TreePreservingUserData -SourceDir $tmpCloneDir -DestDir $targetDir
                } finally {
                    if (Test-Path -LiteralPath $tmpCloneDir) {
                        Remove-Item -LiteralPath $tmpCloneDir -Recurse -Force -ErrorAction SilentlyContinue
                    }
                }
            } else {
                [System.IO.Directory]::CreateDirectory($targetDir) | Out-Null
                & git clone "https://github.com/$repoSlug.git" $targetDir
                if ($LASTEXITCODE -ne 0) {
                    throw "git clone failed with exit code $LASTEXITCODE."
                }
            }
        } else {
            [System.IO.Directory]::CreateDirectory($targetDir) | Out-Null
            $tmpNonce = [Guid]::NewGuid().ToString('N')
            $zipPath = Join-Path $env:TEMP ("steam-auto-seller-" + $tmpNonce + ".zip")
            $extractDir = Join-Path $env:TEMP ("steam-auto-seller-extract-" + $tmpNonce)
            $zipUrl = "https://github.com/$repoSlug/archive/refs/heads/main.zip"

            try {
                Write-Host "Downloading $zipUrl ..." -ForegroundColor Gray
                Invoke-WebRequest -Uri $zipUrl -OutFile $zipPath -UseBasicParsing

                [System.IO.Directory]::CreateDirectory($extractDir) | Out-Null
                Expand-ZipArchiveCompat -ZipPath $zipPath -DestinationPath $extractDir

                $innerFolder = Get-ChildItem -LiteralPath $extractDir -Directory | Select-Object -First 1
                if (-not $innerFolder) {
                    throw "Downloaded archive did not contain an application folder."
                }
                Copy-TreePreservingUserData -SourceDir $innerFolder.FullName -DestDir $targetDir
            } finally {
                if (Test-Path -LiteralPath $zipPath) {
                    Remove-Item -LiteralPath $zipPath -Force -ErrorAction SilentlyContinue
                }
                if (Test-Path -LiteralPath $extractDir) {
                    Remove-Item -LiteralPath $extractDir -Recurse -Force -ErrorAction SilentlyContinue
                }
            }

            # Record installed commit SHA so the in-app updater works on non-Git ZIP installs too
            try {
                $commitInfo = Invoke-RestMethod -Uri "https://api.github.com/repos/$repoSlug/commits/main" -Headers @{ 'User-Agent' = 'steam-auto-seller' } -TimeoutSec 10
                if ($commitInfo.sha) {
                    $dataDirInit = Join-Path $targetDir 'data'
                    Set-PrivateFolderAcl -DirPath $dataDirInit
                    Set-Content -LiteralPath (Join-Path $dataDirInit '.installed-commit') -Value ($commitInfo.sha.Substring(0, 7)) -NoNewline
                }
            } catch {}
        }
    }

    # 1a. Ensure data/ directory exists with strict current-user-only NTFS ACLs
    $dataTarget = Join-Path $targetDir 'data'
    Set-PrivateFolderAcl -DirPath $dataTarget
    $logsTarget = Join-Path $targetDir 'logs'
    Set-PrivateFolderAcl -DirPath $logsTarget

    # 1b. Atomic auto-restore of saved settings & encrypted vault/accounts from a prior uninstall backup
    $backupDir = Join-Path $env:LOCALAPPDATA 'SteamAutoSeller-Backup'
    if (Test-Path -LiteralPath $backupDir -PathType Container) {
        $restoredCount = 0
        $restoreIncomplete = $false

        # Helper to copy one file and verify byte length
        $copyVerified = {
            param([string]$Src, [string]$Dst)
            Copy-Item -LiteralPath $Src -Destination $Dst -Force -ErrorAction Stop
            if (-not (Test-Path -LiteralPath $Dst -PathType Leaf)) {
                throw "Restored file missing: $Dst"
            }
            $sLen = (Get-Item -LiteralPath $Src -ErrorAction Stop).Length
            $dLen = (Get-Item -LiteralPath $Dst -ErrorAction Stop).Length
            if ($sLen -ne $dLen) {
                throw "Restored file size mismatch for $Dst"
            }
        }

        $bVault = Join-Path $backupDir 'vault.json'
        $dVault = Join-Path $dataTarget 'vault.json'
        $bSecrets = Join-Path $backupDir 'secrets.json'
        $bKey = Join-Path $backupDir '.key'
        $dSecrets = Join-Path $dataTarget 'secrets.json'
        $dKey = Join-Path $dataTarget '.key'

        if (Test-Path -LiteralPath $bVault -PathType Leaf) {
            if (-not (Test-Path -LiteralPath $dVault -PathType Leaf)) {
                & $copyVerified $bVault $dVault
                $restoredCount += 1
            } else {
                # Existing vault present in data/: do not overwrite and preserve backup folder
                $restoreIncomplete = $true
            }
        } elseif ((Test-Path -LiteralPath $bSecrets -PathType Leaf) -and (Test-Path -LiteralPath $bKey -PathType Leaf)) {
            # Legacy (secrets.json, .key) MUST ONLY be restored as an atomic pair when neither exists in data/
            $hasAnyTargetSecret = (
                (Test-Path -LiteralPath $dVault -PathType Leaf) -or
                (Test-Path -LiteralPath $dSecrets -PathType Leaf) -or
                (Test-Path -LiteralPath $dKey -PathType Leaf)
            )
            if (-not $hasAnyTargetSecret) {
                try {
                    & $copyVerified $bSecrets $dSecrets
                    & $copyVerified $bKey $dKey
                    $restoredCount += 2
                } catch {
                    # Roll back partial restore on failure
                    if (Test-Path -LiteralPath $dSecrets) { Remove-Item -LiteralPath $dSecrets -Force -ErrorAction SilentlyContinue }
                    if (Test-Path -LiteralPath $dKey) { Remove-Item -LiteralPath $dKey -Force -ErrorAction SilentlyContinue }
                    throw
                }
            } else {
                $restoreIncomplete = $true
            }
        } elseif ((Test-Path -LiteralPath $bSecrets -PathType Leaf) -or (Test-Path -LiteralPath $bKey -PathType Leaf)) {
            # Incomplete legacy backup; leave backup untouched for manual inspection
            $restoreIncomplete = $true
        }

        $extraUnlinkFiles = @()
        foreach ($uFile in @(Get-ChildItem -LiteralPath $backupDir -Filter 'sda-unlink-*.dpapi' -File -ErrorAction SilentlyContinue)) {
            $extraUnlinkFiles += $uFile.Name
        }

        foreach ($metaFile in (@('config.json', 'history.json', 'sda-unlink-index.json') + $extraUnlinkFiles)) {
            $bFile = Join-Path $backupDir $metaFile
            $dFile = Join-Path $dataTarget $metaFile
            if (Test-Path -LiteralPath $bFile -PathType Leaf) {
                if (-not (Test-Path -LiteralPath $dFile -PathType Leaf)) {
                    & $copyVerified $bFile $dFile
                    $restoredCount += 1
                } else {
                    $restoreIncomplete = $true
                }
            }
        }

        # Verify every backed-up file is safely present in data/ before deleting backup folder
        $allTrackedFiles = @('vault.json', 'secrets.json', '.key', 'config.json', 'history.json', 'sda-unlink-index.json') + $extraUnlinkFiles
        $allPresentInData = (-not $restoreIncomplete)
        if ($allPresentInData) {
            foreach ($fname in $allTrackedFiles) {
                $bFile = Join-Path $backupDir $fname
                $dFile = Join-Path $dataTarget $fname
                if (Test-Path -LiteralPath $bFile -PathType Leaf) {
                    if (-not (Test-Path -LiteralPath $dFile -PathType Leaf)) {
                        $allPresentInData = $false
                        break
                    }
                    $bLen = (Get-Item -LiteralPath $bFile).Length
                    $dLen = (Get-Item -LiteralPath $dFile).Length
                    if ($bLen -ne $dLen) {
                        $allPresentInData = $false
                        break
                    }
                }
            }
        }

        if ($restoredCount -gt 0 -and $allPresentInData) {
            Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue
            Write-Host "Restored $restoredCount saved settings/account file(s) from previous uninstall backup." -ForegroundColor Green
        } elseif ($restoredCount -gt 0) {
            Write-Host "Restored $restoredCount file(s); kept backup folder at $backupDir because existing files were already in data/." -ForegroundColor Yellow
        } elseif ($restoreIncomplete) {
            Write-Host "Existing data/ files kept; previous uninstall backup preserved at $backupDir." -ForegroundColor Yellow
        }
    }

    # 2. Check for Node.js LTS (>= 18)
    Write-Step "Checking for Node.js..."
    Refresh-SessionPath

    if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
        if ($isLegacyWin -or (-not (Get-Command winget -ErrorAction SilentlyContinue))) {
            Write-Host "ERROR: Node.js 18+ is required (winget is unavailable on this Windows version)." -ForegroundColor Red
            Write-Host "Download and install Node.js LTS from https://nodejs.org/ and run this installer again." -ForegroundColor Yellow
            throw "Node.js 18+ is required."
        }
        Write-Host "Node.js not found. Installing Node.js LTS via winget..." -ForegroundColor Yellow
        & winget install --id OpenJS.NodeJS.LTS -e --accept-package-agreements --accept-source-agreements
        if ($LASTEXITCODE -ne 0) {
            Write-Host "WARNING: winget exited with code $LASTEXITCODE." -ForegroundColor Yellow
        }
        Refresh-SessionPath

        $pfNode = if ($env:ProgramFiles) { Join-Path $env:ProgramFiles 'nodejs' } else { '' }
        if (-not (Get-Command node -ErrorAction SilentlyContinue) -and $pfNode -and (Test-Path -LiteralPath (Join-Path $pfNode 'node.exe') -PathType Leaf)) {
            $env:Path = "$pfNode;$env:Path"
        }

        if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
            Write-Host "Node.js was installed. Close this window and run start.bat inside: $targetDir" -ForegroundColor Yellow
            return
        }
    }

    $nodeVer = (& node -v 2>$null)
    if ($LASTEXITCODE -ne 0 -or -not $nodeVer) {
        throw "Failed to determine installed Node.js version."
    }
    $nodeMajor = 0
    if ($nodeVer -match '^v?(\d+)\.') {
        $nodeMajor = [int]$Matches[1]
    }
    if ($nodeMajor -lt 18) {
        Write-Host "ERROR: Node.js 18+ is required (found $nodeVer)." -ForegroundColor Red
        Write-Host "Download and install Node.js LTS from https://nodejs.org/ and run this installer again." -ForegroundColor Yellow
        throw "Node.js 18+ is required (found $nodeVer)."
    }
    Write-Host "Found Node.js $nodeVer" -ForegroundColor Green

    # 3. Install dependencies
    Write-Step "Installing npm dependencies..."
    Push-Location -LiteralPath $targetDir
    try {
        if (Test-Path -LiteralPath (Join-Path $targetDir 'package-lock.json') -PathType Leaf) {
            & npm ci --no-audit --no-fund
        } else {
            & npm install --no-audit --no-fund
        }
        if ($LASTEXITCODE -ne 0) {
            throw "npm install failed with exit code $LASTEXITCODE."
        }
    } finally {
        Pop-Location
    }

    # 4. Build native Windows Tray App (SteamAutoSeller.exe) using built-in .NET csc.exe
    Write-Step "Building SteamAutoSeller.exe tray app..."
    $exePath = Join-Path $targetDir 'SteamAutoSeller.exe'
    $csPath = Join-Path $targetDir 'tray\SteamAutoSellerTray.cs'
    $iconFile = Join-Path $targetDir 'assets\icon.ico'

    # Stop BOTH any running tray instance AND child node.exe listening on port 3456 before rebuilding
    Stop-RunningSteamAutoSeller -AppDir $targetDir

    $sysRoot = if ($env:SystemRoot) { $env:SystemRoot } elseif ($env:WINDIR) { $env:WINDIR } else { 'C:\Windows' }
    $cscCandidates = @(
        (Join-Path $sysRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'),
        (Join-Path $sysRoot 'Microsoft.NET\Framework\v4.0.30319\csc.exe')
    )
    $cscExe = $cscCandidates | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1

    $builtExe = $false
    if ($cscExe -and (Test-Path -LiteralPath $csPath -PathType Leaf)) {
        $cscArgs = @(
            '/nologo',
            '/target:winexe',
            '/optimize+',
            '/r:System.Windows.Forms.dll',
            '/r:System.Drawing.dll',
            '/r:System.dll',
            "/out:$exePath"
        )
        if (Test-Path -LiteralPath $iconFile -PathType Leaf) {
            $cscArgs += "/win32icon:$iconFile"
        }
        $cscArgs += $csPath

        & $cscExe @cscArgs
        if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $exePath -PathType Leaf)) {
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
                if (Test-Path -LiteralPath $iconFile -PathType Leaf) {
                    $shortcut.IconLocation = "$iconFile,0"
                }
                $shortcut.Save()
                Write-Host "Created icon shortcut: $scPath" -ForegroundColor Green
            }

            # Start Menu Uninstall shortcut
            $uninstallPs1 = Join-Path $targetDir 'uninstall.ps1'
            if (Test-Path -LiteralPath $uninstallPs1 -PathType Leaf) {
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
    if (Test-Path -LiteralPath $uninstallScript -PathType Leaf) {
        try {
            $appVer = '1.0.0'
            $pkgFile = Join-Path $targetDir 'package.json'
            if (Test-Path -LiteralPath $pkgFile -PathType Leaf) {
                $pkgJson = Get-Content -LiteralPath $pkgFile -Raw | ConvertFrom-Json
                if ($pkgJson.version) { $appVer = [string]$pkgJson.version }
            }
            $regPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\SteamAutoSeller'
            if (-not (Test-Path -LiteralPath $regPath)) {
                New-Item -Path $regPath -Force | Out-Null
            }
            $iconRef = if ($builtExe -and (Test-Path -LiteralPath $exePath -PathType Leaf)) { "$exePath,0" } elseif (Test-Path -LiteralPath $iconFile -PathType Leaf) { "$iconFile,0" } else { '' }
            Set-ItemProperty -LiteralPath $regPath -Name 'DisplayName' -Value 'Steam Auto-Seller'
            Set-ItemProperty -LiteralPath $regPath -Name 'DisplayVersion' -Value $appVer
            Set-ItemProperty -LiteralPath $regPath -Name 'Publisher' -Value 'Steam Auto-Seller'
            Set-ItemProperty -LiteralPath $regPath -Name 'InstallLocation' -Value $targetDir
            if ($iconRef) {
                Set-ItemProperty -LiteralPath $regPath -Name 'DisplayIcon' -Value $iconRef
            }
            Set-ItemProperty -LiteralPath $regPath -Name 'UninstallString' -Value "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$uninstallScript`""
            Set-ItemProperty -LiteralPath $regPath -Name 'NoModify' -Type DWord -Value 1
            Set-ItemProperty -LiteralPath $regPath -Name 'NoRepair' -Type DWord -Value 1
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

Install-SteamAutoSeller @args
