@echo off
echo Downloading the offline Oklahoma map (one time, a few hundred MB)...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\get_offline_map.ps1"
pause
