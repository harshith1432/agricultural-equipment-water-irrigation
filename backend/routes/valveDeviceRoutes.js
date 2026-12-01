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
import { adminConsoleService } from '../services/adminConsoleService.js';
import { deviceLimiter } from '../middleware/rateLimiter.js';
import * as deviceCommandCache from '../services/deviceCommandCache.js';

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

  const cleanId = String(deviceId).slice(0, 80);
  let device = deviceCommandCache.getCachedDevice(cleanId);
  if (!device) {
    device = await firestoreClient.getDoc(`devices/${cleanId}`);
    if (device) deviceCommandCache.setCachedDevice(cleanId, device);
  }
  if (!device || device.authToken !== providedToken) {
    res.status(401).json({ success: false, error: 'Unauthorized: unknown device or invalid token.' });
    return null;
  }

  return { deviceId: device.id, deviceData: device };
}

/**
 * POST /api/devices/register
 * Body: { deviceId, firmwareVersion?, macAddress? }
 * Header: X-Enrollment-Key (shared, low-privilege - only creates a dormant record)
 * Idempotent: calling again for an already-known device just returns its existing token.
 */
router.post('/devices/register', deviceLimiter, async (req, res) => {
  if (!checkEnrollmentKey(req, res)) return;

  const { deviceId, firmwareVersion, macAddress } = req.body || {};
  if (!deviceId) {
    return res.status(400).json({ success: false, error: 'deviceId is required.' });
  }

  try {
    const cleanId = String(deviceId).slice(0, 80);
    const existing = await firestoreClient.getDoc(`devices/${cleanId}`);
    const nowIso = new Date().toISOString();

    if (existing) {
      await firestoreClient.updateDocument(`devices/${cleanId}`, {
        lastSeenAt: nowIso,
        firmwareVersion: firmwareVersion || existing.firmwareVersion || null,
        ...(macAddress ? { macAddress } : {})
      });
      deviceCommandCache.invalidateDevice(cleanId);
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
      macAddress: macAddress || null,
      firmwareVersion: firmwareVersion || null,
      registeredAt: nowIso,
      assignedAt: null,
      lastSeenAt: nowIso
    }, { merge: true });

    adminConsoleService.emitEvent('device_event', {
      deviceId: cleanId,
      action: 'REGISTERED',
      farmId: null,
      plotId: null,
      status: 'UNASSIGNED'
    });
    adminConsoleService.emitInvalidation('devices', null, 'device_registered');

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
    // Heartbeat telemetry is low-stakes and changes every poll - buffer it
    // in memory and flush to Firestore at most once per ~20s per device
    // instead of writing on literally every 3s poll.
    const heartbeatPatch = { lastSeenAt: new Date().toISOString() };
    if (req.query.rssiDbm !== undefined && Number.isFinite(Number(req.query.rssiDbm))) {
      heartbeatPatch.rssiDbm = Number(req.query.rssiDbm);
    }
    if (req.query.batteryMv !== undefined && Number.isFinite(Number(req.query.batteryMv))) {
      heartbeatPatch.batteryMv = Number(req.query.batteryMv);
    }
    if (req.query.uptimeSeconds !== undefined && Number.isFinite(Number(req.query.uptimeSeconds))) {
      heartbeatPatch.uptimeSeconds = Number(req.query.uptimeSeconds);
    }
    const dueFlush = deviceCommandCache.bufferHeartbeat(deviceId, heartbeatPatch);
    if (dueFlush) {
      firestoreClient.updateDocument(`devices/${deviceId}`, dueFlush).catch(() => {});
    }

    if (deviceData.blocked === true || deviceData.status !== 'ASSIGNED' || !deviceData.farmId || !deviceData.plotId) {
      return res.status(200).json({ success: true, assigned: false, valveState: 'CLOSED', serverTime: new Date().toISOString() });
    }

    // Serve the desired valve state from cache unless a real command
    // (open/close/killswitch) has invalidated it since the last poll.
    let commandPayload = deviceCommandCache.getCachedCommand(deviceData.farmId, deviceData.plotId);
    if (!commandPayload) {
      const plot = await firestoreClient.getDoc(`farms/${deviceData.farmId}/plots/${deviceData.plotId}`);
      if (!plot) {
        return res.status(200).json({ success: true, assigned: false, valveState: 'CLOSED', serverTime: new Date().toISOString() });
      }
      const valve = plot.valve || { state: 'CLOSED' };
      commandPayload = {
        assigned: true,
        farmId: deviceData.farmId,
        plotId: deviceData.plotId,
        valveState: valve.state === 'OPEN' ? 'OPEN' : 'CLOSED',
        commandNonce: valve.commandNonce ?? 0,
        timerEnd: valve.timerEnd || null
      };
      deviceCommandCache.setCachedCommand(deviceData.farmId, deviceData.plotId, commandPayload);
    }

    res.status(200).json({
      success: true,
      ...commandPayload,
      serverTime: new Date().toISOString()
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/devices/ack
 * Body: { deviceId, hardwareState: "OPEN"|"CLOSED", batteryMv?, rssiDbm?, pressureBar?, uptimeSeconds?, ackLatencyMs? }
 * Header: X-Device-Api-Key: <device's own authToken>
 * Reported by the ESP32 right after it actuates the relay. farmId/plotId are
 * resolved server-side from the device's assignment - never trusted from the client.
 */
router.post('/devices/ack', deviceLimiter, async (req, res) => {
  const resolved = await resolveDevice(req, res);
  if (!resolved) return;
  const { deviceId, deviceData } = resolved;

  const { hardwareState, batteryMv, rssiDbm, pressureBar, uptimeSeconds, ackLatencyMs } = req.body || {};
  if (!hardwareState) {
    return res.status(400).json({ success: false, error: 'hardwareState is required.' });
  }

  if (deviceData.blocked === true || deviceData.status !== 'ASSIGNED' || !deviceData.farmId || !deviceData.plotId) {
    return res.status(200).json({ success: true, message: 'Ack received, device not currently permitted to report state.' });
  }

  const normalizedState = String(hardwareState).toUpperCase() === 'OPEN' ? 'OPEN' : 'CLOSED';
  const nowIso = new Date().toISOString();

  try {
    const [plot, settingsRes] = await Promise.all([
      firestoreClient.getDoc(`farms/${deviceData.farmId}/plots/${deviceData.plotId}`).catch(() => null),
      adminConsoleService.getSettings().catch(() => ({ settings: {} }))
    ]);

    const settings = settingsRes?.settings || {};
    const overpressureMaxBar = Number(settings.overpressureMaxBar) || 3.2;
    const lowPressureMinBar = Number(settings.lowPressureMinBar) || 0.4;
    const offlineThresholdMs = (Number(settings.offlineThresholdSec) || 180) * 1000;
    const desiredState = plot?.valve?.desiredState || plot?.valve?.state || null;
    const commandNonce = plot?.valve?.commandNonce ?? null;

    const valveUpdate = {
      hardwareState: normalizedState,
      deviceOnline: true,
      deviceId,
      lastDeviceAckAt: nowIso
    };
    const devicePatch = {
      lastSeenAt: nowIso,
      lastAckAt: nowIso,
      hardwareState: normalizedState,
      desiredState,
      updatedAt: nowIso
    };

    if (batteryMv !== undefined && Number.isFinite(Number(batteryMv))) {
      valveUpdate.batteryMv = Number(batteryMv);
      devicePatch.batteryMv = Number(batteryMv);
    }
    if (rssiDbm !== undefined && Number.isFinite(Number(rssiDbm))) {
      valveUpdate.rssiDbm = Number(rssiDbm);
      devicePatch.rssiDbm = Number(rssiDbm);
    }
    if (pressureBar !== undefined && Number.isFinite(Number(pressureBar))) {
      valveUpdate.pressureBar = Number(pressureBar);
      devicePatch.pressureBar = Number(pressureBar);
    }
    if (uptimeSeconds !== undefined && Number.isFinite(Number(uptimeSeconds))) {
      devicePatch.uptimeSeconds = Number(uptimeSeconds);
    }

    const telId = `tel_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    const telemetryRecord = {
      id: telId,
      deviceId,
      farmId: deviceData.farmId,
      plotId: deviceData.plotId,
      hardwareState: normalizedState,
      desiredState,
      batteryMv: devicePatch.batteryMv ?? null,
      rssiDbm: devicePatch.rssiDbm ?? null,
      pressureBar: devicePatch.pressureBar ?? null,
      uptimeSeconds: devicePatch.uptimeSeconds ?? null,
      ackLatencyMs: ackLatencyMs !== undefined && Number.isFinite(Number(ackLatencyMs)) ? Number(ackLatencyMs) : null,
      source: 'ESP32_ACK',
      timestamp: nowIso
    };

    // Nested object, not a dotted key: firestoreClient.updateDocument() uses
    // set(..., {merge:true}), which deep-merges nested maps.
    await Promise.all([
      firestoreClient.updateDocument(`farms/${deviceData.farmId}/plots/${deviceData.plotId}`, { valve: valveUpdate }),
      firestoreClient.setDocument(`devices/${deviceId}`, devicePatch, { merge: true }),
      firestoreClient.setDocument(`telemetry_logs/${telId}`, telemetryRecord, { merge: false })
    ]);

    adminConsoleService.emitEvent('valve_ack', {
      farmId: deviceData.farmId,
      plotId: deviceData.plotId,
      deviceId,
      state: normalizedState,
      desiredState: desiredState || normalizedState,
      hardwareState: normalizedState,
      commandNonce
    });

    adminConsoleService.emitEvent('device_event', {
      deviceId,
      action: 'ACK',
      farmId: deviceData.farmId,
      plotId: deviceData.plotId,
      status: deviceData.status
    });

    // Anomaly safety checks (overpressure, low pressure while open, offline-while-open / mismatch)
    const parsedPressure = devicePatch.pressureBar;
    if (parsedPressure !== undefined) {
      if (parsedPressure > overpressureMaxBar) {
        await adminConsoleService.createSafetyIncident({
          severity: 'CRITICAL',
          type: 'OVERPRESSURE',
          farmId: deviceData.farmId,
          plotId: deviceData.plotId,
          deviceId,
          message: `Mainline overpressure (${parsedPressure} Bar > ${overpressureMaxBar} Bar max) reported by ${deviceId}`
        }, deviceId).catch(() => {});
      } else if (normalizedState === 'OPEN' && parsedPressure < lowPressureMinBar) {
        await adminConsoleService.createSafetyIncident({
          severity: 'HIGH',
          type: 'LOW_PRESSURE',
          farmId: deviceData.farmId,
          plotId: deviceData.plotId,
          deviceId,
          message: `Low line pressure (${parsedPressure} Bar < ${lowPressureMinBar} Bar min) while valve OPEN on ${deviceId}`
        }, deviceId).catch(() => {});
      }
    }

    const prevSeenMs = deviceData.lastSeenAt ? new Date(deviceData.lastSeenAt).getTime() : 0;
    const wasOffline = prevSeenMs > 0 && (Date.now() - prevSeenMs) > offlineThresholdMs;
    if (normalizedState === 'OPEN' && wasOffline) {
      await adminConsoleService.createSafetyIncident({
        severity: 'HIGH',
        type: 'OFFLINE_WHILE_OPEN',
        farmId: deviceData.farmId,
        plotId: deviceData.plotId,
        deviceId,
        message: `Device ${deviceId} reconnected after offline gap while valve reported OPEN`
      }, deviceId).catch(() => {});
    } else if (normalizedState === 'OPEN' && desiredState === 'CLOSED') {
      await adminConsoleService.createSafetyIncident({
        severity: 'HIGH',
        type: 'VALVE_STATE_MISMATCH',
        farmId: deviceData.farmId,
        plotId: deviceData.plotId,
        deviceId,
        message: `Hardware mismatch on ${deviceId}: hardwareState=OPEN while desiredState=CLOSED`
      }, deviceId).catch(() => {});
    }

    res.status(200).json({ success: true, message: `Hardware ack recorded: ${normalizedState}`, telemetryId: telId });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

export default router;
export { DEVICE_OFFLINE_THRESHOLD_MS };
