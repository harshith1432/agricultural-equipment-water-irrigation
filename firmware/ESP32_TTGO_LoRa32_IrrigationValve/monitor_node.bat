@echo off
setlocal EnableExtensions
cd /d "%~dp0"
title MONITOR NODE ESP32 (115200 baud)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0esp32_auto_flash.ps1" -Environment ttgo-lora32-node -Mode monitor
pause
