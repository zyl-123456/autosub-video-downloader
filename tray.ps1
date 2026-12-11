# ============================================================================
# Autosub Video Downloader - System Tray Mode
# Runs server.js silently in background (no console window), shows a tray
# icon: double-click to open the Web UI, right-click for menu (quit stops
# the node child process too).
# Launch via:  wscript.exe tray.vbs   (silent, recommended)
#   or:        powershell -NoProfile -ExecutionPolicy Bypass -File tray.ps1
# ============================================================================
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$Base = Split-Path -Parent $MyInvocation.MyCommand.Path

# ---- locate node: local node.exe > PATH ----
$NodeExe = $null
$localNode = Join-Path $Base 'node.exe'
if (Test-Path $localNode) { $NodeExe = $localNode }
if (-not $NodeExe) {
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd) { $NodeExe = $cmd.Source }
}
if (-not $NodeExe) {
    [System.Windows.Forms.MessageBox]::Show(
        'node.exe not found.' + [Environment]::NewLine +
        'Put node.exe in the project folder, or install Node.js and retry.',
        'Autosub Downloader', 'OK', 'Error') | Out-Null
    exit 1
}

# ---- resolve port: server writes the effective port to .runtime-port ----
# config.json may override the port, so never hardcode 8731 here: read the
# marker first, then config.json, then fall back to 8731.
$Port = $null
$portFile = Join-Path $Base '.runtime-port'
if (Test-Path $portFile) {
    $raw = (Get-Content $portFile -Raw -ErrorAction SilentlyContinue)
    if ($raw) { $n = 0; if ([int]::TryParse($raw.Trim(), [ref]$n) -and $n -gt 0) { $Port = $n } }
}
if (-not $Port) {
    $cfgFile = Join-Path $Base 'config.json'
    if (Test-Path $cfgFile) {
        try {
            $cfg = Get-Content $cfgFile -Raw -Encoding UTF8 | ConvertFrom-Json
            $n = 0
            if ($cfg.port -and [int]::TryParse([string]$cfg.port, [ref]$n) -and $n -gt 0) { $Port = $n }
        } catch { }
    }
}
if (-not $Port) { $Port = 8731 }
$UiUrl = "http://127.0.0.1:$Port"

# ---- if port already listening, adopt it instead of starting a second one ----
$portBusy = $false
try {
    $conn = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
    if ($conn) { $portBusy = $true }
} catch { }

$serverProc = $null
if (-not $portBusy) {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $NodeExe
    $psi.Arguments = '"' + (Join-Path $Base 'server.js') + '"'
    $psi.WorkingDirectory = $Base
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $serverProc = [System.Diagnostics.Process]::Start($psi)
    $serverProc.BeginOutputReadLine()
    $serverProc.BeginErrorReadLine()
}
# marker: adopt-existing (see balloon below)

