/**
 * AgriSpectra LoRa Gateway - ESP32 with WiFi + LoRa
 * Bridges WebSocket (to backend) <-> LoRa (to remote nodes)
 * 
 * Hardware: LILYGO TTGO LoRa32 V2.1 (ESP32 + SX1276 LoRa + 0.96" SSD1306 OLED)
 * 
 * Architecture:
 *   - Maintains persistent WebSocket to backend (wss://<host>/ws/device)
 *   - Authenticates as GATEWAY device type
 *   - Receives VALVE_COMMAND for own valve AND FORWARD_TO_NODE for child nodes
 *   - Forwards node commands via LoRa, waits for ACK, sends NODE_COMMAND_ACK to backend
 *   - Periodically announces gateway presence via LoRa
 *   - Listens for node heartbeats, registration, status updates
 *   - Manages node registry (assigned nodes from backend)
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
#include "src/gateway/lora_protocol.h"
#include "src/gateway/lora_radio.h"
#include "src/common/lora_mesh.h"

// ----------------------------------------------------------------------------
// Hardware Configuration
// ----------------------------------------------------------------------------
#define TEST_PHASE 2  // 2 = relay OPEN on GPIO13, CLOSE on GPIO23 (+ GPIO32)

#if TEST_PHASE == 0
  #define RELAY_PIN        2
  #define RELAY_ACTIVE_LOW false
  #define DUAL_RELAY_LATCH 0
#elif TEST_PHASE == 1
  #define RELAY_PIN        13
  #define RELAY_ACTIVE_LOW false
  #define DUAL_RELAY_LATCH 0
#else
  #define RELAY_OPEN_PIN      13
  #define RELAY_CLOSE_PIN     23   // Also LORA_RST on TTGO LoRa32 V2.1; radio re-inits right after CLOSE pulse
  #define RELAY_CLOSE_AUX_PIN 32   // Mirrored safe CLOSE output (GPIO32) for rewiring away from LORA_RST
  #define RELAY_ACTIVE_LOW    true
  #define DUAL_RELAY_LATCH    1
#endif

static const unsigned long LATCH_PULSE_MS = 2000UL;
static const unsigned long LATCH_DEADTIME_MS = 30UL;

#define OLED_SCL_PIN        22
#define OLED_SDA_PIN        21
#define BUTTON_FACTORY_PIN  0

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
  #define FIRMWARE_VERSION "3.0.0-gateway"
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

// LoRa specific timing
static const unsigned long LORA_ANNOUNCE_INTERVAL_MS  = 30000UL;  // Gateway announce every 30s
static const unsigned long NODE_ACK_TIMEOUT_MS        = 5500UL;   // Allow >2s latch pulse + round-trip LoRa ACK before retry inside 20s deadline
static const unsigned long NODE_OFFLINE_TIMEOUT_MS     = 150000UL;   // Wait >3 missed 45s heartbeats before marking offline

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
bool gWsStarted = false;
bool gHasConnectedOnce = false;
bool gDeviceAssigned = false;
bool gNeedReconnectFlag = false;
bool gEnrollAlreadyRegistered = false;
unsigned long gCurrentBackoffMs = BASE_RECONNECT_MS;
unsigned long gLastHeartbeatMs = 0;
unsigned long gLastOledMs = 0;
unsigned long gLastLoRaAnnounceMs = 0;
unsigned long gLastEnrollAttemptMs = 0;
unsigned long gLastWifiRetryMs = 0;
String gStatusLine = "BOOTING";
String gLastCmdId = "-";

// UTC clock
int64_t gServerEpochAnchorSec = 0;
unsigned long gServerAnchorMillis = 0;

// Command deduplication
String gSeenCommandIds[SEEN_CMD_CAPACITY];
size_t gSeenCmdHead = 0;

// Gateway-specific state
struct NodeEntry {
  String deviceId;
  String valveId;
  String farmId;
  String plotId;
  bool valveState = false;
  unsigned long lastSeen = 0;
  int rssi = -127;
  float snr = 0;
  float batteryV = 0.0f;
  bool online = false;
  bool backendSynced = false;
};

#define MAX_NODES 64
NodeEntry gNodes[MAX_NODES];
size_t gNodeCount = 0;

// Pending LoRa commands awaiting ACK
struct PendingCmd {
  String commandId;
  String nodeId;
  String action;
  int64_t expiresAt = 0;
  uint16_t durationMin = 5;
  unsigned long sentAt = 0;
  uint8_t retries = 0;
  bool awaitingAck = false;
};

#define MAX_PENDING_CMDS 10
PendingCmd gPendingCmds[MAX_PENDING_CMDS];

// ----------------------------------------------------------------------------
// Forward Declarations
// ----------------------------------------------------------------------------
bool parseIso8601UtcEpoch(const char* iso, int64_t& outEpochSec);
void sendNodeCommandAck(const String& commandId, const String& nodeId, const char* execStatus, const char* errorMsg = nullptr, bool duplicateIgnored = false, const char* reportedState = nullptr);
bool sendLoRaValveCommand(const String& nodeId, const String& commandId, const String& action, int64_t expiresAt, uint16_t durationMin);
void drawOledStatus();
bool loraRadioIsReceiving();
void startWebSocketClient();
void sendDeviceRegister();

// ----------------------------------------------------------------------------
// Helpers: Relay, OLED, Clock & Deduplication
// ----------------------------------------------------------------------------
void persistValveState(bool open) {
  prefs.begin("agrispectra", false);
  prefs.putBool("valve_open", open);
  prefs.end();
}

#if DUAL_RELAY_LATCH
void setRelayEnergized(int pin, bool energized) {
  digitalWrite(pin, (energized == RELAY_ACTIVE_LOW) ? LOW : HIGH);
}

void applyRelayHardware(bool openValve) {
  gValveOpen = openValve;
  persistValveState(openValve);
  setRelayEnergized(RELAY_OPEN_PIN, false);
  setRelayEnergized(RELAY_CLOSE_PIN, false);
  setRelayEnergized(RELAY_CLOSE_AUX_PIN, false);
  delay(LATCH_DEADTIME_MS);
  if (openValve) {
    Serial.printf("[RELAY] OPEN pulse: GPIO%d LOW for %lums (cut -> HIGH)\n",
                  RELAY_OPEN_PIN, LATCH_PULSE_MS);
    setRelayEnergized(RELAY_OPEN_PIN, true);
    delay(LATCH_PULSE_MS);
    setRelayEnergized(RELAY_OPEN_PIN, false);
    gValveOpenedAtMs = millis();
  } else {
    Serial.printf("[RELAY] CLOSE pulse: GPIO%d & GPIO%d LOW for %lums (cut -> HIGH)\n",
                  RELAY_CLOSE_PIN, RELAY_CLOSE_AUX_PIN, LATCH_PULSE_MS);
    setRelayEnergized(RELAY_CLOSE_PIN, true);
    setRelayEnergized(RELAY_CLOSE_AUX_PIN, true);
    delay(LATCH_PULSE_MS);
    setRelayEnergized(RELAY_CLOSE_PIN, false);
    setRelayEnergized(RELAY_CLOSE_AUX_PIN, false);
    // GPIO23 shares SX1276 LORA_RST on TTGO LoRa32 V2.1; re-initialize LoRa after CLOSE pulse.
    delay(15);
    if (loraRadioInit()) {
      loraRadioSetModeReceive();
      Serial.println("[LORA] Radio re-initialized after CLOSE pulse");
    } else {
      Serial.println("[LORA] WARN: Radio re-init failed after CLOSE pulse");
    }
  }
}
#else
void applyRelayHardware(bool openValve) {
  gValveOpen = openValve;
  persistValveState(openValve);
  if (RELAY_ACTIVE_LOW) digitalWrite(RELAY_PIN, openValve ? LOW : HIGH);
  else digitalWrite(RELAY_PIN, openValve ? HIGH : LOW);
  if (openValve) gValveOpenedAtMs = millis();
}
#endif

void relayPinSelfTest() {
  #if DUAL_RELAY_LATCH
  int pins[3] = { RELAY_OPEN_PIN, RELAY_CLOSE_PIN, RELAY_CLOSE_AUX_PIN };
  const char* names[3] = { "RELAY_OPEN_PIN", "RELAY_CLOSE_PIN", "RELAY_CLOSE_AUX_PIN" };
  bool anyFault = false;
  for (int i = 0; i < 3; i++) {
    digitalWrite(pins[i], HIGH);
    delay(5);
    bool readHigh = digitalRead(pins[i]) == HIGH;
    digitalWrite(pins[i], LOW);
    delay(5);
    bool readLow = digitalRead(pins[i]) == LOW;
    digitalWrite(pins[i], HIGH);
    bool ok = readHigh && readLow;
    if (!ok) anyFault = true;
    Serial.printf("[PIN-SELFTEST] GPIO%d (%s): %s\n", pins[i], names[i], ok ? "PASS" : "FAIL");
  }
  if (anyFault) Serial.println("[PIN-SELFTEST] Relay pin fault detected");
  else Serial.println("[PIN-SELFTEST] Relay pins OK");
  #endif
}

const char* currentRelayStateStr() {
  return gValveOpen ? "ON" : "OFF";
}

bool hasSeenCommand(const String& cmdId) {
  for (size_t i = 0; i < SEEN_CMD_CAPACITY; i++) {
    if (gSeenCommandIds[i].length() > 0 && gSeenCommandIds[i] == cmdId) return true;
  }
  return false;
}

void recordSeenCommand(const String& cmdId) {
  gSeenCommandIds[gSeenCmdHead] = cmdId;
  gSeenCmdHead = (gSeenCmdHead + 1) % SEEN_CMD_CAPACITY;
}

int64_t getCurrentUtcEpochSec() {
  time_t nowSec = time(nullptr);
  if (nowSec > 1700000000LL) return (int64_t)nowSec;
  if (gServerEpochAnchorSec > 1700000000LL) {
    unsigned long elapsedSec = (millis() - gServerAnchorMillis) / 1000UL;
    return gServerEpochAnchorSec + (int64_t)elapsedSec;
  }
  return 0;
}

String formatUtcIso8601() {
  int64_t epochSec = getCurrentUtcEpochSec();
  if (epochSec <= 0) return "1970-01-01T00:00:00Z";
  time_t raw = (time_t)epochSec;
  struct tm utcTm;
  gmtime_r(&raw, &utcTm);
  char buf[32];
  snprintf(buf, sizeof(buf), "%04d-%02d-%02dT%02d:%02d:%02dZ",
           utcTm.tm_year + 1900, utcTm.tm_mon + 1, utcTm.tm_mday,
           utcTm.tm_hour, utcTm.tm_min, utcTm.tm_sec);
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

// ----------------------------------------------------------------------------
// Node Registry Management
// ----------------------------------------------------------------------------
int findNodeIndex(const String& nodeId) {
  for (size_t i = 0; i < gNodeCount; i++) {
    if (gNodes[i].deviceId == nodeId) return i;
  }
  return -1;
}

int addOrUpdateNode(const String& nodeId, const String& valveId, const String& farmId, const String& plotId) {
  int idx = findNodeIndex(nodeId);
  if (idx >= 0) {
    gNodes[idx].valveId = valveId;
    gNodes[idx].farmId = farmId;
    gNodes[idx].plotId = plotId;
    return idx;
  }
  if (gNodeCount >= MAX_NODES) return -1;
  idx = gNodeCount++;
  gNodes[idx].deviceId = nodeId;
  gNodes[idx].valveId = valveId;
  gNodes[idx].farmId = farmId;
  gNodes[idx].plotId = plotId;
  return idx;
}

void removeNode(const String& nodeId) {
  int idx = findNodeIndex(nodeId);
  if (idx < 0) return;
  for (size_t i = idx; i < gNodeCount - 1; i++) {
    gNodes[i] = gNodes[i + 1];
  }
  gNodeCount--;
}

void updateNodeStatus(const String& nodeId, bool online, const String& valveState, int rssi, float snr, float batteryV) {
  int idx = findNodeIndex(nodeId);
  if (idx < 0) return;
  gNodes[idx].online = online;
  gNodes[idx].lastSeen = millis();
  gNodes[idx].rssi = rssi;
  gNodes[idx].snr = snr;
  gNodes[idx].batteryV = batteryV;
  if (valveState.length() > 0) {
    gNodes[idx].valveState = (valveState == "OPEN" || valveState == "ON");
  }
}

void loadNodesFromNVS() {
  prefs.begin("agrispectra", true);
  gNodeCount = prefs.getUChar("node_count", 0);
  for (size_t i = 0; i < gNodeCount && i < MAX_NODES; i++) {
    String key = "node_" + String(i);
    String data = prefs.getString(key.c_str(), "");
    if (data.length() > 0) {
      JsonDocument doc;
      deserializeJson(doc, data);
      gNodes[i].deviceId = doc["id"] | "";
      gNodes[i].valveId = doc["valve"] | "";
      gNodes[i].farmId = doc["farm"] | "";
      gNodes[i].plotId = doc["plot"] | "";
    }
  }
  prefs.end();
  Serial.printf("[GATEWAY] Loaded %d nodes from NVS\n", gNodeCount);
}

void saveNodesToNVS() {
  prefs.begin("agrispectra", false);
  prefs.putUChar("node_count", gNodeCount);
  for (size_t i = 0; i < gNodeCount; i++) {
    String key = "node_" + String(i);
    JsonDocument doc;
    doc["id"] = gNodes[i].deviceId;
    doc["valve"] = gNodes[i].valveId;
    doc["farm"] = gNodes[i].farmId;
    doc["plot"] = gNodes[i].plotId;
    String data;
    serializeJson(doc, data);
    prefs.putString(key.c_str(), data);
  }
  prefs.end();
}

void clearNodesNVS() {
  prefs.begin("agrispectra", false);
  prefs.putUChar("node_count", 0);
  for (size_t i = 0; i < MAX_NODES; i++) {
    prefs.remove(("node_" + String(i)).c_str());
  }
  prefs.end();
  gNodeCount = 0;
  Serial.println("[GATEWAY] Cleared all nodes from NVS");
}

// ----------------------------------------------------------------------------
// Pending Command Management
// ----------------------------------------------------------------------------
int findPendingCmdIndex(const String& commandId) {
  for (size_t i = 0; i < MAX_PENDING_CMDS; i++) {
    if (gPendingCmds[i].awaitingAck && gPendingCmds[i].commandId == commandId) return i;
  }
  return -1;
}

int addPendingCmd(const String& commandId, const String& nodeId, const String& action, int64_t expiresAt = 0, uint16_t durationMin = 5) {
  for (size_t i = 0; i < MAX_PENDING_CMDS; i++) {
    if (!gPendingCmds[i].awaitingAck) {
      gPendingCmds[i].commandId = commandId;
      gPendingCmds[i].nodeId = nodeId;
      gPendingCmds[i].action = action;
      gPendingCmds[i].expiresAt = expiresAt;
      gPendingCmds[i].durationMin = durationMin;
      gPendingCmds[i].sentAt = millis();
      gPendingCmds[i].retries = 0;
      gPendingCmds[i].awaitingAck = true;
      return i;
    }
  }
  return -1;
}

void removePendingCmd(const String& commandId) {
  int idx = findPendingCmdIndex(commandId);
  if (idx >= 0) gPendingCmds[idx].awaitingAck = false;
}

bool hasPendingCmd() {
  for (size_t i = 0; i < MAX_PENDING_CMDS; i++) {
    if (gPendingCmds[i].awaitingAck) return true;
  }
  return false;
}

void checkPendingCmdTimeouts() {
  unsigned long now = millis();
  for (size_t i = 0; i < MAX_PENDING_CMDS; i++) {
    if (gPendingCmds[i].awaitingAck && (now - gPendingCmds[i].sentAt > NODE_ACK_TIMEOUT_MS)) {
      if (gPendingCmds[i].retries < 3) {
        gPendingCmds[i].retries++;
        gPendingCmds[i].sentAt = now;
        Serial.printf("[GATEWAY] Retrying command %s to node %s (attempt %d)\n",
                      gPendingCmds[i].commandId.c_str(), gPendingCmds[i].nodeId.c_str(),
                      gPendingCmds[i].retries);
        sendLoRaValveCommand(gPendingCmds[i].nodeId, gPendingCmds[i].commandId,
                             gPendingCmds[i].action, gPendingCmds[i].expiresAt,
                             gPendingCmds[i].durationMin);
      } else {
        Serial.printf("[GATEWAY] Command %s to node %s timed out after %d retries\n",
                      gPendingCmds[i].commandId.c_str(), gPendingCmds[i].nodeId.c_str(),
                      gPendingCmds[i].retries);
        sendNodeCommandAck(gPendingCmds[i].commandId, gPendingCmds[i].nodeId, "FAILED", "NODE_ACK_TIMEOUT", false);
        gPendingCmds[i].awaitingAck = false;
      }
    }
  }
}

// ----------------------------------------------------------------------------
// OLED Display
// ----------------------------------------------------------------------------
void drawOledStatus() {
  u8x8.setFont(u8x8_font_chroma48medium8_r);
  u8x8.clear();
  u8x8.drawString(0, 0, "LORA CENTRAL HUB");
  char line[17];
  snprintf(line, sizeof(line), "WIFI: %s", WiFi.status() == WL_CONNECTED ? "CONNECTED" : "OFFLINE");
  u8x8.drawString(0, 1, line);
  snprintf(line, sizeof(line), "CLOUD: %s", gWsAuthenticated ? "CONNECTED" : (gWsConnected ? "AUTH..." : "OFFLINE"));
  u8x8.drawString(0, 2, line);
  int onlineCount = 0;
  for (size_t i = 0; i < gNodeCount; i++) if (gNodes[i].online) onlineCount++;
  snprintf(line, sizeof(line), "NODES:%d/%d", onlineCount, (int)gNodeCount);
  u8x8.drawString(0, 3, line);
  snprintf(line, sizeof(line), "VALVE: %s", gValveOpen ? "OPEN" : "CLOSED");
  u8x8.drawString(0, 4, line);
  snprintf(line, sizeof(line), "LORA: %s", loraRadioIsReceiving() ? "READY" : "CHECK");
  u8x8.drawString(0, 5, line);
  u8x8.drawString(0, 6, gDeviceId.substring(0, 16).c_str());
  u8x8.drawString(0, 7, gStatusLine.substring(0, 16).c_str());
}

// ----------------------------------------------------------------------------
// WebSocket Endpoint Resolution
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
// Device Credentials & Non-Blocking Enrollment
// ----------------------------------------------------------------------------
void ensureDeviceIdentity() {
  prefs.begin("agrispectra", false);

  gDeviceId = prefs.getString("device_id", "");
  gDeviceToken = prefs.getString("device_token", "");

  if (strlen(DEVICE_ID_OVERRIDE) > 0) {
    gDeviceId = String(DEVICE_ID_OVERRIDE);
    prefs.putString("device_id", gDeviceId);
  } else if (gDeviceId.length() == 0) {
    uint64_t chipMac = ESP.getEfuseMac();
    char idBuf[28];
    snprintf(idBuf, sizeof(idBuf), "ESP32_%04X%08lX",
             (unsigned)((uint16_t)(chipMac >> 32)),
             (unsigned long)((uint32_t)chipMac));
    gDeviceId = String(idBuf);
    prefs.putString("device_id", gDeviceId);
  }

  if (strlen(DEVICE_TOKEN_OVERRIDE) > 0) {
    gDeviceToken = String(DEVICE_TOKEN_OVERRIDE);
    prefs.putString("device_token", gDeviceToken);
  }

  prefs.end();
  Serial.printf("[GATEWAY] Device ID: %s | Token stored: %s\n",
                gDeviceId.c_str(), gDeviceToken.length() > 0 ? "YES" : "NO");
}

int postRegisterRequest(const char* enrollmentKey, const JsonDocument& regReq, String& respStrOut) {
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
  if (!beginOk) return -1;

  http.setTimeout(6000);
  http.addHeader("Content-Type", "application/json");
  http.addHeader("X-Enrollment-Key", enrollmentKey);

  String body;
  serializeJson(regReq, body);
  int httpCode = http.POST(body);
  respStrOut = http.getString();
  http.end();
  return httpCode;
}

bool attemptDeviceEnrollment() {
  if (gDeviceToken.length() > 0) return true;
  if (WiFi.status() != WL_CONNECTED) return false;

  gLastEnrollAttemptMs = millis();
  gStatusLine = "ENROLLING...";
  drawOledStatus();

  JsonDocument regReq;
  regReq["deviceId"] = gDeviceId;
  regReq["firmwareVersion"] = FIRMWARE_VERSION;
  regReq["macAddress"] = WiFi.macAddress();
  regReq["deviceType"] = "GATEWAY";

  String respStr;
  int httpCode = postRegisterRequest(ENROLLMENT_KEY, regReq, respStr);
#ifdef ENROLLMENT_KEY_FALLBACK
  if (httpCode == 401 && strlen(ENROLLMENT_KEY_FALLBACK) > 0) {
    Serial.println("[ENROLL] Primary key returned 401; trying fallback enrollment key...");
    httpCode = postRegisterRequest(ENROLLMENT_KEY_FALLBACK, regReq, respStr);
  }
#endif

  Serial.printf("[ENROLL] HTTP %d | Response: %s\n", httpCode, respStr.c_str());

  if (httpCode == 200 || httpCode == 201) {
    JsonDocument regResp;
    if (!deserializeJson(regResp, respStr)) {
      const char* tok = regResp["deviceToken"] | regResp["authToken"] | regResp["device_token"] | "";
      if (tok && strlen(tok) >= 16) {
        gDeviceToken = String(tok);
        gEnrollAlreadyRegistered = false;
        prefs.begin("agrispectra", false);
        prefs.putString("device_token", gDeviceToken);
        prefs.end();
        Serial.printf("[ENROLL] Provisioned unique token for %s\n", gDeviceId.c_str());
        gStatusLine = "ENROLLED OK";
        drawOledStatus();
        return true;
      }
      bool alreadyReg = regResp["alreadyRegistered"] | false;
      const char* err = regResp["error"] | "";
      Serial.printf("[ENROLL] No token. alreadyRegistered=%s error='%s'\n", alreadyReg ? "true" : "false", err);
      if (alreadyReg) {
        if (!gEnrollAlreadyRegistered) {
          Serial.printf("[ENROLL] Device %s is already registered on Render without a local NVS token (likely cleared by flash erase).\n", gDeviceId.c_str());
          Serial.println("[ENROLL] Click 'Rotate key' in Admin Fleet and set DEVICE_TOKEN_OVERRIDE in secrets.h, OR delete the Firestore doc to auto-enroll.");
        }
        gEnrollAlreadyRegistered = true;
        gStatusLine = "NEED TOKEN RST";
        drawOledStatus();
        return false;
      }
    }
  } else {
    Serial.printf("[ENROLL] HTTP error %d\n", httpCode);
  }

  gStatusLine = "ENROLL RETRY";
  drawOledStatus();
  return false;
}

bool registerNodeWithBackend(const String& nodeId, const String& firmwareVer, bool& createdNew) {
  createdNew = false;
  if (WiFi.status() != WL_CONNECTED || gDeviceToken.length() == 0) return false;

  JsonDocument regReq;
  regReq["deviceId"] = nodeId;
  regReq["firmwareVersion"] = firmwareVer.length() ? firmwareVer : "3.0.0-node";
  regReq["deviceType"] = "NODE";
  regReq["gatewayId"] = gDeviceId;

  String respStr;
  int httpCode = postRegisterRequest(ENROLLMENT_KEY, regReq, respStr);
#ifdef ENROLLMENT_KEY_FALLBACK
  if (httpCode == 401 && strlen(ENROLLMENT_KEY_FALLBACK) > 0) {
    httpCode = postRegisterRequest(ENROLLMENT_KEY_FALLBACK, regReq, respStr);
  }
#endif
  Serial.printf("[ENROLL-NODE] %s -> HTTP %d | %s\n", nodeId.c_str(), httpCode, respStr.c_str());
  if (httpCode == 201) {
    createdNew = true;
    return true;
  }
  return (httpCode == 200);
}

// ----------------------------------------------------------------------------
// WebSocket Frame Builders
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

void sendCommandAck(const String& cmdId, const char* execStatus, const char* errorMsg = nullptr, bool duplicateIgnored = false) {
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

// Gateway-specific: send node command ACK to backend
void sendNodeCommandAck(const String& commandId, const String& nodeId, const char* execStatus, const char* errorMsg, bool duplicateIgnored, const char* reportedState) {
  JsonDocument ack;
  ack["type"] = "NODE_COMMAND_ACK";
  ack["command_id"] = commandId;
  ack["device_id"] = gDeviceId;  // Gateway reports
  ack["node_id"] = nodeId;
  ack["execution_status"] = execStatus;
  if (reportedState && strlen(reportedState) > 0) ack["reported_state"] = reportedState;
  ack["timestamp"] = formatUtcIso8601();
  if (duplicateIgnored) ack["duplicate_ignored"] = true;
  if (errorMsg && strlen(errorMsg) > 0) ack["error"] = errorMsg;

  String out;
  serializeJson(ack, out);
  webSocket.sendTXT(out);
}

// Gateway-specific: send node telemetry to backend
void sendNodeTelemetry(const String& nodeId, JsonDocument& telemetry, int rssi, float snr) {
  JsonDocument msg;
  msg["type"] = "LORA_TELEMETRY";
  msg["node_id"] = nodeId;
  msg["telemetry"] = telemetry;
  msg["rssi"] = rssi;
  msg["snr"] = snr;
  msg["timestamp"] = formatUtcIso8601();

  String out;
  serializeJson(msg, out);
  webSocket.sendTXT(out);
}

// Gateway-specific: send node status to backend
void sendNodeStatus(const String& nodeId, const String& status, const String& valveState, float batteryV, int rssi = 0, float snr = 0.0f) {
  JsonDocument msg;
  msg["type"] = "NODE_STATUS_UPDATE";
  msg["node_id"] = nodeId;
  msg["status"] = status;
  msg["valve_state"] = valveState;
  String vsUpper = valveState;
  vsUpper.toUpperCase();
  msg["reported_state"] = (vsUpper == "OPEN" || vsUpper == "ON") ? "ON" : "OFF";
  msg["battery_v"] = roundf(batteryV * 100.0f) / 100.0f;
  if (rssi != 0) msg["rssi"] = rssi;
  msg["snr"] = roundf(snr * 10.0f) / 10.0f;
  msg["timestamp"] = formatUtcIso8601();

  String out;
  serializeJson(msg, out);
  webSocket.sendTXT(out);
}

// ----------------------------------------------------------------------------
// LoRa Message Handling
// ----------------------------------------------------------------------------
void handleLoRaValveCommandAck(const String& payload, const String& meshSrcId, int rxRssi, float rxSnr) {
  JsonDocument doc;
  if (!parseLoRaPacket(payload, doc)) return;

  const char* nodeId = doc["device_id"] | doc["did"] | meshSrcId.c_str();
  const char* commandId = doc["command_id"] | doc["cid"] | "";
  const char* execStatus = doc["execution_status"] | doc["st"] | "";
  const char* reportedState = doc["reported_state"] | doc["rs"] | "";
  const char* error = doc["error"] | doc["err"] | "";

  if (!nodeId || strlen(nodeId) == 0 || !commandId || strlen(commandId) == 0) return;

  int rssi = doc["rssi"] | doc["r"] | rxRssi;
  float snr = doc["snr"] | doc["sn"] | rxSnr;
  float batteryV = doc["battery_v"] | doc["bv"] | 0.0f;

  Serial.printf("[LORA] Node ACK: node=%s cmd=%s status=%s state=%s\n",
                nodeId, commandId, execStatus, reportedState);

  int nodeIdx = findNodeIndex(nodeId);
  if (nodeIdx < 0) {
    nodeIdx = addOrUpdateNode(nodeId, "", "", "");
    if (nodeIdx >= 0) saveNodesToNVS();
  }

  String resolvedReported = String(reportedState ? reportedState : "");
  if (resolvedReported.length() == 0 && nodeIdx >= 0) {
    resolvedReported = gNodes[nodeIdx].valveState ? "OPEN" : "CLOSED";
  }

  // Update node status
  updateNodeStatus(nodeId, true, resolvedReported, rssi, snr, batteryV);

  // Remove from pending
  removePendingCmd(commandId);

  // Forward ACK to backend
  bool dup = (strcmp(execStatus, "DUPLICATE_IGNORED") == 0);
  sendNodeCommandAck(commandId, nodeId, execStatus, error, dup, resolvedReported.c_str());
}

void handleLoRaHeartbeat(const String& payload, const String& meshSrcId, int rxRssi, float rxSnr) {
  JsonDocument doc;
  if (!parseLoRaPacket(payload, doc)) return;

  const char* nodeId = doc["device_id"] | doc["did"] | meshSrcId.c_str();
  const char* valveState = doc["valve_state"] | doc["vs"] | "";
  float batteryV = doc["battery_v"] | doc["bv"] | 0.0f;
  int rssi = doc["rssi"] | doc["r"] | rxRssi;

  if (!nodeId || strlen(nodeId) == 0) return;

  Serial.printf("[LORA] Heartbeat from %s: valve=%s bat=%.2fV rssi=%d\n", nodeId, valveState, batteryV, rssi);

  int knownIdx = findNodeIndex(nodeId);
  if (knownIdx < 0) {
    // Recover the gateway registry if it was erased/replaced while remote nodes remained provisioned.
    knownIdx = addOrUpdateNode(nodeId, "", "", "");
    if (knownIdx >= 0) saveNodesToNVS();
  }
  updateNodeStatus(nodeId, true, valveState, rssi, rxSnr, batteryV);

  // Forward to backend
  if (gWsConnected && gWsAuthenticated) {
    sendNodeStatus(nodeId, "online", valveState, batteryV, rssi, rxSnr);
    JsonDocument tel;
    tel["rssi"] = rssi;
    tel["snr"] = roundf(rxSnr * 10.0f) / 10.0f;
    tel["batteryV"] = roundf(batteryV * 100.0f) / 100.0f;
    sendNodeTelemetry(nodeId, tel, rssi, rxSnr);
  }
}

void handleLoRaNodeRegister(const String& payload, const String& meshSrcId, int rxRssi, float rxSnr) {
  JsonDocument doc;
  if (!parseLoRaPacket(payload, doc)) return;

  const char* nodeId = doc["device_id"] | doc["did"] | meshSrcId.c_str();
  const char* valveId = doc["valve_id"] | doc["vid"] | "";
  const char* farmId = doc["farm_id"] | doc["fid"] | "";
  const char* plotId = doc["plot_id"] | doc["pid"] | "";
  const char* valveState = doc["valve_state"] | doc["vs"] | "CLOSED";
  float batteryV = doc["battery_v"] | doc["bv"] | 0.0f;

  if (!nodeId || strlen(nodeId) == 0) return;

  Serial.printf("[LORA] Node registration: %s valve=%s farm=%s plot=%s\n", nodeId, valveId, farmId, plotId);

  const char* fwVer = doc["fw"] | doc["firmware_version"] | "";
  int idx = addOrUpdateNode(nodeId, valveId, farmId, plotId);
  if (idx >= 0) {
    updateNodeStatus(nodeId, true, valveState, rxRssi, rxSnr, batteryV);
    saveNodesToNVS();
    if (!gNodes[idx].backendSynced && WiFi.status() == WL_CONNECTED && gDeviceToken.length() > 0) {
      bool createdNew = false;
      if (registerNodeWithBackend(String(nodeId), String(fwVer), createdNew)) {
        gNodes[idx].backendSynced = true;
        if (createdNew && gWsStarted && gWsConnected) {
          // Refresh WS session node registry so backend immediately recognizes the new child node.
          sendDeviceRegister();
        }
      }
    }
    if (gWsConnected && gWsAuthenticated) {
      sendNodeStatus(nodeId, "online", valveState, batteryV, rxRssi, rxSnr);
    }
    // Brief guard delay so the remote node has switched back into RX mode before receiving ACK.
    delay(40);
    // Send compact registration response via LoRa mesh (fits well within 250B limit)
    JsonDocument resp;
    resp["type"] = "NODE_REGISTER_RESPONSE";
    resp["nid"] = nodeId;
    resp["ok"] = true;
    resp["gw"] = gDeviceId;
    String out;
    serializeJson(resp, out);
    loraMesh.sendMesh(String(nodeId), out);
  }
}

// ----------------------------------------------------------------------------
// LoRa TX Functions (Mesh-aware)
// ----------------------------------------------------------------------------
bool sendLoRaValveCommand(const String& nodeId, const String& commandId, const String& action, int64_t expiresAt, uint16_t durationMin) {
  String payload = buildLoRaValveCommand(commandId, nodeId, action, expiresAt, durationMin);
  Serial.printf("[LORA] Sending VALVE_COMMAND to %s: %s\n", nodeId.c_str(), action.c_str());
  
  // Use mesh networking for multi-hop delivery
  return loraMesh.sendMesh(nodeId, payload);
}

void sendGatewayAnnounce() {
  String payload = buildGatewayAnnounce(gDeviceId);
  loraMesh.sendBroadcast(payload);
}

// ----------------------------------------------------------------------------
// Incoming Valve Command Handler (for gateway's own valve + forwarded)
// ----------------------------------------------------------------------------
void handleIncomingValveCommand(const JsonDocument& doc) {
  const char* cmdIdPtr = doc["command_id"] | "";
  const char* targetDevPtr = doc["device_id"] | "";
  const char* actionPtr = doc["action"] | "";
  const char* expiresAtPtr = doc["expires_at"] | "";
  const char* targetNodePtr = doc["target_node_id"] | "";
  const char* gatewayCmdIdPtr = doc["gateway_command_id"] | "";
  
  String cmdId = String(cmdIdPtr);
  String targetDev = String(targetDevPtr);
  String action = String(actionPtr);
  action.toUpperCase();
  String targetNode = String(targetNodePtr);
  String gatewayCmdId = String(gatewayCmdIdPtr);
  
  // Check if this is a FORWARD_TO_NODE command
  if (targetNode.length() > 0) {
    String effectiveCmdId = gatewayCmdId.length() > 0 ? gatewayCmdId : cmdId;
    if (effectiveCmdId.length() == 0) {
      Serial.println("[WS] FORWARD_TO_NODE rejected: missing command_id");
      return;
    }

    // This is a command for a LoRa node
    Serial.printf("[WS] FORWARD_TO_NODE: gateway_cmd=%s target_node=%s action=%s\n",
                  effectiveCmdId.c_str(), targetNode.c_str(), action.c_str());

    // Validate node exists in our registry
    int nodeIdx = findNodeIndex(targetNode);
    if (nodeIdx < 0) {
      Serial.printf("[WS] Unknown node %s\n", targetNode.c_str());
      sendNodeCommandAck(effectiveCmdId, targetNode, "FAILED", "UNKNOWN_NODE", false);
      return;
    }

    // Validate command
    bool wantOpen = false;
    if (action == "ON" || action == "OPEN") wantOpen = true;
    else if (action == "OFF" || action == "CLOSE" || action == "CLOSED") wantOpen = false;
    else {
      sendNodeCommandAck(effectiveCmdId, targetNode, "FAILED", "INVALID_ACTION", false);
      return;
    }
    (void)wantOpen;

    // Check expiration
    if (strlen(expiresAtPtr) > 0) {
      int64_t expiresEpochSec = 0;
      int64_t nowEpochSec = getCurrentUtcEpochSec();
      if (parseIso8601UtcEpoch(expiresAtPtr, expiresEpochSec) && nowEpochSec > 0) {
        if (nowEpochSec > expiresEpochSec) {
          sendNodeCommandAck(effectiveCmdId, targetNode, "FAILED", "COMMAND_EXPIRED", false);
          return;
        }
      }
    }

    // Check duplicate
    if (hasSeenCommand(effectiveCmdId)) {
      const char* knownState = gNodes[nodeIdx].valveState ? "OPEN" : "CLOSED";
      sendNodeCommandAck(effectiveCmdId, targetNode, "DUPLICATE_IGNORED", nullptr, true, knownState);
      return;
    }

    // Parse command parameters & add to pending commands
    int64_t expiresAt = 0;
    parseIso8601UtcEpoch(expiresAtPtr, expiresAt);
    uint16_t durationMin = doc["duration_minutes"] | 5;
    if (durationMin < 1) durationMin = 1;
    if (durationMin > 120) durationMin = 120;

    if (addPendingCmd(effectiveCmdId, targetNode, action, expiresAt, durationMin) < 0) {
      sendNodeCommandAck(effectiveCmdId, targetNode, "FAILED", "PENDING_QUEUE_FULL", false);
      return;
    }

    // Send via LoRa
    bool sent = sendLoRaValveCommand(targetNode, effectiveCmdId, action, expiresAt, durationMin);

    if (!sent) {
      removePendingCmd(effectiveCmdId);
      sendNodeCommandAck(effectiveCmdId, targetNode, "FAILED", "LORA_TX_FAILED", false);
      return;
    }

    recordSeenCommand(effectiveCmdId);
    gStatusLine = "LORA->" + targetNode.substring(0, 8);
    drawOledStatus();
    return;
  }
  
  // Original logic for gateway's own valve
  if (targetDev.length() == 0 || targetDev != gDeviceId) {
    Serial.printf("[WS] Rejected: device_id mismatch (%s)\n", targetDev.c_str());
    if (cmdId.length() > 0) sendCommandAck(cmdId, "FAILED", "DEVICE_ID_MISMATCH");
    return;
  }
  
  if (cmdId.length() == 0 || cmdId.length() > 64) {
    Serial.println("[WS] Rejected: invalid command_id");
    return;
  }
  
  bool wantOpen = false;
  if (action == "ON" || action == "OPEN") wantOpen = true;
  else if (action == "OFF" || action == "CLOSE" || action == "CLOSED") wantOpen = false;
  else {
    Serial.printf("[WS] Rejected %s: invalid action %s\n", cmdId.c_str(), action.c_str());
    sendCommandAck(cmdId, "FAILED", "INVALID_ACTION");
    return;
  }
  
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
  
  if (hasSeenCommand(cmdId)) {
    Serial.printf("[WS] Duplicate ignored: %s\n", cmdId.c_str());
    sendCommandAck(cmdId, "DUPLICATE_IGNORED", nullptr, true);
    return;
  }
  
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
  
  sendCommandAck(cmdId, "SUCCESS");
  drawOledStatus();
}

// ----------------------------------------------------------------------------
// WebSocket Event Handler
// ----------------------------------------------------------------------------
void onWebSocketEvent(WStype_t type, uint8_t* payload, size_t length) {
  switch (type) {
    case WStype_DISCONNECTED: {
      gWsConnected = false;
      gWsAuthenticated = false;
      uint32_t jitter = (uint32_t)random(150, 950);
      unsigned long nextDelay = gCurrentBackoffMs + jitter;
      webSocket.setReconnectInterval(nextDelay);
      gCurrentBackoffMs = min(MAX_RECONNECT_MS, gCurrentBackoffMs * 2UL);
      gStatusLine = "WS: RECONNECT";
      Serial.printf("[WS] Disconnected. Next retry in %lu ms\n", nextDelay);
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
          
          // Merge assigned nodes from REGISTER_ACK without wiping locally connected LoRa nodes
          if (doc["nodes"].is<JsonArray>()) {
            JsonArray nodes = doc["nodes"].as<JsonArray>();
            for (JsonVariant n : nodes) {
              const char* nid = n["deviceId"] | "";
              if (!nid || strlen(nid) == 0) continue;
              int nIdx = addOrUpdateNode(
                nid,
                n["valveId"] | "",
                n["farmId"] | "",
                n["plotId"] | ""
              );
              if (nIdx >= 0) gNodes[nIdx].backendSynced = true;
            }
            saveNodesToNVS();
            Serial.printf("[WS] Synced %d backend nodes (total local registry: %d)\n",
                          (int)nodes.size(), (int)gNodeCount);
          }

          // Re-announce already-online LoRa child nodes so backend reflects them right after WS reconnect.
          for (size_t i = 0; i < gNodeCount; ++i) {
            if (gNodes[i].online && gNodes[i].deviceId.length() > 0) {
              sendNodeStatus(gNodes[i].deviceId, "online",
                             gNodes[i].valveState ? "OPEN" : "CLOSED",
                             gNodes[i].batteryV, gNodes[i].rssi, gNodes[i].snr);
            }
          }
          
          gStatusLine = "WS: ONLINE";
          Serial.println("[WS] REGISTER_ACK OK. Listening for commands.");
        } else {
          const char* errStr = doc["error"] | "AUTH_FAILED";
          gStatusLine = "WS: AUTH FAIL";
          Serial.printf("[WS] Registration rejected: %s\n", errStr);
          
          String errUpper = String(errStr);
          errUpper.toUpperCase();
          if (errUpper == "INVALID_CREDENTIALS" || errUpper == "UNKNOWN_DEVICE") {
            Serial.println("[WS] Stored token invalid. Wiping NVS and rebooting.");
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
      
      if (msgType == "VALVE_COMMAND" || msgType == "FORWARD_TO_NODE") {
        handleIncomingValveCommand(doc);
        return;
      }
      
      if (msgType == "DEVICE_ASSIGNMENT_UPDATE") {
        bool wasAssigned = gDeviceAssigned;
        gDeviceAssigned = doc["assigned"] | false;
        if (!gDeviceAssigned) {
          if (gValveOpen) applyRelayHardware(false);
          sendStateReport("UNASSIGNED_SAFETY_OFF");
          gStatusLine = "UNASSIGNED";
          Serial.println("[WS] Admin unassigned gateway. Valve forced CLOSED.");
        } else if (!wasAssigned) {
          gStatusLine = "WS: ONLINE";
          Serial.println("[WS] Admin assigned gateway.");
        }
        drawOledStatus();
        return;
      }
      
      if (msgType == "NODE_ASSIGNED") {
        const char* nodeId = doc["node_id"] | "";
        const char* valveId = doc["node_info"]["valve_id"] | "";
        const char* farmId = doc["node_info"]["farm_id"] | "";
        const char* plotId = doc["node_info"]["plot_id"] | "";
        if (nodeId && strlen(nodeId) > 0) {
          addOrUpdateNode(nodeId, valveId, farmId, plotId);
          saveNodesToNVS();
          Serial.printf("[WS] Node assigned: %s\n", nodeId);
        }
        return;
      }
      
      if (msgType == "NODE_UNASSIGNED") {
        const char* nodeId = doc["node_id"] | "";
        if (nodeId && strlen(nodeId) > 0) {
          removeNode(nodeId);
          saveNodesToNVS();
          Serial.printf("[WS] Node unassigned: %s\n", nodeId);
        }
        return;
      }
      
      if (msgType == "TOKEN_ROTATED") {
        const char* newToken = doc["new_token"] | "";
        if (newToken && strlen(newToken) >= 16) {
          gDeviceToken = String(newToken);
          prefs.begin("agrispectra", false);
          prefs.putString("device_token", gDeviceToken);
          prefs.end();
          Serial.println("[WS] Token rotated. New token stored.");
          
          // Re-register with new token
          gWsAuthenticated = false;
          sendDeviceRegister();
        }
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
        applyRelayHardware(false);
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

void startWebSocketClient() {
  if (gWsStarted || gDeviceToken.length() == 0 || WiFi.status() != WL_CONNECTED) return;

  Serial.printf("[WS] Endpoint: tls=%d host=%s port=%u path=%s\n",
                gWsUseTls, gWsHost.c_str(), gWsPort, gWsPath.c_str());

  gStatusLine = "WS CONNECTING";
  drawOledStatus();

  if (gWsUseTls) {
    webSocket.beginSslWithCA(gWsHost.c_str(), gWsPort, gWsPath.c_str(), WS_ROOT_CA_PEM, "");
  } else {
    webSocket.begin(gWsHost.c_str(), gWsPort, gWsPath.c_str(), "");
  }
  webSocket.setExtraHeaders("");
  webSocket.onEvent(onWebSocketEvent);
  webSocket.setReconnectInterval(BASE_RECONNECT_MS);
  webSocket.enableHeartbeat(20000, 5000, 2);
  gWsStarted = true;
}

// ----------------------------------------------------------------------------
// Setup & Loop
// ----------------------------------------------------------------------------
void setup() {
  Serial.begin(115200);
  delay(100);
  Serial.println("\n[GATEWAY] ==== AgriSpectra LoRa Central Hub Starting ====");

  setenv("TZ", "UTC0", 1);
  tzset();

  prefs.begin("agrispectra", true);
  bool restoredValveOpen = prefs.getBool("valve_open", false);
  prefs.end();
  gValveOpen = restoredValveOpen;

  #if DUAL_RELAY_LATCH
  pinMode(RELAY_OPEN_PIN, OUTPUT);
  pinMode(RELAY_CLOSE_PIN, OUTPUT);
  pinMode(RELAY_CLOSE_AUX_PIN, OUTPUT);
  relayPinSelfTest();
  setRelayEnergized(RELAY_OPEN_PIN, false);
  setRelayEnergized(RELAY_CLOSE_PIN, false);
  setRelayEnergized(RELAY_CLOSE_AUX_PIN, false);
  #else
  pinMode(RELAY_PIN, OUTPUT);
  if (RELAY_ACTIVE_LOW) digitalWrite(RELAY_PIN, gValveOpen ? LOW : HIGH);
  else digitalWrite(RELAY_PIN, gValveOpen ? HIGH : LOW);
  #endif

  pinMode(BUTTON_FACTORY_PIN, INPUT_PULLUP);
  u8x8.begin();
  u8x8.setPowerSave(0);
  gStatusLine = "LORA INIT";
  drawOledStatus();

  // Factory reset check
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

  // Resolve device identity & initialize LoRa + Mesh BEFORE Wi-Fi/cloud enrollment
  // so local LoRa discovery and relay control work even if cloud is offline or enrolling.
  resolveWebSocketEndpoint();
  ensureDeviceIdentity();
  randomSeed((uint32_t)(ESP.getEfuseMac() ^ millis()));

  if (!loraRadioInit()) {
    Serial.println("[LORA] Radio init failed - continuing without LoRa");
  } else {
    loraRadioSetModeReceive();
    Serial.println("[LORA] Radio ready, listening for nodes");
  }

  gLastLoRaAnnounceMs = millis() - LORA_ANNOUNCE_INTERVAL_MS; // announce immediately

  MeshConfig meshConfig;
  meshConfig.nodeId = gDeviceId;
  meshConfig.role = MESH_ROLE_GATEWAY;
  meshConfig.maxHops = MESH_MAX_HOPS;
  meshConfig.defaultTTL = MESH_TTL_DEFAULT;
  meshConfig.announceInterval = MESH_BCAST_INTERVAL_MS;
  meshConfig.enableRouting = true;
  loraMesh.begin(meshConfig);

  loadNodesFromNVS();

  gStatusLine = "WIFI CONNECT";
  drawOledStatus();

  WiFiManager wm;
  wm.setConfigPortalTimeout(180);
  uint64_t chipMac = ESP.getEfuseMac();
  char apName[32];
  snprintf(apName, sizeof(apName), "ESP32-GW-%04X", (uint16_t)(chipMac & 0xFFFF));
  if (!wm.autoConnect(apName)) {
    Serial.println("[WIFI] Portal timeout - continuing in LoRa mesh mode and retrying Wi-Fi");
    gStatusLine = "WIFI OFFLINE";
    drawOledStatus();
  }

  if (WiFi.status() == WL_CONNECTED) {
    configTime(0, 0, "pool.ntp.org", "time.nist.gov");
    if (gDeviceToken.length() == 0) {
      attemptDeviceEnrollment();
    }
    if (gDeviceToken.length() > 0) {
      startWebSocketClient();
    }
  }
}

void loop() {
  unsigned long nowMs = millis();

  // Handle Wi-Fi reconnection and non-blocking backend enrollment/WebSocket startup
  if (WiFi.status() == WL_CONNECTED) {
    if (gDeviceToken.length() == 0) {
      unsigned long retryInterval = gEnrollAlreadyRegistered ? 300000UL : 10000UL;
      if (nowMs - gLastEnrollAttemptMs >= retryInterval) {
        if (attemptDeviceEnrollment()) {
          startWebSocketClient();
        }
      }
    } else {
      if (!gWsStarted) {
        startWebSocketClient();
      }
      if (gWsStarted) {
        webSocket.loop();
      }
    }
  } else if (nowMs - gLastWifiRetryMs >= 30000UL) {
    gLastWifiRetryMs = nowMs;
    WiFi.reconnect();
  }

  // Process Mesh receive (handles routing automatically)
  String srcId, meshPayload;
  int rssi = 0;
  float snr = 0;
  uint8_t hopCount = 0;

  if (loraMesh.receiveMesh(srcId, meshPayload, rssi, snr, hopCount)) {
    JsonDocument doc;
    if (parseLoRaPacket(meshPayload, doc)) {
      const char* type = doc["type"] | doc["t"] | "";
      String msgType = String(type);
      msgType.toUpperCase();

      if (msgType == LORA_MSG_COMMAND_ACK) {
        handleLoRaValveCommandAck(meshPayload, srcId, rssi, snr);
      } else if (msgType == LORA_MSG_HEARTBEAT) {
        handleLoRaHeartbeat(meshPayload, srcId, rssi, snr);
      } else if (msgType == LORA_MSG_NODE_REGISTER) {
        handleLoRaNodeRegister(meshPayload, srcId, rssi, snr);
      }
    }
  }

  // Update mesh (handles neighbor discovery, route maintenance)
  loraMesh.update();

  // Sync any locally registered nodes to backend once cloud enrollment completes
  if (WiFi.status() == WL_CONNECTED && gDeviceToken.length() > 0) {
    static unsigned long lastNodeSyncMs = 0;
    if (nowMs - lastNodeSyncMs >= 15000UL) {
      lastNodeSyncMs = nowMs;
      for (size_t i = 0; i < gNodeCount; ++i) {
        if (!gNodes[i].backendSynced && gNodes[i].deviceId.length() > 0) {
          bool createdNew = false;
          if (registerNodeWithBackend(gNodes[i].deviceId, "", createdNew)) {
            gNodes[i].backendSynced = true;
            if (createdNew && gWsStarted && gWsConnected) {
              sendDeviceRegister();
            }
          }
          break; // at most one HTTP sync per cycle to keep loop responsive
        }
      }
    }
  }

  // Mark remote nodes offline when their heartbeat/ACK has gone stale.
  // Refresh millis() after receiveMesh() and use signed delta to prevent uint32 underflow
  // whenever handleLoRaHeartbeat() updates gNodes[i].lastSeen later in the same tick.
  unsigned long checkNodesMs = millis();
  for (size_t i = 0; i < gNodeCount; ++i) {
    if (gNodes[i].online && gNodes[i].lastSeen > 0 &&
        (int32_t)(checkNodesMs - gNodes[i].lastSeen) > (int32_t)NODE_OFFLINE_TIMEOUT_MS) {
      gNodes[i].online = false;
      Serial.printf("[GATEWAY] Node %s heartbeat timeout (>%lus) -> offline\n",
                    gNodes[i].deviceId.c_str(), NODE_OFFLINE_TIMEOUT_MS / 1000UL);
      if (gWsConnected && gWsAuthenticated) {
        sendNodeStatus(gNodes[i].deviceId, "offline", gNodes[i].valveState ? "OPEN" : "CLOSED", 0);
      }
    }
  }

  // Application heartbeat
  unsigned long hbNowMs = millis();
  if (gWsConnected && gWsAuthenticated && ((int32_t)(hbNowMs - gLastHeartbeatMs) >= (int32_t)HEARTBEAT_APP_INTERVAL_MS)) {
    gLastHeartbeatMs = hbNowMs;
    JsonDocument hb;
    hb["type"] = "HEARTBEAT";
    hb["device_id"] = gDeviceId;
    if (WiFi.status() == WL_CONNECTED) hb["rssi"] = WiFi.RSSI();
    String out;
    serializeJson(hb, out);
    webSocket.sendTXT(out);
  }

  // Valve failsafe
  unsigned long valveCheckMs = millis();
  if (gValveOpen && ((int32_t)(valveCheckMs - gValveOpenedAtMs) >= (int32_t)gValveAutoCloseMs)) {
    applyRelayHardware(false);
    gStatusLine = "FAILSAFE OFF";
    if (gWsConnected && gWsAuthenticated) sendStateReport("LOCAL_FAILSAFE_TIMEOUT");
    drawOledStatus();
  }

  // Gateway LoRa announce (every 10s until a node is discovered, then every 30s).
  // Defer announces while awaiting a node command ACK so half-duplex LoRa TX does not miss the ACK.
  unsigned long announceInterval = (gNodeCount == 0) ? 10000UL : LORA_ANNOUNCE_INTERVAL_MS;
  if (!hasPendingCmd() && (nowMs - gLastLoRaAnnounceMs >= announceInterval)) {
    gLastLoRaAnnounceMs = nowMs;
    sendGatewayAnnounce();
  }

  // Check pending command timeouts
  checkPendingCmdTimeouts();

  // OLED refresh
  if (nowMs - gLastOledMs >= OLED_REFRESH_INTERVAL_MS) {
    gLastOledMs = nowMs;
    drawOledStatus();
  }
}