param(
    [int]$PaperclipPort = 3100,
    [int]$PgPort = 54329,
    [int]$WorkHubPort = 3210,
    [string]$PaperclipDataDir = ""
)

$ErrorActionPreference = "Continue"
$baseDir = Split-Path -Parent $PSScriptRoot
if (-not $PaperclipDataDir) { $PaperclipDataDir = Join-Path $baseDir "data\paperclip-home" }
$pidFile = Join-Path $baseDir "data\workhub-server.pid"

if (Test-Path $pidFile) {
    $rawPid = (Get-Content $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
    if ($rawPid -and ($rawPid -match '^\d+$')) {
        & taskkill /PID $rawPid /T /F 2>&1 | Out-Null
    }
    Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
}

foreach ($c in (Get-NetTCPConnection -LocalPort $WorkHubPort -State Listen -ErrorAction SilentlyContinue)) {
    & taskkill /PID $c.OwningProcess /T /F 2>&1 | Out-Null
}

& powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot "stop-paperclip.ps1") -Port $PaperclipPort -PgPort $PgPort -DataDir $PaperclipDataDir
Start-Sleep -Seconds 1

$still = Get-NetTCPConnection -LocalPort $WorkHubPort, $PaperclipPort, $PgPort -State Listen -ErrorAction SilentlyContinue
if ($still) {
    Write-Output "WARNING: Listening ports remain:"
    $still | Format-Table LocalAddress, LocalPort, OwningProcess -AutoSize
    exit 1
}
Write-Output "WorkHub ($WorkHubPort) and Paperclip ($PaperclipPort, $PgPort) stopped cleanly."
