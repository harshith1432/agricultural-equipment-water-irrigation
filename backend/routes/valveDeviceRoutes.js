/**
 * ESP32 Valve Controller Device Bridge (Express backend version)
 *
 * Firebase Cloud Functions would need the paid Blaze plan enabled to deploy,
 * so this bridge lives on the already-deployed Render Express backend
 * instead - same Firestore data, same fleet-provisioning model, no billing
 * change required. See firmware/ESP32_TTGO_LoRa32_IrrigationValve/README.md
 * for the full device onboarding flow this implements:
 *   1. Every ESP32 runs identical firmware and self-registers via
 *      POST /api/devices/register, getting back a unique authToken.
 *      It stays UNASSIGNED (valve forced CLOSED) until a human claims it
 *      (see POST /api/admin/devices/:deviceId/assign in adminRoutes.js).
 *   2. Once assigned, it polls GET /api/devices/command and reports back
 *      via POST /api/devices/ack using only its deviceId + its own
 *      authToken - it never needs to know its own farmId/plotId.
 */
import { Router } from 'express';
import crypto from 'crypto';
import { firestoreClient } from '../services/firestoreClient.js';
import { deviceLimiter } from '../middleware/rateLimiter.js';

const router = Router();

const DEVICE_OFFLINE_THRESHOLD_MS = 3 * 60 * 1000; // kept in sync with checkDeviceHeartbeats intent

function checkEnrollmentKey(req, res) {
  const providedKey = req.headers['x-enrollment-key'];
  const expectedKey = process.env.ENROLLMENT_KEY || 'agrispectra-esp32-fleet-enroll-2026';
  if (!providedKey || providedKey !== expectedKey) {
    res.status(401).json({ success: false, error: 'Unauthorized: invalid or missing enrollment key.' });
    return false;
  }
  return true;
}

/**
 * Resolves and authenticates the device making a /command or /ack request
 * using its own deviceId + per-device authToken (NOT a shared secret).
 */
async function resolveDevice(req, res) {
  const deviceId = req.method === 'GET' ? req.query.deviceId : (req.body || {}).deviceId;
  const providedToken = req.headers['x-device-api-key'] ||
                         req.headers['x-api-key'] ||
                         (req.headers.authorization || '').replace(/^Bearer\s+/i, '');

  if (!deviceId || !providedToken) {
    res.status(400).json({ success: false, error: 'deviceId (query/body) and X-Device-Api-Key header are required.' });
    return null;
  }

  const device = await firestoreClient.getDoc(`devices/${String(deviceId).slice(0, 80)}`);
  if (!device || device.authToken !== providedToken) {
    res.status(401).json({ success: false, error: 'Unauthorized: unknown device or invalid token.' });
    return null;
  }

  return { deviceId: device.id, deviceData: device };
}

/**
 * POST /api/devices/register
 * Body: { deviceId, firmwareVersion? }
 * Header: X-Enrollment-Key (shared, low-privilege - only creates a dormant record)
 * Idempotent: calling again for an already-known device just returns its existing token.
 */
