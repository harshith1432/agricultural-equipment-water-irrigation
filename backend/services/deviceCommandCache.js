/**
 * In-memory cache for the ESP32 device-bridge poll (GET /api/devices/command).
 *
 * The fleet firmware polls every ~3s per device. Previously that meant one
 * Firestore read for the device's auth doc PLUS one Firestore read for its
 * plot's valve state, and one Firestore write for heartbeat telemetry - on
 * every single poll, from every device, whether or not anything changed.
 *
 * Instead: serve the device doc and the valve's desired state from memory,
 * and have every code path that actually changes them (assign/unassign/
 * block/unblock a device, open/close a valve, emergency killswitch) call
 * the matching invalidate*() function right after its Firestore write
 * commits. A cache hit is then never stale beyond "since the last real
 * change" - SAFETY_TTL_MS below only guards against a future write path
 * forgetting to invalidate, it is not load-bearing for correctness.
 *
 * Heartbeat fields (lastSeenAt/rssiDbm/batteryMv/uptimeSeconds) are buffered
 * in memory and flushed to Firestore at most once per HEARTBEAT_FLUSH_MS per
 * device, since they're low-stakes telemetry that doesn't need a write on
 * every poll.
 */

const SAFETY_TTL_MS = 15000;
const HEARTBEAT_FLUSH_MS = 20000;

const commandCache = new Map(); // `${farmId}/${plotId}` -> { payload, cachedAt }
const deviceAuthCache = new Map(); // deviceId -> { deviceData, cachedAt }
const pendingHeartbeats = new Map(); // deviceId -> { patch, lastFlushedAt }

function plotKey(farmId, plotId) {
  return `${farmId}/${plotId}`;
}

function getCachedCommand(farmId, plotId) {
  const key = plotKey(farmId, plotId);
  const entry = commandCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.cachedAt > SAFETY_TTL_MS) {
    commandCache.delete(key);
    return null;
  }
  return entry.payload;
}

function setCachedCommand(farmId, plotId, payload) {
  commandCache.set(plotKey(farmId, plotId), { payload, cachedAt: Date.now() });
}

function invalidateCommand(farmId, plotId) {
  if (!farmId || !plotId) return;
  commandCache.delete(plotKey(farmId, plotId));
}

function getCachedDevice(deviceId) {
  const entry = deviceAuthCache.get(deviceId);
  if (!entry) return null;
  if (Date.now() - entry.cachedAt > SAFETY_TTL_MS) {
    deviceAuthCache.delete(deviceId);
    return null;
  }
  return entry.deviceData;
}

function setCachedDevice(deviceId, deviceData) {
  deviceAuthCache.set(deviceId, { deviceData, cachedAt: Date.now() });
}

function invalidateDevice(deviceId) {
  deviceAuthCache.delete(deviceId);
}

/**
 * Merges a heartbeat patch into the pending buffer for a device. Returns the
 * merged patch (and resets the buffer) only when it's actually due to be
 * flushed to Firestore; returns null otherwise, meaning "nothing to write
 * yet, keep buffering."
 */
function bufferHeartbeat(deviceId, patch) {
  const existing = pendingHeartbeats.get(deviceId);
  const merged = { ...(existing ? existing.patch : {}), ...patch };
  const lastFlushedAt = existing ? existing.lastFlushedAt : 0;

  if (Date.now() - lastFlushedAt <= HEARTBEAT_FLUSH_MS) {
    pendingHeartbeats.set(deviceId, { patch: merged, lastFlushedAt });
    return null;
  }

  pendingHeartbeats.set(deviceId, { patch: {}, lastFlushedAt: Date.now() });
  return merged;
}

export {
  getCachedCommand,
  setCachedCommand,
  invalidateCommand,
  getCachedDevice,
  setCachedDevice,
  invalidateDevice,
  bufferHeartbeat
};
