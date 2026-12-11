@echo off
setlocal EnableExtensions

rem Keep the console open when launched by double-clicking.
if /i not "%~1"=="__PERSISTENT_RUN__" (
    start "ESP32 LoRa Node Installer" "%ComSpec%" /k ""%~f0" __PERSISTENT_RUN__"
    exit /b
)

cd /d "%~dp0"
title ESP32 LORA MESH NODE - AUTO INSTALLER
color 0B

echo.
echo ============================================================
echo               ESP32 LORA MESH NODE INSTALLER
echo ============================================================
echo Environment: ttgo-lora32-node
echo This will build and upload the LoRa mesh node firmware (preserving pairing state in NVS).
echo USB serial port detection is automatic (Bluetooth ignored).
echo.

if not exist "esp32_auto_flash.ps1" (
    echo ERROR: esp32_auto_flash.ps1 not found in %CD%
    goto :finish_error
)

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0esp32_auto_flash.ps1" -Environment ttgo-lora32-node -Mode install -NoErase
if errorlevel 1 goto :finish_error

echo.
echo Press any key to close this installer window...
pause >nul
exit /b 0

:finish_error
echo.
echo INSTALLATION DID NOT COMPLETE.
echo Press any key to close this installer window...
pause >nul
exit /b 1
