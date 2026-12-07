param(
    [string]$InstanceId = "default",
    [int]$PaperclipPort = 3100,
    [int]$WorkHubPort = 3210,
    [int]$PgPort = 54329,
    [string]$DatabaseUrl = "",
    [string]$DbPath = "",
    [string]$PaperclipDataDir = ""
)

$ErrorActionPreference = "Stop"
$baseDir = Split-Path -Parent $PSScriptRoot
if (-not $DbPath) { $DbPath = Join-Path $baseDir "data\workhub.sqlite" }
if (-not $PaperclipDataDir) { $PaperclipDataDir = Join-Path $baseDir "data\paperclip-home" }

$logDir = Join-Path $baseDir "data\logs"
$whDataDir = Split-Path -Parent $DbPath
$pidFile = Join-Path $whDataDir "workhub-server-$InstanceId.pid"
$legacyPidFile = Join-Path $baseDir "data\workhub-server.pid"
$metaFile = Join-Path $whDataDir "workhub-instance-$InstanceId.json"
New-Item -ItemType Directory -Force -Path $logDir, $whDataDir, $PaperclipDataDir | Out-Null

$busyWh = @(Get-NetTCPConnection -LocalPort $WorkHubPort -State Listen -ErrorAction SilentlyContinue)
if ($busyWh.Count -gt 0) {
    throw "Port $WorkHubPort is already listening (PID=$($busyWh[0].OwningProcess)). Refusing to start WorkHub [$InstanceId]."
}

# 1. Start Paperclip if not already healthy on $PaperclipPort
$pcUp = $false
try {
    $h = Invoke-RestMethod -Uri "http://127.0.0.1:$PaperclipPort/api/health" -TimeoutSec 2
    if ($h.status -eq "ok") { $pcUp = $true }
} catch {}

if (-not $pcUp) {
    Write-Output "Starting Paperclip [$InstanceId] (External-first, Scheduler disabled, Managed Mode disabled)..."
    $pcScriptArgs = @(
        "-NoProfile", "-ExecutionPolicy", "Bypass",
        "-File", (Join-Path $PSScriptRoot "start-paperclip-nonadmin.ps1"),
        "-InstanceId", $InstanceId,
        "-Port", "$PaperclipPort",
        "-PgPort", "$PgPort",
        "-DataDir", $PaperclipDataDir,
        "-LogPrefix", "paperclip-$InstanceId",
        "-TimeoutSeconds", "90"
    )
    if ($DatabaseUrl) {
        $pcScriptArgs += @("-DatabaseUrl", $DatabaseUrl)
    }
    & powershell @pcScriptArgs
    if ($LASTEXITCODE -ne 0) {
        throw "Failed to start Paperclip [$InstanceId] on port $PaperclipPort"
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
        // CREATE_NO_WINDOW = 0x08000000, bInheritHandles = false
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
$serverPath = (Join-Path $baseDir "src\server.mjs")
$nodeExe = (Get-Command node).Source
$cmdLine = "cmd.exe /c `"`"$nodeExe`" `"$serverPath`" --instance-id $InstanceId > `"$outLog`" 2> `"$errLog`"`""
$wrapperPid = [WorkHubDetachedLauncher]::Launch($cmdLine, $baseDir)

$ready = $false
for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Milliseconds 400
    try {
        $wh = Invoke-RestMethod -Uri "http://127.0.0.1:$WorkHubPort/v1/health" -TimeoutSec 2
        if ($wh.status -eq "ok") {
            $ready = $true
            break
        }
    } catch {}
}

if (-not $ready) {
    try { & taskkill /PID $wrapperPid /T /F 2>&1 | Out-Null } catch {}
    throw "WorkHub Extension Service [$InstanceId] failed to become healthy on port $WorkHubPort. Check $errLog"
}

$allNow = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
$nodeProc = $allNow | Where-Object { [int]$_.ParentProcessId -eq $wrapperPid -and $_.Name -eq "node.exe" } | Select-Object -First 1
if (-not $nodeProc) {
    $nodeProc = $allNow | Where-Object { $_.Name -eq "node.exe" -and $_.CommandLine -and $_.CommandLine -match [regex]::Escape("--instance-id $InstanceId") } | Select-Object -First 1
}
$targetPid = if ($nodeProc) { [int]$nodeProc.ProcessId } else { $wrapperPid }
Set-Content -LiteralPath $pidFile -Value "$targetPid" -Encoding ascii
if ($InstanceId -eq "default") {
    Set-Content -LiteralPath $legacyPidFile -Value "$targetPid" -Encoding ascii
}

$whMeta = [pscustomobject]@{
    schemaVersion = "v0.1-rc2"
    instanceId = $InstanceId
    workhubPid = $targetPid
    wrapperPid = $wrapperPid
    creationDate = if ($nodeProc -and $nodeProc.CreationDate) { $nodeProc.CreationDate.ToUniversalTime().ToString("o") } else { $null }
    executablePath = if ($nodeProc) { $nodeProc.ExecutablePath } else { $null }
    commandLine = if ($nodeProc) { $nodeProc.CommandLine } else { $cmdLine }
    workhubPort = $WorkHubPort
    paperclipPort = $PaperclipPort
    pgPort = $PgPort
    dbPath = $DbPath
    paperclipDataDir = [System.IO.Path]::GetFullPath($PaperclipDataDir).TrimEnd('\')
    usesExternalDatabaseUrl = [bool]$DatabaseUrl
    startedAt = (Get-Date).ToUniversalTime().ToString("o")
}
[System.IO.File]::WriteAllText($metaFile, ($whMeta | ConvertTo-Json -Depth 6), [System.Text.UTF8Encoding]::new($false))

Write-Output "AI WorkHub [$InstanceId] ready:"
Write-Output "  WorkHub UI   : http://127.0.0.1:$WorkHubPort/"
Write-Output "  Paperclip UI : http://127.0.0.1:$PaperclipPort/"
Write-Output "  WorkHub PID  : $targetPid"
