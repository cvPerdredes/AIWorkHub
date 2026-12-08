param(
    [string]$InstanceId = "default",
    [int]$Port = 3100,
    [int]$PgPort = 54329,
    [string]$DatabaseUrl = "",
    [string]$DataDir = "",
    [string]$PaperclipDir = "",
    [string]$LogPrefix = "paperclip-b1",
    [int]$TimeoutSeconds = 120,
    [switch]$Wait
)

$ErrorActionPreference = "Stop"

. (Join-Path $PSScriptRoot "instance-lifecycle.ps1")

$baseDir = Split-Path -Parent $PSScriptRoot
if (-not $DataDir) { $DataDir = Join-Path $baseDir "data\paperclip-home" }
if (-not $PaperclipDir) {
    $PaperclipDir = if ($env:PAPERCLIP_SOURCE_DIR) { $env:PAPERCLIP_SOURCE_DIR } else { "D:\Workspace\AIWorkHub\phase0\evidence\paperclip-source-v2026.1202.0" }
}

$logDir = Join-Path $baseDir "data\logs"
New-Item -ItemType Directory -Force -Path $logDir, $DataDir | Out-Null
$resolvedDataDir = (Resolve-Path -LiteralPath $DataDir).Path.TrimEnd('\')
$pidFile = Join-Path $resolvedDataDir "paperclip-server.pid"
$metaFile = Join-Path $resolvedDataDir "paperclip-instance.json"
$legacyPidFile = Join-Path $baseDir "data\paperclip-server.pid"
$isDefaultDataDir = ((Join-Path $baseDir "data\paperclip-home").TrimEnd('\').ToLowerInvariant() -eq $resolvedDataDir.ToLowerInvariant())

$outLog = Join-Path $logDir "$LogPrefix-$InstanceId.out.log"
$errLog = Join-Path $logDir "$LogPrefix-$InstanceId.err.log"

$usesExternalDb = [bool]$DatabaseUrl
if ($usesExternalDb) {
    $parsedDb = [Uri]$DatabaseUrl
    if ($parsedDb.Host -notin @("127.0.0.1", "localhost", "::1")) {
        throw "Refusing non-loopback Paperclip DatabaseUrl host: $($parsedDb.Host)"
    }
}

# Refuse starting if target HTTP port is already held by another process
$busyHttp = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
if ($busyHttp.Count -gt 0) {
    throw "Port $Port is already listening (PID=$($busyHttp[0].OwningProcess)). Refusing to start Paperclip instance '$InstanceId'."
}

$launchToken = "whrun_" + [guid]::NewGuid().ToString("N")

# Clear model API keys & DATABASE_URL in current process so child does not inherit unwanted keys
foreach ($varName in @("DATABASE_URL", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY")) {
    Remove-Item "Env:$varName" -ErrorAction SilentlyContinue
}

# Set isolated Paperclip runtime environment variables
$env:PORT = "$Port"
$env:PAPERCLIP_HOST = "127.0.0.1"
$env:PAPERCLIP_DEPLOYMENT_MODE = "local_trusted"
$env:PAPERCLIP_DEPLOYMENT_EXPOSURE = "private"
$env:PAPERCLIP_HOME = $resolvedDataDir
$env:PAPERCLIP_INSTANCE_ID = "default"
$env:PAPERCLIP_CONFIG = (Join-Path $resolvedDataDir "instances\default\config.json")
$env:PAPERCLIP_CONTEXT = (Join-Path $resolvedDataDir "context.json")
$env:PAPERCLIP_MIGRATION_AUTO_APPLY = "true"
$env:PAPERCLIP_MIGRATION_PROMPT = "never"
$env:PAPERCLIP_UI_DEV_MIDDLEWARE = "true"
$env:HEARTBEAT_SCHEDULER_ENABLED = "false"
$env:PAPERCLIP_RUNNER_BINARY = "disabled-in-phase05b-external-mode"
$env:WORKHUB_INSTANCE_ID = $InstanceId
$env:WORKHUB_LAUNCH_TOKEN = $launchToken
if ($usesExternalDb) {
    $env:DATABASE_URL = $DatabaseUrl
} else {
    $env:EMBEDDED_PG_PORT = "$PgPort"
}

$cs = @'
using System;
using System.Runtime.InteropServices;

public class SaferLauncher {
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool SaferCreateLevel(uint dwScopeId, uint dwLevelId, uint OpenFlags, out IntPtr pLevelHandle, IntPtr lpReserved);

    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool SaferComputeTokenFromLevel(IntPtr LevelHandle, IntPtr InAccessToken, out IntPtr OutAccessToken, uint dwFlags, IntPtr lpReserved);

    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool SaferCloseLevel(IntPtr hLevelHandle);

    [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessAsUserW(
        IntPtr hToken, string lpApplicationName, string lpCommandLine,
        IntPtr lpProcessAttributes, IntPtr lpThreadAttributes, bool bInheritHandles,
        uint dwCreationFlags, IntPtr lpEnvironment, string lpCurrentDirectory,
        ref STARTUPINFO lpStartupInfo, out PROCESS_INFORMATION lpProcessInformation);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr hObject);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct STARTUPINFO {
        public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
        public int dwX; public int dwY; public int dwXSize; public int dwYSize;
        public int dwXCountChars; public int dwYCountChars; public int dwFillAttribute;
        public int dwFlags; public short wShowWindow; public short cbReserved2;
        public IntPtr lpReserved2; public IntPtr hStdInput; public IntPtr hStdOutput; public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_INFORMATION {
        public IntPtr hProcess; public IntPtr hThread; public int dwProcessId; public int dwThreadId;
    }

    public static int LaunchDetached(string commandLine, string workingDir) {
        IntPtr hLevel = IntPtr.Zero;
        IntPtr hToken = IntPtr.Zero;
        if (!SaferCreateLevel(1, 0x20000, 1, out hLevel, IntPtr.Zero)) {
            throw new Exception("SaferCreateLevel failed: " + Marshal.GetLastWin32Error());
        }
        if (!SaferComputeTokenFromLevel(hLevel, IntPtr.Zero, out hToken, 0, IntPtr.Zero)) {
            int err = Marshal.GetLastWin32Error();
            SaferCloseLevel(hLevel);
            throw new Exception("SaferComputeTokenFromLevel failed: " + err);
        }
        SaferCloseLevel(hLevel);

        var si = new STARTUPINFO();
        si.cb = Marshal.SizeOf(si);
        PROCESS_INFORMATION pi;
        bool ok = CreateProcessAsUserW(hToken, null, commandLine, IntPtr.Zero, IntPtr.Zero, false, 0x08000000, IntPtr.Zero, workingDir, ref si, out pi);
        int launchErr = Marshal.GetLastWin32Error();
        CloseHandle(hToken);
        if (!ok) {
            throw new Exception("CreateProcessAsUserW failed: " + launchErr);
        }
        int pid = pi.dwProcessId;
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
        return pid;
    }
}
'@

if (-not ("SaferLauncher" -as [type])) {
    Add-Type -TypeDefinition $cs
}

# Pre-register STARTING metadata before spawning so abnormal abort always has an ownership base record
$startedAtIso = (Get-Date).ToUniversalTime().ToString("o")
$instanceMeta = [pscustomobject]@{
    schemaVersion = "v0.1-rc3"
    lifecycleState = "STARTING"
    instanceId = $InstanceId
    launchToken = $launchToken
    dataDir = $resolvedDataDir
    paperclipDir = $PaperclipDir
    port = $Port
    pgPort = $PgPort
    usesExternalDatabaseUrl = $usesExternalDb
    startedAt = $startedAtIso
    rootPid = $null
    rootCreationDate = $null
    rootExecutablePath = $null
    ownedProcesses = @()
}
Write-InstanceMetadata -Path $metaFile -Data $instanceMeta

# Embed explicit WORKHUB_INSTANCE_ID & WORKHUB_LAUNCH_TOKEN in CommandLine for strict RC-03 ownership attribution
$cmd = "cmd.exe /c `"set WORKHUB_INSTANCE_ID=$InstanceId&& set WORKHUB_LAUNCH_TOKEN=$launchToken&& npx --yes pnpm@9.15.4 --filter @paperclipai/server dev > `"$outLog`" 2> `"$errLog`"`""
$launchedPid = [SaferLauncher]::LaunchDetached($cmd, $PaperclipDir)
if ($usesExternalDb) {
    Remove-Item Env:DATABASE_URL -ErrorAction SilentlyContinue
}
Remove-Item Env:WORKHUB_LAUNCH_TOKEN -ErrorAction SilentlyContinue

Set-Content -LiteralPath $pidFile -Value "$launchedPid" -Encoding ascii
if ($isDefaultDataDir) {
    Set-Content -LiteralPath $legacyPidFile -Value "$launchedPid" -Encoding ascii
}

$pmInit = Get-ProcessMap
$rootProcInit = $pmInit.ById[[int]$launchedPid]
$instanceMeta.rootPid = [int]$launchedPid
$instanceMeta.rootCreationDate = if ($rootProcInit -and $rootProcInit.CreationDate) { $rootProcInit.CreationDate.ToUniversalTime().ToString("o") } else { $null }
$instanceMeta.rootExecutablePath = if ($rootProcInit) { $rootProcInit.ExecutablePath } else { $null }
$ownedSetInit = New-Object System.Collections.Generic.HashSet[int]
[void]$ownedSetInit.Add([int]$launchedPid)
$trackedByPid = @{}
foreach ($rec in (ConvertTo-OwnedProcessRecords -PidSet $ownedSetInit -ProcById $pmInit.ById)) {
    $trackedByPid[[int]$rec.pid] = $rec
}
$instanceMeta.ownedProcesses = @($trackedByPid.Values)
Write-InstanceMetadata -Path $metaFile -Data $instanceMeta

Write-Output "Launched non-admin Paperclip [$InstanceId] wrapper PID=$launchedPid (launchToken=$launchToken); polling http://127.0.0.1:$Port/api/health ..."

$startWall = Get-Date
$deadline = $startWall.AddSeconds($TimeoutSeconds)
$healthUrl = "http://127.0.0.1:$Port/api/health"
$ready = $false
$lastStatus = $null
$failureReason = $null
$actualPgPort = $PgPort

while ((Get-Date) -lt $deadline) {
    try {
        $resp = Invoke-RestMethod -Uri $healthUrl -Method Get -TimeoutSec 2
        if ($resp.status -eq "ok") {
            $ready = $true
            $lastStatus = $resp
            break
        }
    } catch {}

    # Incrementally fingerprint spawned descendants during STARTING so crashes or timeouts never orphan children
    $pmTick = Get-ProcessMap
    $evalTick = Get-VerifiedPaperclipOwnedPids `
        -Meta $instanceMeta `
        -InstanceId $InstanceId `
        -LaunchToken $launchToken `
        -ResolvedDataDir $resolvedDataDir `
        -UsesExternalDb $usesExternalDb `
        -ProcList $pmTick.All `
        -ProcById $pmTick.ById

    $grew = $false
    foreach ($pVal in $evalTick.Pids) {
        if (-not $trackedByPid.ContainsKey([int]$pVal)) {
            $pr = $pmTick.ById[[int]$pVal]
            if ($pr) {
                $trackedByPid[[int]$pVal] = [pscustomobject]@{
                    pid = [int]$pr.ProcessId
                    parentPid = [int]$pr.ParentProcessId
                    name = $pr.Name
                    executablePath = $pr.ExecutablePath
                    creationDate = if ($pr.CreationDate) { $pr.CreationDate.ToUniversalTime().ToString("o") } else { $null }
                }
                $grew = $true
            }
        }
    }
    if ($evalTick.Postmaster.pgPort -and (-not $usesExternalDb)) {
        $actualPgPort = [int]$evalTick.Postmaster.pgPort
        $instanceMeta.pgPort = $actualPgPort
    }
    if ($grew) {
        $instanceMeta.ownedProcesses = @($trackedByPid.Values)
        Write-InstanceMetadata -Path $metaFile -Data $instanceMeta
    }

    if ($evalTick.Pids.Count -eq 0 -and (((Get-Date) - $startWall).TotalSeconds -ge 3)) {
        $failureReason = "process_exited_early"
        break
    }

    Start-Sleep -Milliseconds 700
}

if (-not $ready) {
    $ErrorActionPreference = "Continue"
    if (-not $failureReason) {
        $failureReason = "health_check_timeout"
    }
    Write-Output "START_FAILED [$failureReason] waiting for $healthUrl; cleaning owned STARTING processes and checking for late starters..."

    $instanceMeta.lifecycleState = "STOPPING"
    $instanceMeta | Add-Member -NotePropertyName "failureReason" -NotePropertyValue $failureReason -Force
    Write-InstanceMetadata -Path $metaFile -Data $instanceMeta

    $pmFail = Get-ProcessMap
    $evalFail = Get-VerifiedPaperclipOwnedPids `
        -Meta $instanceMeta `
        -InstanceId $InstanceId `
        -LaunchToken $launchToken `
        -ResolvedDataDir $resolvedDataDir `
        -UsesExternalDb $usesExternalDb `
        -ProcList $pmFail.All `
        -ProcById $pmFail.ById
    if ($evalFail.Postmaster.pgPort -and (-not $usesExternalDb)) {
        $actualPgPort = [int]$evalFail.Postmaster.pgPort
    }
    $initialStopped = Stop-VerifiedPidSet -PidSet $evalFail.Pids -ProcById $pmFail.ById -Label "Paperclip [$InstanceId]"

    $checkPorts = if (-not $usesExternalDb) { @($Port, $actualPgPort) } else { @($Port) }
    $reacquire = {
        param($pmNow)
        $ev = Get-VerifiedPaperclipOwnedPids `
            -Meta $instanceMeta `
            -InstanceId $InstanceId `
            -LaunchToken $launchToken `
            -ResolvedDataDir $resolvedDataDir `
            -UsesExternalDb $usesExternalDb `
            -ProcList $pmNow.All `
            -ProcById $pmNow.ById
        return $ev.Pids
    }
    $verify = Invoke-PostStopVerification -CheckPorts $checkPorts -ReacquireOwned $reacquire -SettleRounds 8 -SettleMs 500 -Label "Paperclip [$InstanceId]"

    $cleanupSummary = [pscustomobject]@{
        initialStoppedPids = @($initialStopped)
        lateStartersCaught = @($verify.lateStartersCaught)
        remainingOwnedPids = @($verify.remainingOwnedPids)
        unownedListeners = @($verify.unownedListeners)
        clean = $verify.clean
    }

    Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
    if ($isDefaultDataDir) {
        Remove-Item -LiteralPath $legacyPidFile -Force -ErrorAction SilentlyContinue
    }

    if ($verify.clean) {
        $instanceMeta.lifecycleState = "FAILED"
        $instanceMeta.ownedProcesses = @()
        $instanceMeta | Add-Member -NotePropertyName "failedAt" -NotePropertyValue ((Get-Date).ToUniversalTime().ToString("o")) -Force
        $instanceMeta | Add-Member -NotePropertyName "cleanupResult" -NotePropertyValue $cleanupSummary -Force
        Write-InstanceMetadata -Path $metaFile -Data $instanceMeta
        Write-Output "FAILED_CLEANUP_VERIFIED: All owned Paperclip processes cleaned and ports $($checkPorts -join ', ') verified free."
        Write-Output ($cleanupSummary | ConvertTo-Json -Depth 4 -Compress)
    } else {
        $instanceMeta.lifecycleState = "DEGRADED"
        $pmLeft = Get-ProcessMap
        if ($verify.remainingOwnedPids.Count -gt 0) {
            $remSet = New-Object System.Collections.Generic.HashSet[int]
            foreach ($rpVal in $verify.remainingOwnedPids) { [void]$remSet.Add([int]$rpVal) }
            $instanceMeta.ownedProcesses = ConvertTo-OwnedProcessRecords -PidSet $remSet -ProcById $pmLeft.ById
        }
        $instanceMeta | Add-Member -NotePropertyName "failedAt" -NotePropertyValue ((Get-Date).ToUniversalTime().ToString("o")) -Force
        $instanceMeta | Add-Member -NotePropertyName "cleanupResult" -NotePropertyValue $cleanupSummary -Force
        $instanceMeta | Add-Member -NotePropertyName "remediationHint" -NotePropertyValue "Owned or conflicting listener persisted after startup abort. Run stop-paperclip.ps1 or inspect ports $($checkPorts -join ', '). DataDir '$resolvedDataDir' was preserved." -Force
        Write-InstanceMetadata -Path $metaFile -Data $instanceMeta
        Write-Output "DEGRADED_CLEANUP_INCOMPLETE: Residual processes or listeners remain after startup failure. Metadata preserved at $metaFile."
        Write-Output ($cleanupSummary | ConvertTo-Json -Depth 5)
    }

    if (Test-Path $outLog) { Write-Output "--- OUT LOG TAIL ---"; Get-Content $outLog -Tail 40 }
    if (Test-Path $errLog) { Write-Output "--- ERR LOG TAIL ---"; Get-Content $errLog -Tail 40 }
    if (-not $verify.clean -and $verify.unownedListeners.Count -gt 0 -and $verify.remainingOwnedPids.Count -eq 0) {
        exit 2
    }
    exit 1
}

# Capture final strict ownership fingerprint (never broad DataDir substring matching)
$pmReady = Get-ProcessMap
$evalReady = Get-VerifiedPaperclipOwnedPids `
    -Meta $instanceMeta `
    -InstanceId $InstanceId `
    -LaunchToken $launchToken `
    -ResolvedDataDir $resolvedDataDir `
    -UsesExternalDb $usesExternalDb `
    -ProcList $pmReady.All `
    -ProcById $pmReady.ById

foreach ($pVal in $evalReady.Pids) {
    if (-not $trackedByPid.ContainsKey([int]$pVal)) {
        $pr = $pmReady.ById[[int]$pVal]
        if ($pr) {
            $trackedByPid[[int]$pVal] = [pscustomobject]@{
                pid = [int]$pr.ProcessId
                parentPid = [int]$pr.ParentProcessId
                name = $pr.Name
                executablePath = $pr.ExecutablePath
                creationDate = if ($pr.CreationDate) { $pr.CreationDate.ToUniversalTime().ToString("o") } else { $null }
            }
        }
    }
}
if ($evalReady.Postmaster.pgPort -and (-not $usesExternalDb)) {
    $actualPgPort = [int]$evalReady.Postmaster.pgPort
}

$instanceMeta.lifecycleState = "RUNNING"
$instanceMeta.pgPort = $actualPgPort
$instanceMeta.ownedProcesses = @($trackedByPid.Values)
$instanceMeta | Add-Member -NotePropertyName "readyAt" -NotePropertyValue ((Get-Date).ToUniversalTime().ToString("o")) -Force
Write-InstanceMetadata -Path $metaFile -Data $instanceMeta

Write-Output "Paperclip READY [$InstanceId] on http://127.0.0.1:$Port (PID=$launchedPid)"
$lastStatus | ConvertTo-Json -Depth 6

if ($Wait) {
    Write-Output "Staying attached to keep daemon job alive (PID=$launchedPid)..."
    Wait-Process -Id $launchedPid -ErrorAction SilentlyContinue
}
