#pragma once
/**
 * LoRa Protocol for AgriSpectra Gateway ↔ Remote Node Communication
 * 
 * Packet Format: JSON text (max ~200 bytes for LoRa)
 * Frequency: 868 MHz (EU) / 915 MHz (US) - set via LORA_FREQUENCY
 * Spreading Factor: SF7 (fast) to SF12 (long range) - set via LORA_SPREADING_FACTOR
 * Bandwidth: 125 kHz
 * Coding Rate: 4/5
 * Preamble: 8 symbols
 * CRC: Enabled
 */

#include <Arduino.h>
#include <ArduinoJson.h>

// LoRa Hardware Pins (TTGO LoRa32 V2.1)
#define LORA_SCK      5
#define LORA_MISO     19
#define LORA_MOSI     27
#define LORA_SS       18
#define LORA_RST      14
#define LORA_DIO0     26
#define LORA_DIO1     35
#define LORA_DIO2     34

// LoRa Radio Configuration
#define LORA_FREQUENCY        868E6    // 868 MHz EU / 915E6 US
#define LORA_SPREADING_FACTOR 10       // SF7-SF12 (10 = good balance)
#define LORA_BANDWIDTH        125E3    // 125 kHz
#define LORA_CODING_RATE      5        // 4/5
#define LORA_PREAMBLE_LEN     8
#define LORA_SYNC_WORD        0x34     // Private network
#define LORA_TX_POWER         20       // dBm (max 20 for SX1276)
#define LORA_MAX_PACKET_SIZE  250      // Max bytes for JSON

// Message Types
#define LORA_MSG_VALVE_COMMAND   "VALVE_CMD"
#define LORA_MSG_COMMAND_ACK     "VALVE_ACK"
#define LORA_MSG_HEARTBEAT       "HEARTBEAT"
#define LORA_MSG_NODE_REGISTER   "NODE_REG"
#define LORA_MSG_GATEWAY_ANNOUNCE "GW_ANNOUNCE"

// Timing
#define LORA_ACK_TIMEOUT_MS      5000
#define LORA_RETRY_COUNT         3
#define LORA_RETRY_DELAY_MS      1000
#define LORA_LISTEN_WINDOW_MS    3000    // How long gateway listens for ACK
#define LORA_NODE_LISTEN_MS      5000    // How long node stays awake listening

// Remote Node Sleep Configuration
#define NODE_SLEEP_INTERVAL_SEC  300     // 5 min between wake-ups (adjust per battery)
#define NODE_LISTEN_DURATION_MS  8000    // Listen window per wake-up

// Helper: Build LoRa VALVE_COMMAND packet
inline String buildLoRaValveCommand(const String& commandId, const String& deviceId,
                                     const String& action, int64_t expiresAtEpoch,
                                     uint16_t durationMinutes = 5) {
  JsonDocument doc;
  doc["type"] = LORA_MSG_VALVE_COMMAND;
  doc["command_id"] = commandId;
  doc["device_id"] = deviceId;
  doc["action"] = action;  // "ON" or "OFF"
  doc["expires_at"] = expiresAtEpoch;
  doc["duration_minutes"] = durationMinutes;
  doc["timestamp"] = (int64_t)(millis() / 1000);  // Unix epoch approx
  
  String out;
  serializeJson(doc, out);
  return out;
}

// Helper: Build LoRa COMMAND_ACK packet (node -> gateway)
inline String buildLoRaCommandAck(const String& commandId, const String& deviceId,
                                   const char* execStatus, const char* errorMsg = nullptr) {
  JsonDocument doc;
  doc["type"] = LORA_MSG_COMMAND_ACK;
  doc["command_id"] = commandId;
  doc["device_id"] = deviceId;
  doc["execution_status"] = execStatus;  // "SUCCESS", "FAILED", "EXPIRED"
  if (errorMsg && strlen(errorMsg) > 0) doc["error"] = errorMsg;
  doc["timestamp"] = (int64_t)(millis() / 1000);
  
  String out;
  serializeJson(doc, out);
  return out;
}

// Helper: Build LoRa Heartbeat (node -> gateway, periodic)
inline String buildLoRaHeartbeat(const String& deviceId, bool valveState, float batteryV, int rssi) {
  JsonDocument doc;
  doc["type"] = LORA_MSG_HEARTBEAT;
  doc["device_id"] = deviceId;
  doc["valve_state"] = valveState ? "OPEN" : "CLOSED";
  doc["battery_v"] = batteryV;
  doc["rssi"] = rssi;
  doc["timestamp"] = (int64_t)(millis() / 1000);
  
  String out;
  serializeJson(doc, out);
  return out;
}

// Helper: Build Gateway Announce (gateway -> nodes, periodic)
inline String buildGatewayAnnounce(const String& gatewayId) {
  JsonDocument doc;
  doc["type"] = LORA_MSG_GATEWAY_ANNOUNCE;
  doc["gateway_id"] = gatewayId;
  doc["timestamp"] = (int64_t)(millis() / 1000);
  
  String out;
  serializeJson(doc, out);
  return out;
}

// Parse incoming LoRa packet
inline bool parseLoRaPacket(const String& payload, JsonDocument& doc) {
  DeserializationError err = deserializeJson(doc, payload);
  if (err) return false;
  
  const char* type = doc["type"] | "";
  if (!type || strlen(type) == 0) return false;
  
  return true;
}

// Validate VALVE_COMMAND fields
inline bool validateLoRaValveCommand(const JsonDocument& doc, String& errorOut) {
  const char* cmdId = doc["command_id"] | "";
  const char* devId = doc["device_id"] | "";
  const char* action = doc["action"] | "";
  int64_t expiresAt = doc["expires_at"] | 0;
  
  if (!cmdId || strlen(cmdId) == 0) { errorOut = "MISSING_COMMAND_ID"; return false; }
  if (!devId || strlen(devId) == 0) { errorOut = "MISSING_DEVICE_ID"; return false; }
  if (!action || strlen(action) == 0) { errorOut = "MISSING_ACTION"; return false; }
  
  String actionStr = String(action);
  actionStr.toUpperCase();
  if (actionStr != "ON" && actionStr != "OFF" && actionStr != "OPEN" && actionStr != "CLOSE") {
    errorOut = "INVALID_ACTION"; return false;
  }
  
  if (expiresAt > 0) {
    int64_t now = (int64_t)(millis() / 1000);  // Approximate
    if (now > expiresAt) { errorOut = "COMMAND_EXPIRED"; return false; }
  }
  
  return true;
}

#endif // LORA_PROTOCOL_H