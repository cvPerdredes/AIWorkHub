param(
    [int]$Port = 3100,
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
$pidFile = Join-Path $baseDir "data\paperclip-server.pid"
New-Item -ItemType Directory -Force -Path $logDir, $DataDir, (Split-Path -Parent $pidFile) | Out-Null

$outLog = Join-Path $logDir "$LogPrefix.out.log"
$errLog = Join-Path $logDir "$LogPrefix.err.log"

# Clear model API keys & DATABASE_URL in current process so child does not inherit them
foreach ($varName in @("DATABASE_URL", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY")) {
    Remove-Item "Env:$varName" -ErrorAction SilentlyContinue
}

# Set isolated Paperclip runtime environment variables
$env:PORT = "$Port"
$env:PAPERCLIP_HOST = "127.0.0.1"
$env:PAPERCLIP_DEPLOYMENT_MODE = "local_trusted"
$env:PAPERCLIP_DEPLOYMENT_EXPOSURE = "private"
$env:PAPERCLIP_HOME = $DataDir
$env:PAPERCLIP_INSTANCE_ID = "default"
$env:PAPERCLIP_CONFIG = (Join-Path $DataDir "instances\default\config.json")
$env:PAPERCLIP_CONTEXT = (Join-Path $DataDir "context.json")
$env:PAPERCLIP_MIGRATION_AUTO_APPLY = "true"
$env:PAPERCLIP_MIGRATION_PROMPT = "never"
$env:PAPERCLIP_UI_DEV_MIDDLEWARE = "true"
$env:HEARTBEAT_SCHEDULER_ENABLED = "false"
# Skip Rust native runner build (cargo not installed; Managed Mode is kept disabled in Phase 0.5-B)
$env:PAPERCLIP_RUNNER_BINARY = "disabled-in-phase05b-external-mode"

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
        // SAFER_SCOPEID_MACHINE = 1, SAFER_LEVELID_NORMALUSER = 0x20000, SAFER_LEVEL_OPEN = 1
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
        // CREATE_NO_WINDOW = 0x08000000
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

$cmd = "cmd.exe /c `"npx --yes pnpm@9.15.4 --filter @paperclipai/server dev > `"$outLog`" 2> `"$errLog`"`""
$launchedPid = [SaferLauncher]::LaunchDetached($cmd, $PaperclipDir)
Set-Content -Path $pidFile -Value "$launchedPid" -Encoding ascii
Write-Output "Launched non-admin Paperclip wrapper PID=$launchedPid; polling http://127.0.0.1:$Port/api/health ..."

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

Write-Output "Paperclip READY on http://127.0.0.1:$Port (PID=$launchedPid)"
$lastStatus | ConvertTo-Json -Depth 6

if ($Wait) {
    Write-Output "Staying attached to keep daemon job alive (PID=$launchedPid)..."
    while (Get-Process -Id $launchedPid -ErrorAction SilentlyContinue) {
        Start-Sleep -Seconds 2
    }
}
