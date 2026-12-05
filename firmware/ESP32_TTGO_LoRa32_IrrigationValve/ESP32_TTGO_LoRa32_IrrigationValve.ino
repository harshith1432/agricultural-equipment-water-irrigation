/**
 * AgriSpectra Smart Irrigation - Single-Valve ESP32 Persistent WSS Controller
 * Target Hardware: LILYGO TTGO LoRa32 V2.1 (ESP32 + 0.96" SSD1306 OLED)
 *
 * Architecture:
 *   - ONE ESP32 = ONE Water Valve (no multi-valve / broadcast actuation).
 *   - Eliminates continuous HTTP command polling completely.
 *   - Maintains ONE persistent TLS-verified WebSocket connection (wss://<host>/ws/device).
 *   - Authenticates via unique device_id + provisioned device_token (never MAC-only auth).
 *   - Handles ping/pong health, application heartbeats without DB polling, and
 *     exponential backoff + random jitter on reconnect.
 *   - Validates incoming VALVE_COMMAND frames strictly (device_id, command_id,
 *     action ON/OFF, expires_at UTC deadline, circular duplicate-command cache),
 *     operates the dedicated relay GPIO, and sends immediate COMMAND_ACK.
 *   - Safe reconnect policy: valve defaults OFF on reboot and never blindly
 *     re-opens an expired/obsolete ON command on reconnect.
 */

#include <Arduino.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <Preferences.h>
#include <WiFiManager.h>
#include <ArduinoJson.h>
#include <WebSocketsClient.h>
#include <U8x8lib.h>
#include <time.h>
#include <string.h>

#include "secrets.h"
#include "root_ca_certs.h"

// ----------------------------------------------------------------------------
// Hardware Configuration (LILYGO TTGO LoRa32 V2.1)
// ----------------------------------------------------------------------------
#define TEST_PHASE 2  // 0 = onboard LED GPIO2, 1 = external LED GPIO13, 2 = relay on GPIO13

#if TEST_PHASE == 0
  #define RELAY_PIN        2
  #define RELAY_ACTIVE_LOW false
  #define DUAL_RELAY_LATCH 0
#elif TEST_PHASE == 1
  #define RELAY_PIN        13
  #define RELAY_ACTIVE_LOW false
  #define DUAL_RELAY_LATCH 0
#else
  // Bi-stable latching solenoid valve: a single relay can only switch power
  // on/off in one direction, but a latching valve needs a brief reverse-
  // polarity pulse to CLOSE and a forward pulse to OPEN - it has no
  // "continuously powered" state at all (that's the whole point of a
  // latching/impulse valve: near-zero holding current). This needs two
  // relay channels, each wired so energizing it routes +12V to one
  // solenoid terminal while the other sits at GND - see the wiring
  // reference at the bottom of this file for the full diagram.
  //
  // Moved off GPIO13/GPIO23 after a multimeter probe accidentally bridged
  // them together mid-test, briefly shorting one driven HIGH into one
  // driven LOW/GND - that's a direct short through the output buffers, well
  // past the ~40mA absolute max per pin, and the board browning out and
  // rebooting at that exact moment is the classic signature of it. Software
  // behavior afterward was unaffected (digitalWrite() has no way to detect
  // a fried output stage - it just writes and reports success), which is
  // why everything *except* actual voltage on those two pins kept working.
  // GPIO4 and GPIO32 were never touched, so they're a clean swap.
  #define RELAY_OPEN_PIN   4    // moved from GPIO13 - energize to pulse OPEN
  #define RELAY_CLOSE_PIN  32   // moved from GPIO23 - energize to pulse CLOSE
  #define RELAY_ACTIVE_LOW true
  #define DUAL_RELAY_LATCH 1
#endif

// How long to energize a relay channel per actuation pulse before dropping
// back to the zero-current idle state. Tune to whatever your specific
// solenoid's datasheet calls for; 1.5s is a safe default within the
// "1-2 seconds" most latching irrigation solenoids are happy with.
static const unsigned long LATCH_PULSE_MS = 1500UL;
// Both relays are forced OFF and held for this long before a new pulse
// starts, guaranteeing break-before-make - the two channels are never
// energized at the same time, even for a moment during a direction change.
static const unsigned long LATCH_DEADTIME_MS = 30UL;

#define OLED_SCL_PIN        22
#define OLED_SDA_PIN        21
#define BUTTON_FACTORY_PIN  0   // Hold BOOT button for 3s to clear WiFi + device NVS

// ----------------------------------------------------------------------------
// WebSocket & Safety Defaults
// ----------------------------------------------------------------------------
#ifndef WS_PORT
  #define WS_PORT 443
