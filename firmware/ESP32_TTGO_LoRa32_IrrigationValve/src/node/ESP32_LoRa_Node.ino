/**
 * AgriSpectra LoRa Node - Battery-powered ESP32 with LoRa only
 * Communicates with Gateway via LoRa, no WiFi
 * 
 * Hardware: LILYGO TTGO LoRa32 V2.1 (ESP32 + SX1276 LoRa + 0.96" SSD1306 OLED)
 * 
 * Operation:
 *   - Deep sleeps most of the time (configurable interval)
 *   - Wakes up, listens for LoRa commands from gateway
 *   - If command received: actuates valve, sends ACK via LoRa
 *   - Sends periodic heartbeat via LoRa
 *   - Registers with gateway on first boot
 *   - Battery voltage monitoring
 */

#include <Arduino.h>
#include <Preferences.h>
#include <ArduinoJson.h>
#include <U8x8lib.h>
#include <driver/rtc_io.h>
#include <math.h>
#include <time.h>

#include "root_ca_certs.h"
#include "src/node/lora_protocol.h"
#include "src/node/lora_radio.h"
#include "src/common/lora_mesh.h"

// ----------------------------------------------------------------------------
// Hardware Configuration (TTGO LoRa32 V2.1)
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
  #define RELAY_CLOSE_AUX_PIN 32   // Mirrored safe CLOSE output (GPIO32)
  #define RELAY_ACTIVE_LOW    true
  #define DUAL_RELAY_LATCH    1
#endif

static const unsigned long LATCH_PULSE_MS = 2000UL;
static const unsigned long LATCH_DEADTIME_MS = 30UL;

#define OLED_SCL_PIN        22
#define OLED_SDA_PIN        21
#define BUTTON_WAKE_PIN     0       // BOOT button for manual wake
#define BATTERY_PIN         34      // ADC1_CH6 for battery voltage (voltage divider)
#define BATTERY_DIVIDER_RATIO 2.0   // Adjust based on your voltage divider

#ifndef FIRMWARE_VERSION
  #define FIRMWARE_VERSION "3.0.0-node"
#endif

// ----------------------------------------------------------------------------
// Node Configuration (Deep Sleep Timing)
// ----------------------------------------------------------------------------
static const unsigned long SLEEP_INTERVAL_SEC       = 300;    // 5 minutes between wake-ups
static const unsigned long LISTEN_WINDOW_MS         = 8000;   // Listen for gateway commands
static const unsigned long HEARTBEAT_INTERVAL_SEC   = 3600;   // Send heartbeat every hour
static const unsigned long REGISTRATION_RETRY_SEC   = 60;     // Retry registration if no gateway

// Battery monitoring
static const float BATTERY_MIN_V = 3.0;   // Min safe voltage
static const float BATTERY_MAX_V = 4.2;   // Max voltage (LiPo)

// ----------------------------------------------------------------------------
// Global State
// ----------------------------------------------------------------------------
U8X8_SSD1306_128X64_NONAME_HW_I2C u8x8(U8X8_PIN_NONE, OLED_SCL_PIN, OLED_SDA_PIN);
Preferences prefs;

String gDeviceId;
String gValveId;
bool gValveOpen = false;
unsigned long gValveOpenedAtMs = 0;
unsigned long gValveAutoCloseMs = 5UL * 60UL * 1000UL;

String gGatewayId;
int gGatewayRssi = -127;
float gGatewaySnr = 0;
bool gRegistered = false;

unsigned long gLastHeartbeatSec = 0;
unsigned long gBootCount = 0;
unsigned long gWakeTimeMs = 0;
unsigned long gGatewayLastSeenMs = 0;
unsigned long gLastMeshHeartbeatMs = 0;
String gLastMeshSource;

String gStatusLine = "BOOTING";

// Command deduplication
String gSeenCommandIds[16];
size_t gSeenCmdHead = 0;

// ----------------------------------------------------------------------------
// Helpers: Relay, Battery, OLED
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
    // GPIO23 shares SX1276 LORA_RST on TTGO LoRa32 V2.1; re-initialize LoRa before sending ACK.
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

float readBatteryVoltage() {
  // ADC reading (0-4095) -> voltage
  int adc = analogRead(BATTERY_PIN);
  float voltage = (adc / 4095.0) * 3.3 * BATTERY_DIVIDER_RATIO;
  return voltage;
}

int getBatteryPercent(float voltage) {
  if (voltage <= BATTERY_MIN_V) return 0;
  if (voltage >= BATTERY_MAX_V) return 100;
  return (int)((voltage - BATTERY_MIN_V) / (BATTERY_MAX_V - BATTERY_MIN_V) * 100);
}

