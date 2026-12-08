@echo off
start "AlpineQuest Transfer Helper" powershell.exe -NoProfile -ExecutionPolicy Bypass -NoExit -File "%~dp0send-gpx-to-alpinequest.ps1" -Listen
