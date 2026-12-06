param(
    [int]$Port = 3100,
    [int]$PgPort = 54329,
    [string]$DataDir = ""
)

$ErrorActionPreference = "Continue"
$baseDir = Split-Path -Parent $PSScriptRoot
if (-not $DataDir) { $DataDir = Join-Path $baseDir "data\paperclip-home" }
$pidFile = Join-Path $baseDir "data\paperclip-server.pid"

if (Test-Path $pidFile) {
    $rawPid = (Get-Content $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
    if ($rawPid -and ($rawPid -match '^\d+$')) {
        $p = Get-Process -Id ([int]$rawPid) -ErrorAction SilentlyContinue
        if ($p) {
            Write-Output "Killing wrapper PID $rawPid tree..."
            & taskkill /PID $rawPid /T /F 2>&1 | Out-Null
        }
    }
    Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
}

# Clean up any lingering node/tsx/cmd/postgres processes tied to phase0.5b dataDir or listening on target ports
$escapedData = [regex]::Escape($DataDir)
$procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
    ($_.CommandLine -and ($_.CommandLine -match $escapedData -or $_.CommandLine -match 'dev-runner\.ts')) -or
    ($_.Name -eq 'postgres.exe' -and $_.CommandLine -and $_.CommandLine -match $escapedData)
}
foreach ($proc in $procs) {
    Write-Output "Stopping process PID=$($proc.ProcessId) Name=$($proc.Name)"
    & taskkill /PID $proc.ProcessId /T /F 2>&1 | Out-Null
}

# Also check any remaining listener on $Port or $PgPort
foreach ($checkPort in @($Port, $PgPort)) {
    $conns = Get-NetTCPConnection -LocalPort $checkPort -State Listen -ErrorAction SilentlyContinue
    foreach ($c in $conns) {
        Write-Output "Stopping listener on port $checkPort PID=$($c.OwningProcess)"
        & taskkill /PID $c.OwningProcess /T /F 2>&1 | Out-Null
    }
}

Start-Sleep -Seconds 2

$stillListening = Get-NetTCPConnection -LocalPort $Port, $PgPort -State Listen -ErrorAction SilentlyContinue
if ($stillListening) {
    Write-Output "WARNING: Ports still listening:"
    $stillListening | Format-Table LocalAddress, LocalPort, OwningProcess -AutoSize
    exit 1
}

Write-Output "All Paperclip processes and ports ($Port, $PgPort) cleanly stopped."
