# Shared instance lifecycle & strict process ownership helpers for AI WorkHub (PS 5.1 & PS 7 compatible)

function Write-InstanceMetadata {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)]$Data
    )
    $dir = Split-Path -Parent $Path
    if ($dir -and -not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Force -Path $dir | Out-Null
    }
    $json = $Data | ConvertTo-Json -Depth 8
    $tmp = "$Path.tmp.$([guid]::NewGuid().ToString('N').Substring(0, 8))"
    $enc = [System.Text.UTF8Encoding]::new($false)
    [System.IO.File]::WriteAllText($tmp, $json, $enc)
    Move-Item -LiteralPath $tmp -Destination $Path -Force
}

function Read-InstanceMetadata {
    param([Parameter(Mandatory = $true)][string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) { return $null }
    try {
        return (Get-Content -Raw -Encoding UTF8 -LiteralPath $Path | ConvertFrom-Json)
    } catch {
        return $null
    }
}

function Get-ProcessMap {
    $allProcs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
    $procById = @{}
    foreach ($p in $allProcs) {
        $procById[[int]$p.ProcessId] = $p
    }
    return [pscustomobject]@{
        All = $allProcs
        ById = $procById
    }
}

function Test-ProcMatchesFingerprint {
    param($Proc, $Rec)
    if (-not $Proc -or -not $Rec) { return $false }
    if ([int]$Proc.ProcessId -ne [int]$Rec.pid) { return $false }
    if ($Rec.creationDate) {
        if (-not $Proc.CreationDate) { return $false }
        $procIso = $Proc.CreationDate.ToUniversalTime().ToString("o")
        if ($procIso -ne [string]$Rec.creationDate) { return $false }
    }
    if ($Rec.executablePath) {
        if (-not $Proc.ExecutablePath) { return $false }
        if ($Proc.ExecutablePath.ToLowerInvariant() -ne ([string]$Rec.executablePath).ToLowerInvariant()) { return $false }
    }
    return $true
}

function Add-VerifiedDescendants {
    param(
        [Parameter(Mandatory = $true)]$SeedPids,
        [Parameter(Mandatory = $true)]$ProcList,
        [Parameter(Mandatory = $true)]$ProcById
    )
    for ($depth = 0; $depth -lt 20; $depth++) {
        $added = 0
        foreach ($p in $ProcList) {
            $childPid = [int]$p.ProcessId
            $parentPid = [int]$p.ParentProcessId
            if ($childPid -eq $PID) { continue }
            if ($SeedPids.Contains($parentPid) -and -not $SeedPids.Contains($childPid)) {
                $parentProc = $ProcById[$parentPid]
                if ($parentProc -and $parentProc.CreationDate -and $p.CreationDate) {
                    if ($p.CreationDate.ToUniversalTime() -lt $parentProc.CreationDate.ToUniversalTime().AddSeconds(-1)) {
                        continue
                    }
                }
                [void]$SeedPids.Add($childPid)
                $added += 1
            }
        }
        if ($added -eq 0) { break }
    }
}

function Get-VerifiedPaperclipOwnedPids {
    param(
        $Meta,
        [string]$InstanceId = "default",
        [string]$LaunchToken = "",
        [Parameter(Mandatory = $true)][string]$ResolvedDataDir,
        [bool]$UsesExternalDb = $false,
        [Parameter(Mandatory = $true)]$ProcList,
        [Parameter(Mandatory = $true)]$ProcById
    )

    $owned = New-Object System.Collections.Generic.HashSet[int]
    $effLaunchToken = if ($LaunchToken) { $LaunchToken } elseif ($Meta -and $Meta.launchToken) { [string]$Meta.launchToken } else { "" }

    # Criterion A: Exact recorded PID + CreationDate + ExecutablePath fingerprints
    if ($Meta) {
        if ($Meta.rootPid -and $ProcById.ContainsKey([int]$Meta.rootPid)) {
            $rp = $ProcById[[int]$Meta.rootPid]
            $rootRec = [pscustomobject]@{
                pid = $Meta.rootPid
                creationDate = $Meta.rootCreationDate
                executablePath = $Meta.rootExecutablePath
            }
            if (Test-ProcMatchesFingerprint $rp $rootRec) {
                [void]$owned.Add([int]$rp.ProcessId)
            }
        }
        foreach ($rec in @($Meta.ownedProcesses)) {
            if ($rec -and $rec.pid -and $ProcById.ContainsKey([int]$rec.pid)) {
                $cp = $ProcById[[int]$rec.pid]
                if (Test-ProcMatchesFingerprint $cp $rec) {
                    [void]$owned.Add([int]$cp.ProcessId)
                }
            }
        }
    }

    # Criterion B: Verified parent-child descendants (creation-time guarded against PID reuse)
    Add-VerifiedDescendants -SeedPids $owned -ProcList $ProcList -ProcById $ProcById

    # Criterion C: Allowed launcher/runtime executables with explicit launchToken or WORKHUB_INSTANCE_ID + Paperclip runtime marker
    # NEVER match solely by data directory substring on CommandLine (protects independent readers & unrelated processes).
    $allowedExeNames = @("cmd.exe", "node.exe", "tsx.exe", "pnpm.exe")
    $escTok = if ($effLaunchToken) { [regex]::Escape($effLaunchToken) } else { "" }
    $escInst = if ($InstanceId) { [regex]::Escape($InstanceId) } else { "" }
    foreach ($p in $ProcList) {
        $procId = [int]$p.ProcessId
        if ($procId -eq $PID -or $owned.Contains($procId)) { continue }
        $exeName = ([string]$p.Name).ToLowerInvariant()
        if ($allowedExeNames -notcontains $exeName) { continue }
        $cl = [string]$p.CommandLine
        if (-not $cl) { continue }

        $hasLaunchTok = ($escTok -and ($cl -match "(?i)WORKHUB_LAUNCH_TOKEN=$escTok([&\s`"`']|$)"))
        $hasInstMarker = ($escInst -and ($cl -match "(?i)WORKHUB_INSTANCE_ID=$escInst([&\s`"`']|$)") -and ($cl -match "(?i)(pnpm|@paperclipai|paperclip)"))
        if ($hasLaunchTok -or $hasInstMarker) {
            [void]$owned.Add($procId)
        }
    }

    # Criterion D: Embedded PG postmaster.pid ONLY when NOT using an external shared database
    $pmInfo = [pscustomobject]@{
        found = $false
        pgPort = $null
        matchedPid = $null
    }
    if (-not $UsesExternalDb) {
        $pmPath = Join-Path $ResolvedDataDir "instances\default\db\postmaster.pid"
        if (Test-Path -LiteralPath $pmPath) {
            $pmInfo.found = $true
            $pmLines = @(Get-Content -LiteralPath $pmPath -ErrorAction SilentlyContinue)
            if ($pmLines.Count -ge 4 -and ($pmLines[3] -match '^\s*(\d+)\s*$')) {
                $pmInfo.pgPort = [int]$Matches[1]
            }
            if ($pmLines.Count -ge 1 -and ($pmLines[0] -match '^\s*(\d+)\s*$')) {
                $pmPid = [int]$Matches[1]
                $pmProc = $ProcById[$pmPid]
                if ($pmProc -and ([string]$pmProc.Name).ToLowerInvariant() -eq "postgres.exe") {
                    $expectedDbDir = (Join-Path $ResolvedDataDir "instances\default\db").ToLowerInvariant()
                    $pmLine2 = if ($pmLines.Count -ge 2) { ($pmLines[1].Trim() -replace '/', '\').TrimEnd('\').ToLowerInvariant() } else { "" }
                    $pmCmd = ([string]$pmProc.CommandLine -replace '/', '\').ToLowerInvariant()
                    if ($pmLine2 -eq $expectedDbDir -or $pmCmd.Contains($expectedDbDir)) {
                        [void]$owned.Add($pmPid)
                        $pmInfo.matchedPid = $pmPid
                        foreach ($p in $ProcList) {
                            if ([int]$p.ParentProcessId -eq $pmPid -and ([string]$p.Name).ToLowerInvariant() -eq "postgres.exe") {
                                [void]$owned.Add([int]$p.ProcessId)
                            }
                        }
                    }
                }
            }
        }
    }

    Add-VerifiedDescendants -SeedPids $owned -ProcList $ProcList -ProcById $ProcById

    return [pscustomobject]@{
        Pids = $owned
        Postmaster = $pmInfo
    }
}

function Get-VerifiedWorkHubOwnedPids {
    param(
        $Meta,
        [string]$InstanceId = "default",
        [string]$LaunchToken = "",
        [Parameter(Mandatory = $true)][string]$ServerScriptPath,
        [Parameter(Mandatory = $true)]$ProcList,
        [Parameter(Mandatory = $true)]$ProcById
    )

    $owned = New-Object System.Collections.Generic.HashSet[int]
    $effLaunchToken = if ($LaunchToken) { $LaunchToken } elseif ($Meta -and $Meta.launchToken) { [string]$Meta.launchToken } else { "" }

    if ($Meta) {
        if ($Meta.workhubPid -and $ProcById.ContainsKey([int]$Meta.workhubPid)) {
            $wp = $ProcById[[int]$Meta.workhubPid]
            $rec = [pscustomobject]@{
                pid = $Meta.workhubPid
                creationDate = $Meta.creationDate
                executablePath = $Meta.executablePath
            }
            if (Test-ProcMatchesFingerprint $wp $rec) {
                [void]$owned.Add([int]$wp.ProcessId)
            }
        }
        if ($Meta.wrapperPid -and $ProcById.ContainsKey([int]$Meta.wrapperPid)) {
            $wr = $ProcById[[int]$Meta.wrapperPid]
            $wrec = [pscustomobject]@{
                pid = $Meta.wrapperPid
                creationDate = $Meta.wrapperCreationDate
                executablePath = $Meta.wrapperExecutablePath
            }
            if (Test-ProcMatchesFingerprint $wr $wrec) {
                [void]$owned.Add([int]$wr.ProcessId)
            }
        }
    }

    Add-VerifiedDescendants -SeedPids $owned -ProcList $ProcList -ProcById $ProcById

    $escServer = [regex]::Escape($ServerScriptPath)
    $escServerFwd = [regex]::Escape(($ServerScriptPath -replace '\\', '/'))
    $escInst = [regex]::Escape($InstanceId)
    $escTok = if ($effLaunchToken) { [regex]::Escape($effLaunchToken) } else { "" }
    foreach ($p in $ProcList) {
        $procId = [int]$p.ProcessId
        if ($procId -eq $PID -or $owned.Contains($procId)) { continue }
        $exeName = ([string]$p.Name).ToLowerInvariant()
        if ($exeName -notin @("node.exe", "cmd.exe")) { continue }
        $cl = [string]$p.CommandLine
        if (-not $cl) { continue }

        $hasServer = ($cl -match "(?i)$escServer" -or $cl -match "(?i)$escServerFwd")
        $hasInst = ($cl -match "(?i)--instance-id\s+['`"]?$escInst(['`"\s]|$)")
        $hasTok = ($escTok -and ($cl -match "(?i)--launch-token\s+['`"]?$escTok(['`"\s]|$)"))
        if (($hasServer -and $hasInst) -or $hasTok) {
            [void]$owned.Add($procId)
        }
    }

    Add-VerifiedDescendants -SeedPids $owned -ProcList $ProcList -ProcById $ProcById
    return ,$owned
}

function ConvertTo-OwnedProcessRecords {
    param(
        [Parameter(Mandatory = $true)]$PidSet,
        [Parameter(Mandatory = $true)]$ProcById
    )
    $records = @(
        foreach ($pidVal in $PidSet) {
            $pr = $ProcById[[int]$pidVal]
            if ($pr) {
                [pscustomobject]@{
                    pid = [int]$pr.ProcessId
                    parentPid = [int]$pr.ParentProcessId
                    name = $pr.Name
                    executablePath = $pr.ExecutablePath
                    creationDate = if ($pr.CreationDate) { $pr.CreationDate.ToUniversalTime().ToString("o") } else { $null }
                }
            }
        }
    )
    return $records
}

function Stop-VerifiedPidSet {
    param(
        [Parameter(Mandatory = $true)]$PidSet,
        [Parameter(Mandatory = $true)]$ProcById,
        [string]$Label = "instance"
    )
    $stoppedList = @()
    if (-not $PidSet -or $PidSet.Count -eq 0) {
        return $stoppedList
    }
    $orderedPids = New-Object System.Collections.Generic.List[int]
    $remaining = New-Object System.Collections.Generic.HashSet[int]
    foreach ($idVal in $PidSet) { [void]$remaining.Add([int]$idVal) }

    while ($remaining.Count -gt 0) {
        $leaves = @()
        foreach ($cand in $remaining) {
            $hasChildInSet = $false
            foreach ($other in $remaining) {
                if ($other -ne $cand -and $ProcById.ContainsKey($other) -and ([int]$ProcById[$other].ParentProcessId -eq $cand)) {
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

    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        foreach ($tPid in $orderedPids) {
            $tp = $ProcById[$tPid]
            if ($tp) {
                [Console]::Out.WriteLine("Stopping verified $Label process PID=$tPid Name=$($tp.Name)")
                & taskkill /PID $tPid /F 2>$null | Out-Null
                if ($LASTEXITCODE -ne 0) {
                    Stop-Process -Id $tPid -Force -ErrorAction SilentlyContinue
                }
                $stoppedList += $tPid
            }
        }
    } finally {
        $ErrorActionPreference = $prevEap
    }
    return $stoppedList
}

function Invoke-PostStopVerification {
    param(
        [Parameter(Mandatory = $true)][int[]]$CheckPorts,
        [Parameter(Mandatory = $true)][scriptblock]$ReacquireOwned,
        [int]$SettleRounds = 8,
        [int]$SettleMs = 500,
        [string]$Label = "instance"
    )
    $lateCaught = @()
    $cleanStreak = 0

    for ($round = 0; $round -lt $SettleRounds; $round++) {
        $pm = Get-ProcessMap
        $ownedRaw = & $ReacquireOwned $pm
        $ownedArr = if ($null -eq $ownedRaw) { @() } else { @($ownedRaw) }
        $listening = @()
        if ($CheckPorts.Count -gt 0) {
            $listening = @(Get-NetTCPConnection -LocalPort $CheckPorts -State Listen -ErrorAction SilentlyContinue)
        }

        if ($ownedArr.Count -gt 0) {
            $ownedSet = New-Object System.Collections.Generic.HashSet[int]
            foreach ($op in $ownedArr) { [void]$ownedSet.Add([int]$op) }
            $killedLate = Stop-VerifiedPidSet -PidSet $ownedSet -ProcById $pm.ById -Label "$Label (late-starter)"
            $lateCaught += $killedLate
            $cleanStreak = 0
            Start-Sleep -Milliseconds $SettleMs
            continue
        }

        if ($listening.Count -eq 0) {
            $cleanStreak += 1
            if ($cleanStreak -ge 2 -and $round -ge 2) {
                break
            }
        } else {
            $cleanStreak = 0
        }
        Start-Sleep -Milliseconds $SettleMs
    }

    $finalPm = Get-ProcessMap
    $remRaw = & $ReacquireOwned $finalPm
    $remainingArr = if ($null -eq $remRaw) { @() } else { @($remRaw | ForEach-Object { [int]$_ }) }
    $stillListening = @()
    if ($CheckPorts.Count -gt 0) {
        $stillListening = @(Get-NetTCPConnection -LocalPort $CheckPorts -State Listen -ErrorAction SilentlyContinue)
    }

    $unowned = @()
    foreach ($c in $stillListening) {
        $listenPid = [int]$c.OwningProcess
        if ($remainingArr -contains $listenPid) { continue }
        $lp = $finalPm.ById[$listenPid]
        $unowned += [pscustomobject]@{
            port = [int]$c.LocalPort
            pid = $listenPid
            name = if ($lp) { $lp.Name } else { "unknown" }
            executablePath = if ($lp) { $lp.ExecutablePath } else { "unknown" }
        }
    }

    return [pscustomobject]@{
        clean = ($remainingArr.Count -eq 0 -and $stillListening.Count -eq 0)
        lateStartersCaught = @($lateCaught | Select-Object -Unique)
        remainingOwnedPids = @($remainingArr)
        unownedListeners = @($unowned)
    }
}