router.post('/devices/register', deviceLimiter, async (req, res) => {
  if (!checkEnrollmentKey(req, res)) return;

  const { deviceId, firmwareVersion } = req.body || {};
  if (!deviceId) {
    return res.status(400).json({ success: false, error: 'deviceId is required.' });
  }

  try {
    const cleanId = String(deviceId).slice(0, 80);
    const existing = await firestoreClient.getDoc(`devices/${cleanId}`);

    if (existing) {
      await firestoreClient.updateDocument(`devices/${cleanId}`, {
        lastSeenAt: new Date().toISOString(),
        firmwareVersion: firmwareVersion || existing.firmwareVersion || null
      });
      return res.status(200).json({
        success: true,
        status: existing.status || 'UNASSIGNED',
        authToken: existing.authToken,
        farmId: existing.farmId || null,
        plotId: existing.plotId || null
      });
    }

    const authToken = crypto.randomBytes(24).toString('hex');
    await firestoreClient.setDocument(`devices/${cleanId}`, {
      status: 'UNASSIGNED',
      authToken,
      blocked: false,
      farmId: null,
      plotId: null,
      firmwareVersion: firmwareVersion || null,
      registeredAt: new Date().toISOString(),
      assignedAt: null,
      lastSeenAt: new Date().toISOString()
    }, { merge: true });

    res.status(201).json({ success: true, status: 'UNASSIGNED', authToken, farmId: null, plotId: null });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/devices/command?deviceId=...
 * Header: X-Device-Api-Key: <device's own authToken>
 * Polled by the ESP32 to learn the current desired valve state.
 * Unassigned/blocked devices are told to stay CLOSED - never trusted with
 * their own farmId/plotId, the server resolves it from the assignment.
 */
router.get('/devices/command', deviceLimiter, async (req, res) => {
  const resolved = await resolveDevice(req, res);
  if (!resolved) return;
  const { deviceId, deviceData } = resolved;

  try {
    await firestoreClient.updateDocument(`devices/${deviceId}`, { lastSeenAt: new Date().toISOString() });

    if (deviceData.blocked === true || deviceData.status !== 'ASSIGNED' || !deviceData.farmId || !deviceData.plotId) {
      return res.status(200).json({ success: true, assigned: false, valveState: 'CLOSED', serverTime: new Date().toISOString() });
    }

    const plot = await firestoreClient.getDoc(`farms/${deviceData.farmId}/plots/${deviceData.plotId}`);
    if (!plot) {
      return res.status(200).json({ success: true, assigned: false, valveState: 'CLOSED', serverTime: new Date().toISOString() });
    }

    const valve = plot.valve || { state: 'CLOSED' };
    res.status(200).json({
      success: true,
      assigned: true,
      farmId: deviceData.farmId,
      plotId: deviceData.plotId,
      valveState: valve.state === 'OPEN' ? 'OPEN' : 'CLOSED',
      timerEnd: valve.timerEnd || null,
      serverTime: new Date().toISOString()
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/devices/ack
 * Body: { deviceId, hardwareState: "OPEN"|"CLOSED", batteryMv?, rssiDbm? }
 * Header: X-Device-Api-Key: <device's own authToken>
 * Reported by the ESP32 right after it actuates the relay. farmId/plotId are
 * resolved server-side from the device's assignment - never trusted from the client.
 */
router.post('/devices/ack', deviceLimiter, async (req, res) => {
  const resolved = await resolveDevice(req, res);
  if (!resolved) return;
  const { deviceId, deviceData } = resolved;

  const { hardwareState, batteryMv, rssiDbm } = req.body || {};
  if (!hardwareState) {
    return res.status(400).json({ success: false, error: 'hardwareState is required.' });
  }

  if (deviceData.blocked === true || deviceData.status !== 'ASSIGNED' || !deviceData.farmId || !deviceData.plotId) {
    return res.status(200).json({ success: true, message: 'Ack received, device not currently permitted to report state.' });
  }

  const normalizedState = String(hardwareState).toUpperCase() === 'OPEN' ? 'OPEN' : 'CLOSED';

  try {
    const valveUpdate = {
      hardwareState: normalizedState,
      deviceOnline: true,
      deviceId,
      lastDeviceAckAt: new Date().toISOString()
    };
    if (batteryMv !== undefined) valveUpdate.batteryMv = Number(batteryMv);
    if (rssiDbm !== undefined) valveUpdate.rssiDbm = Number(rssiDbm);

    // Nested object, not a dotted key: firestoreClient.updateDocument() uses
    // set(..., {merge:true}), which deep-merges nested maps - a dotted string
    // key like 'valve.hardwareState' would instead create a literal top-level
    // field containing a dot, since merge (unlike update()) doesn't parse
    // dotted strings as field paths.
    await firestoreClient.updateDocument(`farms/${deviceData.farmId}/plots/${deviceData.plotId}`, { valve: valveUpdate });

    res.status(200).json({ success: true, message: `Hardware ack recorded: ${normalizedState}` });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

export default router;
export { DEVICE_OFFLINE_THRESHOLD_MS };
