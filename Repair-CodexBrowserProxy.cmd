@echo off
setlocal
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0Repair-CodexBrowserProxy.ps1"
set "repair_exit_code=%errorlevel%"
pause
exit /b %repair_exit_code%
