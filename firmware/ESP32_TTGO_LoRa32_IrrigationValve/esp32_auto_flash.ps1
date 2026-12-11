<#
.SYNOPSIS
    Automatic PlatformIO discovery, USB serial ESP32 detection, port unlock check,
    build, erase, upload, and serial monitor helper for AgriSpectra TTGO LoRa32.
#>
param(
    [Parameter(Mandatory = $false)]
    [string]$Environment = "ttgo-lora32-gateway",

    [Parameter(Mandatory = $false)]
    [ValidateSet("install", "monitor", "detect")]
    [string]$Mode = "install",

    [Parameter(Mandatory = $false)]
    [string]$Port = "",

    [switch]$NoErase,
    [switch]$NonInteractive
)

$ErrorActionPreference = "Stop"
Set-Location -Path $PSScriptRoot

function Find-PlatformIO {
    foreach ($cmdName in @("pio", "platformio")) {
        $cmd = Get-Command $cmdName -ErrorAction SilentlyContinue
        if ($cmd -and $cmd.Source) {
            return @{ Type = "exe"; Path = $cmd.Source }
        }
    }

    $candidates = @(
        (Join-Path $env:USERPROFILE ".platformio\penv\Scripts\pio.exe"),
        (Join-Path $env:USERPROFILE ".platformio\penv\Scripts\platformio.exe")
    )
    foreach ($pyRoot in @(
        (Join-Path $env:APPDATA "Python"),
        (Join-Path $env:LOCALAPPDATA "Programs\Python")
    )) {
        if (Test-Path $pyRoot) {
            $found = Get-ChildItem -Path $pyRoot -Filter "pio.exe" -Recurse -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($found) { $candidates += $found.FullName }
        }
    }

    foreach ($path in $candidates) {
        if ($path -and (Test-Path $path)) {
            return @{ Type = "exe"; Path = $path }
        }
    }

    foreach ($pyCmd in @("py", "python")) {
        $py = Get-Command $pyCmd -ErrorAction SilentlyContinue
        if ($py) {
            & $py.Source -m platformio --version *> $null
            if ($LASTEXITCODE -eq 0) {
                return @{ Type = "module"; Path = $py.Source }
            }
        }
    }

    return $null
}

function Invoke-PlatformIO {
    param(
        [hashtable]$PioInfo,
        [string[]]$Arguments
    )
    $prevPref = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
        if ($PioInfo.Type -eq "module") {
            & $PioInfo.Path -m platformio @Arguments 2>&1 | Out-Host
        } else {
            & $PioInfo.Path @Arguments 2>&1 | Out-Host
        }
        $code = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevPref
    }
    return [int]$code
}

function Get-ConnectedEsp32Ports {
    # Match CP210x, CH340/CH341/CH9102, FTDI, and native Espressif USB CDC/JTAG.
    # Explicitly exclude Bluetooth virtual COM ports (BTHENUM) and disconnected entries.
    $usbIdsRegex = 'VID_(10C4&PID_(EA60|EA70|EA71)|1A86&PID_(7523|5523|55D4|55D3)|0403&PID_(6001|6010|6014|6015)|303A&PID_(1001|0002|1000))'

    $pnp = Get-PnpDevice -PresentOnly -Class Ports -ErrorAction SilentlyContinue |
        Where-Object {
            $_.Status -eq "OK" -and
            $_.InstanceId -notmatch "^BTHENUM" -and
            $_.InstanceId -match $usbIdsRegex -and
            $_.FriendlyName -match "\((COM\d+)\)"
        }

    $results = @()
    $seenPorts = @{}
    foreach ($dev in $pnp) {
        if ($dev.FriendlyName -match "\((COM\d+)\)") {
            $com = $matches[1].ToUpper()
            if (-not $seenPorts.ContainsKey($com)) {
                $seenPorts[$com] = $true
                $results += [PSCustomObject]@{
                    Port         = $com
                    FriendlyName = $dev.FriendlyName
                    InstanceId   = $dev.InstanceId
                    Manufacturer = $dev.Manufacturer
                }
            }
        }
    }
    return @($results | Sort-Object Port)
}

