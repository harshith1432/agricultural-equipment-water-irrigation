/**
 * HTTPS Device Bridge for Physical Valve Controllers (ESP32 fleet)
 *
 * Fleet onboarding flow (no per-device firmware hardcoding):
 *   1. Every ESP32 runs the identical compiled firmware.
 *   2. On first boot it derives its own deviceId from its MAC and calls
 *      registerDevice(), getting back a unique authToken stored in flash.
 *      It stays UNASSIGNED (valve forced CLOSED) until a human claims it.
 *   3. An admin calls assignDevice() (or edits the devices/{deviceId} doc
 *      directly in the Firebase console) to map it to a real farmId/plotId.
 *   4. From then on the device polls getValveCommand() and posts
 *      postValveAck() using only its deviceId + its own authToken —
 *      the server resolves farmId/plotId itself, the device never needs to
 *      know or hardcode which plot it belongs to.
 */
const crypto = require("crypto");
const { onRequest } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const admin = require("firebase-admin");

const DEVICE_OFFLINE_THRESHOLD_MS = 3 * 60 * 1000; // 3 minutes without an ack => considered offline

function checkEnrollmentKey(req, res) {
  const providedKey = req.headers["x-enrollment-key"];
  const expectedKey = process.env.ENROLLMENT_KEY || "agrispectra-esp32-fleet-enroll-2026";
  if (!providedKey || providedKey !== expectedKey) {
    res.status(401).json({ error: "Unauthorized: invalid or missing enrollment key." });
    return false;
  }
  return true;
}

async function verifyAdmin(req) {
  const authHeader = req.headers.authorization || "";
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match) return null;
  try {
    const decoded = await admin.auth().verifyIdToken(match[1]);
    if (decoded.admin === true || decoded.role === "admin") return decoded;
    return null;
  } catch (error) {
    return null;
  }
}

/**
 * Resolves and authenticates the device making a getValveCommand/postValveAck
 * request using its own deviceId + per-device authToken (NOT a shared secret).
 */
async function resolveDevice(req, res) {
  const deviceId = req.method === "GET" ? req.query.deviceId : (req.body || {}).deviceId;
  const providedToken = req.headers["x-device-api-key"] ||
                        req.headers["x-api-key"] ||
                        req.headers["authorization"]?.replace(/^Bearer\s+/i, "");

  if (!deviceId || !providedToken) {
    res.status(400).json({ error: "deviceId (query/body) and X-Device-Api-Key header are required." });
    return null;
  }

  const db = admin.firestore();
  const deviceRef = db.collection("devices").doc(String(deviceId).slice(0, 80));
  const deviceSnap = await deviceRef.get();

  if (!deviceSnap.exists || deviceSnap.data().authToken !== providedToken) {
    res.status(401).json({ error: "Unauthorized: unknown device or invalid token." });
    return null;
  }

  return { deviceRef, deviceData: deviceSnap.data() };
}

/**
 * POST /registerDevice
 * Body: { deviceId, firmwareVersion? }
 * Header: X-Enrollment-Key (shared, low-privilege — only creates a dormant record)
 * Idempotent: calling again for an already-known device just returns its existing token.
 */
