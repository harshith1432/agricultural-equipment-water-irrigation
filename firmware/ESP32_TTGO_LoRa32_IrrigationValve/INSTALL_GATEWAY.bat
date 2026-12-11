@echo off
setlocal EnableExtensions

rem Keep the console open when launched by double-clicking.
if /i not "%~1"=="__PERSISTENT_RUN__" (
    start "ESP32 Gateway Installer" "%ComSpec%" /k ""%~f0" __PERSISTENT_RUN__"
    exit /b
)

cd /d "%~dp0"
title ESP32 CENTRAL GATEWAY - AUTO INSTALLER
color 0A

echo.
echo ============================================================
echo             ESP32 CENTRAL GATEWAY INSTALLER
echo ============================================================
echo Environment: ttgo-lora32-gateway
echo This will build and upload the gateway firmware (preserving Wi-Fi and device tokens in NVS).
echo USB serial port detection is automatic (Bluetooth ignored).
echo.

if not exist "esp32_auto_flash.ps1" (
    echo ERROR: esp32_auto_flash.ps1 not found in %CD%
    goto :finish_error
)

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0esp32_auto_flash.ps1" -Environment ttgo-lora32-gateway -Mode install -NoErase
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