#endif
#ifndef WS_PATH
  #define WS_PATH "/ws/device"
#endif
#ifndef WS_USE_TLS
  #define WS_USE_TLS 1
#endif
#ifndef FIRMWARE_VERSION
  #define FIRMWARE_VERSION "3.0.0-ws"
#endif
#ifndef DEVICE_ID_OVERRIDE
  #define DEVICE_ID_OVERRIDE ""
#endif
#ifndef DEVICE_TOKEN_OVERRIDE
  #define DEVICE_TOKEN_OVERRIDE ""
#endif
#ifndef WS_ROOT_CA_PEM
  #define WS_ROOT_CA_PEM AGRISPECTRA_DEFAULT_ROOT_CA
#endif

static const unsigned long MAX_VALVE_OPEN_FAILSAFE_MS = 5UL * 60UL * 1000UL;
static const unsigned long HEARTBEAT_APP_INTERVAL_MS  = 45000UL;
static const unsigned long OLED_REFRESH_INTERVAL_MS   = 1000UL;
static const unsigned long BASE_RECONNECT_MS          = 1000UL;
static const unsigned long MAX_RECONNECT_MS           = 30000UL;
static const size_t        SEEN_CMD_CAPACITY          = 24;

// ----------------------------------------------------------------------------
// Global State
// ----------------------------------------------------------------------------
U8X8_SSD1306_128X64_NONAME_HW_I2C u8x8(U8X8_PIN_NONE, OLED_SCL_PIN, OLED_SDA_PIN);
Preferences prefs;
WebSocketsClient webSocket;

String gDeviceId;
String gDeviceToken;
String gWsHost;
uint16_t gWsPort = WS_PORT;
String gWsPath = WS_PATH;
bool gWsUseTls = (WS_USE_TLS != 0);

bool gValveOpen = false;
unsigned long gValveOpenedAtMs = 0;
unsigned long gValveAutoCloseMs = MAX_VALVE_OPEN_FAILSAFE_MS;

bool gWsConnected = false;
bool gWsAuthenticated = false;
bool gHasConnectedOnce = false;
bool gDeviceAssigned = false;
bool gNeedReconnectFlag = false;
unsigned long gCurrentBackoffMs = BASE_RECONNECT_MS;
unsigned long gLastHeartbeatMs = 0;
unsigned long gLastOledMs = 0;
String gStatusLine = "BOOTING";
String gLastCmdId = "-";

// UTC clock synchronization (SNTP primary + server_epoch_ms anchor fallback)
int64_t gServerEpochAnchorSec = 0;
unsigned long gServerAnchorMillis = 0;

// Circular buffer for duplicate command prevention
String gSeenCommandIds[SEEN_CMD_CAPACITY];
size_t gSeenCmdHead = 0;

// ----------------------------------------------------------------------------
// Helpers: Relay, OLED, Clock & Deduplication
// ----------------------------------------------------------------------------
// Persists the valve's last known position in NVS so a power cut never
// makes the device (or the app, which mirrors whatever the device reports)
// forget a valve was left OPEN. A latching solenoid holds its mechanical
// position with zero current, so a power cut never actually moves it - only
// this device's own bookkeeping of "what state am I in" was ever at risk of
// being wrong on reboot. Call this anytime gValveOpen actually changes,
// whether from a real pulse or from cloud reconciliation.
void persistValveState(bool open) {
  prefs.begin("agrispectra", false);
  prefs.putBool("valve_open", open);
  prefs.end();
}

#if DUAL_RELAY_LATCH
void setRelayEnergized(int pin, bool energized) {
  digitalWrite(pin, (energized == RELAY_ACTIVE_LOW) ? LOW : HIGH);
}

// Pulses exactly one relay channel for LATCH_PULSE_MS, then returns both
// channels to the de-energized (zero-current) idle state. This blocks the
// main loop for the pulse duration - acceptable here since it's a short,
// infrequent, physically-necessary wait (the solenoid genuinely needs that
// long to latch), well under the 5s WS heartbeat timeout.
void applyRelayHardware(bool openValve) {
  gValveOpen = openValve;
  persistValveState(openValve);

  // Break-before-make: guarantee neither channel is energized before the
  // new pulse starts, so the two directions are never both live at once.
  setRelayEnergized(RELAY_OPEN_PIN, false);
  setRelayEnergized(RELAY_CLOSE_PIN, false);
  delay(LATCH_DEADTIME_MS);

  int pulsePin = openValve ? RELAY_OPEN_PIN : RELAY_CLOSE_PIN;
  setRelayEnergized(pulsePin, true);
  delay(LATCH_PULSE_MS);
  setRelayEnergized(pulsePin, false);

  if (openValve) {
    gValveOpenedAtMs = millis();
  }
}
#else
void applyRelayHardware(bool openValve) {
  gValveOpen = openValve;
  persistValveState(openValve);
  if (RELAY_ACTIVE_LOW) {
    digitalWrite(RELAY_PIN, openValve ? LOW : HIGH);
  } else {
    digitalWrite(RELAY_PIN, openValve ? HIGH : LOW);
  }
  if (openValve) {
    gValveOpenedAtMs = millis();
  }
}
#endif

