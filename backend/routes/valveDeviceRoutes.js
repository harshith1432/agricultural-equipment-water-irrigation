/**
 * ESP32 Irrigation Valve Device Provisioning, Telemetry & Polling-Deprecation Routes
 *
 * Architecture (LoRa Gateway + Nodes):
 *   1. GATEWAY ESP32: WiFi + WebSocket to backend, LoRa radio to nodes
 *      - Calls POST /api/devices/register with deviceType: "GATEWAY"
 *      - Maintains persistent WSS at wss://<host>/ws/device
 *      - Receives VALVE_COMMAND for its own valve OR for child nodes
 *      - Forwards node commands via LoRa, relays ACKs back via WebSocket
 *   2. NODE ESP32: LoRa only (no WiFi), battery-powered
 *      - Does NOT call register endpoint directly
 *      - Registered via admin: POST /api/devices/register with deviceType: "NODE", gatewayId
 *      - Gateway handles LoRa communication, node sleeps between listen windows
 *   3. Command flow: Backend → Gateway WebSocket → LoRa → Node → LoRa ACK → Gateway WebSocket → Backend
 *   4. HTTP command polling eliminated (410 Gone).
 */

import crypto from 'crypto';
import { Router } from 'express';
import { firestoreClient } from '../services/firestoreClient.js';
import { adminConsoleService } from '../services/adminConsoleService.js';
import { authenticate, requireAdmin } from '../middleware/authMiddleware.js';
import { deviceLimiter, standardApiLimiter } from '../middleware/rateLimiter.js';
import {
  deviceWsManager,
  hashDeviceToken,
  verifyDeviceToken
} from '../services/deviceWsManager.js';

const router = Router();

const VALID_TELEMETRY_FIELDS = new Set([
  'rssi',
  'batteryV',
  'flowLph',
  'pressureBar',
  'soilMoisture',
  'ambientTempC',
  'firmwareVersion',
  'uptimeSeconds'
]);

const MAX_TELEMETRY_HISTORY_PER_DEVICE = 500;
const telemetryPruneCounter = new Map();

function sanitizeTelemetry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const clean = {};
  for (const key of VALID_TELEMETRY_FIELDS) {
    if (raw[key] === undefined || raw[key] === null) continue;
    if (key === 'firmwareVersion') {
      clean[key] = String(raw[key]).slice(0, 40);
    } else {
      const n = Number(raw[key]);
      if (Number.isFinite(n)) clean[key] = n;
    }
  }
  return Object.keys(clean).length > 0 ? clean : null;
}

function constantTimeStrEq(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Shared hashed-token authenticator for optional REST telemetry submission.
 */
async function authenticateDeviceHttp(req) {
  const deviceId = String(
    req.body?.deviceId || req.body?.device_id || req.query?.deviceId || req.headers['x-device-id'] || ''
  ).trim();
  const rawToken =
    req.headers['x-device-api-key'] ||
    (req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7).trim() : null);

  if (!deviceId || !rawToken) {
    return { ok: false, status: 401, error: 'Missing deviceId or device API token' };
  }

  const device = await firestoreClient.getDoc(`devices/${deviceId}`);
  if (!device) {
    return { ok: false, status: 401, error: 'Unknown device' };
  }

  if (!verifyDeviceToken(rawToken, device)) {
    return { ok: false, status: 401, error: 'Invalid device token' };
  }

  if (device.status === 'BLOCKED' || device.status === 'DECOMMISSIONED') {
    return { ok: false, status: 403, error: `Device is ${device.status}` };
  }

  return { ok: true, deviceId, device };
}

/**
 * POST /api/devices/register
 * Provisions an ESP32 controller and returns its initial per-device secret ONCE.
 * Firestore stores only `deviceTokenHash` (SHA-256), never the plaintext token.
 */
