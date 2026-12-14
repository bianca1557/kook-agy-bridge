@echo off
chcp 65001 >nul
title KOOK AGY Bridge (Lite)
set "KOOK_RESTART_EXIT_CODE=75"
cd /d "%~dp0.."
echo ========================================================
echo   KOOK AGY Bridge - Lite Mode
echo   Close this window to stop the bot.
echo ========================================================
echo.
:loop
node "%~dp0..\src\standalone-daemon.mjs"
if "%ERRORLEVEL%"=="75" (
  echo.
  echo [kook-bridge] Hot-restarting daemon...
  timeout /t 1 /nobreak >nul
  goto loop
)
