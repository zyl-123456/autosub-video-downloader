@echo off
chcp 65001 >nul
REM ============================================================
REM  视频下载器 - 控制台模式启动器（双击运行，用于排障/看日志）
REM  日常使用请用桌面图标（托盘模式，无黑窗口）
REM ============================================================
SET "BASE=%~dp0"
SET "PORT=8731"

REM 优先用项目自带的 node.exe，其次用系统 PATH 里的 node
SET "NODE=%BASE%node.exe"
IF NOT EXIST "%NODE%" (
    SET "NODE="
    where node >nul 2>nul
    IF NOT ERRORLEVEL 1 SET "NODE=node"
)
IF "%NODE%"=="" (
    echo [错误] 找不到 Node.js。请把 node.exe 放到项目目录，或安装 Node.js 后重试。
    pause
    exit /b 1
)

IF NOT EXIST "%BASE%yt-dlp.exe" (
    echo [错误] 找不到 yt-dlp.exe，请确认它和本脚本在同一目录。
    pause
    exit /b 1
)

echo ============================================================
echo   视频下载器启动中...
echo   界面地址: http://127.0.0.1:%PORT%
echo   视频目录: %BASE%downloaded videos
echo   使用前请确认 VPN 代理(7897)已开启
echo   此窗口需保持打开（关闭即停止下载服务）
echo ============================================================
echo.

"%NODE%" "%BASE%server.js"

echo.
echo [服务已停止] 按任意键关闭本窗口。
pause >nul
