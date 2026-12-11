# ESP32 TTGO LoRa32 — Persistent Secure WebSocket Irrigation Valve Controller

Target board: **LILYGO TTGO LoRa32 V2.1 (1.6)**, 0.96" SSD1306 OLED, GPIO13 active-low relay module driving one 12V solenoid valve.

**Hardware Model:** `ONE ESP32 = ONE WATER VALVE` (`ESP32_001` → Valve 1, `ESP32_002` → Valve 2, etc.).
Continuous HTTP command polling (`GET /api/devices/command` every 2–3s) and external MQTT brokers have been **completely removed**. Each ESP32 maintains one persistent TLS-verified WebSocket connection (`wss://<domain>/ws/device`) directly with the existing AgriSpectra Express backend.

---

## 1. End-to-End Architecture

```
AgriSpectra Mobile / Admin App
   │  POST /api/farms/{farmId}/plots/{plotId}/valve  (or /api/admin/.../valve)
   ▼
Express Backend (backend/server.js) + Cloud Firestore
   │  Validates user auth + farm membership + online WS presence
   ▼
DeviceWsManager (/ws/device)
   │  Routes targeted VALVE_COMMAND exclusively to paired device_id
   ▼
ESP32 Persistent WSS Client
   │  Validates device_id, command_id, ON/OFF action, expires_at, duplicate cache
   ▼
GPIO13 Relay → 12V Solenoid Water Valve
   │
   └─► Immediate COMMAND_ACK ──► Backend ──► Firestore ──► Real-Time UI (/ws/client & SSE)
```

---

## 2. Backend Prerequisites

1. Configure `backend/.env` with Firebase credentials (`FIREBASE_PROJECT_ID`, `FIREBASE_DATABASE_ID`, `FIREBASE_SERVICE_ACCOUNT`) and `ENROLLMENT_KEY` (used once during initial provisioning).
2. If running multiple Node worker instances, configure `REDIS_URL` so WebSocket device routing & ACKs coordinate across workers (single-instance deployments work cleanly with `REDIS_URL` unset).

---

## 3. Firmware Build Setup (PlatformIO or Arduino IDE)

### Option A: PlatformIO (Recommended — included `platformio.ini`)
```bash
cd firmware/ESP32_TTGO_LoRa32_IrrigationValve
cp secrets.h.example secrets.h
# Edit secrets.h with your Render domain & ENROLLMENT_KEY
pio run
pio run -t upload
```

### Option B: Arduino IDE
- Board: **TTGO LoRa32-OLED** (`esp32` by Espressif)
- Libraries (Library Manager):
  - **WebSockets** (by Markus Sattler / `links2004/WebSockets`)
  - **ArduinoJson** (by Benoit Blanchon, v7+)
  - **U8g2** (by oliver)
  - **WiFiManager** (by tzapu)
- Copy `secrets.h.example` → `secrets.h` (gitignored) and keep `root_ca_certs.h` in the sketch directory.

---

## 4. Onboarding & Security Guarantees

1. **TLS Verification (No `setInsecure()`):** Root CAs in `root_ca_certs.h` (`ISRG Root X1`, `GTS Root R1`, `GTS Root R4`) verify Render / Cloud TLS certificates cleanly. Override `WS_ROOT_CA_PEM` in `secrets.h` for custom enterprise CAs.
2. **Unique Per-Device Credentials (Never MAC-only):** On first boot, the device generates a unique `device_id` (or reads `DEVICE_ID_OVERRIDE`) and enrolls once over HTTPS (`POST /api/devices/register`) to obtain a server-generated `device_token`. The backend stores only `device_token_hash` (SHA-256).
3. **Captive Portal Wi-Fi Setup:** On first boot without Wi-Fi credentials, connect to AP `ESP32-Valve-XXXX` and select your site Wi-Fi. Hold the `BOOT` button (`GPIO0`) for 3s on reset to factory-wipe Wi-Fi + NVS credentials.
4. **Claim & Pair in Admin Console:** Assign the `UNASSIGNED` ESP32 unit to a specific farm & plot valve (`1 ESP32 = 1 Valve`) in the Admin Fleet view.
5. **Reconnection & Fail-Safe Policy:**
   - Cold boot & credential revocation always latch the relay **OFF**.
   - Disconnects trigger exponential backoff with random jitter (`1s` → `30s` + random jitter).
   - On reconnect, the ESP32 sends `DEVICE_REGISTER` with its actual `reported_state` and **never blindly re-opens a valve** from an expired or obsolete command.
   - A circular 24-entry `command_id` ring buffer rejects duplicate deliveries idempotently.

---

## 5. Bench Bring-Up Phases (`TEST_PHASE`)

| `TEST_PHASE` | Pin / Polarity | Purpose |
|---|---|---|
| `0` | `GPIO2` active-high | Onboard LED smoke test (Wi-Fi + WSS + auth + `VALVE_COMMAND` without external relay) |
| `1` | `GPIO13` active-high | External breadboard LED verification on the relay pin |
| `2` | `GPIO13` active-low | Full production relay module + 12V solenoid valve control |
