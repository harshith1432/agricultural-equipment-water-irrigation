#include "lora_mesh.h"

// Include the appropriate radio header based on build environment
// Node build includes src/node/lora_radio.h, Gateway build includes src/gateway/lora_radio.h
// Both provide the same function signatures
#if defined(MESH_ROLE_GATEWAY) || defined(GATEWAY_BUILD)
  #include "src/gateway/lora_radio.h"
#else
  #include "src/node/lora_radio.h"
#endif

LoRaMesh loraMesh;

LoRaMesh::LoRaMesh() : _neighborCount(0), _routeCount(0), _lastAnnounce(0), _lastCleanup(0), _msgSeq(0), _seenHead(0) {
}

bool LoRaMesh::begin(const MeshConfig& config) {
  _config = config;
  // Desynchronize periodic neighbor advertisements across simultaneous power-ups.
  if (_config.announceInterval > 0 && _config.role != MESH_ROLE_GATEWAY) {
    _config.announceInterval += (unsigned long)random(2000, 9000);
  }
  _neighborCount = 0;
  _routeCount = 0;
  _lastAnnounce = millis();
  _lastCleanup = millis();
  _seenHead = 0;
  for (size_t i = 0; i < 64; ++i) {
    _seenIds[i] = "";
  }

  Serial.printf("[MESH] Initialized: Node=%s, Role=%d, MaxHops=%d, Routing=%s\n",
                _config.nodeId.c_str(), (int)_config.role, _config.maxHops,
                _config.enableRouting ? "ON" : "OFF");
  return true;
}

bool LoRaMesh::sendMesh(const String& destId, const String& payload, uint8_t ttl) {
  // LoRa is a shared radio channel. Controlled flooding with TTL and duplicate
  // suppression guarantees multi-hop delivery through intermediate relays while
  // letting the intended destination filter by device ID.
  MeshPacket pkt;
  pkt.type = MESH_MSG_TYPE_DATA;
  pkt.srcId = _config.nodeId;
  pkt.destId = destId;
  pkt.nextHopId = "BROADCAST";
  pkt.payload = payload;
  pkt.ttl = ttl;
  pkt.hopCount = 0;
  pkt.origSrcId = _config.nodeId;
  pkt.msgId = generateMessageId();
  pkt.timestamp = 0;
  rememberPacket(pkt.msgId);
  return loraRadioSend(buildMeshPacket(pkt));
}

bool LoRaMesh::sendBroadcast(const String& payload, uint8_t ttl) {
  MeshPacket pkt;
  pkt.type = MESH_MSG_TYPE_DATA;
  pkt.srcId = _config.nodeId;
  pkt.destId = "BROADCAST";
  pkt.nextHopId = "BROADCAST";
  pkt.payload = payload;
  pkt.ttl = ttl;
  pkt.hopCount = 0;
  pkt.origSrcId = _config.nodeId;
  pkt.msgId = generateMessageId();
  pkt.timestamp = 0;
  rememberPacket(pkt.msgId);
  return loraRadioSend(buildMeshPacket(pkt));
}

