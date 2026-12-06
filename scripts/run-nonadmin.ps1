param(
    [Parameter(Mandatory=$true)][string]$CommandLine,
    [string]$WorkingDirectory = "D:\Workspace\AIWorkHub\phase0.5b",
    [string]$LogPrefix = "nonadmin-cmd",
    [int]$TimeoutSeconds = 120
)

$ErrorActionPreference = "Stop"
$baseDir = Split-Path -Parent $PSScriptRoot
$logDir = Join-Path $baseDir "evidence\logs"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$outLog = Join-Path $logDir "$LogPrefix.out.log"
$errLog = Join-Path $logDir "$LogPrefix.err.log"

$cs = @'
using System;
using System.Runtime.InteropServices;

public class SaferSyncRunner {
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

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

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

    public static int Run(string commandLine, string workingDir, int timeoutMs) {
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

        uint waitRes = WaitForSingleObject(pi.hProcess, (uint)timeoutMs);
        uint exitCode = 1;
        if (waitRes == 0x00000102) {
            TerminateProcess(pi.hProcess, 124);
            CloseHandle(pi.hThread);
            CloseHandle(pi.hProcess);
            throw new Exception("Process timed out after " + timeoutMs + "ms");
        }
        GetExitCodeProcess(pi.hProcess, out exitCode);
        CloseHandle(pi.hThread);
        CloseHandle(pi.hProcess);
        return (int)exitCode;
    }
}
'@

if (-not ("SaferSyncRunner" -as [type])) {
    Add-Type -TypeDefinition $cs
}

$fullCmd = "cmd.exe /c `"$CommandLine > `"$outLog`" 2> `"$errLog`"`""
$rc = [SaferSyncRunner]::Run($fullCmd, $WorkingDirectory, $TimeoutSeconds * 1000)
if (Test-Path $outLog) { Get-Content $outLog }
if (Test-Path $errLog) { $err = Get-Content $errLog; if ($err) { Write-Output "--- STDERR ---"; $err } }
exit $rc
