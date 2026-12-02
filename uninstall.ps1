param(
    [string]$InstallDir = '',
    [switch]$KeepSettings,
    [switch]$RemoveAll,
    [switch]$Silent
)

$ErrorActionPreference = 'SilentlyContinue'

function Resolve-TargetInstallDir {
    param([string]$ExplicitDir)
    if ($ExplicitDir -and (Test-Path $ExplicitDir)) {
        return (Resolve-Path $ExplicitDir).Path
    }
    if ($PSScriptRoot -and (Test-Path (Join-Path $PSScriptRoot 'package.json'))) {
        return $PSScriptRoot
    }
    $defaultDir = Join-Path $env:USERPROFILE 'Steam-Auto-Seller'
    if (Test-Path $defaultDir) {
        return $defaultDir
    }
    return $PSScriptRoot
}

function Test-SafeInstallDir {
    param([string]$DirPath)
    if (-not $DirPath -or -not (Test-Path $DirPath)) { return $false }
    $full = (Resolve-Path $DirPath).Path.TrimEnd('\')
    if ($full.Length -lt 6) { return $false }
    if ($full -eq $env:USERPROFILE.TrimEnd('\')) { return $false }
    if ($full -eq $env:SystemDrive.TrimEnd('\')) { return $false }

    $pkgPath = Join-Path $full 'package.json'
    if (Test-Path $pkgPath) {
        $raw = Get-Content -LiteralPath $pkgPath -Raw -ErrorAction SilentlyContinue
        if ($raw -match '"name"\s*:\s*"steam-auto-seller"') {
            return $true
        }
    }
    if (Test-Path (Join-Path $full 'SteamAutoSeller.exe')) {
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
    if (Test-Path $iconPath) {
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
    $keepHint.Text = 'Checked: backs up settings, encrypted accounts, and history to %LOCALAPPDATA%\SteamAutoSeller-Backup so reinstalling restores them automatically. Unchecked: deletes everything permanently.'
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

function Stop-SteamAutoSellerProcesses {
    param([string]$TargetDir)

    Get-Process -Name 'SteamAutoSeller' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue

    # Stop any node process listening on 127.0.0.1:3456
    $netLines = netstat -ano 2>$null | Select-String ':3456\s+.*LISTENING\s+(\d+)'
    foreach ($line in $netLines) {
        $pidStr = ($line.ToString().Trim() -split '\s+')[-1]
        if ($pidStr -match '^\d+$') {
            Stop-Process -Id ([int]$pidStr) -Force -ErrorAction SilentlyContinue
        }
    }

    # Also stop any node.exe whose command line points inside $TargetDir
    if ($TargetDir) {
        $nodeProcs = Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue
        foreach ($p in $nodeProcs) {
            if ($p.CommandLine -and ($p.CommandLine -like "*$TargetDir*")) {
                Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
            }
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

$targetDir = Resolve-TargetInstallDir -ExplicitDir $InstallDir
$backupDir = Join-Path $env:LOCALAPPDATA 'SteamAutoSeller-Backup'
$dataDir = if ($targetDir) { Join-Path $targetDir 'data' } else { '' }
$hasSavedData = ($dataDir -and ((Test-Path (Join-Path $dataDir 'secrets.json')) -or (Test-Path (Join-Path $dataDir 'config.json'))))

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

# 2. Remove all Windows Task Scheduler timed-sell jobs
$removedTasks = Remove-SteamAutoSellerScheduledTasks

# 3. Backup settings & encrypted accounts OR wipe backup completely
$backedUpCount = 0
if ($keepChoice) {
    if ($dataDir -and (Test-Path $dataDir)) {
        if (-not (Test-Path $backupDir)) {
            New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
        }
        $filesToKeep = @('config.json', 'secrets.json', '.key', 'history.json')
        foreach ($fname in $filesToKeep) {
            $srcFile = Join-Path $dataDir $fname
            if (Test-Path $srcFile) {
                Copy-Item -LiteralPath $srcFile -Destination (Join-Path $backupDir $fname) -Force
                $backedUpCount += 1
            }
        }
    }
} else {
    if (Test-Path $backupDir) {
        Remove-Item -LiteralPath $backupDir -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# 4. Remove Desktop and Start Menu shortcuts
$shortcutPaths = @(
    (Join-Path ([Environment]::GetFolderPath('Desktop')) 'Steam Auto-Seller.lnk'),
    (Join-Path ([Environment]::GetFolderPath('Programs')) 'Steam Auto-Seller.lnk'),
    (Join-Path ([Environment]::GetFolderPath('Programs')) 'Uninstall Steam Auto-Seller.lnk')
)
foreach ($sc in $shortcutPaths) {
    if (Test-Path $sc) {
        Remove-Item -LiteralPath $sc -Force -ErrorAction SilentlyContinue
    }
}

# 5. Remove Windows Installed Apps registry entry
$uninstallRegPath = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\SteamAutoSeller'
if (Test-Path $uninstallRegPath) {
    Remove-Item -Path $uninstallRegPath -Recurse -Force -ErrorAction SilentlyContinue
}

# 6. Show completion message before spawning final folder cleanup so no file handles remain open
$safeToDeleteDir = Test-SafeInstallDir -DirPath $targetDir

if ($useGui) {
    Add-Type -AssemblyName System.Windows.Forms
    $summary = "Steam Auto-Seller has been uninstalled.`r`n`r`n" +
        "- Removed app files, shortcuts, Installed Apps entry, and $removedTasks scheduled task(s).`r`n"
    if ($keepChoice -and $backedUpCount -gt 0) {
        $summary += "- Saved your settings and encrypted accounts ($backedUpCount file(s)) to:`r`n  $backupDir`r`n  Reinstalling later will restore them automatically."
    } elseif ($keepChoice) {
        $summary += "- No saved settings or accounts were found to back up."
    } else {
        $summary += "- All settings, accounts, logs, and cached prices were permanently deleted."
    }
    [System.Windows.Forms.MessageBox]::Show(
        $summary,
        'Steam Auto-Seller Uninstalled',
        [System.Windows.Forms.MessageBoxButtons]::OK,
        [System.Windows.Forms.MessageBoxIcon]::Information
    ) | Out-Null
} else {
    Write-Host "Steam Auto-Seller uninstalled (removedTasks=$removedTasks, keepSettings=$keepChoice, backedUpFiles=$backedUpCount)."
}

# 7. Schedule complete removal of the install directory right as this script exits
if ($safeToDeleteDir) {
    Set-Location $env:TEMP
    $escapedSingle = $targetDir.Replace("'", "''")
    $escapedDouble = $targetDir.Replace('"', '')
    $cleanupCmd = "Start-Sleep -Seconds 2; Remove-Item -LiteralPath '$escapedSingle' -Recurse -Force -ErrorAction SilentlyContinue; if (Test-Path -LiteralPath '$escapedSingle') { cmd.exe /c rd /s /q `"$escapedDouble`" 2>`$null }"
    Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-WindowStyle', 'Hidden', '-Command', $cleanupCmd) -WindowStyle Hidden
}