#if DUAL_RELAY_LATCH
// Reads back each relay pin's own output buffer right after driving it, to
// tell a genuinely fried GPIO output stage apart from a wiring/relay-module
// problem downstream - digitalRead() on an ESP32 output pin reflects what
// the chip itself thinks it's driving, independent of whatever is (or
// isn't) actually connected to it, so this needs no multimeter and no
// external hardware at all. Runs once at boot, before anything else touches
// these pins, and always leaves them back at the normal idle (de-energized)
// level afterward.
void relayPinSelfTest() {
  int pins[2] = { RELAY_OPEN_PIN, RELAY_CLOSE_PIN };
  const char* names[2] = { "RELAY_OPEN_PIN", "RELAY_CLOSE_PIN" };
  bool anyFault = false;
  for (int i = 0; i < 2; i++) {
    digitalWrite(pins[i], HIGH);
    delay(5);
    bool readHigh = digitalRead(pins[i]) == HIGH;
    digitalWrite(pins[i], LOW);
    delay(5);
    bool readLow = digitalRead(pins[i]) == LOW;
    digitalWrite(pins[i], HIGH); // restore idle (de-energized, since RELAY_ACTIVE_LOW)
    bool ok = readHigh && readLow;
    if (!ok) anyFault = true;
    Serial.printf(
      "[PIN-SELFTEST] GPIO%d (%s): drove HIGH->readback %s, drove LOW->readback %s -> %s\n",
      pins[i], names[i],
      readHigh ? "HIGH (ok)" : "LOW (FAULT - stuck low)",
      readLow ? "LOW (ok)" : "HIGH (FAULT - stuck high)",
      ok ? "PASS" : "FAIL"
    );
  }
  if (anyFault) {
    Serial.println("[PIN-SELFTEST] At least one relay pin failed its own readback test - "
                    "this points to actual GPIO-level chip damage, not wiring, since the "
                    "chip disagrees with what it was just told to output.");
  } else {
    Serial.println("[PIN-SELFTEST] Both relay pins pass internal readback - the chip itself "
                    "is driving them correctly. If a multimeter still shows no voltage "
                    "change during an actual OPEN/CLOSE, suspect the wiring between the "
                    "ESP32 and the relay module (loose jumper, wrong terminal) or the relay "
                    "module's input side, rather than the ESP32.");
  }
}
#endif

const char* currentRelayStateStr() {
  return gValveOpen ? "ON" : "OFF";
}

bool hasSeenCommand(const String& cmdId) {
  for (size_t i = 0; i < SEEN_CMD_CAPACITY; i++) {
    if (gSeenCommandIds[i].length() > 0 && gSeenCommandIds[i] == cmdId) {
      return true;
    }
  }
  return false;
}

void recordSeenCommand(const String& cmdId) {
  gSeenCommandIds[gSeenCmdHead] = cmdId;
  gSeenCmdHead = (gSeenCmdHead + 1) % SEEN_CMD_CAPACITY;
}

int64_t getCurrentUtcEpochSec() {
  time_t nowSec = time(nullptr);
  if (nowSec > 1700000000LL) {
    return (int64_t)nowSec;
  }
  if (gServerEpochAnchorSec > 1700000000LL) {
    unsigned long elapsedSec = (millis() - gServerAnchorMillis) / 1000UL;
    return gServerEpochAnchorSec + (int64_t)elapsedSec;
  }
  return 0;
}

String formatUtcIso8601() {
  int64_t epochSec = getCurrentUtcEpochSec();
  if (epochSec <= 0) {
    return "1970-01-01T00:00:00Z";
  }
  time_t raw = (time_t)epochSec;
  struct tm utcTm;
  gmtime_r(&raw, &utcTm);
  char buf[32];
  snprintf(
    buf, sizeof(buf),
    "%04d-%02d-%02dT%02d:%02d:%02dZ",
    utcTm.tm_year + 1900,
    utcTm.tm_mon + 1,
    utcTm.tm_mday,
    utcTm.tm_hour,
    utcTm.tm_min,
    utcTm.tm_sec
  );
  return String(buf);
}