const char* currentRelayStateStr() {
  return gValveOpen ? "ON" : "OFF";
}

bool hasSeenCommand(const String& cmdId) {
  for (size_t i = 0; i < 16; i++) {
    if (gSeenCommandIds[i].length() > 0 && gSeenCommandIds[i] == cmdId) return true;
  }
  return false;
}

void recordSeenCommand(const String& cmdId) {
  gSeenCommandIds[gSeenCmdHead] = cmdId;
  gSeenCmdHead = (gSeenCmdHead + 1) % 16;
}

// ----------------------------------------------------------------------------
// LoRa Message Builders (compact JSON to keep MeshPacket <= 250B)
// ----------------------------------------------------------------------------
String buildNodeRegister() {
  JsonDocument doc;
  doc["type"] = LORA_MSG_NODE_REGISTER;
  doc["did"] = gDeviceId;
  if (gValveId.length() > 0) doc["vid"] = gValveId;
  doc["fw"] = FIRMWARE_VERSION;
  doc["bv"] = roundf(readBatteryVoltage() * 100.0f) / 100.0f;
  doc["vs"] = gValveOpen ? "OPEN" : "CLOSED";
  String out;
  serializeJson(doc, out);
  return out;
}

String buildNodeHeartbeat() {
  JsonDocument doc;
  doc["type"] = LORA_MSG_HEARTBEAT;
  doc["did"] = gDeviceId;
  doc["vs"] = gValveOpen ? "OPEN" : "CLOSED";
  doc["bv"] = roundf(readBatteryVoltage() * 100.0f) / 100.0f;
  doc["r"] = gGatewayRssi;
  String out;
  serializeJson(doc, out);
  return out;
}

String buildCommandAck(const String& commandId, const char* execStatus, const char* errorMsg = nullptr) {
  JsonDocument doc;
  doc["type"] = LORA_MSG_COMMAND_ACK;
  doc["cid"] = commandId;
  doc["did"] = gDeviceId;
  doc["st"] = execStatus;
  doc["rs"] = gValveOpen ? "OPEN" : "CLOSED";
  doc["bv"] = roundf(readBatteryVoltage() * 100.0f) / 100.0f;
  doc["r"] = loraRadioGetRSSI();
  doc["sn"] = roundf(loraRadioGetSNR() * 10.0f) / 10.0f;
  if (errorMsg && strlen(errorMsg) > 0) doc["err"] = errorMsg;
  String out;
  serializeJson(doc, out);
  // Ensure inner payload + outer mesh header (including optional multi-hop origin field) stays <= 250B
  if (out.length() > 110) {
    doc.remove("did");
    doc.remove("r");
    doc.remove("sn");
    out = "";
    serializeJson(doc, out);
  }
  return out;
}

// ----------------------------------------------------------------------------
// OLED Display
// ----------------------------------------------------------------------------
void drawOledStatus() {
  u8x8.setFont(u8x8_font_chroma48medium8_r);
  u8x8.clear();
  u8x8.drawString(0, 0, "LORA MESH NODE");
  u8x8.drawString(0, 1, gDeviceId.substring(0, 16).c_str());
  char line[17];
  bool gwUp = gGatewayLastSeenMs && (millis() - gGatewayLastSeenMs < 90000UL);
  snprintf(line, sizeof(line), "GW: %s", gwUp ? "YES" : "NO");
  u8x8.drawString(0, 2, line);
  MeshNeighbor* ns = loraMesh.getNeighbors();
  int best = -1; int bestRssi = -200;
  for (int i = 0; i < loraMesh.getNeighborCount(); ++i) {
    if (ns[i].rssi > bestRssi) { bestRssi = ns[i].rssi; best = i; }
  }
  if (best >= 0) snprintf(line, sizeof(line), "NEAR:%s", ns[best].nodeId.substring(0, 10).c_str());
  else snprintf(line, sizeof(line), "NEAR: NONE");
  u8x8.drawString(0, 3, line);
  snprintf(line, sizeof(line), "PEER:%s N:%d", best >= 0 ? "YES" : "NO", loraMesh.getNeighborCount());
  u8x8.drawString(0, 4, line);
  snprintf(line, sizeof(line), "VALVE: %s", gValveOpen ? "OPEN" : "CLOSED");
  u8x8.drawString(0, 5, line);
  u8x8.drawString(0, 6, gRegistered ? "REG: YES" : "REG: PENDING");
  u8x8.drawString(0, 7, gStatusLine.substring(0, 16).c_str());
}

