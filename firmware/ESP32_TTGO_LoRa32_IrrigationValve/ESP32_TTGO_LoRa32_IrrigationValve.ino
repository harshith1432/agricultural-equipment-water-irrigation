/**
 * ESP32 TTGO LoRa32 - Irrigation Valve Controller (fleet-provisioning build)
 *
 * Flash this EXACT SAME firmware to every unit - nothing is hardcoded per device:
 *   - WiFi is provisioned at runtime via a captive portal (WiFiManager), not compiled in.
 *   - Device identity is derived from the chip's own MAC address at boot.
 *   - The device self-registers with the backend and receives a unique auth
 *     token, persisted in flash (NVS) - no manual ID/token entry, ever.
 *   - It stays UNASSIGNED (valve forced CLOSED) until an admin claims it onto
 *     a real farm/plot (Firebase console, or the assignDevice function) -
 *     no reflashing needed to reassign a device later either.
 *
 * LoRa radio is intentionally unused - this device talks to Firebase over the
 * board's built-in WiFi, since Firebase requires a real internet connection.
 *
 * Bring-up order (change TEST_PHASE below, no other code changes needed):
 *   0 = onboard LED (GPIO2), zero wiring, proves WiFi + cloud functions work
 *   1 = external LED on a breadboard (GPIO13), proves the real GPIO choice
 *   2 = relay module driving the real 12V solenoid valve (GPIO13)
 *
 * See README.md in this folder for the full wiring guide and fleet workflow.
 *
 * Required libraries (Arduino Library Manager):
 *   - WiFiManager (by tzapu)
 *   - ArduinoJson (by Benoit Blanchon)
 *   - U8g2 (by oliver) — drives the onboard 0.96" OLED status display
 */

#include <WiFi.h>
#include <WiFiManager.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <ArduinoJson.h>
#include <Preferences.h>
#include <U8x8lib.h>
#include "secrets.h"

// TTGO LoRa32 onboard SSD1306 OLED: reset=GPIO16, SCL=GPIO22, SDA=GPIO21
U8X8_SSD1306_128X64_NONAME_HW_I2C u8x8(/* reset=*/ 16, /* clock=*/ 22, /* data=*/ 21);

// Shows up to 4 short status lines on the OLED so connection/registration
// progress is visible on the device itself, not just over Serial.
void showStatus(const String &l1, const String &l2 = "", const String &l3 = "", const String &l4 = "") {
  u8x8.clear();
  u8x8.drawString(0, 0, l1.substring(0, 16).c_str());
  if (l2.length()) u8x8.drawString(0, 1, l2.substring(0, 16).c_str());
  if (l3.length()) u8x8.drawString(0, 2, l3.substring(0, 16).c_str());
  if (l4.length()) u8x8.drawString(0, 3, l4.substring(0, 16).c_str());
}

// ---------------------------------------------------------------------------
// Hardware test phase
// ---------------------------------------------------------------------------
#define TEST_PHASE 0

#if TEST_PHASE == 0
  #define OUTPUT_PIN 2          // TTGO LoRa32 onboard LED — no wiring required
  #define ACTIVE_LOW_OUTPUT 0
#elif TEST_PHASE == 1
  #define OUTPUT_PIN 13         // Safe free GPIO on TTGO LoRa32 (avoids LoRa/OLED pins)
  #define ACTIVE_LOW_OUTPUT 0   // Plain LED: HIGH = on
#else
  #define OUTPUT_PIN 13
  #define ACTIVE_LOW_OUTPUT 1   // Most cheap relay modules trigger on LOW — flip to 0 if yours is active-HIGH
#endif

const unsigned long POLL_INTERVAL_MS = 3000;
const unsigned long REGISTER_RETRY_MS = 5000;
const unsigned long FAILSAFE_TIMEOUT_MS = 5UL * 60UL * 1000UL; // force-close if backend unreachable this long

Preferences prefs;
String deviceId;
String authToken;
String lastAppliedState = "CLOSED";
unsigned long lastSuccessfulPollMs = 0;

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------
String computeDeviceId() {
  uint64_t chipId = ESP.getEfuseMac();
  char buf[24];
  snprintf(buf, sizeof(buf), "ESP32-%04X%08X",
           (uint16_t)(chipId >> 32), (uint32_t)chipId);
  return String(buf);
}

