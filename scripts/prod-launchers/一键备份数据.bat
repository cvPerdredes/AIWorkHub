@echo off
chcp 65001 >nul
setlocal EnableExtensions
title AI WorkHub V0.1 - 一键备份数据
cd /d "%~dp0"
set "RC=0"

echo ========================================================
echo   AI WorkHub V0.1 - 一键双端配对备份
echo ========================================================
echo.
echo [说明] 1) 请确保 AI WorkHub 当前处于运行状态（若未启动请先运行 一键启动AIWorkHub.bat）。
echo        2) 随后将提示输入 Owner 用户名（默认 owner）与密码（输入时屏幕隐藏，不落盘）。
echo        3) 默认备份输出目录：%~dp0backups\backup-YYYYMMDD-HHMMSS\
echo.

call "%~dp0backup.cmd" %*
set "RC=%ERRORLEVEL%"

echo.
if "%RC%"=="0" (
  echo [成功] 双端配对备份已完成并通过跨库一致性校验！
  echo        备份位置位于：%~dp0backups\
) else (
  echo [失败] 备份未完成（退出码=%RC%）。
  echo        请确认：1. 服务已启动；2. Owner 账号密码正确；3. 备份输出目录可写。
)

echo.
if /i not "%WORKHUB_BAT_NO_PAUSE%"=="1" pause
endlocal & exit /b %RC%
