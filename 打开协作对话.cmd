@echo off
(
    powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Start.ps1" -AutoLaunch
    if errorlevel 1 (
        pause
        exit /b 1
    )
    exit /b 0
)
