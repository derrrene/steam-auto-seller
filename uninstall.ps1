param(
    [string]$InstallDir = '',
    [switch]$KeepSettings,
    [switch]$RemoveAll,
    [switch]$UnlinkAuthenticator,
    [switch]$KeepAuthenticator,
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

function Find-NodeExe {
    $cmd = Get-Command node.exe -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source -and (Test-Path -LiteralPath $cmd.Source -PathType Leaf)) {
        return $cmd.Source
    }
    foreach ($candidate in @(
        (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
        (Join-Path ${env:ProgramFiles(x86)} 'nodejs\node.exe')
    )) {
        if ($candidate -and (Test-Path -LiteralPath $candidate -PathType Leaf)) {
            return $candidate
        }
    }
    return ''
}

function Get-EnrolledSdaAccounts {
    param([string]$TargetDir)
    $result = @{ Count = 0; Labels = @() }
    if (-not $TargetDir) { return $result }
    $scriptPath = Join-Path $TargetDir 'scripts\unlink-sda.mjs'
    $nodeExe = Find-NodeExe
    if (-not $nodeExe -or -not (Test-Path -LiteralPath $scriptPath -PathType Leaf)) {
        return $result
    }
    try {
        $raw = & $nodeExe $scriptPath --list 2>$null
        $jsonLine = ($raw | Where-Object { $_ -and $_.Trim().StartsWith('{') } | Select-Object -Last 1)
        if ($jsonLine) {
            $parsed = $jsonLine | ConvertFrom-Json
            if ($parsed -and $parsed.ok -and $parsed.accounts) {
                $labels = @()
                foreach ($a in @($parsed.accounts)) {
                    $lbl = if ($a.label) { [string]$a.label } elseif ($a.username) { [string]$a.username } else { [string]$a.accountId }
                    if ($lbl) { $labels += $lbl }
                }
                $result.Count = [int]$parsed.count
                $result.Labels = $labels
            }
        }
    } catch {}
    return $result
}

function Invoke-UnlinkSdaAuthenticators {
    param([string]$TargetDir)
    $out = @{ Ok = $false; RemovedCount = 0; FailedCount = 0; ErrorMessage = '' }
    $scriptPath = Join-Path $TargetDir 'scripts\unlink-sda.mjs'
    $nodeExe = Find-NodeExe
    if (-not $nodeExe) {
        $out.ErrorMessage = 'Node.js was not found to contact Steam.'
        return $out
    }
    if (-not (Test-Path -LiteralPath $scriptPath -PathType Leaf)) {
        $out.ErrorMessage = 'scripts\unlink-sda.mjs was not found.'
        return $out
    }
    try {
        $raw = & $nodeExe $scriptPath --unlink-all 2>$null
        $exitCode = $LASTEXITCODE
        $jsonLine = ($raw | Where-Object { $_ -and $_.Trim().StartsWith('{') } | Select-Object -Last 1)
        if ($jsonLine) {
            $parsed = $jsonLine | ConvertFrom-Json
            $remArr = if ($parsed.removed) { @($parsed.removed) } else { @() }
            $failArr = if ($parsed.failed) { @($parsed.failed) } else { @() }
            $out.RemovedCount = $remArr.Count
            $out.FailedCount = $failArr.Count
            $out.Ok = ([bool]$parsed.ok -and $exitCode -eq 0 -and $failArr.Count -eq 0)
            if ($failArr.Count -gt 0) {
                $msgs = @()
                foreach ($f in $failArr) {
                    $msgs += ("$($f.label): $($f.error)")
                }
                $out.ErrorMessage = ($msgs -join '; ')
            } elseif ($parsed.error) {
                $out.ErrorMessage = [string]$parsed.error
            }
            return $out
        }
        $out.ErrorMessage = "Authenticator unlink script exited with code $exitCode."
    } catch {
        $out.ErrorMessage = $_.Exception.Message
    }
    return $out
}

function Show-UninstallDialog {
    param(
        [string]$TargetDir,
        [bool]$HasSavedData,
        [int]$SdaAccountCount = 0,
        [string[]]$SdaAccountLabels = @()
    )

    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing

    $bgDark = [System.Drawing.Color]::FromArgb(17, 22, 29)
    $surface = [System.Drawing.Color]::FromArgb(24, 31, 41)
    $textCol = [System.Drawing.Color]::FromArgb(230, 237, 243)
    $mutedCol = [System.Drawing.Color]::FromArgb(148, 163, 184)
    $amberCol = [System.Drawing.Color]::FromArgb(242, 204, 96)
    $borderCol = [System.Drawing.Color]::FromArgb(48, 59, 75)
    $dangerCol = [System.Drawing.Color]::FromArgb(218, 54, 51)

    $extraH = if ($SdaAccountCount -gt 0) { 108 } else { 0 }

    $form = New-Object System.Windows.Forms.Form
    $form.Text = 'Uninstall Steam Auto-Seller'
    $form.Size = New-Object System.Drawing.Size(500, (395 + $extraH))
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

    $chkUnlink = $null
    if ($SdaAccountCount -gt 0) {
        $sdaPanel = New-Object System.Windows.Forms.Panel
        $sdaPanel.Location = New-Object System.Drawing.Point(20, 282)
        $sdaPanel.Size = New-Object System.Drawing.Size(445, 100)
        $sdaPanel.BackColor = $surface
        $sdaPanel.BorderStyle = 'FixedSingle'
        $form.Controls.Add($sdaPanel)

        $chkUnlink = New-Object System.Windows.Forms.CheckBox
        $chkUnlink.Text = 'Remove Built-in Steam Authenticator from Steam (use phone instead)'
        $chkUnlink.Font = New-Object System.Drawing.Font('Segoe UI', 9.2, [System.Drawing.FontStyle]::Bold)
        $chkUnlink.ForeColor = $amberCol
        $chkUnlink.Location = New-Object System.Drawing.Point(12, 10)
        $chkUnlink.Size = New-Object System.Drawing.Size(422, 24)
        # Default: Yes when deleting all data, No when keeping settings for reinstall
        $chkUnlink.Checked = (-not $chkKeep.Checked)
        $sdaPanel.Controls.Add($chkUnlink)

        $acctListText = if ($SdaAccountLabels.Count -gt 0) { ($SdaAccountLabels -join ', ') } else { "$SdaAccountCount account(s)" }
        $sdaHint = New-Object System.Windows.Forms.Label
        $sdaHint.Text = "Detected active Built-in Authenticator for: $acctListText. Removes it on Steam with no password needed (15-day Steam hold). If Steam removal fails, your vault backup will be preserved automatically."
        $sdaHint.ForeColor = $mutedCol
        $sdaHint.Font = New-Object System.Drawing.Font('Segoe UI', 8.3)
        $sdaHint.Location = New-Object System.Drawing.Point(30, 36)
        $sdaHint.Size = New-Object System.Drawing.Size(402, 56)
        $sdaPanel.Controls.Add($sdaHint)

        $script:userToggledUnlink = $false
        $chkUnlink.Add_Click({ $script:userToggledUnlink = $true })
        $chkKeep.Add_CheckedChanged({
            if (-not $script:userToggledUnlink) {
                $chkUnlink.Checked = (-not $chkKeep.Checked)
            }
        })
    }

    $pathLbl = New-Object System.Windows.Forms.Label
    $pathLbl.Text = "Folder: $TargetDir"
    $pathLbl.ForeColor = $mutedCol
    $pathLbl.Font = New-Object System.Drawing.Font('Segoe UI', 8.2)
    $pathLbl.Location = New-Object System.Drawing.Point(20, (286 + $extraH))
    $pathLbl.Size = New-Object System.Drawing.Size(445, 20)
    $form.Controls.Add($pathLbl)

    $btnCancel = New-Object System.Windows.Forms.Button
    $btnCancel.Text = 'Cancel'
    $btnCancel.Size = New-Object System.Drawing.Size(105, 34)
    $btnCancel.Location = New-Object System.Drawing.Point(235, (314 + $extraH))
    $btnCancel.FlatStyle = 'Flat'
    $btnCancel.BackColor = $surface
    $btnCancel.ForeColor = $textCol
    $btnCancel.FlatAppearance.BorderColor = $borderCol
    $btnCancel.DialogResult = [System.Windows.Forms.DialogResult]::Cancel
    $form.Controls.Add($btnCancel)

    $btnUninstall = New-Object System.Windows.Forms.Button
    $btnUninstall.Text = 'Uninstall'
    $btnUninstall.Size = New-Object System.Drawing.Size(115, 34)
    $btnUninstall.Location = New-Object System.Drawing.Point(350, (314 + $extraH))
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
    $unlink = if ($chkUnlink) { [bool]$chkUnlink.Checked } else { $false }
    $form.Dispose()

    return @{
        Confirmed = ($result -eq [System.Windows.Forms.DialogResult]::OK)
        KeepSettings = $keep
        UnlinkAuthenticator = $unlink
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

    # Preserve OS-protected emergency unlink tokens + display index so reinstalling (or unlink failure recovery) stays safe
    if (Test-Path -LiteralPath (Join-Path $DataDir 'sda-unlink-index.json') -PathType Leaf) {
        $filesToBackup += 'sda-unlink-index.json'
    }
    foreach ($uFile in @(Get-ChildItem -LiteralPath $DataDir -Filter 'sda-unlink-*.dpapi' -File -ErrorAction SilentlyContinue)) {
        $filesToBackup += $uFile.Name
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

$sdaInfo = Get-EnrolledSdaAccounts -TargetDir $targetDir
$sdaCount = [int]$sdaInfo.Count
$sdaLabels = @($sdaInfo.Labels)

$keepChoice = $false
$unlinkChoice = $false
$useGui = (-not $Silent -and -not $KeepSettings -and -not $RemoveAll)

if ($useGui) {
    $dlg = Show-UninstallDialog -TargetDir $targetDir -HasSavedData $hasSavedData -SdaAccountCount $sdaCount -SdaAccountLabels $sdaLabels
    if (-not $dlg.Confirmed) {
        exit 0
    }
    $keepChoice = [bool]$dlg.KeepSettings
    $unlinkChoice = [bool]$dlg.UnlinkAuthenticator
} else {
    $keepChoice = [bool]$KeepSettings
    if ($UnlinkAuthenticator) {
        $unlinkChoice = $true
    } elseif ($KeepAuthenticator) {
        $unlinkChoice = $false
    } else {
        # Default: Yes when deleting all data, No when keeping settings for reinstall
        $unlinkChoice = ((-not $keepChoice) -and ($sdaCount -gt 0))
    }
}

# 1. Stop tray app and background Node server
Stop-SteamAutoSellerProcesses -TargetDir $targetDir

# 1b. Remove Built-in Steam Authenticators from Steam BEFORE touching vault/data!
$sdaUnlinkNote = ''
$forcedVaultPreservation = $false
if ($unlinkChoice -and $sdaCount -gt 0) {
    $unlinkRes = Invoke-UnlinkSdaAuthenticators -TargetDir $targetDir
    if ($unlinkRes.Ok) {
        $sdaUnlinkNote = "- Removed Built-in Steam Authenticator from Steam for $($unlinkRes.RemovedCount) account(s). You can now set up your Steam Mobile App on your phone."
    } else {
        $sdaUnlinkNote = "- WARNING: Could not remove Built-in Steam Authenticator on Steam ($($unlinkRes.ErrorMessage))."
        if (-not $keepChoice) {
            # SAFETY BLOCK: Never delete the user's vault if Steam unlink failed!
            $keepChoice = $true
            $forcedVaultPreservation = $true
            $sdaUnlinkNote += "`r`n  To prevent Steam account lockout, your encrypted vault & recovery tokens were BACKED UP instead of deleted."
        }
    }
}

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
    if ($sdaUnlinkNote) {
        $summary += "$sdaUnlinkNote`r`n"
    }
    if ($keepChoice -and $backedUpCount -gt 0) {
        $summary += "- Saved your settings and encrypted accounts ($backedUpCount file(s)) to:`r`n  $backupDir`r`n  Reinstalling later will restore them automatically."
    } elseif ($keepChoice) {
        $summary += "- No saved settings or accounts were found to back up."
    } elseif ($safeToDeleteDir) {
        $summary += "- All settings, accounts, logs, and cached prices were permanently deleted."
    }
    $msgIcon = if ($forcedVaultPreservation) { [System.Windows.Forms.MessageBoxIcon]::Warning } else { [System.Windows.Forms.MessageBoxIcon]::Information }
    [System.Windows.Forms.MessageBox]::Show(
        $summary,
        'Steam Auto-Seller Uninstalled',
        [System.Windows.Forms.MessageBoxButtons]::OK,
        $msgIcon
    ) | Out-Null
} else {
    Write-Host "Steam Auto-Seller uninstalled (removedTasks=$removedTasks, keepSettings=$keepChoice, unlinkAuth=$unlinkChoice, forcedVaultBackup=$forcedVaultPreservation, backedUpFiles=$backedUpCount, removedAppDir=$safeToDeleteDir)."
    if ($sdaUnlinkNote) { Write-Host $sdaUnlinkNote }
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