bool LoRaMesh::receiveMesh(String& srcId, String& payload, int& rssi, float& snr, uint8_t& hopCount) {
  String rawPayload;
  if (!loraRadioReceive(rawPayload, 0)) return false;

  MeshPacket pkt;
  if (!parseMeshPacket(rawPayload, pkt)) return false;
  rssi = loraRadioGetRSSI();
  snr = loraRadioGetSNR();
  hopCount = pkt.hopCount;

  // Ignore our own packets (original or relayed back to us) and suppress duplicates.
  if (pkt.origSrcId == _config.nodeId || pkt.srcId == _config.nodeId) return false;
  if (pkt.msgId.length() && hasSeenPacket(pkt.msgId)) return false;
  if (pkt.msgId.length()) rememberPacket(pkt.msgId);

  // Learn reverse multi-hop route to origSrcId via direct radio sender pkt.srcId.
  if (pkt.origSrcId.length() && pkt.srcId.length()) {
    addRoute(pkt.origSrcId, pkt.srcId, pkt.hopCount + 1, rssi);
  }

  if (pkt.type == MESH_MSG_TYPE_DATA) {
    if (isPacketForMe(pkt)) {
      srcId = pkt.origSrcId;
      payload = pkt.payload;
      // Broadcast announcements are delivered locally and also relayed downstream.
      if (pkt.destId == "BROADCAST" && _config.enableRouting && pkt.ttl > 1) {
        forwardPacket(pkt);
      }
      return true;
    }
    if (_config.enableRouting && pkt.ttl > 1) {
      forwardPacket(pkt);
    }
    return false;
  }

  bool shouldForward = (_config.enableRouting && pkt.ttl > 1);
  if (pkt.type == MESH_MSG_TYPE_NEIGHBOR_ADV) {
    processNeighborAdvertisement(pkt);
  } else if (pkt.type == MESH_MSG_TYPE_ROUTE_REQ) {
    shouldForward = processRouteRequest(pkt) && shouldForward;
  } else if (pkt.type == MESH_MSG_TYPE_ROUTE_RESP) {
    shouldForward = processRouteResponse(pkt) && shouldForward;
  } else if (pkt.type == MESH_MSG_TYPE_HEARTBEAT) {
    JsonDocument doc;
    if (!deserializeJson(doc, pkt.payload)) {
      String hbNodeId = doc["node_id"] | pkt.srcId;
      int hbRole = doc["role"] | (int)MESH_ROLE_RELAY;
      if (hbNodeId.length()) {
        updateNeighbor(pkt.srcId.length() ? pkt.srcId : hbNodeId, rssi, snr, (MeshRole_t)hbRole, pkt.hopCount + 1);
      }
    }
  }

  if (shouldForward) {
    forwardPacket(pkt);
  }
  return false;
}

void LoRaMesh::update() {
  unsigned long now = millis();

  // Send neighbor announcements periodically
  if (_config.announceInterval > 0 && now - _lastAnnounce >= _config.announceInterval) {
    sendNeighborAnnouncement();
    _lastAnnounce = now;
  }

  // Cleanup stale entries and refresh gateway 1-hop routes every 60s
  if (now - _lastCleanup >= 60000) {
    cleanupStaleNeighbors();
    cleanupStaleRoutes();
    if (_config.role == MESH_ROLE_GATEWAY) {
      for (int i = 0; i < _neighborCount; i++) {
        if (_neighbors[i].nodeId.length() > 0) {
          addRoute(_neighbors[i].nodeId, _neighbors[i].nodeId, 1, _neighbors[i].rssi);
        }
      }
    }
    _lastCleanup = now;
  }
}

bool LoRaMesh::hasRoute(const String& destId) {
  for (int i = 0; i < _routeCount; i++) {
    if (_routes[i].destId == destId &&
        (millis() - _routes[i].lastUsed) < MESH_ROUTE_TIMEOUT_MS) {
      return true;
    }
  }
  return false;
}

String LoRaMesh::getNextHop(const String& destId) {
  for (int i = 0; i < _routeCount; i++) {
    if (_routes[i].destId == destId &&
        (millis() - _routes[i].lastUsed) < MESH_ROUTE_TIMEOUT_MS) {
      return _routes[i].nextHopId;
    }
  }
  return "";
}

