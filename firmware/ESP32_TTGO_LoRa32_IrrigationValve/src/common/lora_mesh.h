#ifndef LORA_MESH_H
#define LORA_MESH_H
/**
 * LoRa Mesh Networking for AgriSpectra
 *
 * Supports multi-hop topology:
 * - Gateway (Central Hub) - WiFi + LoRa, cloud-connected
 * - Relay Nodes - LoRa only, forward messages
 * - Leaf Nodes - LoRa only, battery-powered, deep sleep
 *
 * Topology: Gateway <-> Node 1 <-> Node 2 <-> Node 3
 */

#include <Arduino.h>
#include <ArduinoJson.h>

// Mesh Message Types
#define MESH_MSG_TYPE_DATA         "D"       // Regular data payload
#define MESH_MSG_TYPE_ROUTE_REQ    "Q"       // Route discovery request
#define MESH_MSG_TYPE_ROUTE_RESP   "R"       // Route discovery response
#define MESH_MSG_TYPE_NEIGHBOR_ADV "N"       // Neighbor advertisement
#define MESH_MSG_TYPE_HEARTBEAT    "H"       // Mesh heartbeat

// Mesh Configuration
#define MESH_MAX_HOPS              4          // Max hops for mesh
#define MESH_TTL_DEFAULT           4          // Default TTL (supports 3+ intermediate hops)
#define MESH_ROUTE_TIMEOUT_MS      300000     // Route cache timeout (5 min)
#define MESH_NEIGHBOR_TIMEOUT_MS   120000     // Neighbor timeout (2 min)
#define MESH_MAX_NEIGHBORS         16         // Max neighbors per node
#define MESH_MAX_ROUTES            16         // Max routes in cache
#define MESH_BCAST_INTERVAL_MS     30000      // Broadcast interval (30s)

// Mesh Node Roles
typedef enum {
  MESH_ROLE_GATEWAY    = 0,  // Central hub, WiFi + LoRa
  MESH_ROLE_RELAY      = 1,  // Relay node, LoRa only, always-awake relay
  MESH_ROLE_LEAF       = 2   // Leaf node, LoRa only, battery + deep sleep
} MeshRole_t;

// Neighbor entry
struct MeshNeighbor {
  String nodeId;
  int rssi;
  float snr;
  MeshRole_t role;
  unsigned long lastSeen;
  int hopCount;  // Hops to gateway via this neighbor
};

// Route entry
struct MeshRoute {
  String destId;
  String nextHopId;
  int hopCount;
  unsigned long lastUsed;
  int rssi;
};

// Mesh configuration per node
struct MeshConfig {
  String nodeId;
  MeshRole_t role;
  uint8_t maxHops;
  uint8_t defaultTTL;
  unsigned long announceInterval;
  bool enableRouting;  // If true, forwards packets for others
};

// Forward declarations
class LoRaMesh;

// Global mesh instance
extern LoRaMesh loraMesh;

// Mesh networking class
class LoRaMesh {
public:
  LoRaMesh();

  // Initialization
  bool begin(const MeshConfig& config);

  // Send data with mesh routing
  bool sendMesh(const String& destId, const String& payload, uint8_t ttl = MESH_TTL_DEFAULT);
  bool sendBroadcast(const String& payload, uint8_t ttl = MESH_TTL_DEFAULT);

  // Receive processing
  bool receiveMesh(String& srcId, String& payload, int& rssi, float& snr, uint8_t& hopCount);

  // Maintenance (call periodically)
  void update();

  // Getters
  String getNodeId() const { return _config.nodeId; }
  MeshRole_t getRole() const { return _config.role; }
  int getNeighborCount() const { return _neighborCount; }
  MeshNeighbor* getNeighbors() { return _neighbors; }

  // Route management
  bool hasRoute(const String& destId);
  String getNextHop(const String& destId);
  void addRoute(const String& destId, const String& nextHopId, int hopCount, int rssi);
  void sendRouteRequest(const String& destId);