// ----------------------------------------------------------------------------
// Device Identity
// ----------------------------------------------------------------------------
void ensureDeviceIdentity() {
  prefs.begin("agrispectra", true);
  gDeviceId = prefs.getString("device_id", "");
  gValveId = prefs.getString("valve_id", "");
  gGatewayId = prefs.getString("gateway_id", "");
  gRegistered = prefs.getBool("registered", false);
  gBootCount = prefs.getULong("boot_count", 0);
  prefs.end();
  
  if (gDeviceId.length() == 0) {
    uint64_t chipMac = ESP.getEfuseMac();
    char idBuf[28];
    snprintf(idBuf, sizeof(idBuf), "NODE_%04X%08lX",
             (unsigned)((uint16_t)(chipMac >> 32)),
             (unsigned long)((uint32_t)chipMac));
    gDeviceId = String(idBuf);
    prefs.begin("agrispectra", false);
    prefs.putString("device_id", gDeviceId);
    prefs.putULong("boot_count", 0);
    prefs.end();
  }
  
  gBootCount++;
  prefs.begin("agrispectra", false);
  prefs.putULong("boot_count", gBootCount);
  prefs.end();
  
  Serial.printf("[NODE] Device ID: %s, Valve ID: %s, Gateway: %s, Registered: %s\n",
                gDeviceId.c_str(), gValveId.c_str(), gGatewayId.c_str(),
                gRegistered ? "YES" : "NO");
}

void saveRegistration(const String& gatewayId) {
  gGatewayId = gatewayId;
  gRegistered = true;
  prefs.begin("agrispectra", false);
  prefs.putString("gateway_id", gatewayId);
  prefs.putBool("registered", true);
  prefs.end();
  Serial.printf("[NODE] Registered with gateway: %s\n", gatewayId.c_str());
}

// ----------------------------------------------------------------------------
// Valve Command Processing
// ----------------------------------------------------------------------------
void processValveCommand(const JsonDocument& doc, const String& srcId) {
  const char* cmdId = doc["command_id"] | doc["cid"] | "";
  const char* targetDev = doc["device_id"] | doc["did"] | "";
  const char* action = doc["action"] | doc["act"] | "";
  uint16_t durationMin = doc["duration_minutes"] | doc["dur"] | 5;
  if (durationMin < 1) durationMin = 1;
  if (durationMin > 120) durationMin = 120;

  if (!cmdId || strlen(cmdId) == 0) return;
  if (targetDev && strlen(targetDev) > 0 && String(targetDev) != gDeviceId) return;

  String replyTarget = srcId.length() ? srcId : (gLastMeshSource.length() ? gLastMeshSource : gGatewayId);

  if (hasSeenCommand(cmdId)) {
    // Send duplicate ACK
    String ack = buildCommandAck(cmdId, "DUPLICATE_IGNORED");
    if (replyTarget.length()) loraMesh.sendMesh(replyTarget, ack); else loraMesh.sendBroadcast(ack);
    return;
  }

  String actionStr = String(action);
  actionStr.toUpperCase();
  bool wantOpen = false;
  if (actionStr == "ON" || actionStr == "OPEN") wantOpen = true;
  else if (actionStr == "OFF" || actionStr == "CLOSE" || actionStr == "CLOSED") wantOpen = false;
  else {
    String ack = buildCommandAck(cmdId, "FAILED", "INVALID_ACTION");
    if (replyTarget.length()) loraMesh.sendMesh(replyTarget, ack); else loraMesh.sendBroadcast(ack);
    return;
  }

  // Absolute expiry is validated by the cloud-connected gateway, which has UTC time.
  // This remote node has no wall clock, so millis() must not be compared to Unix time.

  // Execute valve command
  applyRelayHardware(wantOpen);
  if (wantOpen) {
    gValveAutoCloseMs = durationMin * 60000UL;
  }

  recordSeenCommand(cmdId);
  gStatusLine = wantOpen ? "VALVE OPEN" : "VALVE CLOSE";

  // Send ACK via LoRa (retry once after brief jitter if channel CAD/TX failed)
  String ack = buildCommandAck(cmdId, "SUCCESS");
  bool sent = replyTarget.length() ? loraMesh.sendMesh(replyTarget, ack) : loraMesh.sendBroadcast(ack);
  if (!sent) {
    delay((unsigned long)random(120, 280));
    sent = replyTarget.length() ? loraMesh.sendMesh(replyTarget, ack) : loraMesh.sendBroadcast(ack);
  }
  gLastMeshHeartbeatMs = millis();
  Serial.printf("[NODE] Valve %s, ACK sent to %s: %s\n",
                wantOpen ? "OPEN" : "CLOSE",
                replyTarget.length() ? replyTarget.c_str() : "BROADCAST",
                sent ? "OK" : "FAIL");
  drawOledStatus();
}