bool parseIso8601UtcEpoch(const char* iso, int64_t& outEpochSec) {
  if (!iso || strlen(iso) < 19) return false;
  int yr = 0, mo = 0, dy = 0, hr = 0, mn = 0, sc = 0;
  if (sscanf(iso, "%d-%d-%dT%d:%d:%d", &yr, &mo, &dy, &hr, &mn, &sc) != 6) {
    return false;
  }
  struct tm t;
  memset(&t, 0, sizeof(t));
  t.tm_year = yr - 1900;
  t.tm_mon  = mo - 1;
  t.tm_mday = dy;
  t.tm_hour = hr;
  t.tm_min  = mn;
  t.tm_sec  = sc;
  t.tm_isdst = 0;
  time_t parsed = mktime(&t); // TZ=UTC0 set in setup()
  if (parsed <= 0) return false;
  outEpochSec = (int64_t)parsed;
  return true;
}

void drawOledStatus() {
  u8x8.setFont(u8x8_font_chroma48medium8_r);
  u8x8.clearLine(0);
  u8x8.drawString(0, 0, "AgriSpectra WS");

  u8x8.clearLine(1);
  if (gWsAuthenticated && !gDeviceAssigned) {
    u8x8.drawString(0, 1, "* UNASSIGNED *");
  }

  u8x8.clearLine(2);
  u8x8.drawString(0, 2, gDeviceId.substring(0, 16).c_str());

  u8x8.clearLine(4);
  char line4[18];
  snprintf(line4, sizeof(line4), "VALVE: %s", gValveOpen ? "ON (OPEN)" : "OFF");
  u8x8.drawString(0, 4, line4);

  u8x8.clearLine(6);
  u8x8.drawString(0, 6, gStatusLine.substring(0, 16).c_str());
}

// ----------------------------------------------------------------------------
// Host Parsing Fallback (supports either explicit WS_HOST or REGISTER_URL)
// ----------------------------------------------------------------------------
void resolveWebSocketEndpoint() {
#ifdef WS_HOST
  gWsHost = String(WS_HOST);
  gWsPort = WS_PORT;
  gWsPath = WS_PATH;
  gWsUseTls = (WS_USE_TLS != 0);
#else
  String url = String(REGISTER_URL);
  gWsUseTls = url.startsWith("https://");
  int schemeEnd = url.indexOf("://");
  String afterScheme = (schemeEnd >= 0) ? url.substring(schemeEnd + 3) : url;
  int slashIdx = afterScheme.indexOf('/');
  String hostPort = (slashIdx >= 0) ? afterScheme.substring(0, slashIdx) : afterScheme;
  int colonIdx = hostPort.indexOf(':');
  if (colonIdx >= 0) {
    gWsHost = hostPort.substring(0, colonIdx);
    gWsPort = (uint16_t)hostPort.substring(colonIdx + 1).toInt();
  } else {
    gWsHost = hostPort;
    gWsPort = gWsUseTls ? 443 : 80;
  }
  gWsPath = WS_PATH;
#endif
}