  // Neighbor management
  void updateNeighbor(const String& nodeId, int rssi, float snr, MeshRole_t role, int hopCount);
  MeshNeighbor* findNeighbor(const String& nodeId);
  void cleanupStaleNeighbors();
  void cleanupStaleRoutes();

private:
  MeshConfig _config;
  MeshNeighbor _neighbors[MESH_MAX_NEIGHBORS];
  int _neighborCount;
  MeshRoute _routes[MESH_MAX_ROUTES];
  int _routeCount;
  unsigned long _lastAnnounce;
  unsigned long _lastCleanup;
  uint32_t _msgSeq;
  String _seenIds[64];
  size_t _seenHead = 0;
  bool hasSeenPacket(const String& id);
  void rememberPacket(const String& id);

  // Packet structure
  struct MeshPacket {
    String type;
    String srcId;
    String destId;
    String nextHopId;  // For routed packets
    String payload;
    uint8_t ttl;
    uint8_t hopCount;
    String origSrcId;  // Original source for forwarded packets
    String msgId;      // Unique ID used for duplicate-packet suppression
    unsigned long timestamp;
  };

  bool parseMeshPacket(const String& raw, MeshPacket& pkt);
  String buildMeshPacket(const MeshPacket& pkt);
  bool forwardPacket(MeshPacket& pkt);
  void sendRouteResponse(const String& destId, const String& requesterId, const String& path = "");
  void sendNeighborAnnouncement();
  bool processRouteRequest(const MeshPacket& pkt);
  bool processRouteResponse(const MeshPacket& pkt);
  void processNeighborAdvertisement(const MeshPacket& pkt);
  bool isPacketForMe(const MeshPacket& pkt);
  String generateMessageId();
};

// Build mesh data packet
inline String buildMeshDataPacket(const String& destId, const String& payload, uint8_t ttl = MESH_TTL_DEFAULT) {
  JsonDocument doc;
  doc["t"] = MESH_MSG_TYPE_DATA;
  doc["d"] = destId;
  doc["p"] = payload;
  doc["l"] = ttl;
  String out;
  serializeJson(doc, out);
  return out;
}

// Build route request payload
inline String buildRouteRequest(const String& destId) {
  JsonDocument doc;
  doc["t"] = MESH_MSG_TYPE_ROUTE_REQ;
  doc["dest"] = destId;
  String out;
  serializeJson(doc, out);
  return out;
}

// Build route response payload
inline String buildRouteResponse(const String& destId, const String& path) {
  JsonDocument doc;
  doc["t"] = MESH_MSG_TYPE_ROUTE_RESP;
  doc["dest"] = destId;
  doc["path"] = path;
  String out;
  serializeJson(doc, out);
  return out;
}

// Build neighbor advertisement payload
inline String buildNeighborAnnounce(const String& nodeId, MeshRole_t role, int hopCount) {
  JsonDocument doc;
  doc["t"] = MESH_MSG_TYPE_NEIGHBOR_ADV;
  doc["node_id"] = nodeId;
  doc["role"] = (int)role;
  doc["hops_to_gw"] = hopCount;
  String out;
  serializeJson(doc, out);
  return out;
}

// Build mesh heartbeat payload
inline String buildMeshHeartbeat(const String& nodeId, MeshRole_t role, int neighborCount) {
  JsonDocument doc;
  doc["t"] = MESH_MSG_TYPE_HEARTBEAT;
  doc["node_id"] = nodeId;
  doc["role"] = (int)role;
  doc["neighbors"] = neighborCount;
  String out;
  serializeJson(doc, out);
  return out;
}

// Parse mesh packet (accepts both compact "t" and legacy "type")
inline bool parseMeshPacket(const String& raw, JsonDocument& doc) {
  DeserializationError err = deserializeJson(doc, raw);
  if (err) return false;

  const char* type = doc["t"] | doc["type"] | "";
  if (!type || strlen(type) == 0) return false;

  return true;
}

#endif // LORA_MESH_H