// ----------------------------------------------------------------------------
// Gateway Announce Handling
// ----------------------------------------------------------------------------
void handleGatewayAnnounce(const JsonDocument& doc, const String& srcId) {
  const char* gatewayId = doc["gw"] | doc["gateway_id"] | srcId.c_str();
  if (!gatewayId || strlen(gatewayId) == 0) return;

  if (!gRegistered || gGatewayId != gatewayId) {
    // Brief randomized backoff avoids TX collisions when multiple nodes answer an announce.
    delay((unsigned long)random(40, 220));
    String regPayload = buildNodeRegister();
    bool sent = loraMesh.sendMesh(gatewayId, regPayload);
    Serial.printf("[NODE] Sent registration to gateway %s: %s\n", gatewayId, sent ? "OK" : "FAIL");
    gStatusLine = "REGISTERING...";
  } else {
    gStatusLine = "GW FOUND";
  }
  gGatewayLastSeenMs = millis();
  gGatewayRssi = loraRadioGetRSSI();
  gGatewaySnr = loraRadioGetSNR();
  drawOledStatus();
}

// ----------------------------------------------------------------------------
// LoRa Receive Processing
// ----------------------------------------------------------------------------
void processLoRaPacket(const String& payload, const String& srcId) {
  JsonDocument doc;
  if (!parseLoRaPacket(payload, doc)) return;

  const char* type = doc["type"] | doc["t"] | "";
  String msgType = String(type);
  msgType.toUpperCase();

  int rssi = loraRadioGetRSSI();
  float snr = loraRadioGetSNR();
  gGatewayRssi = rssi;
  gGatewaySnr = snr;

  if (msgType == LORA_MSG_GATEWAY_ANNOUNCE) {
    handleGatewayAnnounce(doc, srcId);
  } else if (msgType == LORA_MSG_VALVE_COMMAND) {
    processValveCommand(doc, srcId);
  } else if (msgType == "NODE_REGISTER_RESPONSE") {
    const char* nodeId = doc["node_id"] | doc["nid"] | "";
    bool success = doc["success"] | doc["ok"] | false;
    const char* gwId = doc["gateway_id"] | doc["gw"] | srcId.c_str();
    if (success && nodeId && String(nodeId) == gDeviceId) {
      saveRegistration(gwId);
      gStatusLine = "REGISTERED";
      Serial.println("[NODE] Registration confirmed by gateway");
    }
    drawOledStatus();
  }
}

// ----------------------------------------------------------------------------
// Deep Sleep
// ----------------------------------------------------------------------------
void enterDeepSleep(unsigned long sleepSec) {
  Serial.printf("[NODE] Entering deep sleep for %lu seconds\n", sleepSec);
  gStatusLine = "SLEEPING";
  drawOledStatus();
  delay(100);
  
  // Configure wake-up sources
  esp_sleep_enable_timer_wakeup(sleepSec * 1000000ULL);
  // Also enable EXT0 wake-up on BOOT button (GPIO 0, active low)
  rtc_gpio_init(GPIO_NUM_0);
  rtc_gpio_set_direction(GPIO_NUM_0, RTC_GPIO_MODE_INPUT_ONLY);
  rtc_gpio_pullup_en(GPIO_NUM_0);
  esp_sleep_enable_ext0_wakeup(GPIO_NUM_0, 0);  // Wake on LOW
  
  // Power down LoRa radio
  loraRadioSleep();
  
  esp_deep_sleep_start();
}

