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

# Embed explicit WORKHUB_INSTANCE_ID in CommandLine for unambiguous RC-03 ownership attribution
$cmd = "cmd.exe /c `"set WORKHUB_INSTANCE_ID=$InstanceId&& npx --yes pnpm@9.15.4 --filter @paperclipai/server dev > `"$outLog`" 2> `"$errLog`"`""
$launchedPid = [SaferLauncher]::LaunchDetached($cmd, $PaperclipDir)
if ($usesExternalDb) {
    Remove-Item Env:DATABASE_URL -ErrorAction SilentlyContinue
}
Set-Content -LiteralPath $pidFile -Value "$launchedPid" -Encoding ascii
# Also mirror to legacy data\paperclip-server.pid for backwards compat when using default DataDir
$legacyPidFile = Join-Path $baseDir "data\paperclip-server.pid"
if ((Join-Path $baseDir "data\paperclip-home").TrimEnd('\').ToLowerInvariant() -eq $resolvedDataDir.ToLowerInvariant()) {
    Set-Content -LiteralPath $legacyPidFile -Value "$launchedPid" -Encoding ascii
}

Write-Output "Launched non-admin Paperclip [$InstanceId] wrapper PID=$launchedPid; polling http://127.0.0.1:$Port/api/health ..."

$deadline = (Get-Date).AddSeconds($TimeoutSeconds)
$healthUrl = "http://127.0.0.1:$Port/api/health"
$ready = $false
$lastStatus = $null

while ((Get-Date) -lt $deadline) {
    try {
        $resp = Invoke-RestMethod -Uri $healthUrl -Method Get -TimeoutSec 3
        if ($resp.status -eq "ok") {
            $ready = $true
            $lastStatus = $resp
            break
        }
    } catch {
        Start-Sleep -Milliseconds 1500
    }
}

if (-not $ready) {
    Write-Output "TIMEOUT waiting for $healthUrl"
    if (Test-Path $outLog) { Write-Output "--- OUT LOG TAIL ---"; Get-Content $outLog -Tail 40 }
    if (Test-Path $errLog) { Write-Output "--- ERR LOG TAIL ---"; Get-Content $errLog -Tail 40 }
    exit 1
}

# Capture exact ownership fingerprint (PID + CreationDate + ExecutablePath + CommandLine) for RC-03
$allProcs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
$rootProc = $allProcs | Where-Object { $_.ProcessId -eq $launchedPid } | Select-Object -First 1
$ownedPids = New-Object System.Collections.Generic.HashSet[int]
[void]$ownedPids.Add($launchedPid)

# Walk descendant tree from launched wrapper PID
for ($depth = 0; $depth -lt 20; $depth++) {
    $added = 0
    foreach ($p in $allProcs) {
        if ($ownedPids.Contains([int]$p.ParentProcessId) -and -not $ownedPids.Contains([int]$p.ProcessId)) {
            [void]$ownedPids.Add([int]$p.ProcessId)
            $added += 1
        }
    }
    if ($added -eq 0) { break }
}

# Include listening HTTP PID if child spawned via intermediate exited shell but matches PaperclipDataDir / WORKHUB_INSTANCE_ID
$escapedDir = [regex]::Escape($resolvedDataDir)
$escapedSlashDir = [regex]::Escape(($resolvedDataDir -replace '\\', '/'))
$escInst = [regex]::Escape($InstanceId)
foreach ($p in $allProcs) {
    if ($p.ProcessId -eq $PID -or $p.Name -eq "powershell.exe" -or $p.Name -eq "pwsh.exe") { continue }
    $cl = [string]$p.CommandLine
    if (-not $cl) { continue }
    $matchesDir = ($cl -match "(?i)$escapedDir([\\/`"\s]|$)" -or $cl -match "(?i)$escapedSlashDir([\\/`"\s]|$)")
    $matchesInst = ($cl -match "(?i)WORKHUB_INSTANCE_ID=$escInst([&\s`"`']|$)")
    if ($matchesDir -or $matchesInst) {
        [void]$ownedPids.Add([int]$p.ProcessId)
    }
}

# Also verify embedded postmaster.pid if using embedded PG and capture actual PG port
$actualPgPort = $PgPort
if (-not $usesExternalDb) {
    $postmasterPidPath = Join-Path $resolvedDataDir "instances\default\db\postmaster.pid"
    if (Test-Path -LiteralPath $postmasterPidPath) {
        $pmLines = @(Get-Content -LiteralPath $postmasterPidPath -ErrorAction SilentlyContinue)
        if ($pmLines.Count -ge 1 -and ($pmLines[0] -match '^\s*(\d+)\s*$')) {
            $pgRootPid = [int]$Matches[1]
            $pgRootProc = $allProcs | Where-Object { $_.ProcessId -eq $pgRootPid -and $_.Name -eq 'postgres.exe' } | Select-Object -First 1
            if ($pgRootProc) {
                [void]$ownedPids.Add($pgRootPid)
                foreach ($p in $allProcs) {
                    if ([int]$p.ParentProcessId -eq $pgRootPid -and $p.Name -eq 'postgres.exe') {
                        [void]$ownedPids.Add([int]$p.ProcessId)
                    }
                }
            }
        }
        if ($pmLines.Count -ge 4 -and ($pmLines[3] -match '^\s*(\d+)\s*$')) {
            $actualPgPort = [int]$Matches[1]
        }
    }
}

$ownedRecords = @(
    foreach ($pidVal in $ownedPids) {
        $pr = $allProcs | Where-Object { $_.ProcessId -eq $pidVal } | Select-Object -First 1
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

$instanceMeta = [pscustomobject]@{
    schemaVersion = "v0.1-rc2"
    instanceId = $InstanceId
    dataDir = $resolvedDataDir
    paperclipDir = $PaperclipDir
    port = $Port
    pgPort = $actualPgPort
    usesExternalDatabaseUrl = $usesExternalDb
    startedAt = (Get-Date).ToUniversalTime().ToString("o")
    rootPid = $launchedPid
    rootCreationDate = if ($rootProc -and $rootProc.CreationDate) { $rootProc.CreationDate.ToUniversalTime().ToString("o") } else { $null }
    rootExecutablePath = if ($rootProc) { $rootProc.ExecutablePath } else { $null }
    ownedProcesses = $ownedRecords
}
[System.IO.File]::WriteAllText($metaFile, ($instanceMeta | ConvertTo-Json -Depth 6), [System.Text.UTF8Encoding]::new($false))

Write-Output "Paperclip READY [$InstanceId] on http://127.0.0.1:$Port (PID=$launchedPid)"
$lastStatus | ConvertTo-Json -Depth 6

if ($Wait) {
    Write-Output "Staying attached to keep daemon job alive (PID=$launchedPid)..."
    Wait-Process -Id $launchedPid -ErrorAction SilentlyContinue
}