void LoRaMesh::addRoute(const String& destId, const String& nextHopId, int hopCount, int rssi) {
  if (!destId.length() || !nextHopId.length() || destId == _config.nodeId) return;

  unsigned long now = millis();
  for (int i = 0; i < _routeCount; i++) {
    if (_routes[i].destId == destId) {
      // Prefer shorter hop count; refresh same/better hop or replace aging route.
      bool routeAging = (now - _routes[i].lastUsed) > 30000UL;
      if (hopCount <= _routes[i].hopCount || routeAging) {
        _routes[i].nextHopId = nextHopId;
        _routes[i].hopCount = hopCount;
        _routes[i].rssi = rssi;
        _routes[i].lastUsed = now;
      }
      return;
    }
  }

  if (_routeCount < MESH_MAX_ROUTES) {
    _routes[_routeCount].destId = destId;
    _routes[_routeCount].nextHopId = nextHopId;
    _routes[_routeCount].hopCount = hopCount;
    _routes[_routeCount].rssi = rssi;
    _routes[_routeCount].lastUsed = now;
    _routeCount++;
    Serial.printf("[MESH] Added route: %s -> %s (hops=%d)\n",
                  destId.c_str(), nextHopId.c_str(), hopCount);
  }
}

void LoRaMesh::updateNeighbor(const String& nodeId, int rssi, float snr, MeshRole_t role, int hopCount) {
  if (!nodeId.length() || nodeId == _config.nodeId) return;

  MeshNeighbor* neighbor = findNeighbor(nodeId);
  if (neighbor) {
    neighbor->rssi = rssi;
    neighbor->snr = snr;
    neighbor->role = role;
    neighbor->hopCount = hopCount;
    neighbor->lastSeen = millis();
  } else if (_neighborCount < MESH_MAX_NEIGHBORS) {
    _neighbors[_neighborCount].nodeId = nodeId;
    _neighbors[_neighborCount].rssi = rssi;
    _neighbors[_neighborCount].snr = snr;
    _neighbors[_neighborCount].role = role;
    _neighbors[_neighborCount].hopCount = hopCount;
    _neighbors[_neighborCount].lastSeen = millis();
    _neighborCount++;
    Serial.printf("[MESH] New neighbor: %s, Role=%d, Hops=%d, RSSI=%d\n",
                  nodeId.c_str(), (int)role, hopCount, rssi);
  }
}

MeshNeighbor* LoRaMesh::findNeighbor(const String& nodeId) {
  for (int i = 0; i < _neighborCount; i++) {
    if (_neighbors[i].nodeId == nodeId) {
      return &_neighbors[i];
    }
  }
  return nullptr;
}

void LoRaMesh::cleanupStaleNeighbors() {
  int writeIdx = 0;
  for (int i = 0; i < _neighborCount; i++) {
    if (millis() - _neighbors[i].lastSeen < MESH_NEIGHBOR_TIMEOUT_MS) {
      if (writeIdx != i) {
        _neighbors[writeIdx] = _neighbors[i];
      }
      writeIdx++;
    } else {
      Serial.printf("[MESH] Removed stale neighbor: %s\n", _neighbors[i].nodeId.c_str());
    }
  }
  _neighborCount = writeIdx;
}

void LoRaMesh::cleanupStaleRoutes() {
  int writeIdx = 0;
  for (int i = 0; i < _routeCount; i++) {
    if (millis() - _routes[i].lastUsed < MESH_ROUTE_TIMEOUT_MS) {
      if (writeIdx != i) {
        _routes[writeIdx] = _routes[i];
      }
      writeIdx++;
    }
  }
  _routeCount = writeIdx;
}

bool LoRaMesh::parseMeshPacket(const String& raw, MeshPacket& pkt) {
  JsonDocument doc;
  DeserializationError err = deserializeJson(doc, raw);
  if (err) return false;

  // Support compact "t" (preferred wire format) as well as legacy "type".
  const char* type = doc["t"] | doc["type"] | "";
  if (!type || strlen(type) == 0) return false;

  pkt.type = String(type);
  pkt.srcId = doc["s"] | doc["src"] | "";
  pkt.destId = doc["d"] | doc["dest"] | "";
  pkt.nextHopId = doc["n"] | "BROADCAST";

  if (doc["p"].is<JsonObject>() || doc["p"].is<JsonArray>()) {
    pkt.payload = "";
    serializeJson(doc["p"], pkt.payload);
  } else {
    pkt.payload = doc["p"] | doc["payload"] | "";
  }

  pkt.ttl = doc["l"] | doc["ttl"] | MESH_TTL_DEFAULT;
  pkt.hopCount = doc["h"] | 0;
  pkt.origSrcId = doc["o"] | pkt.srcId;
  pkt.msgId = doc["m"] | "";
  pkt.timestamp = doc["x"] | 0;

  return true;
}