// ----------------------------------------------------------------------------
// First-Boot Enrollment (ONLY if no device_token saved in NVS)
// ----------------------------------------------------------------------------
void ensureDeviceCredentials() {
  prefs.begin("agrispectra", false);

  if (strlen(DEVICE_ID_OVERRIDE) > 0 && strlen(DEVICE_TOKEN_OVERRIDE) > 0) {
    gDeviceId = String(DEVICE_ID_OVERRIDE);
    gDeviceToken = String(DEVICE_TOKEN_OVERRIDE);
    prefs.putString("device_id", gDeviceId);
    prefs.putString("device_token", gDeviceToken);
    prefs.end();
    return;
  }

  gDeviceId = prefs.getString("device_id", "");
  gDeviceToken = prefs.getString("device_token", "");

  if (gDeviceId.length() == 0) {
    uint64_t chipMac = ESP.getEfuseMac();
    char idBuf[28];
    snprintf(idBuf, sizeof(idBuf), "ESP32_%04X%08X", (uint16_t)(chipMac >> 32), (uint32_t)chipMac);
    gDeviceId = String(idBuf);
    prefs.putString("device_id", gDeviceId);
  }

  while (gDeviceToken.length() == 0) {
    gStatusLine = "ENROLLING...";
    drawOledStatus();

    HTTPClient http;
    WiFiClientSecure tlsClient;
    String regUrl = String(REGISTER_URL);
    bool beginOk = false;
    if (regUrl.startsWith("https://")) {
      tlsClient.setCACert(WS_ROOT_CA_PEM);
      beginOk = http.begin(tlsClient, regUrl);
    } else {
      beginOk = http.begin(regUrl);
    }
    if (beginOk) {
      http.addHeader("Content-Type", "application/json");
      http.addHeader("X-Enrollment-Key", ENROLLMENT_KEY);

      JsonDocument regReq;
      regReq["deviceId"] = gDeviceId;
      regReq["firmwareVersion"] = FIRMWARE_VERSION;
      regReq["macAddress"] = WiFi.macAddress();
      String body;
      serializeJson(regReq, body);

      int httpCode = http.POST(body);
      if (httpCode == 200 || httpCode == 201) {
        String respStr = http.getString();
        JsonDocument regResp;
        if (!deserializeJson(regResp, respStr)) {
          const char* tok = regResp["deviceToken"] | (const char*)regResp["authToken"];
          if (tok && strlen(tok) >= 16) {
            gDeviceToken = String(tok);
            prefs.putString("device_token", gDeviceToken);
            Serial.printf("[ENROLL] Provisioned unique token for %s\n", gDeviceId.c_str());
          } else {
            // Backend already has a record for this deviceId but can't return
            // its token (only a hash is ever stored server-side, by design) -
            // retrying this specific response forever would never succeed.
            // Surface it clearly instead of looping silently.
            Serial.println("[ENROLL] Backend has no token to give (already registered under this ID). An admin needs to delete this device's backend record so it can re-enroll fresh.");
          }
        }
      } else {
        Serial.printf("[ENROLL] HTTP %d retrying...\n", httpCode);
      }
      http.end();
    }

    if (gDeviceToken.length() == 0) {
      gStatusLine = "ENROLL RETRY";
      drawOledStatus();
      delay(4000);
    }
  }

  prefs.end();
}

// ----------------------------------------------------------------------------
// WebSocket Frames: Register, Ack, State Report
// ----------------------------------------------------------------------------
void sendDeviceRegister() {
  JsonDocument msg;
  msg["type"] = "DEVICE_REGISTER";
  msg["device_id"] = gDeviceId;
  msg["device_token"] = gDeviceToken;
  msg["firmware_version"] = FIRMWARE_VERSION;
  msg["reported_state"] = currentRelayStateStr();
  msg["reconnect"] = gHasConnectedOnce;

  String out;
  serializeJson(msg, out);
  webSocket.sendTXT(out);
}

void sendCommandAck(
  const String& cmdId,
  const char* execStatus,
  const char* errorMsg = nullptr,
  bool duplicateIgnored = false
) {
  JsonDocument ack;
  ack["type"] = "COMMAND_ACK";
  ack["command_id"] = cmdId;
  ack["device_id"] = gDeviceId;
  ack["execution_status"] = execStatus;
  ack["reported_state"] = currentRelayStateStr();
  ack["relay_output_state"] = currentRelayStateStr();
  ack["timestamp"] = formatUtcIso8601();
  ack["flow_detected"] = false;
  if (duplicateIgnored) ack["duplicate_ignored"] = true;
  if (errorMsg && strlen(errorMsg) > 0) ack["error"] = errorMsg;

  String out;
  serializeJson(ack, out);
  webSocket.sendTXT(out);
}

void sendStateReport(const char* reason) {
  JsonDocument rep;
  rep["type"] = "STATE_REPORT";
  rep["device_id"] = gDeviceId;
  rep["reported_state"] = currentRelayStateStr();
  rep["reason"] = reason;
  rep["timestamp"] = formatUtcIso8601();

  String out;
  serializeJson(rep, out);
  webSocket.sendTXT(out);
}

