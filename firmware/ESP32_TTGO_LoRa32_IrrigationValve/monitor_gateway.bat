@echo off
setlocal EnableExtensions
cd /d "%~dp0"
title MONITOR GATEWAY ESP32 (115200 baud)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0esp32_auto_flash.ps1" -Environment ttgo-lora32-gateway -Mode monitor
pause