String LoRaMesh::buildMeshPacket(const MeshPacket& pkt) {
  JsonDocument doc;
  doc["t"] = pkt.type;
  doc["s"] = pkt.srcId;
  doc["d"] = pkt.destId;
  if (pkt.nextHopId.length() > 0 && pkt.nextHopId != "BROADCAST") {
    doc["n"] = pkt.nextHopId;
  }

  // Embed JSON object payloads directly to avoid escaped-quote byte bloat inside 250B limit.
  bool embedded = false;
  if (pkt.payload.length() > 0 && pkt.payload[0] == '{') {
    JsonDocument payloadDoc;
    if (!deserializeJson(payloadDoc, pkt.payload)) {
      doc["p"] = payloadDoc.as<JsonVariantConst>();
      embedded = true;
    }
  }
  if (!embedded) {
    doc["p"] = pkt.payload;
  }

  doc["l"] = pkt.ttl;
  doc["h"] = pkt.hopCount;
  if (pkt.origSrcId.length() > 0 && pkt.origSrcId != pkt.srcId) {
    doc["o"] = pkt.origSrcId;
  }
  doc["m"] = pkt.msgId;
  if (pkt.timestamp != 0) {
    doc["x"] = pkt.timestamp;
  }

  String out;
  serializeJson(doc, out);
  return out;
}

bool LoRaMesh::forwardPacket(MeshPacket& pkt) {
  if (pkt.ttl <= 1 || !_config.enableRouting) return false;
  pkt.ttl--;
  pkt.hopCount++;
  pkt.srcId = _config.nodeId;
  pkt.nextHopId = "BROADCAST";
  // Randomized forwarding delay reduces simultaneous rebroadcast collisions.
  delay((unsigned long)random(15, 140));
  return loraRadioSend(buildMeshPacket(pkt));
}

bool LoRaMesh::hasSeenPacket(const String& id) {
  if (!id.length()) return false;
  for (size_t i = 0; i < 64; ++i) {
    if (_seenIds[i] == id) return true;
  }
  return false;
}

void LoRaMesh::rememberPacket(const String& id) {
  if (!id.length()) return;
  _seenIds[_seenHead] = id;
  _seenHead = (_seenHead + 1) % 64;
}

void LoRaMesh::sendRouteRequest(const String& destId) {
  MeshPacket pkt;
  pkt.type = MESH_MSG_TYPE_ROUTE_REQ;
  pkt.srcId = _config.nodeId;
  pkt.destId = destId;
  pkt.nextHopId = "BROADCAST";
  pkt.payload = buildRouteRequest(destId);
  pkt.ttl = _config.maxHops;
  pkt.hopCount = 0;
  pkt.origSrcId = _config.nodeId;
  pkt.msgId = generateMessageId();
  pkt.timestamp = 0;
  rememberPacket(pkt.msgId);

  loraRadioSend(buildMeshPacket(pkt));
  Serial.printf("[MESH] Route request sent for: %s\n", destId.c_str());
}

void LoRaMesh::sendRouteResponse(const String& destId, const String& requesterId, const String& path) {
  String routePath = path.length() ? path : _config.nodeId;

  MeshPacket pkt;
  pkt.type = MESH_MSG_TYPE_ROUTE_RESP;
  pkt.srcId = _config.nodeId;
  pkt.destId = requesterId;
  pkt.nextHopId = "BROADCAST";
  pkt.payload = buildRouteResponse(destId, routePath);
  pkt.ttl = _config.maxHops;
  pkt.hopCount = 0;
  pkt.origSrcId = _config.nodeId;
  pkt.msgId = generateMessageId();
  pkt.timestamp = 0;
  rememberPacket(pkt.msgId);

  loraRadioSend(buildMeshPacket(pkt));
}

