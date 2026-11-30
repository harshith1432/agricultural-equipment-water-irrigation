# ESP32 TTGO LoRa32 — Irrigation Valve Controller

Target board: LILYGO TTGO LoRa32 V2.1 (1.6), SX1276/78 radio, 0.96" OLED, SMA antenna
(the 868 MHz-labeled antenna variant — correct for the IN865/EU868 ISM band).

The LoRa radio is **not used** by this firmware. Firebase needs a real internet
connection, so this device talks to the cloud over the board's built-in WiFi only.

## 1. How the loop closes

```
Mobile app                 Firestore (existing, unchanged)         ESP32
"Turn ON" click   ──────►  farms/{farmId}/plots/{plotId}.valve     │
                            .state = "OPEN"                        │
                                   ▲                        polls every 3s
                                   │                                ▼
                     valve.hardwareState   ◄──────── postValveAck(hardwareState)
                     valve.deviceOnline                            │
                     valve.lastDeviceAckAt                  getValveCommand()
                            (Cloud Functions,                      │
                             functions/valveDeviceBridge.js)        ▼
                                                            relay → 12V solenoid
```

The app already writes `valve.state` straight to Firestore — nothing in the
frontend needs to change. The ESP32 only ever talks to plain HTTPS Cloud
Functions, gated by per-device/per-fleet keys (same pattern as the existing
`ingestMqttTelemetry` function) — see section 4 for how that scales to many
devices without hardcoding anything per unit.

## 2. One-time cloud setup

1. `cd functions && cp .env.example .env` and set a real `ENROLLMENT_KEY` (any
   long random string). Keep `TELEMETRY_API_KEY` too if already in use.
2. `firebase deploy --only functions:registerDevice,functions:assignDevice,functions:getValveCommand,functions:postValveAck,functions:checkDeviceHeartbeats`
3. Copy the deployed HTTPS URLs from the CLI output into `secrets.h` (see below).
4. Make sure the target plot document (e.g. `farms/farm-valley-1/plots/plot-1`)
   exists with a `valve` map — the seed scripts in `scripts/` already create this.

## 3. Arduino IDE setup

