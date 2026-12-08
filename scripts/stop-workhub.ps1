param(
    [string]$InstanceId = "default",
    [int]$PaperclipPort = 3100,
    [int]$PgPort = 54329,
    [int]$WorkHubPort = 3210,
    [string]$DbPath = "",
    [string]$PaperclipDataDir = ""
)

$ErrorActionPreference = "Continue"
. (Join-Path $PSScriptRoot "instance-lifecycle.ps1")

$baseDir = Split-Path -Parent $PSScriptRoot
if (-not $DbPath) { $DbPath = Join-Path $baseDir "data\workhub.sqlite" }
if (-not $PaperclipDataDir) { $PaperclipDataDir = Join-Path $baseDir "data\paperclip-home" }

$whDataDir = Split-Path -Parent $DbPath
$pidFile = Join-Path $whDataDir "workhub-server-$InstanceId.pid"
$legacyPidFile = Join-Path $baseDir "data\workhub-server.pid"
$metaFile = Join-Path $whDataDir "workhub-instance-$InstanceId.json"
$serverPath = (Join-Path $baseDir "src\server.mjs")

$meta = Read-InstanceMetadata -Path $metaFile

$effWhPort = if ($PSBoundParameters.ContainsKey("WorkHubPort")) { $WorkHubPort } elseif ($meta -and $meta.workhubPort) { [int]$meta.workhubPort } else { $WorkHubPort }
$effPcPort = if ($PSBoundParameters.ContainsKey("PaperclipPort")) { $PaperclipPort } elseif ($meta -and $meta.paperclipPort) { [int]$meta.paperclipPort } else { $PaperclipPort }
$effPgPort = if ($PSBoundParameters.ContainsKey("PgPort")) { $PgPort } elseif ($meta -and $meta.pgPort) { [int]$meta.pgPort } else { $PgPort }
$effPcDataDir = if ($PSBoundParameters.ContainsKey("PaperclipDataDir")) { $PaperclipDataDir } elseif ($meta -and $meta.paperclipDataDir) { [string]$meta.paperclipDataDir } else { $PaperclipDataDir }
$effLaunchToken = if ($meta -and $meta.launchToken) { [string]$meta.launchToken } else { "" }

if ($meta) {
    $meta.lifecycleState = "STOPPING"
    Write-InstanceMetadata -Path $metaFile -Data $meta
}

$pm = Get-ProcessMap
$verifiedWhPids = Get-VerifiedWorkHubOwnedPids `
    -Meta $meta `
    -InstanceId $InstanceId `
    -LaunchToken $effLaunchToken `
    -ServerScriptPath $serverPath `
    -ProcList $pm.All `
    -ProcById $pm.ById

