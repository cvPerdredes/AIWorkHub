param(
    [int]$PaperclipPort = 3100,
    [int]$WorkHubPort = 3210,
    [string]$DbPath = "",
    [string]$PaperclipDataDir = ""
)

$ErrorActionPreference = "Stop"
$baseDir = Split-Path -Parent $PSScriptRoot
if (-not $DbPath) { $DbPath = Join-Path $baseDir "data\workhub.sqlite" }
if (-not $PaperclipDataDir) { $PaperclipDataDir = Join-Path $baseDir "data\paperclip-home" }
$logDir = Join-Path $baseDir "data\logs"
$pidFile = Join-Path $baseDir "data\workhub-server.pid"
New-Item -ItemType Directory -Force -Path $logDir, (Split-Path -Parent $DbPath), $PaperclipDataDir | Out-Null

# 1. Start Paperclip if not already healthy on $PaperclipPort
$pcUp = $false
try {
    $h = Invoke-RestMethod -Uri "http://127.0.0.1:$PaperclipPort/api/health" -TimeoutSec 2
    if ($h.status -eq "ok") { $pcUp = $true }
} catch {}

if (-not $pcUp) {
    Write-Output "Starting Paperclip (External-first, Scheduler disabled, Managed Mode disabled)..."
    & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot "start-paperclip-nonadmin.ps1") -Port $PaperclipPort -DataDir $PaperclipDataDir -LogPrefix "paperclip-daily" -TimeoutSeconds 90
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to start Paperclip on port $PaperclipPort"
    }
} else {
    Write-Output "Paperclip already healthy on http://127.0.0.1:$PaperclipPort"
}

# 2. Check Owner credentials or pre-initialized DB
if (-not (Test-Path $DbPath)) {
    if (-not ($env:WORKHUB_OWNER_USERNAME -and $env:WORKHUB_OWNER_PASSWORD)) {
        throw "Database $DbPath does not exist yet. Set WORKHUB_OWNER_USERNAME and WORKHUB_OWNER_PASSWORD (or run scripts/init-owner.mjs first)."
    }
}

# 3. Start WorkHub Extension Service
$env:WORKHUB_HOST = "127.0.0.1"
$env:WORKHUB_PORT = "$WorkHubPort"
$env:WORKHUB_DB_PATH = $DbPath
$env:WORKHUB_LOG_PATH = (Join-Path $logDir "workhub-server.log")
$env:PAPERCLIP_URL = "http://127.0.0.1:$PaperclipPort"

$outLog = Join-Path $logDir "workhub-stdout.log"
$errLog = Join-Path $logDir "workhub-stderr.log"
$proc = Start-Process -FilePath "node" -ArgumentList @((Join-Path $baseDir "src\server.mjs")) -WorkingDirectory $baseDir -RedirectStandardOutput $outLog -RedirectStandardError $errLog -WindowStyle Hidden -PassThru
Set-Content -Path $pidFile -Value "$($proc.Id)" -Encoding ascii

$ready = $false
for ($i = 0; $i -lt 25; $i++) {
    Start-Sleep -Milliseconds 400
    try {
        $wh = Invoke-RestMethod -Uri "http://127.0.0.1:$WorkHubPort/v1/health" -TimeoutSec 2
        if ($wh.status -eq "ok") {
            $ready = $true
            break
        }
    } catch {}
}

if (-not $ready) {
    throw "WorkHub Extension Service failed to become healthy on port $WorkHubPort. Check $errLog"
}

Write-Output "AI WorkHub ready:"
Write-Output "  WorkHub UI   : http://127.0.0.1:$WorkHubPort/"
Write-Output "  Paperclip UI : http://127.0.0.1:$PaperclipPort/"
Write-Output "  WorkHub PID  : $($proc.Id)"