function Test-SerialPortAccessible {
    param([string]$ComPort)
    try {
        $sp = New-Object System.IO.Ports.SerialPort $ComPort, 115200
        $sp.Open()
        $sp.Close()
        $sp.Dispose()
        return @{ Accessible = $true; Error = "" }
    } catch {
        return @{ Accessible = $false; Error = $_.Exception.Message }
    }
}

function Stop-BlockingSerialMonitors {
    param([string]$ComPort)
    $stopped = @()
    $procs = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
        $_.CommandLine -and (
            $_.CommandLine -match "device\s+monitor" -or
            $_.CommandLine -match "serial\.tools\.miniterm"
        )
    }
    foreach ($p in $procs) {
        # Only stop monitor processes targeting this port or running generic pio monitor without explicit other port.
        if ($p.CommandLine -match $ComPort -or $p.CommandLine -notmatch "COM\d+") {
            try {
                Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop
                $stopped += "$($p.Name) (PID $($p.ProcessId))"
            } catch {
                Write-Warning "Could not close monitor PID $($p.ProcessId): $($_.Exception.Message)"
            }
        }
    }
    return $stopped
}

if (-not (Test-Path (Join-Path $PSScriptRoot "platformio.ini"))) {
    Write-Host "ERROR: platformio.ini was not found in: $PSScriptRoot" -ForegroundColor Red
    exit 1
}

$pio = Find-PlatformIO
if (-not $pio) {
    Write-Host "ERROR: PlatformIO CLI was not found on this PC." -ForegroundColor Red
    Write-Host "Install PlatformIO Core or VS Code PlatformIO extension, then retry." -ForegroundColor Yellow
    exit 1
}
Write-Host "[PIO] Using PlatformIO: $($pio.Path)" -ForegroundColor Cyan

Write-Host "[AUTO-DETECT] Scanning USB serial devices (CP210x, CH340/CH9102, FTDI, ESP32 USB CDC)..." -ForegroundColor Cyan
$devices = @(Get-ConnectedEsp32Ports)

if ($devices.Count -eq 0) {
    Write-Host ""
    Write-Host "ERROR: No connected ESP32 USB serial adapter was detected." -ForegroundColor Red
    Write-Host "Bluetooth virtual COM ports and disconnected adapters were ignored."
    Write-Host "Check that:"
    Write-Host "  1. The TTGO LoRa32 is connected with a USB data cable (not charge-only)."
    Write-Host "  2. The CP210x or CH340/CH9102 USB driver is installed."
    Write-Host "  3. Try another USB port or reconnect the board."
    exit 1
}

$selected = $null
if ($Port) {
    $selected = $devices | Where-Object { $_.Port -eq $Port.ToUpper() } | Select-Object -First 1
    if (-not $selected) {
        Write-Host "ERROR: Requested port $Port was not found among connected ESP32 adapters." -ForegroundColor Red
        $devices | Format-Table Port, FriendlyName, InstanceId -AutoSize
        exit 1
    }
} elseif ($devices.Count -eq 1) {
    $selected = $devices[0]
} else {
    Write-Host ""
    Write-Host "WARNING: Multiple USB serial boards detected:" -ForegroundColor Yellow
    for ($i = 0; $i -lt $devices.Count; $i++) {
        Write-Host ("  [{0}] {1} - {2} ({3})" -f ($i + 1), $devices[$i].Port, $devices[$i].FriendlyName, $devices[$i].InstanceId)
    }
    if ($NonInteractive) {
        Write-Host "ERROR: Multiple boards connected; refusing to guess which board to flash." -ForegroundColor Red
        exit 1
    }
    $choice = Read-Host "Enter board number (1-$($devices.Count)) or COM port (e.g. COM10), or press Enter to cancel"
    if (-not $choice) {
        Write-Host "Cancelled so the wrong board is not flashed." -ForegroundColor Yellow
        exit 1
    }
    if ($choice -match "^\d+$" -and [int]$choice -ge 1 -and [int]$choice -le $devices.Count) {
        $selected = $devices[[int]$choice - 1]
    } else {
        $selected = $devices | Where-Object { $_.Port -eq $choice.Trim().ToUpper() } | Select-Object -First 1
    }
    if (-not $selected) {
        Write-Host "ERROR: Invalid selection '$choice'." -ForegroundColor Red
        exit 1
    }
}

