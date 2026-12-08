@echo off
chcp 65001 >nul
setlocal EnableExtensions
title AI WorkHub V0.1 - 首次初始化账号
cd /d "%~dp0"
set "RC=0"

echo ========================================================
echo   AI WorkHub V0.1 - 首次初始化 Owner 账号
echo ========================================================
echo.
echo [说明] 1) 用户名可直接回车使用默认 owner；显示名称可直接回车沿用用户名。
echo        2) 密码输入时屏幕不显示字符，至少 8 位（建议 12 位以上），需确认两次。
echo        3) 本操作同样可用于重置现有 Owner 账号密码，不会删除已有业务数据。
echo.

call "%~dp0init-owner.cmd" %*
set "RC=%ERRORLEVEL%"

echo.
if "%RC%"=="0" (
  echo [成功] Owner 账号已初始化完成！
  echo        下一步：请双击运行 一键启动AIWorkHub.bat 启动并打开工作台。
) else (
  echo [失败] 初始化未完成（退出码=%RC%）。请检查两次密码是否一致且长度不少于 8 位。
)

echo.
if /i not "%WORKHUB_BAT_NO_PAUSE%"=="1" pause
endlocal & exit /b %RC%