- Board: **TTGO LoRa32-OLED V1** (Boards Manager: "esp32" by Espressif, select
  this board or a generic "ESP32 Dev Module" if it's not listed by name).
- Libraries (Library Manager): **WiFiManager** (by tzapu), **ArduinoJson**
  (Benoit Blanchon), and **U8g2** (by oliver, drives the onboard OLED status
  screen). `HTTPClient`, `WiFi`, `WiFiClientSecure`, and `Preferences` ship
  with the ESP32 core — nothing else needed.
- `cp secrets.h.example secrets.h` in this folder and fill in the three Cloud
  Function URLs and `ENROLLMENT_KEY`. These are **fleet-wide** constants —
  identical for every physical device, so this file only needs to be set up
  once, not per unit. `secrets.h` is gitignored.

## 4. Onboarding more ESP32 units (no hardcoding, no recompiling)

This is the same firmware `.bin` for every device — flash it as many times as
you want, onto as many boards as you want:

1. **Flash it.** Same build, same `secrets.h`, every time.
2. **Join WiFi.** On first boot (or after a factory reset) the device has no
   saved WiFi credentials, so it opens its own temporary access point named
   `ESP32-Valve-Setup-XXXX` (last 4 hex digits of its chip ID). Connect to it
   from your phone — a captive portal page pops up — pick the real site WiFi
   network and enter its password. The device saves this to flash and
   reconnects. Do this once per physical device, no code involved.
3. **Auto-register.** The device computes its own ID from its chip's MAC
   address and calls `registerDevice`. The backend creates a
   `devices/{deviceId}` Firestore doc with `status: "UNASSIGNED"` and hands
   back a unique secret token, which the device saves to flash. The valve
   stays forced `CLOSED` — an unassigned device can never actuate anything.
4. **Claim it.** Open the `devices` collection in the Firebase console, find
   the new `UNASSIGNED` doc, and set:
   ```json
   { "status": "ASSIGNED", "farmId": "farm-valley-1", "plotId": "plot-2" }
   ```
   (Also mirror `valve.deviceId` onto that plot doc, or just call
   `assignDevice` with an admin Firebase ID token to do both atomically —
   handy once you wire a button for it in the admin dashboard.)
5. **Done.** From its very next poll, that device starts receiving real
   commands for that plot. Reassigning it to a different plot later, or
   swapping which physical unit serves a plot, is the same one-field edit —
   never a reflash.

Security notes on this scheme:
- `ENROLLMENT_KEY` is shared across the whole fleet, but it is low-privilege —
  it can only create a dormant, unassigned device record. It cannot open or
  close any valve.
- Each device's `authToken` (used for `getValveCommand`/`postValveAck`) is
  unique per unit and issued by the server, never typed in or shared. A
  compromised device can only affect the one plot it's assigned to.
- Deleting a `devices/{deviceId}` doc (or clearing its `authToken`) instantly
  revokes that one device without affecting the rest of the fleet.

## 5. Bring-up phases (set `TEST_PHASE` at the top of the `.ino`)

| Phase | `TEST_PHASE` | Wiring | What it proves |
|---|---|---|---|
| 0 | `0` | None — uses the onboard LED (GPIO2) | WiFi, HTTPS, Cloud Functions, and Firestore read/write all work end-to-end |
| 1 | `1` | External LED on GPIO13 (breadboard) | The exact GPIO you'll use for the relay is good, independent of the relay hardware |
| 2 | `2` | Relay module on GPIO13 | Full end-to-end: app click → real 12V solenoid valve |

Test each phase by changing `valve.state` directly in the Firebase console first
(Firestore → farms → your farm → plots → your plot → `valve.state`: `"OPEN"` /
`"CLOSED"`), **then** by clicking the button in the mobile app, to isolate
hardware bugs from app-wiring bugs.

### Phase 0/1 wiring (LED test)

```
GPIO13 ── 220Ω resistor ── LED anode (+)
LED cathode (-) ── GND
```

### Phase 2 wiring (relay + 12V solenoid)

The relay electrically isolates the 12V valve circuit from the ESP32 — the
valve's 12V supply never touches the board.

| From | To | Notes |
|---|---|---|
| TTGO `GPIO13` | Relay module `IN` | Most cheap single-channel relay modules are **active-LOW** (default assumed in code — flip `ACTIVE_LOW_OUTPUT` to `0` if yours is active-HIGH) |
| TTGO `GND` | Relay module `GND` | Required — shared ground is what makes the signal work |
| TTGO `5V` (or a separate 5V supply) | Relay module `VCC` | Relay coil draws ~70-100 mA |
| 12V supply `(+)` | Relay `COM` | Separate bench/field 12V supply — not from the ESP32 |
| Relay `NO` (normally open) | Solenoid valve wire 1 | — |
| Solenoid valve wire 2 | 12V supply `(−)` | Completes the valve circuit |

If your relay module is a bare relay with no driver PCB (no optocoupler/flyback
diode onboard), add a 1N5408 diode across the solenoid terminals, band toward
+12V, to absorb the inductive kick when it switches off. Most pre-built
modules already include this.

## 6. Board pinout reference (TTGO LoRa32 V2.1/1.6)

Reserved — do not reuse for the relay:

| Function | Pins |
|---|---|
| LoRa SX1276 SPI/IRQ | GPIO5, 18, 19, 27, 14, 26 |
| OLED (I2C + reset) | GPIO21, 22, 16 |
| Boot strapping | GPIO0, 2, 12, 15 (GPIO2 is reused *temporarily* for the Phase 0 onboard-LED test only) |
| Input-only | GPIO34–39 |

Free/safe for the relay signal: **GPIO13** (used above), or GPIO25/32/33 as
alternatives.

## 7. Safety notes

- The firmware always boots into `CLOSED` before WiFi even connects.
- If the device loses contact with the backend for more than 5 minutes while
  the valve is open, it force-closes locally (`FAILSAFE_TIMEOUT_MS` in the
  `.ino`) — mirrors the server-side `scheduledFailsafeCheck` in
  `functions/valveController.js`, but needed locally too since the board can
  be offline.
- `client.setInsecure()` skips TLS certificate validation — fine for bench
  testing, but pin Google's root CA (or use `WiFiClientSecure::setCACert`)
  before any real field deployment.
- Device identity is derived automatically (chip MAC), never typed into
  `secrets.h` — see section 4 for the full fleet onboarding/security model.