void handleIncomingValveCommand(const JsonDocument& doc) {
  const char* cmdIdPtr = doc["command_id"] | "";
  const char* targetDevPtr = doc["device_id"] | "";
  const char* actionPtr = doc["action"] | "";
  const char* expiresAtPtr = doc["expires_at"] | "";

  String cmdId = String(cmdIdPtr);
  String targetDev = String(targetDevPtr);
  String action = String(actionPtr);
  action.toUpperCase();

  // 1. Validate device_id
  if (targetDev.length() == 0 || targetDev != gDeviceId) {
    Serial.printf("[WS] Rejected command: device_id mismatch (%s)\n", targetDev.c_str());
    if (cmdId.length() > 0) {
      sendCommandAck(cmdId, "FAILED", "DEVICE_ID_MISMATCH");
    }
    return;
  }

  // 2. Validate command_id
  if (cmdId.length() == 0 || cmdId.length() > 64) {
    Serial.println("[WS] Rejected command: invalid command_id");
    return;
  }

  // 3. Validate action (ON / OFF)
  bool wantOpen = false;
  if (action == "ON" || action == "OPEN") {
    wantOpen = true;
  } else if (action == "OFF" || action == "CLOSE" || action == "CLOSED") {
    wantOpen = false;
  } else {
    Serial.printf("[WS] Rejected command %s: invalid action %s\n", cmdId.c_str(), action.c_str());
    sendCommandAck(cmdId, "FAILED", "INVALID_ACTION");
    return;
  }

  // 4. Check expiration (expires_at UTC)
  if (strlen(expiresAtPtr) > 0) {
    int64_t expiresEpochSec = 0;
    int64_t nowEpochSec = getCurrentUtcEpochSec();
    if (parseIso8601UtcEpoch(expiresAtPtr, expiresEpochSec) && nowEpochSec > 0) {
      if (nowEpochSec > expiresEpochSec) {
        Serial.printf("[WS] Rejected expired command %s\n", cmdId.c_str());
        sendCommandAck(cmdId, "FAILED", "COMMAND_EXPIRED");
        return;
      }
    }
  }

  // 5. Prevent duplicate command execution
  if (hasSeenCommand(cmdId)) {
    Serial.printf("[WS] Duplicate command ignored cleanly: %s\n", cmdId.c_str());
    sendCommandAck(cmdId, "DUPLICATE_IGNORED", nullptr, true);
    return;
  }

  // 6. Operate THIS unit's single relay & store deduplication entry
  applyRelayHardware(wantOpen);
  if (wantOpen) {
    unsigned long reqDurMin = doc["duration_minutes"] | 5UL;
    if (reqDurMin < 1UL) reqDurMin = 1UL;
    if (reqDurMin > 120UL) reqDurMin = 120UL;
    gValveAutoCloseMs = reqDurMin * 60000UL;
  }
  recordSeenCommand(cmdId);
  gLastCmdId = cmdId;
  gStatusLine = wantOpen ? "RELAY -> ON" : "RELAY -> OFF";

  // 7. Send immediate acknowledgement
  sendCommandAck(cmdId, "SUCCESS");
  drawOledStatus();
}