exports.registerDevice = onRequest(async (req, res) => {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed. Use POST." });
    return;
  }
  if (!checkEnrollmentKey(req, res)) return;

  const { deviceId, firmwareVersion } = req.body || {};
  if (!deviceId) {
    res.status(400).json({ error: "deviceId is required." });
    return;
  }

  try {
    const db = admin.firestore();
    const deviceRef = db.collection("devices").doc(String(deviceId).slice(0, 80));
    const deviceSnap = await deviceRef.get();

    if (deviceSnap.exists) {
      const data = deviceSnap.data();
      await deviceRef.update({
        lastSeenAt: admin.firestore.FieldValue.serverTimestamp(),
        firmwareVersion: firmwareVersion || data.firmwareVersion || null
      });
      res.status(200).json({
        success: true,
        status: data.status,
        authToken: data.authToken,
        farmId: data.farmId || null,
        plotId: data.plotId || null
      });
      return;
    }

    const authToken = crypto.randomBytes(24).toString("hex");
    await deviceRef.set({
      status: "UNASSIGNED",
      authToken,
      farmId: null,
      plotId: null,
      firmwareVersion: firmwareVersion || null,
      registeredAt: admin.firestore.FieldValue.serverTimestamp(),
      assignedAt: null,
      lastSeenAt: admin.firestore.FieldValue.serverTimestamp()
    });

    res.status(201).json({ success: true, status: "UNASSIGNED", authToken, farmId: null, plotId: null });
  } catch (error) {
    console.error("[ValveDeviceBridge] registerDevice error:", error);
    res.status(500).json({ error: "Internal server error.", details: error.message });
  }
});

/**
 * POST /assignDevice
 * Body: { deviceId, farmId, plotId }
 * Header: Authorization: Bearer <admin Firebase ID token>
 * Claims a previously-registered device onto a real farm/plot. No reflashing required.
 */
exports.assignDevice = onRequest(async (req, res) => {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed. Use POST." });
    return;
  }

  const admin_ = await verifyAdmin(req);
  if (!admin_) {
    res.status(401).json({ error: "Unauthorized: admin Firebase ID token required." });
    return;
  }

  const { deviceId, farmId, plotId } = req.body || {};
  if (!deviceId || !farmId || !plotId) {
    res.status(400).json({ error: "deviceId, farmId, and plotId are required." });
    return;
  }

  try {
    const db = admin.firestore();
    const deviceRef = db.collection("devices").doc(deviceId);
    const deviceSnap = await deviceRef.get();
    if (!deviceSnap.exists) {
      res.status(404).json({ error: `Device ${deviceId} has not registered itself yet.` });
      return;
    }

    const plotRef = db.collection("farms").doc(farmId).collection("plots").doc(plotId);
    const plotSnap = await plotRef.get();
    if (!plotSnap.exists) {
      res.status(404).json({ error: `Plot ${plotId} not found in farm ${farmId}.` });
      return;
    }

    await deviceRef.update({
      status: "ASSIGNED",
      farmId,
      plotId,
      assignedAt: admin.firestore.FieldValue.serverTimestamp()
    });
    await plotRef.update({ "valve.deviceId": deviceId });

    res.status(200).json({ success: true, message: `Device ${deviceId} assigned to ${farmId}/${plotId}.` });
  } catch (error) {
    console.error("[ValveDeviceBridge] assignDevice error:", error);
    res.status(500).json({ error: "Internal server error.", details: error.message });
  }
});

/**
 * GET /getValveCommand?deviceId=...
 * Header: X-Device-Api-Key: <device's own authToken>
 * Polled by the ESP32 to learn the current desired valve state.
 * Unassigned devices are told to stay CLOSED - they never need to know their own farmId/plotId.
 */
exports.getValveCommand = onRequest(async (req, res) => {
  const resolved = await resolveDevice(req, res);
  if (!resolved) return;
  const { deviceRef, deviceData } = resolved;

  try {
    await deviceRef.update({ lastSeenAt: admin.firestore.FieldValue.serverTimestamp() });

    if (deviceData.blocked === true || deviceData.status !== "ASSIGNED" || !deviceData.farmId || !deviceData.plotId) {
      res.status(200).json({ success: true, assigned: false, valveState: "CLOSED", serverTime: new Date().toISOString() });
      return;
    }

    const db = admin.firestore();
    const plotRef = db.collection("farms").doc(deviceData.farmId).collection("plots").doc(deviceData.plotId);
    const plotSnap = await plotRef.get();

    if (!plotSnap.exists) {
      res.status(200).json({ success: true, assigned: false, valveState: "CLOSED", serverTime: new Date().toISOString() });
      return;
    }

    const valve = plotSnap.data().valve || { state: "CLOSED" };
    const timerEnd = valve.timerEnd && valve.timerEnd.toDate ? valve.timerEnd.toDate().toISOString() : null;

    res.status(200).json({
      success: true,
      assigned: true,
      farmId: deviceData.farmId,
      plotId: deviceData.plotId,
      valveState: valve.state === "OPEN" ? "OPEN" : "CLOSED",
      timerEnd,
      serverTime: new Date().toISOString()
    });
  } catch (error) {
    console.error("[ValveDeviceBridge] getValveCommand error:", error);
    res.status(500).json({ error: "Internal server error.", details: error.message });
  }
});

