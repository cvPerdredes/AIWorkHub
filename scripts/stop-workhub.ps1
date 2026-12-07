param(
    [string]$InstanceId = "default",
    [int]$PaperclipPort = 3100,
    [int]$PgPort = 54329,
    [int]$WorkHubPort = 3210,
    [string]$DbPath = "",
    [string]$PaperclipDataDir = ""
)

$ErrorActionPreference = "Continue"
$baseDir = Split-Path -Parent $PSScriptRoot
if (-not $DbPath) { $DbPath = Join-Path $baseDir "data\workhub.sqlite" }
if (-not $PaperclipDataDir) { $PaperclipDataDir = Join-Path $baseDir "data\paperclip-home" }

$whDataDir = Split-Path -Parent $DbPath
$pidFile = Join-Path $whDataDir "workhub-server-$InstanceId.pid"
$legacyPidFile = Join-Path $baseDir "data\workhub-server.pid"
$metaFile = Join-Path $whDataDir "workhub-instance-$InstanceId.json"

$meta = $null
if (Test-Path -LiteralPath $metaFile) {
    try { $meta = Get-Content -Raw -Encoding UTF8 -LiteralPath $metaFile | ConvertFrom-Json } catch {}
}

$effWhPort = if ($PSBoundParameters.ContainsKey("WorkHubPort")) { $WorkHubPort } elseif ($meta -and $meta.workhubPort) { [int]$meta.workhubPort } else { $WorkHubPort }
$effPcPort = if ($PSBoundParameters.ContainsKey("PaperclipPort")) { $PaperclipPort } elseif ($meta -and $meta.paperclipPort) { [int]$meta.paperclipPort } else { $PaperclipPort }
$effPgPort = if ($PSBoundParameters.ContainsKey("PgPort")) { $PgPort } elseif ($meta -and $meta.pgPort) { [int]$meta.pgPort } else { $PgPort }
$effPcDataDir = if ($PSBoundParameters.ContainsKey("PaperclipDataDir")) { $PaperclipDataDir } elseif ($meta -and $meta.paperclipDataDir) { [string]$meta.paperclipDataDir } else { $PaperclipDataDir }

$allProcs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
$procById = @{}
foreach ($p in $allProcs) { $procById[[int]$p.ProcessId] = $p }

$verifiedWhPids = New-Object System.Collections.Generic.HashSet[int]

if ($meta -and $meta.workhubPid -and $procById.ContainsKey([int]$meta.workhubPid)) {
    $wp = $procById[[int]$meta.workhubPid]
    $dateOk = (-not $meta.creationDate) -or (-not $wp.CreationDate) -or ($wp.CreationDate.ToUniversalTime().ToString("o") -eq [string]$meta.creationDate)
    $exeOk = (-not $meta.executablePath) -or (-not $wp.ExecutablePath) -or ($wp.ExecutablePath.ToLowerInvariant() -eq ([string]$meta.executablePath).ToLowerInvariant())
    if ($dateOk -and $exeOk) {
        [void]$verifiedWhPids.Add([int]$wp.ProcessId)
    }
}

$escInst = [regex]::Escape($InstanceId)
$escServer = [regex]::Escape((Join-Path $baseDir "src\server.mjs"))
foreach ($p in $allProcs) {
    if ([int]$p.ProcessId -eq $PID -or $p.Name -eq "powershell.exe" -or $p.Name -eq "pwsh.exe") { continue }
    $cl = [string]$p.CommandLine
    if (-not $cl) { continue }
    if ($cl -match "(?i)$escServer" -and $cl -match "(?i)--instance-id\s+['`"]?$escInst(['`"\s]|$)") {
        [void]$verifiedWhPids.Add([int]$p.ProcessId)
    }
}
if ($meta -and $meta.wrapperPid -and $procById.ContainsKey([int]$meta.wrapperPid)) {
    [void]$verifiedWhPids.Add([int]$meta.wrapperPid)
}

if ($verifiedWhPids.Count -eq 0 -and (Test-Path -LiteralPath $pidFile)) {
    $rawPid = (Get-Content -LiteralPath $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
    if ($rawPid -and ($rawPid -match '^\d+$') -and $procById.ContainsKey([int]$rawPid)) {
        $fp = $procById[[int]$rawPid]
        if ($fp.CommandLine -and $fp.CommandLine -match 'server\.mjs') {
            [void]$verifiedWhPids.Add([int]$fp.ProcessId)
        }
    }
}
if ($verifiedWhPids.Count -eq 0 -and $InstanceId -eq "default" -and (Test-Path -LiteralPath $legacyPidFile)) {
    $rawPid = (Get-Content -LiteralPath $legacyPidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
    if ($rawPid -and ($rawPid -match '^\d+$') -and $procById.ContainsKey([int]$rawPid)) {
        $fp = $procById[[int]$rawPid]
        if ($fp.CommandLine -and $fp.CommandLine -match 'server\.mjs') {
            [void]$verifiedWhPids.Add([int]$fp.ProcessId)
        }
    }
}

foreach ($whPid in $verifiedWhPids) {
    Write-Output "Stopping verified WorkHub [$InstanceId] process PID=$whPid"
    & taskkill /PID $whPid /T /F 2>&1 | Out-Null
}

Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
Remove-Item -LiteralPath $metaFile -Force -ErrorAction SilentlyContinue
if ($InstanceId -eq "default") {
    Remove-Item -LiteralPath $legacyPidFile -Force -ErrorAction SilentlyContinue
}

# Stop owned Paperclip instance cleanly
$stopPcArgs = @(
    "-NoProfile", "-ExecutionPolicy", "Bypass",
    "-File", (Join-Path $PSScriptRoot "stop-paperclip.ps1"),
    "-InstanceId", $InstanceId,
    "-Port", "$effPcPort",
    "-DataDir", $effPcDataDir
)
if ($PSBoundParameters.ContainsKey("PgPort")) {
    $stopPcArgs += @("-PgPort", "$effPgPort")
}
& powershell @stopPcArgs
$pcExit = $LASTEXITCODE

$whStill = @()
for ($w = 0; $w -lt 16; $w++) {
    $whStill = @(Get-NetTCPConnection -LocalPort $effWhPort -State Listen -ErrorAction SilentlyContinue)
    if ($whStill.Count -eq 0) { break }
    Start-Sleep -Milliseconds 300
}

if ($whStill.Count -gt 0) {
    $allNow = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
    $lp = $allNow | Where-Object { [int]$_.ProcessId -eq [int]$whStill[0].OwningProcess } | Select-Object -First 1
    Write-Output "REFUSING_TO_KILL_UNOWNED_LISTENER: Port $effWhPort is still held by PID=$($whStill[0].OwningProcess) Name=$(if ($lp) { $lp.Name } else { 'unknown' }) Path=$(if ($lp) { $lp.ExecutablePath } else { 'unknown' })."
    exit 2
}

if ($pcExit -ne 0) {
    exit $pcExit
}

Write-Output "WorkHub [$InstanceId] ($effWhPort) and Paperclip ($effPcPort) stopped cleanly."