// ---------------------------------------------------------------------------
// Valve output
// ---------------------------------------------------------------------------
void setValve(const String &state) {
  bool openRequested = (state == "OPEN");
  bool pinHigh = ACTIVE_LOW_OUTPUT ? !openRequested : openRequested;
  digitalWrite(OUTPUT_PIN, pinHigh ? HIGH : LOW);
  lastAppliedState = openRequested ? "OPEN" : "CLOSED";
  Serial.printf("[Valve] Applied state: %s (GPIO%d = %s)\n",
                lastAppliedState.c_str(), OUTPUT_PIN, pinHigh ? "HIGH" : "LOW");
}

// ---------------------------------------------------------------------------
// WiFi provisioning (captive portal — identical flow for every new device)
// ---------------------------------------------------------------------------
void connectWiFi() {
  WiFiManager wm;
  // wm.resetSettings(); // uncomment once, re-flash, then remove — forces re-provisioning for testing

  String apName = "ESP32-Valve-Setup-" + deviceId.substring(deviceId.length() - 4);
  Serial.printf("[WiFi] If unprovisioned, join AP '%s' from your phone to configure WiFi.\n", apName.c_str());
  showStatus("WiFi: connecting", "If unprovisioned", "join WiFi AP:", "...-" + deviceId.substring(deviceId.length() - 4));

  wm.setConnectTimeout(15);        // give up on a saved/stale network after 15s instead of ~60s
  wm.setConfigPortalTimeout(300);  // give up holding the setup AP open after 5 min of inactivity, then retry
  bool connected = wm.autoConnect(apName.c_str());
  if (!connected) {
    Serial.println("[WiFi] Provisioning failed/timed out, restarting...");
    showStatus("WiFi FAILED", "Restarting...");
    delay(2000);
    ESP.restart();
  }
  Serial.printf("[WiFi] Connected. IP=%s RSSI=%ddBm\n",
                WiFi.localIP().toString().c_str(), WiFi.RSSI());
  showStatus("WiFi connected!", WiFi.localIP().toString(), "RSSI: " + String(WiFi.RSSI()) + "dBm");
}

// ---------------------------------------------------------------------------
// Backend calls
// ---------------------------------------------------------------------------
bool registerDevice() {
  WiFiClientSecure client;
  client.setInsecure(); // Bring-up simplification — pin Google's root CA before field deployment

  HTTPClient https;
  if (!https.begin(client, REGISTER_URL)) {
    Serial.println("[Register] https.begin() failed");
    return false;
  }
  https.addHeader("X-Enrollment-Key", ENROLLMENT_KEY);
  https.addHeader("Content-Type", "application/json");

  JsonDocument doc;
  doc["deviceId"] = deviceId;
  doc["firmwareVersion"] = FIRMWARE_VERSION;
  String body;
  serializeJson(doc, body);

  int code = https.POST(body);
  bool ok = false;

  if (code == 200 || code == 201) {
    // Read the full body first rather than deserializing https.getStream()
    // directly - Render's chunked-encoding responses can otherwise trip up
    // ArduinoJson's stream parser ("InvalidInput") even though the body is
    // valid JSON.
    String respBody = https.getString();
    JsonDocument resp;
    DeserializationError err = deserializeJson(resp, respBody);
    if (!err) {
      authToken = resp["authToken"].as<String>();
      const char *status = resp["status"] | "UNKNOWN";
      Serial.printf("[Register] status=%s token=%s\n", status, authToken.length() ? "received" : "MISSING");
      ok = authToken.length() > 0;
    } else {
      Serial.printf("[Register] JSON parse error: %s (body: %s)\n", err.c_str(), respBody.c_str());
    }
  } else {
    Serial.printf("[Register] HTTP %d\n", code);
  }

  https.end();
  return ok;
}

bool pollCommand(String &outState, bool &assigned) {
  WiFiClientSecure client;
  client.setInsecure();

  HTTPClient https;
  String url = String(GET_COMMAND_URL) + "?deviceId=" + deviceId;

  if (!https.begin(client, url)) {
    Serial.println("[Poll] https.begin() failed");
    return false;
  }
  https.addHeader("X-Device-Api-Key", authToken);

  int code = https.GET();
  bool ok = false;

  if (code == 200) {
    String respBody = https.getString();
    JsonDocument doc;
    DeserializationError err = deserializeJson(doc, respBody);
    if (!err && doc["success"] == true) {
      assigned = doc["assigned"] | false;
      outState = doc["valveState"].as<String>();
      ok = true;
    } else {
      Serial.printf("[Poll] JSON parse error: %s (body: %s)\n", err.c_str(), respBody.c_str());
    }
  } else if (code == 401) {
    // Stored token was rejected (device record deleted/reset server-side) — re-register
    Serial.println("[Poll] Token rejected by server, clearing and re-registering.");
    authToken = "";
    prefs.remove("authToken");
  } else {
    Serial.printf("[Poll] HTTP %d\n", code);
  }

  https.end();
  return ok;
}

