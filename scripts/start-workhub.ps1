param(
    [string]$InstanceId = "default",
    [int]$PaperclipPort = 3100,
    [int]$WorkHubPort = 3210,
    [int]$PgPort = 54329,
    [string]$DatabaseUrl = "",
    [string]$DbPath = "",
    [string]$PaperclipDataDir = "",
    [string]$PaperclipDir = "",
    [int]$PaperclipTimeoutSeconds = 120,
    [int]$WorkHubTimeoutSeconds = 15
)

$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "instance-lifecycle.ps1")

$baseDir = Split-Path -Parent $PSScriptRoot
if (-not $DbPath) { $DbPath = Join-Path $baseDir "data\workhub.sqlite" }
if (-not $PaperclipDataDir) { $PaperclipDataDir = Join-Path $baseDir "data\paperclip-home" }

$logDir = Join-Path $baseDir "data\logs"
$whDataDir = Split-Path -Parent $DbPath
$pidFile = Join-Path $whDataDir "workhub-server-$InstanceId.pid"
$legacyPidFile = Join-Path $baseDir "data\workhub-server.pid"
$metaFile = Join-Path $whDataDir "workhub-instance-$InstanceId.json"
$resolvedPcDataDir = [System.IO.Path]::GetFullPath($PaperclipDataDir).TrimEnd('\')
$serverPath = (Join-Path $baseDir "src\server.mjs")
$whLaunchToken = "whsrv_" + [guid]::NewGuid().ToString("N")
$usesExternalDb = [bool]$DatabaseUrl

New-Item -ItemType Directory -Force -Path $logDir, $whDataDir, $resolvedPcDataDir | Out-Null

$busyWh = @(Get-NetTCPConnection -LocalPort $WorkHubPort -State Listen -ErrorAction SilentlyContinue)
if ($busyWh.Count -gt 0) {
    throw "Port $WorkHubPort is already listening (PID=$($busyWh[0].OwningProcess)). Refusing to start WorkHub [$InstanceId]."
}

$whMeta = [pscustomobject]@{
    schemaVersion = "v0.1-rc3"
    lifecycleState = "STARTING"
    instanceId = $InstanceId
    launchToken = $whLaunchToken
    workhubPid = $null
    wrapperPid = $null
    wrapperCreationDate = $null
    wrapperExecutablePath = $null
    creationDate = $null
    executablePath = $null
    commandLine = $null
    workhubPort = $WorkHubPort
    paperclipPort = $PaperclipPort
    pgPort = $PgPort
    dbPath = $DbPath
    paperclipDataDir = $resolvedPcDataDir
    usesExternalDatabaseUrl = $usesExternalDb
    paperclipStartedByUs = $false
    startedAt = (Get-Date).ToUniversalTime().ToString("o")
}
Write-InstanceMetadata -Path $metaFile -Data $whMeta

$paperclipStartedByUs = $false
$whLaunched = $false

try {
    # 1. Start Paperclip if not already healthy on $PaperclipPort
    $pcUp = $false
    try {
        $h = Invoke-RestMethod -Uri "http://127.0.0.1:$PaperclipPort/api/health" -TimeoutSec 2
        if ($h.status -eq "ok") { $pcUp = $true }
    } catch {}

    if (-not $pcUp) {
        Write-Output "Starting Paperclip [$InstanceId] (External-first, Scheduler disabled, Managed Mode disabled)..."
        $paperclipStartedByUs = $true
        $whMeta.paperclipStartedByUs = $true
        Write-InstanceMetadata -Path $metaFile -Data $whMeta

        $pcScriptArgs = @(
            "-NoProfile", "-ExecutionPolicy", "Bypass",
            "-File", (Join-Path $PSScriptRoot "start-paperclip-nonadmin.ps1"),
            "-InstanceId", $InstanceId,
            "-Port", "$PaperclipPort",
            "-PgPort", "$PgPort",
            "-DataDir", $resolvedPcDataDir,
            "-LogPrefix", "paperclip-$InstanceId",
            "-TimeoutSeconds", "$PaperclipTimeoutSeconds"
        )
        if ($DatabaseUrl) {
            $pcScriptArgs += @("-DatabaseUrl", $DatabaseUrl)
        }
        if ($PaperclipDir) {
            $pcScriptArgs += @("-PaperclipDir", $PaperclipDir)
        }
        & powershell @pcScriptArgs
        if ($LASTEXITCODE -ne 0) {
            throw "Failed to start Paperclip [$InstanceId] on port $PaperclipPort (exit=$LASTEXITCODE)"
        }
    } else {
        Write-Output "Paperclip already healthy on http://127.0.0.1:$PaperclipPort"
    }

    # 2. Check Owner credentials or pre-initialized DB
    if (-not (Test-Path -LiteralPath $DbPath)) {
        if (-not ($env:WORKHUB_OWNER_USERNAME -and $env:WORKHUB_OWNER_PASSWORD)) {
            throw "Database $DbPath does not exist yet. Set WORKHUB_OWNER_USERNAME and WORKHUB_OWNER_PASSWORD (or run scripts/init-owner.mjs first)."
        }
    }

    # 3. Start WorkHub Extension Service without inheriting parent stdout/stderr pipes (bInheritHandles=false)
    $env:WORKHUB_HOST = "127.0.0.1"
    $env:WORKHUB_PORT = "$WorkHubPort"
    $env:WORKHUB_DB_PATH = $DbPath
    $env:WORKHUB_LOG_PATH = (Join-Path $logDir "workhub-server-$InstanceId.log")
    $env:WORKHUB_INSTANCE_ID = $InstanceId
    $env:WORKHUB_LAUNCH_TOKEN = $whLaunchToken
    $env:PAPERCLIP_URL = "http://127.0.0.1:$PaperclipPort"

    $csDetached = @'
using System;
using System.Runtime.InteropServices;

public class WorkHubDetachedLauncher {
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessW(
        string lpApplicationName, string lpCommandLine,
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

    public static int Launch(string commandLine, string workingDir) {
        var si = new STARTUPINFO();
        si.cb = Marshal.SizeOf(si);
        PROCESS_INFORMATION pi;
        bool ok = CreateProcessW(null, commandLine, IntPtr.Zero, IntPtr.Zero, false, 0x08000000, IntPtr.Zero, workingDir, ref si, out pi);
        int err = Marshal.GetLastWin32Error();
        if (!ok) {
            throw new Exception("CreateProcessW failed: " + err);
        }
        int pid = pi.dwProcessId;
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
        return pid;
    }
}
'@

    if (-not ("WorkHubDetachedLauncher" -as [type])) {
        Add-Type -TypeDefinition $csDetached
    }

    $outLog = Join-Path $logDir "workhub-$InstanceId-stdout.log"
    $errLog = Join-Path $logDir "workhub-$InstanceId-stderr.log"
    $nodeExe = (Get-Command node).Source
    $cmdLine = "cmd.exe /c `"`"$nodeExe`" `"$serverPath`" --instance-id $InstanceId --launch-token $whLaunchToken > `"$outLog`" 2> `"$errLog`"`""
    $wrapperPid = [WorkHubDetachedLauncher]::Launch($cmdLine, $baseDir)
    $whLaunched = $true
    Remove-Item Env:WORKHUB_LAUNCH_TOKEN -ErrorAction SilentlyContinue

    $pmInit = Get-ProcessMap
    $wrProc = $pmInit.ById[[int]$wrapperPid]
    $whMeta.wrapperPid = [int]$wrapperPid
    $whMeta.wrapperCreationDate = if ($wrProc -and $wrProc.CreationDate) { $wrProc.CreationDate.ToUniversalTime().ToString("o") } else { $null }
    $whMeta.wrapperExecutablePath = if ($wrProc) { $wrProc.ExecutablePath } else { $null }
    $whMeta.commandLine = $cmdLine
    Write-InstanceMetadata -Path $metaFile -Data $whMeta

    $startWhWall = Get-Date
    $whDeadline = $startWhWall.AddSeconds($WorkHubTimeoutSeconds)
    $ready = $false
    while ((Get-Date) -lt $whDeadline) {
        Start-Sleep -Milliseconds 400
        try {
            $wh = Invoke-RestMethod -Uri "http://127.0.0.1:$WorkHubPort/v1/health" -TimeoutSec 2
            if ($wh.status -eq "ok") {
                $ready = $true
                break
            }
        } catch {}
        $pmChk = Get-ProcessMap
        $ownedChk = Get-VerifiedWorkHubOwnedPids -Meta $whMeta -InstanceId $InstanceId -LaunchToken $whLaunchToken -ServerScriptPath $serverPath -ProcList $pmChk.All -ProcById $pmChk.ById
        if ($ownedChk.Count -eq 0 -and (((Get-Date) - $startWhWall).TotalSeconds -ge 1.5)) {
            throw "WorkHub Extension Service [$InstanceId] exited before passing health check on port $WorkHubPort. Check $errLog"
        }
    }

    if (-not $ready) {
        throw "WorkHub Extension Service [$InstanceId] timed out waiting for health check on port $WorkHubPort. Check $errLog"
    }

    $pmReady = Get-ProcessMap
    $nodeProc = $pmReady.All | Where-Object { [int]$_.ParentProcessId -eq $wrapperPid -and ([string]$_.Name).ToLowerInvariant() -eq "node.exe" } | Select-Object -First 1
    if (-not $nodeProc) {
        $nodeProc = $pmReady.All | Where-Object { ([string]$_.Name).ToLowerInvariant() -eq "node.exe" -and $_.CommandLine -and ($_.CommandLine -match [regex]::Escape("--launch-token $whLaunchToken")) } | Select-Object -First 1
    }
    $targetPid = if ($nodeProc) { [int]$nodeProc.ProcessId } else { [int]$wrapperPid }
    Set-Content -LiteralPath $pidFile -Value "$targetPid" -Encoding ascii
    if ($InstanceId -eq "default") {
        Set-Content -LiteralPath $legacyPidFile -Value "$targetPid" -Encoding ascii
    }

    $pcMetaNow = Read-InstanceMetadata -Path (Join-Path $resolvedPcDataDir "paperclip-instance.json")
    $resolvedPgPort = if ($pcMetaNow -and $pcMetaNow.pgPort) { [int]$pcMetaNow.pgPort } else { $PgPort }

    $whMeta.lifecycleState = "RUNNING"
    $whMeta.workhubPid = $targetPid
    $whMeta.pgPort = $resolvedPgPort
    $whMeta.creationDate = if ($nodeProc -and $nodeProc.CreationDate) { $nodeProc.CreationDate.ToUniversalTime().ToString("o") } else { $null }
    $whMeta.executablePath = if ($nodeProc) { $nodeProc.ExecutablePath } else { $null }
    $whMeta.commandLine = if ($nodeProc) { $nodeProc.CommandLine } else { $cmdLine }
    $whMeta | Add-Member -NotePropertyName "readyAt" -NotePropertyValue ((Get-Date).ToUniversalTime().ToString("o")) -Force
    Write-InstanceMetadata -Path $metaFile -Data $whMeta

    Write-Output "AI WorkHub [$InstanceId] ready:"
    Write-Output "  WorkHub UI   : http://127.0.0.1:$WorkHubPort/"
    Write-Output "  Paperclip UI : http://127.0.0.1:$PaperclipPort/"
    Write-Output "  WorkHub PID  : $targetPid"
} catch {
    $ErrorActionPreference = "Continue"
    $errMsg = $_.Exception.Message
    Write-Output "START_TRANSACTION_ROLLBACK [$InstanceId]: $errMsg"
    $whMeta.lifecycleState = "STOPPING"
    $whMeta | Add-Member -NotePropertyName "failureReason" -NotePropertyValue $errMsg -Force
    Write-InstanceMetadata -Path $metaFile -Data $whMeta

    $whVerify = [pscustomobject]@{ clean = $true; lateStartersCaught = @(); remainingOwnedPids = @(); unownedListeners = @() }
    if ($whLaunched) {
        $pmAbort = Get-ProcessMap
        $whOwned = Get-VerifiedWorkHubOwnedPids -Meta $whMeta -InstanceId $InstanceId -LaunchToken $whLaunchToken -ServerScriptPath $serverPath -ProcList $pmAbort.All -ProcById $pmAbort.ById
        $null = Stop-VerifiedPidSet -PidSet $whOwned -ProcById $pmAbort.ById -Label "WorkHub [$InstanceId]"
        $whReacquire = {
            param($pmNow)
            return (Get-VerifiedWorkHubOwnedPids -Meta $whMeta -InstanceId $InstanceId -LaunchToken $whLaunchToken -ServerScriptPath $serverPath -ProcList $pmNow.All -ProcById $pmNow.ById)
        }
        $whVerify = Invoke-PostStopVerification -CheckPorts @($WorkHubPort) -ReacquireOwned $whReacquire -SettleRounds 6 -SettleMs 300 -Label "WorkHub [$InstanceId]"
    }

    $pcRollbackOk = $true
    if ($paperclipStartedByUs) {
        try {
            $stopPcArgs = @(
                "-NoProfile", "-ExecutionPolicy", "Bypass",
                "-File", (Join-Path $PSScriptRoot "stop-paperclip.ps1"),
                "-InstanceId", $InstanceId,
                "-Port", "$PaperclipPort",
                "-DataDir", $resolvedPcDataDir
            )
            if (-not $usesExternalDb) {
                $stopPcArgs += @("-PgPort", "$PgPort")
            }
            & powershell @stopPcArgs | Out-Null
            if ($LASTEXITCODE -ne 0) { $pcRollbackOk = $false }
        } catch {
            $pcRollbackOk = $false
        }
    }

    Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
    if ($InstanceId -eq "default") {
        Remove-Item -LiteralPath $legacyPidFile -Force -ErrorAction SilentlyContinue
    }

    if ($whVerify.clean -and $pcRollbackOk) {
        $whMeta.lifecycleState = "FAILED"
        $whMeta.workhubPid = $null
        $whMeta.wrapperPid = $null
        $whMeta | Add-Member -NotePropertyName "failedAt" -NotePropertyValue ((Get-Date).ToUniversalTime().ToString("o")) -Force
        $whMeta | Add-Member -NotePropertyName "cleanupResult" -NotePropertyValue ([pscustomobject]@{ workhubClean = $true; paperclipRollbackOk = $true }) -Force
        Write-InstanceMetadata -Path $metaFile -Data $whMeta
    } else {
        $whMeta.lifecycleState = "DEGRADED"
        $whMeta | Add-Member -NotePropertyName "failedAt" -NotePropertyValue ((Get-Date).ToUniversalTime().ToString("o")) -Force
        $whMeta | Add-Member -NotePropertyName "cleanupResult" -NotePropertyValue ([pscustomobject]@{ workhub = $whVerify; paperclipRollbackOk = $pcRollbackOk }) -Force
        $whMeta | Add-Member -NotePropertyName "remediationHint" -NotePropertyValue "Startup rollback left residual state. Run stop-workhub.ps1 -InstanceId $InstanceId -PaperclipPort $PaperclipPort -WorkHubPort $WorkHubPort -PaperclipDataDir `"$resolvedPcDataDir`" and verify ports." -Force
        Write-InstanceMetadata -Path $metaFile -Data $whMeta
    }

    throw $errMsg
}
