@echo off
chcp 65001 >nul
setlocal EnableExtensions
title AI WorkHub V0.1 - 查看运行状态
cd /d "%~dp0"
set "RC=0"

echo ========================================================
echo   AI WorkHub V0.1 - 当前运行状态
echo ========================================================
echo.

powershell -NoProfile -ExecutionPolicy Bypass -Command "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $raw = & '%~dp0status.ps1'; $s = $raw | ConvertFrom-Json; Write-Output ('实例 ID        : ' + $s.instanceId); Write-Output ('Owner 已初始化 : ' + $(if ($s.ownerInitialized) { '是' } else { '否 (请先运行 首次初始化账号.bat)' })); Write-Output ('WorkHub 状态   : ' + $s.workhubStatus + ' [' + $s.workhubLifecycleState + ']  ->  ' + $s.workhubUrl); Write-Output ('Paperclip 状态 : ' + $s.paperclipStatus + ' [' + $s.paperclipLifecycleState + ']  ->  ' + $s.paperclipUrl); Write-Output ('Managed Mode   : ' + $s.managedMode); $lp = @($s.listeningPorts); if ($lp.Count -eq 0) { Write-Output '监听端口       : 无 (3100 / 3210 / 54329 均未监听)' } else { $ports = ($lp | ForEach-Object { $_.LocalAddress + ':' + $_.LocalPort + '(PID=' + $_.OwningProcess + ')' }) -join ', '; Write-Output ('监听端口       : ' + $ports) }; Write-Output ('WorkHub 数据库 : ' + $s.workhubDbPath); Write-Output ('Paperclip 目录 : ' + $s.paperclipDataDir); Write-Output ('备份目录       : ' + $s.backupsDir); Write-Output ('日志目录       : ' + $s.logsDir); if ($s.remediationHint) { Write-Output ('恢复提示       : ' + $s.remediationHint) }"
set "RC=%ERRORLEVEL%"

echo.
if /i not "%WORKHUB_BAT_NO_PAUSE%"=="1" pause
endlocal & exit /b %RC%
