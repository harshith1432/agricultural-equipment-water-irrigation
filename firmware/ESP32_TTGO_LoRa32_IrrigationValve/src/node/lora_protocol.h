#ifndef LORA_PROTOCOL_H
#define LORA_PROTOCOL_H
/**
 * LoRa Protocol for AgriSpectra Gateway <-> Remote Node Communication
 *
 * Packet Format: Compact JSON text (<= 250 bytes for SX1276 FIFO + mesh header)
 * Frequency: 868 MHz (EU) / 915 MHz (US) - set via LORA_FREQUENCY (Hz)
 * Spreading Factor: SF7 (fast) to SF12 (long range) - set via LORA_SPREADING_FACTOR
 * Bandwidth: 125 kHz (Hz in LORA_BANDWIDTH; converted to kHz for RadioLib)
 * Coding Rate: 4/5
 * Preamble: 8 symbols
 * CRC: Enabled
 */

#include <Arduino.h>
#include <ArduinoJson.h>
#include <math.h>

// LoRa Radio Configuration (must match across gateway and all nodes)
#define LORA_FREQUENCY        868E6    // 868 MHz EU / 915E6 US
#define LORA_SPREADING_FACTOR 10       // SF7-SF12 (10 = balanced range & airtime)
#define LORA_BANDWIDTH        125E3    // 125 kHz
#define LORA_CODING_RATE      5        // 4/5
#define LORA_PREAMBLE_LEN     8
#define LORA_SYNC_WORD        0x34     // Must match across gateway and nodes
#define LORA_TX_POWER         20       // dBm (PA_BOOST max 20 for SX1276)
#define LORA_MAX_PACKET_SIZE  250      // Max bytes for SX1276 LoRa payload

// Message Types
#define LORA_MSG_VALVE_COMMAND    "VALVE_CMD"
#define LORA_MSG_COMMAND_ACK      "VALVE_ACK"
#define LORA_MSG_HEARTBEAT        "HEARTBEAT"
#define LORA_MSG_NODE_REGISTER    "NODE_REG"
#define LORA_MSG_GATEWAY_ANNOUNCE "GW_ANNOUNCE"

// Timing
#define LORA_ACK_TIMEOUT_MS      5000
#define LORA_RETRY_COUNT         3
#define LORA_RETRY_DELAY_MS      1000
#define LORA_LISTEN_WINDOW_MS    3000    // How long gateway listens for ACK
#define LORA_NODE_LISTEN_MS      5000    // How long node stays awake listening

// Remote Node Sleep Configuration (retained for leaf-only reference; relay nodes stay awake)
#define NODE_SLEEP_INTERVAL_SEC  300
#define NODE_LISTEN_DURATION_MS  8000

// Helper: Build compact LoRa VALVE_COMMAND packet (fits inside MeshPacket <= 250B)
inline String buildLoRaValveCommand(const String& commandId, const String& deviceId,
                                     const String& action, int64_t expiresAtEpoch,
                                     uint16_t durationMinutes = 5) {
  (void)expiresAtEpoch; // Expiry is enforced by cloud-connected gateway with UTC clock.
  JsonDocument doc;
  doc["type"] = LORA_MSG_VALVE_COMMAND;
  doc["cid"] = commandId;
  doc["did"] = deviceId;
  doc["act"] = action;  // "ON", "OFF", "OPEN", "CLOSE"
  doc["dur"] = durationMinutes;

  String out;
  serializeJson(doc, out);
  return out;
}

// Helper: Build compact LoRa COMMAND_ACK packet (node -> gateway)
inline String buildLoRaCommandAck(const String& commandId, const String& deviceId,
                                   const char* execStatus, const char* errorMsg = nullptr,
                                   const char* reportedState = nullptr) {
  JsonDocument doc;
  doc["type"] = LORA_MSG_COMMAND_ACK;
  doc["cid"] = commandId;
  if (deviceId.length() > 0) doc["did"] = deviceId;
  doc["st"] = execStatus;  // "SUCCESS", "FAILED", "DUPLICATE_IGNORED"
  if (reportedState && strlen(reportedState) > 0) doc["rs"] = reportedState;
  if (errorMsg && strlen(errorMsg) > 0) doc["err"] = errorMsg;

  String out;
  serializeJson(doc, out);
  return out;
}

// Helper: Build compact LoRa Heartbeat (node -> gateway, periodic)
inline String buildLoRaHeartbeat(const String& deviceId, bool valveState, float batteryV, int rssi) {
  JsonDocument doc;
  doc["type"] = LORA_MSG_HEARTBEAT;
  doc["did"] = deviceId;
  doc["vs"] = valveState ? "OPEN" : "CLOSED";
  doc["bv"] = roundf(batteryV * 100.0f) / 100.0f;
  doc["r"] = rssi;

  String out;
  serializeJson(doc, out);
  return out;
}

// Helper: Build Gateway Announce (gateway -> nodes, periodic)
inline String buildGatewayAnnounce(const String& gatewayId) {
  JsonDocument doc;
  doc["type"] = LORA_MSG_GATEWAY_ANNOUNCE;
  doc["gw"] = gatewayId;

  String out;
  serializeJson(doc, out);
  return out;
}

// Parse incoming LoRa packet (accepts both "type" and compact "t")
inline bool parseLoRaPacket(const String& payload, JsonDocument& doc) {
  DeserializationError err = deserializeJson(doc, payload);
  if (err) return false;

  const char* type = doc["type"] | doc["t"] | "";
  if (!type || strlen(type) == 0) return false;

  return true;
}

// Validate VALVE_COMMAND fields (supports both compact and legacy verbose keys)
inline bool validateLoRaValveCommand(const JsonDocument& doc, String& errorOut) {
  const char* cmdId = doc["command_id"] | doc["cid"] | "";
  const char* devId = doc["device_id"] | doc["did"] | "";
  const char* action = doc["action"] | doc["act"] | "";
  int64_t expiresAt = doc["expires_at"] | 0;

  if (!cmdId || strlen(cmdId) == 0) { errorOut = "MISSING_COMMAND_ID"; return false; }
  if (!devId || strlen(devId) == 0) { errorOut = "MISSING_DEVICE_ID"; return false; }
  if (!action || strlen(action) == 0) { errorOut = "MISSING_ACTION"; return false; }

  String actionStr = String(action);
  actionStr.toUpperCase();
  if (actionStr != "ON" && actionStr != "OFF" && actionStr != "OPEN" &&
      actionStr != "CLOSE" && actionStr != "CLOSED") {
    errorOut = "INVALID_ACTION";
    return false;
  }

  (void)expiresAt;
  return true;
}

#endif // LORA_PROTOCOL_H