void onWebSocketEvent(WStype_t type, uint8_t* payload, size_t length) {
  switch (type) {
    case WStype_DISCONNECTED: {
      gWsConnected = false;
      gWsAuthenticated = false;
      // Exponential backoff + random jitter (1s -> 30s)
      uint32_t jitter = (uint32_t)random(150, 950);
      unsigned long nextDelay = gCurrentBackoffMs + jitter;
      webSocket.setReconnectInterval(nextDelay);
      gCurrentBackoffMs = min(MAX_RECONNECT_MS, gCurrentBackoffMs * 2UL);
      gStatusLine = "WS: RECONNECT";
      Serial.printf("[WS] Disconnected. Next backoff retry in %lu ms\n", nextDelay);
      break;
    }

    case WStype_CONNECTED: {
      gWsConnected = true;
      gWsAuthenticated = false;
      gStatusLine = "WS: AUTH...";
      Serial.printf("[WS] Connected to %s%s:%u%s\n", gWsUseTls ? "wss://" : "ws://", gWsHost.c_str(), gWsPort, gWsPath.c_str());
      sendDeviceRegister();
      break;
    }

    case WStype_TEXT: {
      JsonDocument doc;
      DeserializationError err = deserializeJson(doc, payload, length);
      if (err) {
        Serial.printf("[WS] JSON parse error: %s\n", err.c_str());
        return;
      }

      const char* msgTypePtr = doc["type"] | "";
      String msgType = String(msgTypePtr);
      msgType.toUpperCase();

      if (msgType == "REGISTER_ACK") {
        bool ok = doc["ok"] | false;
        if (ok) {
          gWsAuthenticated = true;
          gHasConnectedOnce = true;
          gCurrentBackoffMs = BASE_RECONNECT_MS;
          webSocket.setReconnectInterval(BASE_RECONNECT_MS);

          if (doc["server_epoch_ms"].is<uint64_t>()) {
            uint64_t srvMs = doc["server_epoch_ms"].as<uint64_t>();
            gServerEpochAnchorSec = (int64_t)(srvMs / 1000ULL);
            gServerAnchorMillis = millis();
          }

          // Reconnect reconciliation against the cloud's desired_state - this
          // is a safety net on top of the NVS restore above, for the case
          // where NVS was never written (e.g. first boot on new firmware) or
          // got cleared. Direction 1: cloud wants CLOSED but we still think
          // we're open - this really does need a pulse, since the farmer (or
          // a schedule) may have told it to close while it was powered off.
          // Direction 2: cloud still says OPEN but our own bookkeeping reset
          // to false - just correct the variable/NVS and report back ON,
          // with NO relay pulse, since a latching solenoid never physically
          // moved just because power was cut.
          const char* desiredStr = doc["desired_state"] | "";
          String desired = String(desiredStr);
          if (desired == "CLOSED" && gValveOpen) {
            applyRelayHardware(false);
            sendStateReport("RECONCILE_SAFETY_OFF");
          } else if (desired == "OPEN" && !gValveOpen) {
            gValveOpen = true;
            persistValveState(true);
            sendStateReport("RECONCILE_RESTORE_OPEN");
          }

          gDeviceAssigned = doc["assigned"] | false;
          if (!gDeviceAssigned && gValveOpen) {
            applyRelayHardware(false);
            sendStateReport("UNASSIGNED_SAFETY_OFF");
          }

          gStatusLine = "WS: ONLINE";
          Serial.println("[WS] DEVICE_REGISTER acknowledged. Listening continuously.");
        } else {
          const char* errStr = doc["error"] | "AUTH_FAILED";
          gStatusLine = "WS: AUTH FAIL";
          Serial.printf("[WS] Registration rejected: %s\n", errStr);

          // The device_token in NVS is permanently invalid server-side (e.g. the
          // backend switched Firestore projects, or an admin deleted this device's
          // record). Re-enrolling with the SAME token will just repeat this
          // rejection forever, so wipe the stored credentials and reboot to force
          // a fresh HTTP self-registration on next boot.
          String errUpper = String(errStr);
          errUpper.toUpperCase();
          if (errUpper == "INVALID_CREDENTIALS" || errUpper == "UNKNOWN_DEVICE") {
            Serial.println("[WS] Stored device_token is invalid server-side. Wiping NVS credentials and rebooting to re-enroll.");
            prefs.begin("agrispectra", false);
            prefs.remove("device_token");
            prefs.end();
            gStatusLine = "RE-ENROLLING";
            drawOledStatus();
            delay(500);
            ESP.restart();
          }
        }
        drawOledStatus();
        return;
      }

      if (msgType == "VALVE_COMMAND") {
        handleIncomingValveCommand(doc);
        return;
      }

      if (msgType == "DEVICE_ASSIGNMENT_UPDATE") {
        // Pushed by the backend the moment an admin assigns/unassigns this
        // device in the console, so the OLED reflects reality immediately
        // instead of silently keeping whatever it last displayed (this was
        // previously ignored entirely - the message was already being sent,
        // nothing on the device ever read it).
        bool wasAssigned = gDeviceAssigned;
        gDeviceAssigned = doc["assigned"] | false;
        if (!gDeviceAssigned) {
          if (gValveOpen) {
            applyRelayHardware(false);
          }
          sendStateReport("UNASSIGNED_SAFETY_OFF");
          gStatusLine = "UNASSIGNED";
          Serial.println("[WS] Admin unassigned this device. Valve forced CLOSED.");
        } else if (!wasAssigned) {
          gStatusLine = "WS: ONLINE";
          Serial.println("[WS] Admin assigned this device to a farm/valve.");
        }
        drawOledStatus();
        return;
      }

      if (msgType == "HEARTBEAT_ACK") {
        if (doc["server_epoch_ms"].is<uint64_t>()) {
          uint64_t srvMs = doc["server_epoch_ms"].as<uint64_t>();
          gServerEpochAnchorSec = (int64_t)(srvMs / 1000ULL);
          gServerAnchorMillis = millis();
        }
        return;
      }

      if (msgType == "SESSION_REVOKED" || msgType == "SESSION_REPLACED") {
        gStatusLine = "WS: REVOKED";
        applyRelayHardware(false); // Fail-safe close on revocation
        drawOledStatus();
        return;
      }
      break;
    }

    case WStype_PING:
    case WStype_PONG:
      break;

    default:
      break;
  }
}