Write-Host "[AUTO-DETECT] Selected: $($selected.Port) | $($selected.FriendlyName) | $($selected.InstanceId)" -ForegroundColor Green

if ($Mode -eq "detect") {
    exit 0
}

$access = Test-SerialPortAccessible -ComPort $selected.Port
if (-not $access.Accessible) {
    Write-Host "[PORT-CHECK] $($selected.Port) is currently busy: $($access.Error)" -ForegroundColor Yellow
    $stopped = Stop-BlockingSerialMonitors -ComPort $selected.Port
    if ($stopped.Count -gt 0) {
        Write-Host "[PORT-CHECK] Closed serial monitor process(es): $($stopped -join ', ')" -ForegroundColor Yellow
        Start-Sleep -Milliseconds 600
        $access = Test-SerialPortAccessible -ComPort $selected.Port
    }
    if (-not $access.Accessible) {
        Write-Host "ERROR: $($selected.Port) is occupied by another application (e.g., Arduino Serial Monitor or PuTTY)." -ForegroundColor Red
        Write-Host "Close that application and retry." -ForegroundColor Yellow
        exit 1
    }
}
Write-Host "[PORT-CHECK] $($selected.Port) is accessible." -ForegroundColor Green

if ($Mode -eq "monitor") {
    Write-Host "[MONITOR] Opening $($selected.Port) at 115200 baud (Ctrl+C to exit)..." -ForegroundColor Cyan
    $code = Invoke-PlatformIO -PioInfo $pio -Arguments @("device", "monitor", "-p", $selected.Port, "-b", "115200")
    exit $code
}

Write-Host ""
Write-Host "[1/3] Building firmware ($Environment)..." -ForegroundColor Cyan
$rc = Invoke-PlatformIO -PioInfo $pio -Arguments @("run", "-e", $Environment)
if ($rc -ne 0) {
    Write-Host "ERROR: Build failed for $Environment (exit code $rc). Upload aborted." -ForegroundColor Red
    exit $rc
}

if (-not $NoErase) {
    Write-Host ""
    Write-Host "[2/3] Erasing flash on $($selected.Port)..." -ForegroundColor Cyan
    $rc = Invoke-PlatformIO -PioInfo $pio -Arguments @("run", "-e", $Environment, "-t", "erase", "--upload-port", $selected.Port)
    if ($rc -ne 0) {
        Write-Host "ERROR: Flash erase failed on $($selected.Port) (exit code $rc)." -ForegroundColor Red
        exit $rc
    }
} else {
    Write-Host "[2/3] Preserving NVS (-NoErase; Wi-Fi & device tokens kept)." -ForegroundColor Yellow
}

Write-Host ""
Write-Host "[3/3] Uploading $Environment firmware to $($selected.Port)..." -ForegroundColor Cyan
$rc = Invoke-PlatformIO -PioInfo $pio -Arguments @("run", "-e", $Environment, "-t", "upload", "--upload-port", $selected.Port)
if ($rc -ne 0) {
    Write-Host "ERROR: Upload failed on $($selected.Port) (exit code $rc)." -ForegroundColor Red
    exit $rc
}

Write-Host ""
Write-Host "============================================================" -ForegroundColor Green
Write-Host "SUCCESS: FIRMWARE INSTALLED ($Environment)" -ForegroundColor Green
Write-Host "Port:     $($selected.Port)" -ForegroundColor Green
Write-Host "Adapter:  $($selected.FriendlyName)" -ForegroundColor Green
Write-Host "============================================================" -ForegroundColor Green
exit 0
