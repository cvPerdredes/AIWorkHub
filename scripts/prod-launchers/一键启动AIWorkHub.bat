@echo off
chcp 65001 >nul
setlocal EnableExtensions
title AI WorkHub V0.1 - 一键启动
cd /d "%~dp0"
set "RC=0"

echo ========================================================
echo   AI WorkHub V0.1 - 一键启动
echo ========================================================
echo.

if exist "%~dp0data\workhub.sqlite" goto :do_start
if defined WORKHUB_OWNER_USERNAME if defined WORKHUB_OWNER_PASSWORD goto :do_start

echo [提示] 检测到尚未初始化正式环境 Owner 账号与密码。
echo        请先双击运行同目录下的：首次初始化账号.bat
echo        完成密码设置后，再重新双击：一键启动AIWorkHub.bat
set "RC=1"
goto :done

:do_start
echo [1/2] 正在启动 Paperclip 与 WorkHub Extension Service，请稍候...
echo       首次启动或冷启动嵌入式数据库可能需要约 20~60 秒。
echo.
call "%~dp0start.cmd" %*
set "RC=%ERRORLEVEL%"
if not "%RC%"=="0" (
  echo.
  echo [失败] 启动未成功完成（退出码=%RC%）。
  echo        请排查日志目录：D:\Workspace\AIWorkHub\workhub\data\logs
  goto :done
)

echo.
echo [2/2] 启动完成！访问地址与常用目录：
echo   - WorkHub 主工作台 : http://127.0.0.1:3210/
echo   - Paperclip 原生 UI: http://127.0.0.1:3100/
echo   - 正式数据目录     : %~dp0data\
echo   - 配对备份目录     : %~dp0backups\
echo.
if /i not "%WORKHUB_BAT_NO_BROWSER%"=="1" (
  echo [提示] 正在为您打开默认浏览器访问 WorkHub 主工作台...
  start "" "http://127.0.0.1:3210/"
)
echo [重要] 服务已在后台运行；关闭本窗口不会停止服务。
echo        如需停止后台服务，请双击运行：一键关闭AIWorkHub.bat

:done
echo.
if /i not "%WORKHUB_BAT_NO_PAUSE%"=="1" pause
endlocal & exit /b %RC%