# Bounded legacy pidFile fallback (never kills arbitrary processes)
if ($verifiedWhPids.Count -eq 0 -and (Test-Path -LiteralPath $pidFile)) {
    $rawPid = (Get-Content -LiteralPath $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
    if ($rawPid -and ($rawPid -match '^\d+$') -and $pm.ById.ContainsKey([int]$rawPid)) {
        $fp = $pm.ById[[int]$rawPid]
        if ($fp.CommandLine -and $fp.CommandLine -match 'server\.mjs') {
            [void]$verifiedWhPids.Add([int]$fp.ProcessId)
            Add-VerifiedDescendants -SeedPids $verifiedWhPids -ProcList $pm.All -ProcById $pm.ById
        }
    }
}
if ($verifiedWhPids.Count -eq 0 -and $InstanceId -eq "default" -and (Test-Path -LiteralPath $legacyPidFile)) {
    $rawPid = (Get-Content -LiteralPath $legacyPidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
    if ($rawPid -and ($rawPid -match '^\d+$') -and $pm.ById.ContainsKey([int]$rawPid)) {
        $fp = $pm.ById[[int]$rawPid]
        if ($fp.CommandLine -and $fp.CommandLine -match 'server\.mjs') {
            [void]$verifiedWhPids.Add([int]$fp.ProcessId)
            Add-VerifiedDescendants -SeedPids $verifiedWhPids -ProcList $pm.All -ProcById $pm.ById
        }
    }
}

$stoppedWh = Stop-VerifiedPidSet -PidSet $verifiedWhPids -ProcById $pm.ById -Label "WorkHub [$InstanceId]"

$whReacquire = {
    param($pmNow)
    return (Get-VerifiedWorkHubOwnedPids `
        -Meta $meta `
        -InstanceId $InstanceId `
        -LaunchToken $effLaunchToken `
        -ServerScriptPath $serverPath `
        -ProcList $pmNow.All `
        -ProcById $pmNow.ById)
}
$whVerify = Invoke-PostStopVerification -CheckPorts @($effWhPort) -ReacquireOwned $whReacquire -SettleRounds 6 -SettleMs 300 -Label "WorkHub [$InstanceId]"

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

if (-not $whVerify.clean) {
    if (-not $meta) {
        $meta = [pscustomobject]@{
            schemaVersion = "v0.1-rc3"
            lifecycleState = "DEGRADED"
            instanceId = $InstanceId
            launchToken = $effLaunchToken
            workhubPort = $effWhPort
            paperclipPort = $effPcPort
            pgPort = $effPgPort
            dbPath = $DbPath
            paperclipDataDir = $effPcDataDir
        }
    } else {
        $meta.lifecycleState = "DEGRADED"
    }
    $meta | Add-Member -NotePropertyName "cleanupResult" -NotePropertyValue ([pscustomobject]@{
        stoppedWorkHubPids = @($stoppedWh)
        lateStartersCaught = @($whVerify.lateStartersCaught)
        remainingOwnedPids = @($whVerify.remainingOwnedPids)
        unownedListeners = @($whVerify.unownedListeners)
        paperclipStopExit = $pcExit
    }) -Force
    $meta | Add-Member -NotePropertyName "remediationHint" -NotePropertyValue "Port $effWhPort remained held by an unowned listener or residual process. Metadata preserved at $metaFile." -Force
    Write-InstanceMetadata -Path $metaFile -Data $meta

    if ($whVerify.unownedListeners.Count -gt 0) {
        $u = $whVerify.unownedListeners[0]
        Write-Output "REFUSING_TO_KILL_UNOWNED_LISTENER: Port $($u.port) is still held by PID=$($u.pid) Name=$($u.name) Path=$($u.executablePath)."
    } else {
        Write-Output "DEGRADED_STOP_INCOMPLETE: Residual WorkHub processes remain on port $effWhPort."
    }
    exit 2
}

if ($pcExit -ne 0) {
    if ($meta) {
        $meta.lifecycleState = "DEGRADED"
        $meta | Add-Member -NotePropertyName "remediationHint" -NotePropertyValue "Paperclip stop returned exit=$pcExit. Check $effPcDataDir\paperclip-instance.json." -Force
        Write-InstanceMetadata -Path $metaFile -Data $meta
    }
    exit $pcExit
}

Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
if ($InstanceId -eq "default") {
    Remove-Item -LiteralPath $legacyPidFile -Force -ErrorAction SilentlyContinue
}
if ($meta) {
    $meta.lifecycleState = "STOPPED"
    $meta.workhubPid = $null
    $meta.wrapperPid = $null
    $meta | Add-Member -NotePropertyName "stoppedAt" -NotePropertyValue ((Get-Date).ToUniversalTime().ToString("o")) -Force
    $meta | Add-Member -NotePropertyName "cleanupResult" -NotePropertyValue ([pscustomobject]@{
        stoppedWorkHubPids = @($stoppedWh)
        lateStartersCaught = @($whVerify.lateStartersCaught)
        clean = $true
    }) -Force
    Write-InstanceMetadata -Path $metaFile -Data $meta
}

Write-Output "WorkHub [$InstanceId] ($effWhPort) and Paperclip ($effPcPort) stopped cleanly."
