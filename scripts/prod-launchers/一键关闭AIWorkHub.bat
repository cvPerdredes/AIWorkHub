@echo off
chcp 65001 >nul
setlocal EnableExtensions
title AI WorkHub V0.1 - 一键关闭
cd /d "%~dp0"
set "RC=0"

echo ========================================================
echo   AI WorkHub V0.1 - 一键安全停止
echo ========================================================
echo.
echo 正在停止 WorkHub 与 Paperclip 后台进程，请稍候...
echo.

call "%~dp0stop.cmd" %*
set "RC=%ERRORLEVEL%"

echo.
powershell -NoProfile -ExecutionPolicy Bypass -Command "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $raw = & '%~dp0status.ps1'; $s = $raw | ConvertFrom-Json; Write-Output ('--- 停止后状态核验 ---'); Write-Output ('WorkHub 状态   : ' + $s.workhubStatus + ' (' + $s.workhubLifecycleState + ')'); Write-Output ('Paperclip 状态 : ' + $s.paperclipStatus + ' (' + $s.paperclipLifecycleState + ')'); $lp = @($s.listeningPorts); if ($lp.Count -eq 0) { Write-Output '监听端口状态   : 已全部释放 (3100 / 3210 / 54329 空闲)' } else { $ports = ($lp | ForEach-Object { $_.LocalAddress + ':' + $_.LocalPort + '(PID=' + $_.OwningProcess + ')' }) -join ', '; Write-Output ('监听端口状态   : 仍有占用 -> ' + $ports) }"

echo.
if "%RC%"=="0" (
  echo [成功] AI WorkHub 与 Paperclip 已安全停止，端口已释放。
) else (
  echo [警告] 停止脚本返回退出码=%RC%，请检查上方端口状态或运行日志：D:\Workspace\AIWorkHub\workhub\data\logs
)

echo.
if /i not "%WORKHUB_BAT_NO_PAUSE%"=="1" pause
endlocal & exit /b %RC%