void LoRaMesh::sendNeighborAnnouncement() {
  int hopsToGw = (_config.role == MESH_ROLE_GATEWAY) ? 0 :
                 (_config.role == MESH_ROLE_RELAY) ? 1 : 2;

  MeshPacket pkt;
  pkt.type = MESH_MSG_TYPE_NEIGHBOR_ADV;
  pkt.srcId = _config.nodeId;
  pkt.destId = "BROADCAST";
  pkt.nextHopId = "BROADCAST";
  pkt.payload = buildNeighborAnnounce(_config.nodeId, _config.role, hopsToGw);
  pkt.ttl = 2;
  pkt.hopCount = 0;
  pkt.origSrcId = _config.nodeId;
  pkt.msgId = generateMessageId();
  pkt.timestamp = 0;
  rememberPacket(pkt.msgId);

  loraRadioSend(buildMeshPacket(pkt));
}

bool LoRaMesh::processRouteRequest(const MeshPacket& pkt) {
  String destId = pkt.destId;
  if (pkt.payload.length() > 0) {
    JsonDocument doc;
    if (!deserializeJson(doc, pkt.payload)) {
      const char* d = doc["dest"] | "";
      if (d && strlen(d) > 0) destId = String(d);
    }
  }
  if (!destId.length()) return false;

  if (destId == _config.nodeId || hasRoute(destId)) {
    String path = (destId == _config.nodeId) ? _config.nodeId : (_config.nodeId + "," + getNextHop(destId));
    sendRouteResponse(destId, pkt.origSrcId, path);
    return false; // Answered locally; do not flood this RREQ further.
  }
  return true; // Let receiveMesh forward once if routing enabled.
}

bool LoRaMesh::processRouteResponse(const MeshPacket& pkt) {
  String targetDest = pkt.origSrcId;
  String path = pkt.payload;
  if (pkt.payload.length() > 0 && pkt.payload[0] == '{') {
    JsonDocument doc;
    if (!deserializeJson(doc, pkt.payload)) {
      const char* d = doc["dest"] | "";
      const char* p = doc["path"] | "";
      if (d && strlen(d) > 0) targetDest = String(d);
      if (p && strlen(p) > 0) path = String(p);
    }
  }
  if (!path.length()) return (pkt.destId != _config.nodeId);

  if (targetDest.length() && targetDest != _config.nodeId) {
    addRoute(targetDest, pkt.srcId, pkt.hopCount + 1, loraRadioGetRSSI());
  }
  return (pkt.destId != _config.nodeId);
}

void LoRaMesh::processNeighborAdvertisement(const MeshPacket& pkt) {
  JsonDocument doc;
  DeserializationError err = deserializeJson(doc, pkt.payload);
  if (err) return;

  String nodeId = doc["node_id"] | "";
  int role = doc["role"] | 0;
  int hopCount = doc["hops_to_gw"] | 0;

  if (nodeId.length() > 0 && nodeId != _config.nodeId) {
    // Only direct 1-hop advertisements (pkt.hopCount == 0) reflect direct neighbors;
    // forwarded advertisements still establish multi-hop routes via addRoute in receiveMesh.
    if (pkt.hopCount == 0) {
      updateNeighbor(pkt.srcId.length() ? pkt.srcId : nodeId, loraRadioGetRSSI(), loraRadioGetSNR(),
                     (MeshRole_t)role, hopCount + 1);
    }
  }
}

bool LoRaMesh::isPacketForMe(const MeshPacket& pkt) {
  return pkt.destId == _config.nodeId || pkt.destId == "BROADCAST";
}

String LoRaMesh::generateMessageId() {
  ++_msgSeq;
  return String(millis()) + "_" + String(_msgSeq);
}