router.post('/devices/register', deviceLimiter, async (req, res) => {
  try {
    const providedKey = req.headers['x-enrollment-key'];
    const expectedKey = process.env.ENROLLMENT_KEY;
    if (!expectedKey) {
      return res.status(503).json({
        ok: false,
        error: 'Device enrollment disabled: ENROLLMENT_KEY is not configured on backend'
      });
    }
    if (!constantTimeStrEq(providedKey, expectedKey)) {
      return res.status(401).json({ ok: false, error: 'Invalid X-Enrollment-Key' });
    }

    const { 
      deviceId, firmwareVersion, macAddress, hardwareType, valveId,
      deviceType = 'GATEWAY',  // 'GATEWAY' or 'NODE'
      gatewayId = null         // Required for NODE type
    } = req.body || {};
    
    if (!deviceId || typeof deviceId !== 'string' || !/^[A-Za-z0-9_-]{3,64}$/.test(deviceId.trim())) {
      return res.status(400).json({ ok: false, error: 'Invalid deviceId (3-64 alphanumeric/_/- chars required)' });
    }
    const cleanId = deviceId.trim();
    
    // Validate deviceType
    if (!['GATEWAY', 'NODE'].includes(deviceType.toUpperCase())) {
      return res.status(400).json({ ok: false, error: 'deviceType must be GATEWAY or NODE' });
    }
    const type = deviceType.toUpperCase();
    
    // NODE requires gatewayId
    if (type === 'NODE' && (!gatewayId || typeof gatewayId !== 'string')) {
      return res.status(400).json({ ok: false, error: 'NODE registration requires gatewayId' });
    }
    
    // Verify gateway exists if provided
    if (gatewayId) {
      const gateway = await firestoreClient.getDoc(`devices/${gatewayId}`);
      if (!gateway) {
        return res.status(400).json({ ok: false, error: 'Specified gatewayId does not exist' });
      }
      if (gateway.deviceType !== 'GATEWAY') {
        return res.status(400).json({ ok: false, error: 'gatewayId must reference a GATEWAY device' });
      }
    }

    const existing = await firestoreClient.getDoc(`devices/${cleanId}`);
    const now = new Date().toISOString();

    if (existing) {
      if (existing.status === 'DECOMMISSIONED') {
        return res.status(403).json({ ok: false, error: 'Device has been decommissioned' });
      }
      // Update metadata only
      const updateData = {
        firmwareVersion: firmwareVersion ? String(firmwareVersion).slice(0, 40) : existing.firmwareVersion,
        macAddress: macAddress ? String(macAddress).slice(0, 32) : (existing.macAddress || null),
        hardwareType: hardwareType ? String(hardwareType).slice(0, 60) : (existing.hardwareType || 'ESP32_TTGO_LoRa32_V2.1'),
        lastSeenAt: now
      };
      if (gatewayId) updateData.gatewayId = gatewayId;
      if (type) updateData.deviceType = type;
      
      await firestoreClient.setDocument(`devices/${cleanId}`, updateData, { merge: true });

      return res.status(200).json({
        ok: true,
        alreadyRegistered: true,
        deviceId: cleanId,
        status: existing.status || 'UNASSIGNED',
        wsPath: '/ws/device',
        farmId: existing.farmId || null,
        plotId: existing.plotId || null,
        valveId: existing.valveId || null,
        deviceType: existing.deviceType || 'GATEWAY',
        gatewayId: existing.gatewayId || null
      });
    }

    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = hashDeviceToken(rawToken);
    const docData = {
      id: cleanId,
      deviceId: cleanId,
      device_id: cleanId,
      deviceTokenHash: tokenHash,
      device_token_hash: tokenHash,
      firmwareVersion: firmwareVersion ? String(firmwareVersion).slice(0, 40) : '3.0.0-ws',
      macAddress: macAddress ? String(macAddress).slice(0, 32) : null,
      hardwareType: hardwareType ? String(hardwareType).slice(0, 60) : 'ESP32_TTGO_LoRa32_V2.1',
      deviceType: type,
      gatewayId: type === 'NODE' ? gatewayId : null,
      status: 'UNASSIGNED',
      connectionStatus: 'OFFLINE',
      connection_status: 'OFFLINE',
      online: false,
      farmId: null,
      plotId: null,
      valveId: valveId ? String(valveId).slice(0, 20) : null,
      lastHardwareState: 'CLOSED',
      reportedState: 'OFF',
      registeredAt: now,
      lastSeenAt: now
    };
    await firestoreClient.setDocument(`devices/${cleanId}`, docData, { merge: false });
    adminConsoleService.emitEvent('device_event', {
      action: 'registered',
      deviceId: cleanId,
      status: 'UNASSIGNED',
      deviceType: type,
      gatewayId: type === 'NODE' ? gatewayId : null,
      ts: now
    });

    return res.status(201).json({
      ok: true,
      deviceId: cleanId,
      authToken: rawToken,
      deviceToken: rawToken,
      wsPath: '/ws/device',
      status: 'UNASSIGNED',
      deviceType: type,
      gatewayId: type === 'NODE' ? gatewayId : null
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

/**
 * GET /api/devices/command
 * REMOVED: Continuous HTTP command polling is permanently disabled.
 * ESP32 controllers must connect over WSS (/ws/device) and listen for VALVE_COMMAND.
 */
router.get('/devices/command', (req, res) => {
  return res.status(410).json({
    ok: false,
    success: false,
    code: 'HTTP_POLLING_REMOVED',
    error: 'ESP32 HTTP command polling has been removed. Connect via persistent WebSocket at /ws/device.',
    wsPath: '/ws/device'
  });
});

/**
 * POST /api/devices/ack
 * REMOVED: Valve command ACKs travel over the persistent /ws/device WebSocket (COMMAND_ACK).
 */
router.post('/devices/ack', (req, res) => {
  return res.status(410).json({
    ok: false,
    success: false,
    code: 'HTTP_POLLING_ACK_REMOVED',
    error: 'Send COMMAND_ACK frames over the persistent WebSocket connection (/ws/device).',
    wsPath: '/ws/device'
  });
});

/**
 * POST /api/devices/telemetry
 * Preserved HTTP endpoint for environmental / hydraulic / sensor telemetry ingestion
 * (separate from valve command control, authenticated with hashed device token).
 */
router.post('/devices/telemetry', standardApiLimiter, deviceLimiter, async (req, res) => {
  try {
    const auth = await authenticateDeviceHttp(req);
    if (!auth.ok) {
      return res.status(auth.status).json({ ok: false, error: auth.error });
    }

    const { deviceId, device } = auth;
    const now = new Date().toISOString();
    const cleanTelemetry = sanitizeTelemetry(req.body?.telemetry || req.body);

    const devicePatch = {
      lastSeenAt: now,
      last_seen: now
    };
    if (cleanTelemetry) {
      devicePatch.lastTelemetry = { ...cleanTelemetry, ts: now };
      const logId = `tel_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
      await firestoreClient.setDocument(`devices/${deviceId}/telemetry/${logId}`, {
        id: logId,
        deviceId,
        farmId: device.farmId || null,
        plotId: device.plotId || null,
        ts: now,
        ...cleanTelemetry
      }, { merge: false });

      const count = (telemetryPruneCounter.get(deviceId) || 0) + 1;
      telemetryPruneCounter.set(deviceId, count);
      if (count % 50 === 0) {
        firestoreClient.getCollection(`devices/${deviceId}/telemetry`, {
          orderBy: { field: 'ts', direction: 'DESCENDING' },
          limit: MAX_TELEMETRY_HISTORY_PER_DEVICE + 100
        }).then((docs) => {
          if (docs.length > MAX_TELEMETRY_HISTORY_PER_DEVICE) {
            return Promise.all(
              docs.slice(MAX_TELEMETRY_HISTORY_PER_DEVICE).map(d =>
                firestoreClient.deleteDocument(`devices/${deviceId}/telemetry/${d.id}`).catch(() => {})
              )
            );
          }
        }).catch(() => {});
      }
    }

    await firestoreClient.setDocument(`devices/${deviceId}`, devicePatch, { merge: true });

    const safetyTrigger = await adminConsoleService.evaluateTelemetrySafety({
      deviceId,
      device,
      telemetry: cleanTelemetry,
      reportedState: device.lastHardwareState || 'CLOSED'
    });

    if (device.farmId && device.plotId && cleanTelemetry) {
      await firestoreClient.setDocument(`farms/${device.farmId}/plots/${device.plotId}`, {
        valve: {
          rssi: cleanTelemetry.rssi ?? null,
          batteryV: cleanTelemetry.batteryV ?? null,
          flowRateLph: cleanTelemetry.flowLph ?? null,
          pressureBar: cleanTelemetry.pressureBar ?? null
        },
        updatedAt: now
      }, { merge: true });
    }

    deviceWsManager.broadcastClientEvent('device_telemetry', {
      deviceId,
      farmId: device.farmId || null,
      plotId: device.plotId || null,
      telemetry: cleanTelemetry,
      ts: now
    });

    return res.status(200).json({
      ok: true,
      deviceId,
      safetyTrigger: safetyTrigger || null
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

function stripDeviceSecrets(device = {}) {
  const { authToken, deviceTokenHash, device_token_hash, ...safe } = device;
  return {
    ...safe,
    hasAuthToken: Boolean(deviceTokenHash || device_token_hash || authToken)
  };
}

/**
 * GET /api/devices/gateways
 * List all gateway devices with their assigned nodes
 */
router.get('/devices/gateways', standardApiLimiter, authenticate, requireAdmin, async (req, res) => {
  try {
    const allDevices = await firestoreClient.getCollection('devices', {
      orderBy: { field: 'registeredAt', direction: 'DESCENDING' }
    });
    
    const gateways = allDevices.filter(d => d.deviceType === 'GATEWAY');
    const nodes = allDevices.filter(d => d.deviceType === 'NODE');
    
    const result = gateways.map(gw => ({
      ...stripDeviceSecrets(gw),
      nodes: nodes.filter(n => n.gatewayId === gw.deviceId).map(n => ({
        deviceId: n.deviceId,
        status: n.status,
        farmId: n.farmId,
        plotId: n.plotId,
        valveId: n.valveId,
        lastSeenAt: n.lastSeenAt,
        connectionStatus: n.connectionStatus,
        reportedState: n.reportedState
      }))
    }));
    
    return res.status(200).json({ ok: true, count: result.length, data: result });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

/**
 * GET /api/devices/:gatewayId/nodes
 * List all nodes assigned to a specific gateway
 */
router.get('/devices/:gatewayId/nodes', standardApiLimiter, authenticate, requireAdmin, async (req, res) => {
  try {
    const { gatewayId } = req.params;
    const gateway = await firestoreClient.getDoc(`devices/${gatewayId}`);
    if (!gateway || gateway.deviceType !== 'GATEWAY') {
      return res.status(404).json({ ok: false, error: 'Gateway not found' });
    }
    
    const nodes = await firestoreClient.getCollection('devices', {
      where: [{ field: 'gatewayId', operator: '==', value: gatewayId }],
      orderBy: { field: 'registeredAt', direction: 'DESCENDING' }
    });
    
    return res.status(200).json({ ok: true, gatewayId, count: nodes.length, data: nodes.map(stripDeviceSecrets) });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

/**
 * POST /api/devices/:gatewayId/nodes/assign
 * Assign a node to a gateway (admin action)
 * Body: { nodeId: "NODE_123" }
 */
router.post('/devices/:gatewayId/nodes/assign', standardApiLimiter, authenticate, requireAdmin, async (req, res) => {
  try {
    const { gatewayId } = req.params;
    const { nodeId } = req.body || {};
    
    if (!nodeId) {
      return res.status(400).json({ ok: false, error: 'nodeId required' });
    }
    
    const gateway = await firestoreClient.getDoc(`devices/${gatewayId}`);
    if (!gateway || gateway.deviceType !== 'GATEWAY') {
      return res.status(404).json({ ok: false, error: 'Gateway not found' });
    }
    
    const node = await firestoreClient.getDoc(`devices/${nodeId}`);
    if (!node) {
      return res.status(404).json({ ok: false, error: 'Node not found' });
    }
    if (node.deviceType !== 'NODE') {
      return res.status(400).json({ ok: false, error: 'Device is not a NODE type' });
    }
    if (node.gatewayId && node.gatewayId !== gatewayId) {
      return res.status(400).json({ ok: false, error: `Node already assigned to gateway ${node.gatewayId}` });
    }
    
    const now = new Date().toISOString();
    await firestoreClient.setDocument(`devices/${nodeId}`, {
      gatewayId,
      lastSeenAt: now
    }, { merge: true });
    
    // Notify gateway via WebSocket if online
    if (deviceWsManager.isDeviceOnline(gatewayId)) {
      deviceWsManager.sendCommand(gatewayId, {
        type: 'NODE_ASSIGNED',
        node_id: nodeId,
        node_token: node.deviceTokenHash ? null : 'USE_STORED', // Gateway has node's token if pre-provisioned
        ts: now
      });
    }
    
    adminConsoleService.emitEvent('device_event', {
      action: 'node_assigned',
      gatewayId,
      nodeId,
      ts: now
    });
    
    return res.status(200).json({ ok: true, gatewayId, nodeId, message: 'Node assigned to gateway' });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

/**
 * POST /api/devices/:gatewayId/nodes/unassign
 * Unassign a node from its gateway
 * Body: { nodeId: "NODE_123" }
 */
router.post('/devices/:gatewayId/nodes/unassign', standardApiLimiter, authenticate, requireAdmin, async (req, res) => {
  try {
    const { gatewayId } = req.params;
    const { nodeId } = req.body || {};
    
    if (!nodeId) {
      return res.status(400).json({ ok: false, error: 'nodeId required' });
    }
    
    const node = await firestoreClient.getDoc(`devices/${nodeId}`);
    if (!node) {
      return res.status(404).json({ ok: false, error: 'Node not found' });
    }
    if (node.gatewayId !== gatewayId) {
      return res.status(400).json({ ok: false, error: 'Node not assigned to this gateway' });
    }
    
    const now = new Date().toISOString();
    await firestoreClient.setDocument(`devices/${nodeId}`, {
      gatewayId: null,
      lastSeenAt: now
    }, { merge: true });
    
    // Notify gateway via WebSocket if online
    if (deviceWsManager.isDeviceOnline(gatewayId)) {
      deviceWsManager.sendCommand(gatewayId, {
        type: 'NODE_UNASSIGNED',
        node_id: nodeId,
        ts: now
      });
    }
    
    adminConsoleService.emitEvent('device_event', {
      action: 'node_unassigned',
      gatewayId,
      nodeId,
      ts: now
    });
    
    return res.status(200).json({ ok: true, gatewayId, nodeId, message: 'Node unassigned from gateway' });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

/**
 * POST /api/devices/:deviceId/rotate-key
 * Rotate device token (admin action) - works for both GATEWAY and NODE
 */
router.post('/devices/:deviceId/rotate-key', standardApiLimiter, authenticate, requireAdmin, async (req, res) => {
  try {
    const { deviceId } = req.params;
    const device = await firestoreClient.getDoc(`devices/${deviceId}`);
    if (!device) {
      return res.status(404).json({ ok: false, error: 'Device not found' });
    }
    
    const rawToken = crypto.randomBytes(32).toString('hex');
    const tokenHash = hashDeviceToken(rawToken);
    const now = new Date().toISOString();
    
    await firestoreClient.setDocument(`devices/${deviceId}`, {
      deviceTokenHash: tokenHash,
      device_token_hash: tokenHash,
      lastSeenAt: now
    }, { merge: true });
    
    // If gateway, notify it to update node tokens too
    if (device.deviceType === 'GATEWAY' && deviceWsManager.isDeviceOnline(deviceId)) {
      deviceWsManager.sendCommand(deviceId, {
        type: 'TOKEN_ROTATED',
        device_id: deviceId,
        new_token: rawToken, // Only sent once, gateway must distribute to nodes
        ts: now
      });
    }
    
    return res.status(200).json({
      ok: true,
      deviceId,
      deviceToken: rawToken,
      message: 'Token rotated. Update device firmware with new token.'
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

export default router;