void postAck(const String &hardwareState) {
  WiFiClientSecure client;
  client.setInsecure();

  HTTPClient https;
  if (!https.begin(client, POST_ACK_URL)) {
    Serial.println("[Ack] https.begin() failed");
    return;
  }
  https.addHeader("X-Device-Api-Key", authToken);
  https.addHeader("Content-Type", "application/json");

  JsonDocument doc;
  doc["deviceId"] = deviceId;
  doc["hardwareState"] = hardwareState;
  doc["rssiDbm"] = WiFi.RSSI();

  String body;
  serializeJson(doc, body);

  int code = https.POST(body);
  Serial.printf("[Ack] POST -> HTTP %d\n", code);
  https.end();
}

// ---------------------------------------------------------------------------
// Setup / loop
// ---------------------------------------------------------------------------
void setup() {
  Serial.begin(115200);
  delay(300);

  u8x8.begin();
  u8x8.setFont(u8x8_font_chroma48medium8_r);
  showStatus("Booting...");

  pinMode(OUTPUT_PIN, OUTPUT);
  setValve("CLOSED"); // Always boot into a known-safe closed state

  deviceId = computeDeviceId();
  Serial.printf("[Device] ID: %s\n", deviceId.c_str());
  showStatus("Device ID:", "..." + deviceId.substring(deviceId.length() - 8));

  prefs.begin("valvectl", false);
  authToken = prefs.getString("authToken", "");

  connectWiFi();

  if (authToken.length() == 0) {
    Serial.println("[Register] No stored token — registering with backend...");
  } else {
    Serial.println("[Register] Using stored token from flash.");
    showStatus(WiFi.localIP().toString(), "Token: stored", "Starting up...");
  }
}

void loop() {
  static unsigned long lastPoll = 0;
  unsigned long nowMs = millis();

  if (WiFi.status() != WL_CONNECTED) {
    connectWiFi();
  }

  // Not yet registered (or token was rejected) — keep retrying, valve stays CLOSED
  if (authToken.length() == 0) {
    if (nowMs - lastPoll >= REGISTER_RETRY_MS) {
      lastPoll = nowMs;
      showStatus(WiFi.localIP().toString(), "Registering...");
      if (registerDevice()) {
        prefs.putString("authToken", authToken);
        Serial.println("[Register] Token saved to flash.");
        showStatus("Registered OK!", "Waiting for", "admin to assign", "this device");
      } else {
        showStatus("Register FAILED", "Retrying in 5s", WiFi.localIP().toString());
      }
    }
    return;
  }

  if (nowMs - lastPoll >= POLL_INTERVAL_MS) {
    lastPoll = nowMs;

    String desiredState;
    bool assigned = false;
    if (pollCommand(desiredState, assigned)) {
      lastSuccessfulPollMs = nowMs;

      if (assigned) {
        if (desiredState != lastAppliedState) {
          setValve(desiredState);
        }
        showStatus("Valve: " + lastAppliedState, "Backend: online", WiFi.localIP().toString());
      } else {
        if (lastAppliedState != "CLOSED") {
          // Not yet claimed by an admin — stay safely closed
          setValve("CLOSED");
        }
        showStatus("Unassigned", "Valve: CLOSED", "Waiting for admin");
      }

      postAck(lastAppliedState);
    } else {
      showStatus("Backend offline", "Valve: " + lastAppliedState, "Retrying...");
    }
  }

  // Local failsafe: force-close if the backend has been unreachable too long
  if (lastAppliedState == "OPEN" && lastSuccessfulPollMs != 0 &&
      (nowMs - lastSuccessfulPollMs) > FAILSAFE_TIMEOUT_MS) {
    Serial.println("[Failsafe] Lost contact with backend. Force-closing valve.");
    setValve("CLOSED");
    showStatus("FAILSAFE CLOSE", "Backend lost", "for 5+ minutes");
  }
}