# ---- tray icon: prefer downloader-icon.ico, fallback to legacy png ----
$icoPath = Join-Path $Base 'downloader-icon.ico'
$bmp = $null
if (Test-Path $icoPath) {
    $icon = New-Object System.Drawing.Icon($icoPath)
} else {
    $iconPath = Join-Path $Base 'tray-icon32.png'
    $bmp = New-Object System.Drawing.Bitmap($iconPath)
    $icon = [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
}

$notify = New-Object System.Windows.Forms.NotifyIcon
$notify.Icon = $icon
$notify.Text = 'Autosub Video Downloader (click to open UI)'
$notify.Visible = $true

function Open-Ui { Start-Process $UiUrl }

# ---- autostart via HKCU Run key ----
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$runName = 'AutosubVideoDownloader'
$vbsPath = Join-Path $Base 'tray.vbs'
function Get-AutoStart { (Get-ItemProperty -Path $runKey -Name $runName -ErrorAction SilentlyContinue) -ne $null }
function Set-AutoStart([bool]$on) {
    if ($on) { Set-ItemProperty -Path $runKey -Name $runName -Value ('wscript.exe "' + $vbsPath + '"') }
    else { Remove-ItemProperty -Path $runKey -Name $runName -ErrorAction SilentlyContinue }
}

# ---- context menu ----
$menu = New-Object System.Windows.Forms.ContextMenuStrip

$miOpen = New-Object System.Windows.Forms.ToolStripMenuItem('Open Web UI')
$miOpen.add_Click({ Open-Ui })
$menu.Items.Add($miOpen) | Out-Null

$miFolder = New-Object System.Windows.Forms.ToolStripMenuItem('Open download folder')
$miFolder.add_Click({ Start-Process explorer.exe $Base })
$menu.Items.Add($miFolder) | Out-Null

# ---- update yt-dlp in the background (force re-download of the standalone build) ----
$miFix = New-Object System.Windows.Forms.ToolStripMenuItem('Update yt-dlp (force re-download)')
$miFix.add_Click({
    $fixScript  = Join-Path $Base 'fix-ytdlp.js'
    $statusFile = Join-Path $Base '.ytdlp-fix.status'
    if (-not (Test-Path $fixScript)) {
        $notify.ShowBalloonTip(4000, 'yt-dlp', 'fix-ytdlp.js not found in the project folder.', 'Error')
        return
    }
    if (Test-Path $statusFile) { Remove-Item $statusFile -Force -ErrorAction SilentlyContinue }
    try {
        $p = Start-Process -FilePath $NodeExe `
             -ArgumentList @('"' + $fixScript + '"', '--force') `
             -WorkingDirectory $Base -WindowStyle Hidden -PassThru
    } catch {
        $notify.ShowBalloonTip(4000, 'yt-dlp', 'Could not start updater: ' + $_.Exception.Message, 'Error')
        return
    }
    $notify.ShowBalloonTip(2000, 'yt-dlp', 'Downloading the latest yt-dlp in the background...', 'Info')

    # Poll for completion (max ~3 min), then report the result from the status file
    $script:fixTicks = 0
    $timer = New-Object System.Windows.Forms.Timer
    $timer.Interval = 1000
    $timer.add_Tick({
        $script:fixTicks++
        if ($p.HasExited -or $script:fixTicks -gt 180) {
            $timer.Stop()
            $timer.Dispose()
            $msg = 'No status file - see _fix-ytdlp.log'
            if (Test-Path $statusFile) {
                try {
                    $j = Get-Content $statusFile -Raw -Encoding UTF8 | ConvertFrom-Json
                    if ($j.ok -and $j.version) { $msg = 'Updated to yt-dlp ' + $j.version }
                    elseif ($j.ok)             { $msg = 'yt-dlp is already up to date.' }
                    else                       { $msg = 'Update failed: ' + $j.error }
                } catch { }
            }
            $notify.ShowBalloonTip(5000, 'yt-dlp update', $msg, 'Info')
        }
    })
    $timer.Start()
})
$menu.Items.Add($miFix) | Out-Null

$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator)) | Out-Null

$miAuto = New-Object System.Windows.Forms.ToolStripMenuItem('Start with Windows')
$miAuto.CheckOnClick = $true
$miAuto.Checked = Get-AutoStart
$miAuto.add_Click({ Set-AutoStart $miAuto.Checked })
$menu.Items.Add($miAuto) | Out-Null

$menu.Items.Add((New-Object System.Windows.Forms.ToolStripSeparator)) | Out-Null

$miExit = New-Object System.Windows.Forms.ToolStripMenuItem('Quit (stop service)')
$miExit.add_Click({
    $script:notify.Visible = $false
    if ($script:serverProc -and -not $script:serverProc.HasExited) {
        Stop-Process -Id $script:serverProc.Id -Force -ErrorAction SilentlyContinue
    }
    [System.Windows.Forms.Application]::ExitThread()
})
$menu.Items.Add($miExit) | Out-Null

$notify.ContextMenuStrip = $menu
$notify.add_DoubleClick({ Open-Ui })
# Left-click only (right-click must open the context menu, not the UI)
$notify.add_MouseUp({
    if ($_.Button -eq [System.Windows.Forms.MouseButtons]::Left) { Open-Ui }
})

if ($portBusy) {
    $notify.ShowBalloonTip(3000, 'Autosub Video Downloader',
        "Port $Port is ALREADY in use by another program. The tray icon now points to THAT server (it may not be this project's). Quit it and restart the tray to use this project's server.", 'Warning')
} else {
    $notify.ShowBalloonTip(2000, 'Autosub Video Downloader', "Running in background - UI: $UiUrl", 'Info')
}

# ---- message loop (keep resident until Application::Exit from menu) ----
$ctx = New-Object System.Windows.Forms.ApplicationContext
[System.Windows.Forms.Application]::Run($ctx)

# cleanup
if ($bmp) { $bmp.Dispose() }
$icon.Dispose(); $notify.Dispose()
