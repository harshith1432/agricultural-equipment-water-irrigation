@echo off
setlocal enabledelayedexpansion
title AgriSpectra - New ESP32 Auto-Flash Tool

echo ============================================================
echo   AgriSpectra - New ESP32 Auto-Flash Tool
echo ============================================================
echo.
echo This will COMPLETELY ERASE whatever is currently on the
echo connected ESP32 and install the latest AgriSpectra irrigation
echo valve firmware on it.
echo.
echo  - Plug in ONLY the ESP32 you want to flash via USB.
echo  - Do not unplug it until this window says DONE.
echo  - This is meant for a BRAND NEW board. If you run this on a
echo    device that is already registered and assigned to a farm,
echo    it will lose its saved login and get stuck retrying forever
echo    until someone deletes its record in the backend and
echo    reassigns it from scratch - so only use this on a device
echo    you are OK with fully re-provisioning.
echo.
pause

set "FIRMWARE_DIR=%~dp0firmware\ESP32_TTGO_LoRa32_IrrigationValve"

if not exist "%FIRMWARE_DIR%\platformio.ini" (
  echo.
  echo [ERROR] Could not find the firmware project at:
  echo   %FIRMWARE_DIR%
  echo Keep this .bat file in the project's root folder, next to the
  echo "firmware" folder, and run it from there.
  echo.
  pause
  exit /b 1
)

if not exist "%FIRMWARE_DIR%\secrets.h" (
  if exist "%FIRMWARE_DIR%\secrets.h.example" (
    copy /y "%FIRMWARE_DIR%\secrets.h.example" "%FIRMWARE_DIR%\secrets.h" >nul
    echo.
    echo [SETUP] First run on this computer: created firmware\ESP32_TTGO_LoRa32_IrrigationValve\secrets.h
    echo          from the example template. Open that file now and fill in your
    echo          real backend host + enrollment key, then run this tool again.
    echo.
    pause
    exit /b 1
  ) else (
    echo.
    echo [ERROR] Missing secrets.h and secrets.h.example in:
    echo   %FIRMWARE_DIR%
    echo.
    pause
    exit /b 1
  )
)

where pio >nul 2>nul
if errorlevel 1 (
  echo.
  echo [ERROR] PlatformIO CLI ^("pio"^) was not found on PATH.
  echo Install it first: https://platformio.org/install/cli
  echo.
  pause
  exit /b 1
)

cd /d "%FIRMWARE_DIR%"

echo.
echo [1/3] Erasing existing firmware on the connected ESP32...
echo       (auto-detecting the USB serial port)
pio run --target erase
if errorlevel 1 (
  echo.
  echo [ERROR] Erase failed. Checklist:
  echo   - Is the ESP32 plugged in via USB?
  echo   - Does Windows show it as a COM port in Device Manager?
  echo   - Is any other program ^(Serial Monitor, Arduino IDE, etc.^) holding the port open?
  echo.
  pause
  exit /b 1
)

echo.
echo [2/3] Building the latest AgriSpectra irrigation valve firmware...
pio run
if errorlevel 1 (
  echo.
  echo [ERROR] Build failed. See the errors above for details.
  echo.
  pause
  exit /b 1
)

echo.
echo [3/3] Uploading firmware to the ESP32...
pio run --target upload
if errorlevel 1 (
  echo.
  echo [ERROR] Upload failed. Try unplugging and replugging the ESP32 USB
  echo          cable, then run this tool again.
  echo.
  pause
  exit /b 1
)

echo.
echo ============================================================
echo   DONE. The ESP32 is now running the latest AgriSpectra firmware.
echo.
echo   On first boot it creates its own WiFi setup hotspot named
echo   "ESP32-Valve-XXXX". Connect to that hotspot from a phone or
echo   laptop to give it your farm's WiFi name/password - after that
echo   it connects itself to the backend and registers automatically.
echo   No further manual steps needed.
echo ============================================================
echo.
pause
