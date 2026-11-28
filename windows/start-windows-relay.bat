@echo off
cd /d "%~dp0"
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0monitor-relay.ps1" -Port 3850 -TokenFile "%~dp0relay.token"
pause