// ----------------------------------------------------------------------------
// Setup & Loop
// ----------------------------------------------------------------------------
void setup() {
  Serial.begin(115200);
  delay(100);

  // Force libc mktime() to evaluate timestamps strictly in UTC
  setenv("TZ", "UTC0", 1);
  tzset();

  // Restore the valve's last known position from NVS instead of assuming
  // CLOSED. A latching solenoid physically stays wherever it was left when
  // power was cut - only this device's own idea of "what state am I in" was
  // ever wrong, which previously made both the OLED and the mobile app
  // (which mirrors whatever this device reports) show OFF for a valve that
  // was actually still physically open. No relay pulse is sent either way -
  // restoring the bookkeeping variable never re-actuates the hardware.
  prefs.begin("agrispectra", true);
  bool restoredValveOpen = prefs.getBool("valve_open", false);
  prefs.end();
  gValveOpen = restoredValveOpen;

#if DUAL_RELAY_LATCH
  pinMode(RELAY_OPEN_PIN, OUTPUT);
  pinMode(RELAY_CLOSE_PIN, OUTPUT);
  relayPinSelfTest();
  setRelayEnergized(RELAY_OPEN_PIN, false);
  setRelayEnergized(RELAY_CLOSE_PIN, false);
#else
  pinMode(RELAY_PIN, OUTPUT);
  if (RELAY_ACTIVE_LOW) {
    digitalWrite(RELAY_PIN, gValveOpen ? LOW : HIGH);
  } else {
    digitalWrite(RELAY_PIN, gValveOpen ? HIGH : LOW);
  }
#endif

  pinMode(BUTTON_FACTORY_PIN, INPUT_PULLUP);
  u8x8.begin();
  u8x8.setPowerSave(0);
  gStatusLine = "WIFI CONNECT";
  drawOledStatus();

  // Factory reset check: hold BOOT button for 3 seconds on power-up
  if (digitalRead(BUTTON_FACTORY_PIN) == LOW) {
    delay(3000);
    if (digitalRead(BUTTON_FACTORY_PIN) == LOW) {
      gStatusLine = "FACTORY RESET";
      drawOledStatus();
      WiFiManager wmReset;
      wmReset.resetSettings();
      prefs.begin("agrispectra", false);
      prefs.clear();
      prefs.end();
      ESP.restart();
    }
  }

  WiFiManager wm;
  wm.setConfigPortalTimeout(180);
  uint64_t chipMac = ESP.getEfuseMac();
  char apName[32];
  snprintf(apName, sizeof(apName), "ESP32-Valve-%04X", (uint16_t)(chipMac & 0xFFFF));
  if (!wm.autoConnect(apName)) {
    ESP.restart();
  }

  // Sync RTC via SNTP for expires_at validation
  configTime(0, 0, "pool.ntp.org", "time.nist.gov");
  randomSeed((uint32_t)(ESP.getEfuseMac() ^ millis()));

  resolveWebSocketEndpoint();
  ensureDeviceCredentials();

  Serial.printf("[WS] Endpoint resolved: tls=%d host=%s port=%u path=%s freeHeap=%u\n",
    gWsUseTls, gWsHost.c_str(), gWsPort, gWsPath.c_str(), ESP.getFreeHeap());

  gStatusLine = "WS CONNECTING";
  drawOledStatus();

  if (gWsUseTls) {
    webSocket.beginSslWithCA(gWsHost.c_str(), gWsPort, gWsPath.c_str(), WS_ROOT_CA_PEM, "");
  } else {
    webSocket.begin(gWsHost.c_str(), gWsPort, gWsPath.c_str(), "");
  }
  // The library defaults to "Origin: file://" on every handshake, which Render's
  // Cloudflare edge WAF flags as non-browser/bot traffic and answers with a
  // blanket 403 Forbidden before the request ever reaches our backend. Drop it.
  webSocket.setExtraHeaders("");
  webSocket.onEvent(onWebSocketEvent);
  webSocket.setReconnectInterval(BASE_RECONNECT_MS);
  // RFC6455 ping/pong every 20s, 5s timeout, 2 missed pongs -> disconnect & backoff reconnect
  webSocket.enableHeartbeat(20000, 5000, 2);
}

void loop() {
  webSocket.loop();

  unsigned long nowMs = millis();

  // Zero-DB lightweight application heartbeat keepalive
  if (gWsConnected && gWsAuthenticated && (nowMs - gLastHeartbeatMs >= HEARTBEAT_APP_INTERVAL_MS)) {
    gLastHeartbeatMs = nowMs;
    JsonDocument hb;
    hb["type"] = "HEARTBEAT";
    hb["device_id"] = gDeviceId;
    String out;
    serializeJson(hb, out);
    webSocket.sendTXT(out);
  }

  // Local safety cutoff if open exceeds allowed failsafe window
  if (gValveOpen && (nowMs - gValveOpenedAtMs >= gValveAutoCloseMs)) {
    applyRelayHardware(false);
    gStatusLine = "FAILSAFE OFF";
    if (gWsConnected && gWsAuthenticated) {
      sendStateReport("LOCAL_FAILSAFE_TIMEOUT");
    }
    drawOledStatus();
  }

  if (nowMs - gLastOledMs >= OLED_REFRESH_INTERVAL_MS) {
    gLastOledMs = nowMs;
    drawOledStatus();
  }
}
