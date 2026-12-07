param(
    [string]$InstanceId = "",
    [int]$Port = 3100,
    [int]$PgPort = 54329,
    [string]$DataDir = ""
)

$ErrorActionPreference = "Continue"
$baseDir = Split-Path -Parent $PSScriptRoot
if (-not $DataDir) { $DataDir = Join-Path $baseDir "data\paperclip-home" }
$resolvedDataDir = [System.IO.Path]::GetFullPath($DataDir).TrimEnd('\')
$pidFile = Join-Path $resolvedDataDir "paperclip-server.pid"
$metaFile = Join-Path $resolvedDataDir "paperclip-instance.json"

$meta = $null
if (Test-Path -LiteralPath $metaFile) {
    try { $meta = Get-Content -Raw -Encoding UTF8 -LiteralPath $metaFile | ConvertFrom-Json } catch {}
}

$effInstanceId = if ($InstanceId) { $InstanceId } elseif ($meta -and $meta.instanceId) { [string]$meta.instanceId } else { "default" }
$effPort = if ($PSBoundParameters.ContainsKey("Port")) { $Port } elseif ($meta -and $meta.port) { [int]$meta.port } else { $Port }
$effPgPort = if ($PSBoundParameters.ContainsKey("PgPort")) { $PgPort } elseif ($meta -and $meta.pgPort) { [int]$meta.pgPort } else { $PgPort }
$usesExternalDb = if ($meta -and $null -ne $meta.usesExternalDatabaseUrl) { [bool]$meta.usesExternalDatabaseUrl } else { $false }

$allProcs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
$procById = @{}
foreach ($p in $allProcs) {
    $procById[[int]$p.ProcessId] = $p
}

$verifiedOwnedPids = New-Object System.Collections.Generic.HashSet[int]

function Test-ProcMatchesRecord($proc, $rec) {
    if (-not $proc -or -not $rec) { return $false }
    if ([int]$proc.ProcessId -ne [int]$rec.pid) { return $false }
    if ($rec.creationDate -and $proc.CreationDate) {
        $procIso = $proc.CreationDate.ToUniversalTime().ToString("o")
        if ($procIso -ne [string]$rec.creationDate) { return $false }
    }
    if ($rec.executablePath -and $proc.ExecutablePath) {
        if ($proc.ExecutablePath.ToLowerInvariant() -ne ([string]$rec.executablePath).ToLowerInvariant()) { return $false }
    }
    return $true
}

# 1. Verify against instance metadata (PID + CreationDate + ExecutablePath)
if ($meta) {
    if ($meta.rootPid -and $procById.ContainsKey([int]$meta.rootPid)) {
        $rp = $procById[[int]$meta.rootPid]
        $rootRec = [pscustomobject]@{ pid = $meta.rootPid; creationDate = $meta.rootCreationDate; executablePath = $meta.rootExecutablePath }
        if (Test-ProcMatchesRecord $rp $rootRec) {
            [void]$verifiedOwnedPids.Add([int]$rp.ProcessId)
        }
    }
    foreach ($rec in @($meta.ownedProcesses)) {
        $cp = $procById[[int]$rec.pid]
        if (Test-ProcMatchesRecord $cp $rec) {
            [void]$verifiedOwnedPids.Add([int]$cp.ProcessId)
        }
    }
}

# 2. Match explicit WORKHUB_INSTANCE_ID or exact normalized DataDir on CommandLine (catches crashed/restarted orphans safely)
$escBack = [regex]::Escape($resolvedDataDir)
$escFwd = [regex]::Escape(($resolvedDataDir -replace '\\', '/'))
$escInst = [regex]::Escape($effInstanceId)
foreach ($p in $allProcs) {
    if ([int]$p.ProcessId -eq $PID -or $p.Name -eq "powershell.exe" -or $p.Name -eq "pwsh.exe") { continue }
    $cl = [string]$p.CommandLine
    if (-not $cl) { continue }
    $hasExactDir = ($cl -match "(?i)$escBack([\\/`"\s]|$)" -or $cl -match "(?i)$escFwd([\\/`"\s]|$)")
    $hasExactInstMarker = ($cl -match "(?i)WORKHUB_INSTANCE_ID=$escInst([&\s`"`']|$)")
    if ($hasExactDir -or $hasExactInstMarker) {
        [void]$verifiedOwnedPids.Add([int]$p.ProcessId)
    }
}

# 3. Verify embedded PG postmaster.pid ONLY when NOT using external database URL
$pmFound = $false
if (-not $usesExternalDb) {
    $pmPath = Join-Path $resolvedDataDir "instances\default\db\postmaster.pid"
    if (Test-Path -LiteralPath $pmPath) {
        $pmFound = $true
        $pmLines = @(Get-Content -LiteralPath $pmPath -ErrorAction SilentlyContinue)
        if ($pmLines.Count -ge 1 -and ($pmLines[0] -match '^\s*(\d+)\s*$')) {
            $pmPid = [int]$Matches[1]
            $pmProc = $procById[$pmPid]
            if ($pmProc -and $pmProc.Name -eq "postgres.exe") {
                $expectedDbDir = (Join-Path $resolvedDataDir "instances\default\db").ToLowerInvariant()
                $pmLine2 = if ($pmLines.Count -ge 2) { ($pmLines[1].Trim() -replace '/', '\').TrimEnd('\').ToLowerInvariant() } else { "" }
                $pmCmd = [string]$pmProc.CommandLine
                $pmCmdMatches = ($pmCmd -and ($pmCmd -match "(?i)$escBack" -or $pmCmd -match "(?i)$escFwd"))
                if ($pmLine2 -eq $expectedDbDir -or $pmCmdMatches) {
                    [void]$verifiedOwnedPids.Add($pmPid)
                }
            }
        }
        if (-not $PSBoundParameters.ContainsKey("PgPort") -and (-not ($meta -and $meta.pgPort)) -and $pmLines.Count -ge 4 -and ($pmLines[3] -match '^\s*(\d+)\s*$')) {
            $effPgPort = [int]$Matches[1]
        }
    }
}

# 4. Walk descendant tree ONLY from verified owned PIDs (never blind name or port scanning)
for ($depth = 0; $depth -lt 20; $depth++) {
    $added = 0
    foreach ($p in $allProcs) {
        if ($verifiedOwnedPids.Contains([int]$p.ParentProcessId) -and -not $verifiedOwnedPids.Contains([int]$p.ProcessId)) {
            [void]$verifiedOwnedPids.Add([int]$p.ProcessId)
            $added += 1
        }
    }
    if ($added -eq 0) { break }
}

# Fallback: if legacy pidFile matches a verified CMD/node process and wasn't matched yet
if ($verifiedOwnedPids.Count -eq 0 -and (Test-Path -LiteralPath $pidFile)) {
    $rawPid = (Get-Content -LiteralPath $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
    if ($rawPid -and ($rawPid -match '^\d+$') -and $procById.ContainsKey([int]$rawPid)) {
        $fp = $procById[[int]$rawPid]
        if ($fp.CommandLine -and ($fp.CommandLine -match 'pnpm|paperclip|WORKHUB_INSTANCE_ID')) {
            [void]$verifiedOwnedPids.Add([int]$fp.ProcessId)
        }
    }
}

$stoppedList = @()
if ($verifiedOwnedPids.Count -gt 0) {
    # Terminate leaf processes before parents to prevent orphan reparenting races
    $orderedPids = New-Object System.Collections.Generic.List[int]
    $remaining = New-Object System.Collections.Generic.HashSet[int]
    foreach ($idVal in $verifiedOwnedPids) { [void]$remaining.Add($idVal) }
    while ($remaining.Count -gt 0) {
        $leaves = @()
        foreach ($cand in $remaining) {
            $hasChildInSet = $false
            foreach ($other in $remaining) {
                if ($other -ne $cand -and $procById.ContainsKey($other) -and ([int]$procById[$other].ParentProcessId -eq $cand)) {
                    $hasChildInSet = $true
                    break
                }
            }
            if (-not $hasChildInSet) { $leaves += $cand }
        }
        if ($leaves.Count -eq 0) { $leaves = @($remaining) }
        foreach ($leaf in $leaves) {
            [void]$orderedPids.Add($leaf)
            [void]$remaining.Remove($leaf)
        }
    }

    foreach ($tPid in $orderedPids) {
        $tp = $procById[$tPid]
        if ($tp) {
            Write-Output "Stopping verified Paperclip [$effInstanceId] process PID=$tPid Name=$($tp.Name)"
            & taskkill /PID $tPid /F 2>&1 | Out-Null
            $stoppedList += $tPid
        }
    }
}

# Clean instance tracking metadata only for owned instance
Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
Remove-Item -LiteralPath $metaFile -Force -ErrorAction SilentlyContinue
$legacyPidFile = Join-Path $baseDir "data\paperclip-server.pid"
if ((Join-Path $baseDir "data\paperclip-home").TrimEnd('\').ToLowerInvariant() -eq $resolvedDataDir.ToLowerInvariant()) {
    Remove-Item -LiteralPath $legacyPidFile -Force -ErrorAction SilentlyContinue
}

# Wait up to 10s for released sockets on target ports
$checkPgPort = (-not $usesExternalDb) -and ($null -ne $meta -or $pmFound -or $PSBoundParameters.ContainsKey("PgPort") -or $effPort -eq 3100)
$targetPorts = if ($checkPgPort) { @($effPort, $effPgPort) } else { @($effPort) }
$stillListening = @()
for ($w = 0; $w -lt 20; $w++) {
    $stillListening = @(Get-NetTCPConnection -LocalPort $targetPorts -State Listen -ErrorAction SilentlyContinue)
    if ($stillListening.Count -eq 0) { break }
    Start-Sleep -Milliseconds 500
}

if ($stillListening.Count -gt 0) {
    $allNow = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
    $unowned = @()
    foreach ($c in $stillListening) {
        $lp = $allNow | Where-Object { [int]$_.ProcessId -eq [int]$c.OwningProcess } | Select-Object -First 1
        $unowned += [pscustomobject]@{
            port = $c.LocalPort
            pid = $c.OwningProcess
            name = if ($lp) { $lp.Name } else { "unknown" }
            executablePath = if ($lp) { $lp.ExecutablePath } else { "unknown" }
        }
    }
    Write-Output "REFUSING_TO_KILL_UNOWNED_LISTENER: Target port(s) remain held by unowned process(es). Stop them manually or pick another port:"
    $unowned | ConvertTo-Json -Depth 4
    exit 2
}

if ($stoppedList.Count -eq 0) {
    Write-Output "Paperclip [$effInstanceId] already stopped cleanly (ports $($targetPorts -join ', ') free)."
} else {
    Write-Output "All verified Paperclip [$effInstanceId] processes stopped cleanly (ports $($targetPorts -join ', ') free)."
}