/**
 * POST /postValveAck
 * Body: { deviceId, hardwareState: "OPEN"|"CLOSED", batteryMv?, rssiDbm? }
 * Header: X-Device-Api-Key: <device's own authToken>
 * Reported by the ESP32 right after it actuates the relay. farmId/plotId are
 * resolved server-side from the device's assignment - never trusted from the client.
 */
exports.postValveAck = onRequest(async (req, res) => {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed. Use POST." });
    return;
  }

  const resolved = await resolveDevice(req, res);
  if (!resolved) return;
  const { deviceRef, deviceData } = resolved;

  const { hardwareState, batteryMv, rssiDbm } = req.body || {};
  if (!hardwareState) {
    res.status(400).json({ error: "hardwareState is required." });
    return;
  }

  if (deviceData.blocked === true || deviceData.status !== "ASSIGNED" || !deviceData.farmId || !deviceData.plotId) {
    res.status(200).json({ success: true, message: "Ack received, device not currently permitted to report state." });
    return;
  }

  const normalizedState = String(hardwareState).toUpperCase() === "OPEN" ? "OPEN" : "CLOSED";

  try {
    const db = admin.firestore();
    const plotRef = db.collection("farms").doc(deviceData.farmId).collection("plots").doc(deviceData.plotId);

    const updatePayload = {
      "valve.hardwareState": normalizedState,
      "valve.deviceOnline": true,
      "valve.deviceId": deviceRef.id,
      "valve.lastDeviceAckAt": admin.firestore.FieldValue.serverTimestamp()
    };
    if (batteryMv !== undefined) updatePayload["valve.batteryMv"] = Number(batteryMv);
    if (rssiDbm !== undefined) updatePayload["valve.rssiDbm"] = Number(rssiDbm);

    await plotRef.update(updatePayload);

    res.status(200).json({ success: true, message: `Hardware ack recorded: ${normalizedState}` });
  } catch (error) {
    console.error("[ValveDeviceBridge] postValveAck error:", error);
    res.status(500).json({ error: "Internal server error.", details: error.message });
  }
});

/**
 * Scheduled Heartbeat Check:
 * Flags a valve's device as offline if no ack has been received recently,
 * so the UI doesn't keep showing a stale "online" hardware status.
 */
exports.checkDeviceHeartbeats = onSchedule("every 2 minutes", async () => {
  const db = admin.firestore();
  const now = Date.now();
  const farmsSnap = await db.collection("farms").get();

  for (const farmDoc of farmsSnap.docs) {
    const plotsSnap = await farmDoc.ref.collection("plots").where("valve.deviceOnline", "==", true).get();
    for (const plotDoc of plotsSnap.docs) {
      const valve = plotDoc.data().valve || {};
      const lastAck = valve.lastDeviceAckAt;
      const lastAckMillis = lastAck && lastAck.toMillis ? lastAck.toMillis() : null;

      if (!lastAckMillis || now - lastAckMillis > DEVICE_OFFLINE_THRESHOLD_MS) {
        console.log(`[ValveDeviceBridge] Device for plot ${plotDoc.id} missed heartbeat window. Marking offline.`);
        await plotDoc.ref.update({ "valve.deviceOnline": false });
      }
    }
  }
});
