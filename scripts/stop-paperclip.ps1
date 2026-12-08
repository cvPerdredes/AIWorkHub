param(
    [string]$InstanceId = "",
    [int]$Port = 3100,
    [int]$PgPort = 54329,
    [string]$DataDir = ""
)

$ErrorActionPreference = "Continue"
. (Join-Path $PSScriptRoot "instance-lifecycle.ps1")

$baseDir = Split-Path -Parent $PSScriptRoot
if (-not $DataDir) { $DataDir = Join-Path $baseDir "data\paperclip-home" }
$resolvedDataDir = [System.IO.Path]::GetFullPath($DataDir).TrimEnd('\')
$pidFile = Join-Path $resolvedDataDir "paperclip-server.pid"
$metaFile = Join-Path $resolvedDataDir "paperclip-instance.json"
$legacyPidFile = Join-Path $baseDir "data\paperclip-server.pid"
$isDefaultDataDir = ((Join-Path $baseDir "data\paperclip-home").TrimEnd('\').ToLowerInvariant() -eq $resolvedDataDir.ToLowerInvariant())

$meta = Read-InstanceMetadata -Path $metaFile

$effInstanceId = if ($InstanceId) { $InstanceId } elseif ($meta -and $meta.instanceId) { [string]$meta.instanceId } else { "default" }
$effLaunchToken = if ($meta -and $meta.launchToken) { [string]$meta.launchToken } else { "" }
$effPort = if ($PSBoundParameters.ContainsKey("Port")) { $Port } elseif ($meta -and $meta.port) { [int]$meta.port } else { $Port }
$effPgPort = if ($PSBoundParameters.ContainsKey("PgPort")) { $PgPort } elseif ($meta -and $meta.pgPort) { [int]$meta.pgPort } else { $PgPort }
$usesExternalDb = if ($meta -and $null -ne $meta.usesExternalDatabaseUrl) { [bool]$meta.usesExternalDatabaseUrl } else { $false }

if ($meta) {
    $meta.lifecycleState = "STOPPING"
    Write-InstanceMetadata -Path $metaFile -Data $meta
}

$pm = Get-ProcessMap
$eval = Get-VerifiedPaperclipOwnedPids `
    -Meta $meta `
    -InstanceId $effInstanceId `
    -LaunchToken $effLaunchToken `
    -ResolvedDataDir $resolvedDataDir `
    -UsesExternalDb $usesExternalDb `
    -ProcList $pm.All `
    -ProcById $pm.ById

$verifiedOwnedPids = $eval.Pids
if ($eval.Postmaster.pgPort -and -not $PSBoundParameters.ContainsKey("PgPort") -and (-not ($meta -and $meta.pgPort))) {
    $effPgPort = [int]$eval.Postmaster.pgPort
}

# Bounded fallback for legacy pidFile ONLY (checks allowed runtime + pnpm/paperclip marker, never blind DataDir substring)
if ($verifiedOwnedPids.Count -eq 0 -and (Test-Path -LiteralPath $pidFile)) {
    $rawPid = (Get-Content -LiteralPath $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
    if ($rawPid -and ($rawPid -match '^\d+$') -and $pm.ById.ContainsKey([int]$rawPid)) {
        $fp = $pm.ById[[int]$rawPid]
        if ($fp.CommandLine -and $fp.CommandLine -match 'pnpm|paperclip|WORKHUB_INSTANCE_ID|WORKHUB_LAUNCH_TOKEN') {
            [void]$verifiedOwnedPids.Add([int]$fp.ProcessId)
            Add-VerifiedDescendants -SeedPids $verifiedOwnedPids -ProcList $pm.All -ProcById $pm.ById
        }
    }
}

$stoppedList = Stop-VerifiedPidSet -PidSet $verifiedOwnedPids -ProcById $pm.ById -Label "Paperclip [$effInstanceId]"

$checkPgPort = (-not $usesExternalDb) -and ($null -ne $meta -or $eval.Postmaster.found -or $PSBoundParameters.ContainsKey("PgPort") -or $effPort -eq 3100)
$targetPorts = if ($checkPgPort) { @($effPort, $effPgPort) } else { @($effPort) }

$reacquire = {
    param($pmNow)
    $ev = Get-VerifiedPaperclipOwnedPids `
        -Meta $meta `
        -InstanceId $effInstanceId `
        -LaunchToken $effLaunchToken `
        -ResolvedDataDir $resolvedDataDir `
        -UsesExternalDb $usesExternalDb `
        -ProcList $pmNow.All `
        -ProcById $pmNow.ById
    return $ev.Pids
}

$verify = Invoke-PostStopVerification -CheckPorts $targetPorts -ReacquireOwned $reacquire -SettleRounds 10 -SettleMs 400 -Label "Paperclip [$effInstanceId]"

$cleanupSummary = [pscustomobject]@{
    stoppedPids = @($stoppedList)
    lateStartersCaught = @($verify.lateStartersCaught)
    remainingOwnedPids = @($verify.remainingOwnedPids)
    unownedListeners = @($verify.unownedListeners)
    clean = $verify.clean
}

if (-not $verify.clean) {
    if (-not $meta) {
        $meta = [pscustomobject]@{
            schemaVersion = "v0.1-rc3"
            lifecycleState = "DEGRADED"
            instanceId = $effInstanceId
            launchToken = $effLaunchToken
            dataDir = $resolvedDataDir
            port = $effPort
            pgPort = $effPgPort
            usesExternalDatabaseUrl = $usesExternalDb
            ownedProcesses = @()
        }
    } else {
        $meta.lifecycleState = "DEGRADED"
    }
    if ($verify.remainingOwnedPids.Count -gt 0) {
        $pmLeft = Get-ProcessMap
        $remSet = New-Object System.Collections.Generic.HashSet[int]
        foreach ($rpVal in $verify.remainingOwnedPids) { [void]$remSet.Add([int]$rpVal) }
        $meta.ownedProcesses = ConvertTo-OwnedProcessRecords -PidSet $remSet -ProcById $pmLeft.ById
    }
    $meta | Add-Member -NotePropertyName "cleanupResult" -NotePropertyValue $cleanupSummary -Force
    $meta | Add-Member -NotePropertyName "degradedAt" -NotePropertyValue ((Get-Date).ToUniversalTime().ToString("o")) -Force
    $meta | Add-Member -NotePropertyName "remediationHint" -NotePropertyValue "Stop refused to terminate unowned listener(s) or could not terminate residual owned PIDs on port(s) $($targetPorts -join ', '). Metadata preserved at $metaFile." -Force
    Write-InstanceMetadata -Path $metaFile -Data $meta

    if ($verify.unownedListeners.Count -gt 0) {
        Write-Output "REFUSING_TO_KILL_UNOWNED_LISTENER: Target port(s) remain held by unowned process(es). Stop them manually or pick another port:"
        $verify.unownedListeners | ConvertTo-Json -Depth 4
    } else {
        Write-Output "DEGRADED_STOP_INCOMPLETE: Residual owned processes remain:"
        $cleanupSummary | ConvertTo-Json -Depth 4
    }
    exit 2
}

Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
if ($isDefaultDataDir) {
    Remove-Item -LiteralPath $legacyPidFile -Force -ErrorAction SilentlyContinue
}

if ($meta) {
    $meta.lifecycleState = "STOPPED"
    $meta.ownedProcesses = @()
    $meta | Add-Member -NotePropertyName "stoppedAt" -NotePropertyValue ((Get-Date).ToUniversalTime().ToString("o")) -Force
    $meta | Add-Member -NotePropertyName "cleanupResult" -NotePropertyValue $cleanupSummary -Force
    Write-InstanceMetadata -Path $metaFile -Data $meta
}

if ($stoppedList.Count -eq 0 -and $verify.lateStartersCaught.Count -eq 0) {
    Write-Output "Paperclip [$effInstanceId] already stopped cleanly (ports $($targetPorts -join ', ') free)."
} else {
    Write-Output "All verified Paperclip [$effInstanceId] processes stopped cleanly (ports $($targetPorts -join ', ') free)."
}
