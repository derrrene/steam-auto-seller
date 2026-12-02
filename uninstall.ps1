param(
    [string]$InstallDir = '',
    [switch]$KeepSettings,
    [switch]$RemoveAll,
    [switch]$Silent
)

$ErrorActionPreference = 'Continue'

function Get-CanonicalPath {
    param([string]$PathValue)
    if (-not $PathValue) { return '' }
    try {
        if (Test-Path -LiteralPath $PathValue) {
            return (Resolve-Path -LiteralPath $PathValue -ErrorAction Stop).ProviderPath.TrimEnd('\')
        }
    } catch {}
    try {
        return [System.IO.Path]::GetFullPath($PathValue).TrimEnd('\')
    } catch {}
    return $PathValue.TrimEnd('\')
}

function Resolve-TargetInstallDir {
    param([string]$ExplicitDir)
    if ($ExplicitDir -and (Test-Path -LiteralPath $ExplicitDir -PathType Container)) {
        return (Get-CanonicalPath -PathValue $ExplicitDir)
    }
    if ($PSScriptRoot -and (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'package.json') -PathType Leaf)) {
        return (Get-CanonicalPath -PathValue $PSScriptRoot)
    }
    $defaultDir = Join-Path $env:USERPROFILE 'Steam-Auto-Seller'
    if (Test-Path -LiteralPath $defaultDir -PathType Container) {
        return (Get-CanonicalPath -PathValue $defaultDir)
    }
    if ($PSScriptRoot) {
        return (Get-CanonicalPath -PathValue $PSScriptRoot)
    }
    return ''
}

function Test-SafeInstallDir {
    param([string]$DirPath)
    if (-not $DirPath) { return $false }
    if (-not (Test-Path -LiteralPath $DirPath -PathType Container)) { return $false }

    $full = Get-CanonicalPath -PathValue $DirPath
    if (-not $full -or $full.Length -lt 4) { return $false }
    if ($full -match '^[A-Za-z]:$' -or $full -match '^\\\\[^\\]+\\[^\\]+$') { return $false }

    $blockedCandidates = @(
        $env:SystemDrive,
        $env:SystemRoot,
        $env:WINDIR,
        $env:USERPROFILE,
        [Environment]::GetFolderPath('Desktop'),
        [Environment]::GetFolderPath('MyDocuments'),
        (Join-Path $env:USERPROFILE 'Downloads'),
        $env:TEMP,
        $env:TMP,
        $env:ProgramFiles,
        ${env:ProgramFiles(x86)},
        $env:ProgramW6432,
        $env:ProgramData,
        $env:APPDATA,
        $env:LOCALAPPDATA
    )

    $fullLower = $full.ToLowerInvariant()
    foreach ($candidate in $blockedCandidates) {
        if (-not $candidate) { continue }
        $canon = (Get-CanonicalPath -PathValue $candidate).ToLowerInvariant()
        if ($canon -and $fullLower -eq $canon) {
            return $false
        }
    }

    # Require BOTH package.json (matching steam-auto-seller) AND src\server.js
    $pkgPath = Join-Path $full 'package.json'
    $serverPath = Join-Path $full 'src\server.js'
    if (-not (Test-Path -LiteralPath $pkgPath -PathType Leaf)) { return $false }
    if (-not (Test-Path -LiteralPath $serverPath -PathType Leaf)) { return $false }

    $raw = Get-Content -LiteralPath $pkgPath -Raw -ErrorAction SilentlyContinue
    if ($raw -and ($raw -match '"name"\s*:\s*"steam-auto-seller"')) {
        return $true
    }
    return $false
}

function Show-UninstallDialog {
    param([string]$TargetDir, [bool]$HasSavedData)

    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing

    $bgDark = [System.Drawing.Color]::FromArgb(17, 22, 29)
    $surface = [System.Drawing.Color]::FromArgb(24, 31, 41)
    $textCol = [System.Drawing.Color]::FromArgb(230, 237, 243)
    $mutedCol = [System.Drawing.Color]::FromArgb(148, 163, 184)
    $borderCol = [System.Drawing.Color]::FromArgb(48, 59, 75)
    $dangerCol = [System.Drawing.Color]::FromArgb(218, 54, 51)

    $form = New-Object System.Windows.Forms.Form
    $form.Text = 'Uninstall Steam Auto-Seller'
    $form.Size = New-Object System.Drawing.Size(500, 395)
    $form.StartPosition = 'CenterScreen'
    $form.FormBorderStyle = 'FixedDialog'
    $form.MaximizeBox = $false
    $form.MinimizeBox = $false
    $form.BackColor = $bgDark
    $form.ForeColor = $textCol
    $form.Font = New-Object System.Drawing.Font('Segoe UI', 9.5)

    $iconPath = Join-Path $TargetDir 'assets\icon.ico'
    if ($TargetDir -and (Test-Path -LiteralPath $iconPath -PathType Leaf)) {
        try { $form.Icon = New-Object System.Drawing.Icon($iconPath) } catch {}
    }

    $titleLbl = New-Object System.Windows.Forms.Label
    $titleLbl.Text = 'Uninstall Steam Auto-Seller'
    $titleLbl.Font = New-Object System.Drawing.Font('Segoe UI', 13, [System.Drawing.FontStyle]::Bold)
    $titleLbl.ForeColor = $textCol
    $titleLbl.Location = New-Object System.Drawing.Point(20, 18)
    $titleLbl.AutoSize = $true
    $form.Controls.Add($titleLbl)

    $descLbl = New-Object System.Windows.Forms.Label
    $descLbl.Text = "This will stop Steam Auto-Seller and remove everything it installed:`r`n" +
        "  - Tray app (SteamAutoSeller.exe) and local server`r`n" +
        "  - Timed Sell jobs in Windows Task Scheduler`r`n" +
        "  - Desktop and Start Menu shortcuts`r`n" +
        "  - Windows Installed Apps entry`r`n" +
        "  - App folder, dependencies, logs, and saved price cache"
    $descLbl.ForeColor = $mutedCol
    $descLbl.Location = New-Object System.Drawing.Point(20, 52)
    $descLbl.Size = New-Object System.Drawing.Size(445, 118)
    $form.Controls.Add($descLbl)

    $panel = New-Object System.Windows.Forms.Panel
    $panel.Location = New-Object System.Drawing.Point(20, 178)
    $panel.Size = New-Object System.Drawing.Size(445, 96)
    $panel.BackColor = $surface
    $panel.BorderStyle = 'FixedSingle'
    $form.Controls.Add($panel)

    $chkKeep = New-Object System.Windows.Forms.CheckBox
    $chkKeep.Text = 'Keep my settings and saved Steam accounts'
    $chkKeep.Font = New-Object System.Drawing.Font('Segoe UI', 9.5, [System.Drawing.FontStyle]::Bold)
    $chkKeep.ForeColor = $textCol
    $chkKeep.Location = New-Object System.Drawing.Point(12, 10)
    $chkKeep.Size = New-Object System.Drawing.Size(420, 24)
    $chkKeep.Checked = $HasSavedData
    $panel.Controls.Add($chkKeep)

    $keepHint = New-Object System.Windows.Forms.Label
    $keepHint.Text = 'Checked: backs up settings, encrypted vault/accounts, and history to %LOCALAPPDATA%\SteamAutoSeller-Backup so reinstalling restores them automatically. Unchecked: deletes everything permanently.'
    $keepHint.ForeColor = $mutedCol
    $keepHint.Font = New-Object System.Drawing.Font('Segoe UI', 8.5)
    $keepHint.Location = New-Object System.Drawing.Point(30, 36)
    $keepHint.Size = New-Object System.Drawing.Size(400, 52)
    $panel.Controls.Add($keepHint)

    $pathLbl = New-Object System.Windows.Forms.Label
    $pathLbl.Text = "Folder: $TargetDir"
    $pathLbl.ForeColor = $mutedCol
    $pathLbl.Font = New-Object System.Drawing.Font('Segoe UI', 8.2)
    $pathLbl.Location = New-Object System.Drawing.Point(20, 286)
    $pathLbl.Size = New-Object System.Drawing.Size(445, 20)
    $form.Controls.Add($pathLbl)

    $btnCancel = New-Object System.Windows.Forms.Button
    $btnCancel.Text = 'Cancel'
    $btnCancel.Size = New-Object System.Drawing.Size(105, 34)
    $btnCancel.Location = New-Object System.Drawing.Point(235, 314)
    $btnCancel.FlatStyle = 'Flat'
    $btnCancel.BackColor = $surface
    $btnCancel.ForeColor = $textCol
    $btnCancel.FlatAppearance.BorderColor = $borderCol
    $btnCancel.DialogResult = [System.Windows.Forms.DialogResult]::Cancel
    $form.Controls.Add($btnCancel)

    $btnUninstall = New-Object System.Windows.Forms.Button
    $btnUninstall.Text = 'Uninstall'
    $btnUninstall.Size = New-Object System.Drawing.Size(115, 34)
    $btnUninstall.Location = New-Object System.Drawing.Point(350, 314)
    $btnUninstall.FlatStyle = 'Flat'
    $btnUninstall.BackColor = $dangerCol
    $btnUninstall.ForeColor = [System.Drawing.Color]::White
    $btnUninstall.FlatAppearance.BorderSize = 0
    $btnUninstall.Font = New-Object System.Drawing.Font('Segoe UI', 9.5, [System.Drawing.FontStyle]::Bold)
    $btnUninstall.DialogResult = [System.Windows.Forms.DialogResult]::OK
    $form.Controls.Add($btnUninstall)

    $form.CancelButton = $btnCancel
    $result = $form.ShowDialog()
    $keep = [bool]$chkKeep.Checked
    $form.Dispose()

    return @{
        Confirmed = ($result -eq [System.Windows.Forms.DialogResult]::OK)
        KeepSettings = $keep
    }
}

function Get-ListeningPidsOnPort {
    param([int]$Port)
    $pids = @()

    # Primary: Get-NetTCPConnection (locale-independent, Windows 8/10/11)
    if (Get-Command Get-NetTCPConnection -ErrorAction SilentlyContinue) {
        try {
            $conns = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
            foreach ($c in $conns) {
                if ($c.OwningProcess -gt 0 -and ($pids -notcontains [int]$c.OwningProcess)) {
                    $pids += [int]$c.OwningProcess
                }
            }
        } catch {}
    }

    # Locale-agnostic fallback: netstat -ano checking local :3456 with wildcard remote 0.0.0.0:0 / [::]:0
    if ($pids.Count -eq 0) {
        try {
            $netLines = netstat -ano -p TCP 2>$null
            foreach ($line in $netLines) {
                if ($line -match ("^\s*TCP\s+\S+:" + $Port + "\s+(?:0\.0\.0\.0:0|\[::\]:0|\*:0)\s+\S+\s+(\d+)\s*$")) {
                    $procId = [int]$Matches[1]
                    if ($procId -gt 0 -and ($pids -notcontains $procId)) {
                        $pids += $procId
                    }
                }
            }
        } catch {}
    }

    return $pids
}

function Get-NodeProcessesInfo {
    try {
        if (Get-Command Get-CimInstance -ErrorAction SilentlyContinue) {
            return @(Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue)
        }
    } catch {}
    try {
        if (Get-Command Get-WmiObject -ErrorAction SilentlyContinue) {
            return @(Get-WmiObject Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue)
        }
    } catch {}
    return @()
}

function Stop-SteamAutoSellerProcesses {
    param([string]$TargetDir)

    # Record tray PIDs before stopping them so child node.exe processes launched with relative paths are caught too
    $trayPids = @()
    $trayProcs = @(Get-Process -Name 'SteamAutoSeller' -ErrorAction SilentlyContinue)
    foreach ($tp in $trayProcs) {
        $trayPids += [int]$tp.Id
        Stop-Process -Id $tp.Id -Force -ErrorAction SilentlyContinue
    }

    # Stop verified node.exe processes listening on local port 3456
    $portPids = Get-ListeningPidsOnPort -Port 3456
    foreach ($procId in $portPids) {
        try {
            $proc = Get-Process -Id $procId -ErrorAction SilentlyContinue
            if ($proc -and $proc.ProcessName -ieq 'node') {
                Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
            }
        } catch {}
    }

    # Stop any node.exe whose parent was SteamAutoSeller OR whose command line literally references $TargetDir
    $nodeProcs = Get-NodeProcessesInfo
    foreach ($p in $nodeProcs) {
        $shouldStop = $false
        if ($trayPids.Count -gt 0 -and ($trayPids -contains [int]$p.ParentProcessId)) {
            $shouldStop = $true
        } elseif ($TargetDir -and $p.CommandLine -and ($p.CommandLine.IndexOf($TargetDir, [System.StringComparison]::OrdinalIgnoreCase) -ge 0)) {
            $shouldStop = $true
        }
        if ($shouldStop) {
            Stop-Process -Id ([int]$p.ProcessId) -Force -ErrorAction SilentlyContinue
        }
    }

    Start-Sleep -Milliseconds 600
}

function Remove-SteamAutoSellerScheduledTasks {
    $removed = 0
    $raw = schtasks.exe /Query /FO CSV /NH 2>$null
    if ($raw) {
        foreach ($line in $raw) {
            if ($line -match '^"([^"]+)"') {
                $taskName = $Matches[1]
                if ($taskName -match '(^|\\)SteamAutoSeller_Job_') {
                    schtasks.exe /Delete /TN $taskName /F 2>$null | Out-Null
                    $removed += 1
                }
            }
        }
    }
    return $removed
}

function Backup-UserDataAtomic {
    param(
        [string]$DataDir,
        [string]$BackupDir
    )

    if (-not $DataDir -or -not (Test-Path -LiteralPath $DataDir -PathType Container)) {
        return 0
    }

    $filesToBackup = @()
    foreach ($baseFile in @('config.json', 'history.json')) {
        if (Test-Path -LiteralPath (Join-Path $DataDir $baseFile) -PathType Leaf) {
            $filesToBackup += $baseFile
        }
    }

    # Support BOTH Vault v3 (vault.json) AND legacy atomic pair (secrets.json + .key).
    # Never back up runner-*.dpapi or price-cache.json.
    $vaultPath = Join-Path $DataDir 'vault.json'
    $legacySecretsPath = Join-Path $DataDir 'secrets.json'
    $legacyKeyPath = Join-Path $DataDir '.key'

    if (Test-Path -LiteralPath $vaultPath -PathType Leaf) {
        $filesToBackup += 'vault.json'
    } elseif ((Test-Path -LiteralPath $legacySecretsPath -PathType Leaf) -and (Test-Path -LiteralPath $legacyKeyPath -PathType Leaf)) {
        $filesToBackup += 'secrets.json'
        $filesToBackup += '.key'
    }

    if ($filesToBackup.Count -eq 0) {
        return 0
    }

    $parentDir = Split-Path -Parent $BackupDir
    [System.IO.Directory]::CreateDirectory($parentDir) | Out-Null

    $nonce = [Guid]::NewGuid().ToString('N')
    $stagingDir = Join-Path $parentDir ("SteamAutoSeller-Backup-staging-" + $nonce)
    $oldBackupDir = Join-Path $parentDir ("SteamAutoSeller-Backup-old-" + $nonce)
    $movedExisting = $false

    try {
        [System.IO.Directory]::CreateDirectory($stagingDir) | Out-Null

        # Restrict backup folder permissions to the current user
        try {
            & icacls.exe $stagingDir /inheritance:r /grant:r "${env:USERNAME}:(OI)(CI)F" 2>$null | Out-Null
        } catch {}

        foreach ($fname in $filesToBackup) {
            $srcFile = Join-Path $DataDir $fname
            $dstFile = Join-Path $stagingDir $fname
            Copy-Item -LiteralPath $srcFile -Destination $dstFile -Force -ErrorAction Stop

            if (-not (Test-Path -LiteralPath $dstFile -PathType Leaf)) {
                throw "Backed-up file missing after copy: $fname"
            }
            $srcLen = (Get-Item -LiteralPath $srcFile -ErrorAction Stop).Length
            $dstLen = (Get-Item -LiteralPath $dstFile -ErrorAction Stop).Length
            if ($srcLen -ne $dstLen) {
                throw "Backed-up file size mismatch for $fname ($dstLen != $srcLen)"
            }
        }

        if (Test-Path -LiteralPath $BackupDir) {
            Move-Item -LiteralPath $BackupDir -Destination $oldBackupDir -Force -ErrorAction Stop
            $movedExisting = $true
        }

        Move-Item -LiteralPath $stagingDir -Destination $BackupDir -Force -ErrorAction Stop

        # Verify every backed-up file in its final location before allowing app deletion
        foreach ($fname in $filesToBackup) {
            $srcFile = Join-Path $DataDir $fname
            $finalFile = Join-Path $BackupDir $fname
            if (-not (Test-Path -LiteralPath $finalFile -PathType Leaf)) {
                throw "Final backup file missing: $fname"
            }
            $srcLen = (Get-Item -LiteralPath $srcFile -ErrorAction Stop).Length
            $finalLen = (Get-Item -LiteralPath $finalFile -ErrorAction Stop).Length
            if ($srcLen -ne $finalLen) {
                throw "Final backup file size mismatch for $fname"
            }
        }

        if ($movedExisting -and (Test-Path -LiteralPath $oldBackupDir)) {
            Remove-Item -LiteralPath $oldBackupDir -Recurse -Force -ErrorAction SilentlyContinue
        }

        return $filesToBackup.Count
    } catch {
        # Roll back staging/old backup cleanly on error
        if (Test-Path -LiteralPath $stagingDir) {
            Remove-Item -LiteralPath $stagingDir -Recurse -Force -ErrorAction SilentlyContinue
        }
        if ($movedExisting -and (-not (Test-Path -LiteralPath $BackupDir)) -and (Test-Path -LiteralPath $oldBackupDir)) {
            try { Move-Item -LiteralPath $oldBackupDir -Destination $BackupDir -Force -ErrorAction SilentlyContinue } catch {}
        }
        throw
    }
}

$targetDir = Resolve-TargetInstallDir -ExplicitDir $InstallDir
$backupDir = Join-Path $env:LOCALAPPDATA 'SteamAutoSeller-Backup'
$dataDir = if ($targetDir) { Join-Path $targetDir 'data' } else { '' }
$hasSavedData = $false
if ($dataDir -and (Test-Path -LiteralPath $dataDir -PathType Container)) {
    $hasSavedData = (
        (Test-Path -LiteralPath (Join-Path $dataDir 'vault.json') -PathType Leaf) -or
        (Test-Path -LiteralPath (Join-Path $dataDir 'secrets.json') -PathType Leaf) -or
        (Test-Path -LiteralPath (Join-Path $dataDir 'config.json') -PathType Leaf)
    )
}

$keepChoice = $false
$useGui = (-not $Silent -and -not $KeepSettings -and -not $RemoveAll)

if ($useGui) {
    $dlg = Show-UninstallDialog -TargetDir $targetDir -HasSavedData $hasSavedData
    if (-not $dlg.Confirmed) {
        exit 0
    }
    $keepChoice = [bool]$dlg.KeepSettings
} else {
    $keepChoice = [bool]$KeepSettings
}

# 1. Stop tray app and background Node server
Stop-SteamAutoSellerProcesses -TargetDir $targetDir

# 2. Backup settings & encrypted accounts OR wipe backup completely BEFORE removing anything else
$backedUpCount = 0
if ($keepChoice) {
    try {
        $backedUpCount = Backup-UserDataAtomic -DataDir $dataDir -BackupDir $backupDir
    } catch {
        $errMsg = "Backup failed: $($_.Exception.Message)`r`n`r`nUninstall was aborted before deleting any app files so your accounts and settings remain intact."
        if ($useGui) {
            Add-Type -AssemblyName System.Windows.Forms
            [System.Windows.Forms.MessageBox]::Show(
                $errMsg,
                'Steam Auto-Seller Uninstall Aborted',
                [System.Windows.Forms.MessageBoxButtons]::OK,
                [System.Windows.Forms.MessageBoxIcon]::Error
            ) | Out-Null
        } else {
            Write-Error $errMsg
        }
        exit 1
    }
} else {
    if (Test-Path -LiteralPath $backupDir) {
        Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# 3. Remove all Windows Task Scheduler timed-sell jobs
$removedTasks = Remove-SteamAutoSellerScheduledTasks

# 4. Remove Desktop and Start Menu shortcuts
$shortcutPaths = @(
    (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Steam Auto-Seller.lnk'),
    (Join-Path ([Environment]::GetFolderPath('Programs')) 'Steam Auto-Seller.lnk'),
    (Join-Path ([Environment]::GetFolderPath('Programs')) 'Uninstall Steam Auto-Seller.lnk')
)
foreach ($sc in $shortcutPaths) {
    if (Test-Path -LiteralPath $sc) {
        Remove-Item -LiteralPath $sc -Force -ErrorAction SilentlyContinue
    }
}

# 5. Remove Windows Installed Apps registry entry
$uninstallRegPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\SteamAutoSeller'
if (Test-Path -LiteralPath $uninstallRegPath) {
    Remove-Item -LiteralPath $uninstallRegPath -Recurse -Force -ErrorAction SilentlyContinue
}

# 6. Show completion message before spawning final folder cleanup so no file handles remain open
$safeToDeleteDir = Test-SafeInstallDir -DirPath $targetDir

if ($useGui) {
    Add-Type -AssemblyName System.Windows.Forms
    $summary = "Steam Auto-Seller has been uninstalled.`r`n`r`n"
    if ($safeToDeleteDir) {
        $summary += "- Removed app files, shortcuts, Installed Apps entry, and $removedTasks scheduled task(s).`r`n"
    } else {
        $summary += "- Removed shortcuts, Installed Apps entry, and $removedTasks scheduled task(s).`r`n"
        $summary += "- App folder was NOT deleted (safety guard skipped: $targetDir).`r`n"
    }
    if ($keepChoice -and $backedUpCount -gt 0) {
        $summary += "- Saved your settings and encrypted accounts ($backedUpCount file(s)) to:`r`n  $backupDir`r`n  Reinstalling later will restore them automatically."
    } elseif ($keepChoice) {
        $summary += "- No saved settings or accounts were found to back up."
    } elseif ($safeToDeleteDir) {
        $summary += "- All settings, accounts, logs, and cached prices were permanently deleted."
    }
    [System.Windows.Forms.MessageBox]::Show(
        $summary,
        'Steam Auto-Seller Uninstalled',
        [System.Windows.Forms.MessageBoxButtons]::OK,
        [System.Windows.Forms.MessageBoxIcon]::Information
    ) | Out-Null
} else {
    Write-Host "Steam Auto-Seller uninstalled (removedTasks=$removedTasks, keepSettings=$keepChoice, backedUpFiles=$backedUpCount, removedAppDir=$safeToDeleteDir)."
}

# 7. Schedule complete removal of the install directory right as this script exits
# Uses a static UTF-16LE Base64 -EncodedCommand reading $env:SAS_CLEANUP_DIR (zero path interpolation, zero cmd.exe).
if ($safeToDeleteDir) {
    Set-Location -LiteralPath $env:TEMP
    $cleanupScript = @'
$dir = $env:SAS_CLEANUP_DIR
if (-not $dir -or -not (Test-Path -LiteralPath $dir -PathType Container)) { exit 0 }
for ($attempt = 0; $attempt -lt 10; $attempt++) {
    Start-Sleep -Milliseconds 1000
    if (-not (Test-Path -LiteralPath $dir)) { break }
    try {
        Get-ChildItem -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue | ForEach-Object {
            try {
                if ($_.Attributes -band [System.IO.FileAttributes]::ReadOnly) {
                    $_.Attributes = ($_.Attributes -band (-bnot [System.IO.FileAttributes]::ReadOnly))
                }
            } catch {}
        }
    } catch {}
    try {
        Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue
    } catch {}
    if (-not (Test-Path -LiteralPath $dir)) { break }
}
'@
    $encodedCleanup = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($cleanupScript))
    $env:SAS_CLEANUP_DIR = $targetDir
    try {
        Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-WindowStyle', 'Hidden', '-EncodedCommand', $encodedCleanup) -WindowStyle Hidden
    } finally {
        $env:SAS_CLEANUP_DIR = $null
    }
}