// ----------------------------------------------------------------------------
// Setup & Loop
// ----------------------------------------------------------------------------
void setup() {
  Serial.begin(115200);
  delay(100);
  
  Serial.println("\n[NODE] ==== AgriSpectra LoRa Node Starting ====");
  
  // Restore valve state
  prefs.begin("agrispectra", true);
  bool restoredValveOpen = prefs.getBool("valve_open", false);
  prefs.end();
  gValveOpen = restoredValveOpen;
  
  #if DUAL_RELAY_LATCH
  pinMode(RELAY_OPEN_PIN, OUTPUT);
  pinMode(RELAY_CLOSE_PIN, OUTPUT);
  pinMode(RELAY_CLOSE_AUX_PIN, OUTPUT);
  setRelayEnergized(RELAY_OPEN_PIN, false);
  setRelayEnergized(RELAY_CLOSE_PIN, false);
  setRelayEnergized(RELAY_CLOSE_AUX_PIN, false);
  #else
  pinMode(RELAY_PIN, OUTPUT);
  if (RELAY_ACTIVE_LOW) digitalWrite(RELAY_PIN, gValveOpen ? LOW : HIGH);
  else digitalWrite(RELAY_PIN, gValveOpen ? HIGH : LOW);
  #endif
  
  pinMode(BUTTON_WAKE_PIN, INPUT_PULLUP);
  pinMode(BATTERY_PIN, INPUT);
  analogReadResolution(12);
  analogSetAttenuation(ADC_11db);
  
  u8x8.begin();
  u8x8.setPowerSave(0);
  gStatusLine = "INIT";
  drawOledStatus();
  
  // Initialize LoRa
  if (!loraRadioInit()) {
    Serial.println("[NODE] LoRa init failed!");
    gStatusLine = "LORA FAIL";
    drawOledStatus();
    delay(2000);
  } else {
    Serial.println("[NODE] LoRa ready");
  }
  
  ensureDeviceIdentity();
  randomSeed((uint32_t)(ESP.getEfuseMac() ^ micros()));

  MeshConfig meshConfig;
  meshConfig.nodeId = gDeviceId;
  meshConfig.role = MESH_ROLE_RELAY;
  meshConfig.maxHops = MESH_MAX_HOPS;
  meshConfig.defaultTTL = MESH_TTL_DEFAULT;
  meshConfig.announceInterval = MESH_BCAST_INTERVAL_MS;
  meshConfig.enableRouting = true; // Every node can relay packets for downstream nodes.
  loraMesh.begin(meshConfig);

  // Restore valve hardware state
  #if DUAL_RELAY_LATCH
  setRelayEnergized(RELAY_OPEN_PIN, false);
  setRelayEnergized(RELAY_CLOSE_PIN, false);
  setRelayEnergized(RELAY_CLOSE_AUX_PIN, false);
  #else
  if (RELAY_ACTIVE_LOW) digitalWrite(RELAY_PIN, gValveOpen ? LOW : HIGH);
  else digitalWrite(RELAY_PIN, gValveOpen ? HIGH : LOW);
  #endif
  
  gWakeTimeMs = millis();
  gLastHeartbeatSec = 0;
  
  // If registered, listen for gateway; else scan for gateway announces
  if (gRegistered) {
    gStatusLine = "LISTENING...";
  } else {
    gStatusLine = "SCANNING GW";
  }
  drawOledStatus();
  
  // Start listening
  loraRadioSetModeReceive();
  if (gRegistered && gGatewayId.length() > 0) {
    // Emit initial state heartbeat ~3s after boot/recovery so cloud twin reflects true valve state promptly.
    gLastMeshHeartbeatMs = millis() - 42000UL;
  }
}

void loop() {
  unsigned long nowMs = millis();

  unsigned long valveCheckMs = millis();
  if (gValveOpen && ((int32_t)(valveCheckMs - gValveOpenedAtMs) >= (int32_t)gValveAutoCloseMs)) {
    applyRelayHardware(false);
    gStatusLine = "FAILSAFE CLOSED";
    if (gRegistered && gGatewayId.length() > 0) {
      gLastMeshHeartbeatMs = nowMs;
      loraMesh.sendMesh(gGatewayId, buildNodeHeartbeat());
    }
    drawOledStatus();
  }

  String srcId, payload;
  int rssi = -127; float snr = 0; uint8_t hops = 0;
  if (loraMesh.receiveMesh(srcId, payload, rssi, snr, hops) && payload.length()) {
    gLastMeshSource = srcId;
    processLoRaPacket(payload, srcId);
    gGatewayRssi = rssi;
    gGatewaySnr = snr;
  }

  loraMesh.update();

  // Keep every mesh-capable node awake. Deep sleep is deliberately disabled:
  // sleeping relays would break multi-hop paths and remote valve reachability.
  if (gRegistered && gGatewayId.length() && nowMs - gLastMeshHeartbeatMs >= 45000UL) {
    gLastMeshHeartbeatMs = nowMs;
    String hb = buildNodeHeartbeat();
    loraMesh.sendMesh(gGatewayId, hb);
  }

  static unsigned long lastDisplay = 0;
  if (nowMs - lastDisplay >= 3000UL) {
    lastDisplay = nowMs;
    drawOledStatus();
  }
  delay(5);
}
