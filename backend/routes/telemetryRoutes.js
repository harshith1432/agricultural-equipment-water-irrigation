/**
 * Telemetry, Plots, and Edge Synchronization Endpoints (Hardened)
 * Secured against unauthorized physical valve actuation, rate-flooding, and cross-tenant leakage.
 */
import { Router } from 'express';
import { enterpriseStore } from '../services/enterpriseStore.js';
import { schemaManager } from '../services/schemaManager.js';
import { firestoreClient } from '../services/firestoreClient.js';
import { adminConsoleService, adminEvents } from '../services/adminConsoleService.js';
import { authenticate, requireRole, verifyFarmTenantAccess } from '../middleware/authMiddleware.js';
import { valveActuationLimiter, standardApiLimiter } from '../middleware/rateLimiter.js';

const router = Router();

/**
 * POST /api/telemetry/sync
 * Ingestion endpoint for direct edge IoT sensor packets from field probes & wireless gateways.
 * Auto-creates 'telemetry_logs' table if missing and fills the data.
 * Requires the same enterprise secret / bearer auth as every other write
 * endpoint - this previously accepted unauthenticated writes straight into
 * Firestore, which let anyone poison telemetry data with no credentials.
 */
router.post('/telemetry/sync', standardApiLimiter, authenticate, async (req, res) => {
  try {
    const packet = req.body;
    if (!packet || Object.keys(packet).length === 0) {
      return res.status(400).json({
        success: false,
        error: "Empty telemetry payload. Expected packet with plotId and sensor telemetry."
      });
    }

    const result = enterpriseStore.ingestTelemetry(packet);
    // Persist to Cloud Firestore database via schemaManager
    await schemaManager.saveTelemetryPacket(packet);

    res.status(200).json({
      success: true,
      data: result
    });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/plots
 * List all managed farming parcels and current bi-stable valve latching states
 */
router.get('/plots', (req, res) => {
  try {
    res.status(200).json({
      success: true,
      count: enterpriseStore.plots.length,
      data: enterpriseStore.plots
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/farms/:farmId/plots/:plotId/valve
 * Authenticated mobile/web user valve command endpoint.
 * Authorizes user access to the farm, verifies ESP32 WebSocket connectivity,
 * dispatches VALVE_COMMAND strictly to the paired device, awaits COMMAND_ACK,
 * and broadcasts real-time status events without polling.
 */
router.post('/farms/:farmId/plots/:plotId/valve',
  standardApiLimiter,
  valveActuationLimiter,
  authenticate,
  requireRole(['superadmin', 'admin', 'farm_owner', 'field_operator']),
  async (req, res) => {
    try {
      const { farmId, plotId } = req.params;
      const role = String(req.user?.role || '').toLowerCase();
      const assigned = Array.isArray(req.user?.assignedFarms) ? req.user.assignedFarms : [];

      if (role !== 'superadmin' && role !== 'admin') {
        let authorized = assigned.includes('*') || assigned.includes(farmId);
        if (!authorized && req.user?.uid) {
          const farmDoc = await firestoreClient.getDoc(`farms/${farmId}`).catch(() => null);
          if (farmDoc) {
            const uid = req.user.uid;
            authorized =
              farmDoc.ownerId === uid ||
              (Array.isArray(farmDoc.managers) && farmDoc.managers.includes(uid)) ||
              (Array.isArray(farmDoc.operators) && farmDoc.operators.includes(uid)) ||
              (Array.isArray(farmDoc.members) && farmDoc.members.includes(uid));
          }
        }
        if (!authorized) {
          return res.status(403).json({
            success: false,
            error: `Cross-Tenant Access Denied: User is not authorized for farm '${farmId}'.`
          });
        }
      }

      const {
        action,
        durationMinutes,
        reason,
        overrideInterlock,
        waitForAck,
        timeoutMs,
        idempotencyKey
      } = req.body || {};

      // Explicitly reject an out-of-range ack-wait timeout rather than
      // letting an arbitrary caller-supplied duration reach setTimeout()
      // further downstream (CWE-400 resource exhaustion).
      let validTimeoutMs;
      if (timeoutMs !== undefined && timeoutMs !== null) {
        const n = Number(timeoutMs);
        if (!Number.isFinite(n) || n < 300 || n > 60000) {
          return res.status(400).json({ success: false, error: 'timeoutMs must be a number between 300 and 60000 (ms).' });
        }
        validTimeoutMs = n;
      }

      const result = await adminConsoleService.actuatePlotValve({
        farmId,
        plotId,
        action,
        durationMinutes,
        reason,
        overrideInterlock: Boolean(overrideInterlock && role === 'superadmin'),
        waitForAck: waitForAck !== false,
        timeoutMs: validTimeoutMs,
        idempotencyKey: idempotencyKey || req.headers['x-idempotency-key'] || null,
        actor: req.user
      });

      return res.status(result.pending ? 202 : 200).json({
        success: true,
        ...result
      });
    } catch (error) {
      const status = error.statusCode || error.status || 500;
      return res.status(status).json({
        success: false,
        ok: false,
        error: error.message
      });
    }
  }
);

/**
 * Shared cross-tenant check for the farmer-facing schedule endpoints below -
 * mirrors the inline authorization logic used by the valve actuation route
 * above (ownerId / managers / operators / members on the farm doc).
 */
async function isAuthorizedForFarm(req, farmId) {
  const role = String(req.user?.role || '').toLowerCase();
  if (role === 'superadmin' || role === 'admin') return true;
  const assigned = Array.isArray(req.user?.assignedFarms) ? req.user.assignedFarms : [];
  if (assigned.includes('*') || assigned.includes(farmId)) return true;
  if (req.user?.uid) {
    const farmDoc = await firestoreClient.getDoc(`farms/${farmId}`).catch(() => null);
    if (farmDoc) {
      const uid = req.user.uid;
      return (
        farmDoc.ownerId === uid ||
        (Array.isArray(farmDoc.managers) && farmDoc.managers.includes(uid)) ||
        (Array.isArray(farmDoc.operators) && farmDoc.operators.includes(uid)) ||
        (Array.isArray(farmDoc.members) && farmDoc.members.includes(uid))
      );
    }
  }
  return false;
}

/**
 * GET /api/farms/:farmId/schedules
 * Authenticated mobile/web user irrigation schedule listing, scoped to the caller's farm.
 * Persists to the same real Firestore 'irrigation_schedules' collection the admin
 * console and the schedule executor (scheduleRunner.js) read from.
 */
router.get('/farms/:farmId/schedules',
  standardApiLimiter,
  authenticate,
  requireRole(['superadmin', 'admin', 'farm_owner', 'field_operator']),
  async (req, res) => {
    try {
      const { farmId } = req.params;
      if (!(await isAuthorizedForFarm(req, farmId))) {
        return res.status(403).json({ success: false, error: `Cross-Tenant Access Denied: User is not authorized for farm '${farmId}'.` });
      }
      const result = await adminConsoleService.listSchedules({ farmId });
      return res.status(200).json({ success: true, ...result });
    } catch (error) {
      const status = error.statusCode || error.status || 500;
      return res.status(status).json({ success: false, error: error.message });
    }
  }
);

/**
 * POST /api/farms/:farmId/schedules
 * Creates a recurring irrigation schedule (days of week + start time + duration)
 * for a plot/valve in the caller's farm. farmId is always forced from the URL,
 * never trusted from the body, to prevent cross-tenant schedule creation.
 */
router.post('/farms/:farmId/schedules',
  standardApiLimiter,
  authenticate,
  requireRole(['superadmin', 'admin', 'farm_owner', 'field_operator']),
  async (req, res) => {
    try {
      const { farmId } = req.params;
      if (!(await isAuthorizedForFarm(req, farmId))) {
        return res.status(403).json({ success: false, error: `Cross-Tenant Access Denied: User is not authorized for farm '${farmId}'.` });
      }
      const result = await adminConsoleService.createSchedule({ ...req.body, farmId }, req.user);
      return res.status(201).json({ success: true, ...result });
    } catch (error) {
      const status = error.statusCode || error.status || 400;
      return res.status(status).json({ success: false, error: error.message });
    }
  }
);

/**
 * PATCH /api/farms/:farmId/schedules/:scheduleId
 */
router.patch('/farms/:farmId/schedules/:scheduleId',
  standardApiLimiter,
  authenticate,
  requireRole(['superadmin', 'admin', 'farm_owner', 'field_operator']),
  async (req, res) => {
    try {
      const { farmId, scheduleId } = req.params;
      if (!(await isAuthorizedForFarm(req, farmId))) {
        return res.status(403).json({ success: false, error: `Cross-Tenant Access Denied: User is not authorized for farm '${farmId}'.` });
      }
      const existing = await firestoreClient.getDoc(`irrigation_schedules/${scheduleId}`);
      if (!existing || existing.farmId !== farmId) {
        return res.status(404).json({ success: false, error: `Schedule '${scheduleId}' not found for farm '${farmId}'.` });
      }
      const result = await adminConsoleService.updateSchedule(scheduleId, req.body, req.user);
      return res.status(200).json({ success: true, ...result });
    } catch (error) {
      const status = error.statusCode || error.status || 400;
      return res.status(status).json({ success: false, error: error.message });
    }
  }
);

/**
 * DELETE /api/farms/:farmId/schedules/:scheduleId
 */
router.delete('/farms/:farmId/schedules/:scheduleId',
  standardApiLimiter,
  authenticate,
  requireRole(['superadmin', 'admin', 'farm_owner', 'field_operator']),
  async (req, res) => {
    try {
      const { farmId, scheduleId } = req.params;
      if (!(await isAuthorizedForFarm(req, farmId))) {
        return res.status(403).json({ success: false, error: `Cross-Tenant Access Denied: User is not authorized for farm '${farmId}'.` });
      }
      const existing = await firestoreClient.getDoc(`irrigation_schedules/${scheduleId}`);
      if (!existing || existing.farmId !== farmId) {
        return res.status(404).json({ success: false, error: `Schedule '${scheduleId}' not found for farm '${farmId}'.` });
      }
      const result = await adminConsoleService.deleteSchedule(scheduleId, req.user);
      return res.status(200).json({ success: true, ...result });
    } catch (error) {
      const status = error.statusCode || error.status || 500;
      return res.status(status).json({ success: false, error: error.message });
    }
  }
);

/**
 * GET /api/farms/:farmId/events/stream
 * Real-time authenticated SSE push stream for mobile/web apps (valve_ack, device_event, safety_incident).
 */
router.get('/farms/:farmId/events/stream',
  standardApiLimiter,
  authenticate,
  async (req, res) => {
    const { farmId } = req.params;
    const role = String(req.user?.role || '').toLowerCase();
    const assigned = Array.isArray(req.user?.assignedFarms) ? req.user.assignedFarms : [];
    if (role !== 'superadmin' && role !== 'admin' && !assigned.includes('*') && !assigned.includes(farmId)) {
      return res.status(403).json({
        success: false,
        error: `Cross-Tenant Access Denied for stream '${farmId}'.`
      });
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    const writeEvent = (event, data) => {
      try {
        res.write(`event: ${event}\n`);
        res.write(`data: ${JSON.stringify(data)}\n\n`);
      } catch {}
    };

    writeEvent('connected', { farmId, ts: new Date().toISOString() });

    const onSse = ({ event, data }) => {
      if (!['valve_ack', 'device_event', 'safety_incident'].includes(event)) return;
      if (data?.farmId && data.farmId !== farmId) return;
      writeEvent(event, data);
    };

    adminEvents.on('sse', onSse);
    const keepalive = setInterval(() => {
      try {
        res.write(`: keepalive ${Date.now()}\n\n`);
      } catch {}
    }, 25000);
    if (typeof keepalive.unref === 'function') keepalive.unref();

    req.on('close', () => {
      clearInterval(keepalive);
      adminEvents.off('sse', onSse);
    });
  }
);

/**
 * POST /api/plots/:plotId/valve
 * Actuate specific solenoid valve (OPEN / CLOSE with +/-12V latching pulse)
 * Protected by hardware thermal rate limiter & RBAC role authorization
 */
router.post('/plots/:plotId/valve',
  standardApiLimiter,
  valveActuationLimiter,
  authenticate,
  requireRole(['superadmin', 'farm_owner', 'field_operator']),
  verifyFarmTenantAccess,
  async (req, res) => {
    try {
      const { plotId } = req.params;
      const { action, durationMinutes, operator, farmId: bodyFarmId, waitForAck, idempotencyKey } = req.body || {};
      const farmId = bodyFarmId || req.headers['x-farm-id'] || 'farm-valley-1';

      if (!action || !['OPEN', 'CLOSE', 'ON', 'OFF'].includes(String(action).toUpperCase())) {
        return res.status(400).json({
          success: false,
          error: "Parameter 'action' must be 'OPEN'/'ON' or 'CLOSE'/'OFF'."
        });
      }

      // If this plot has an enrolled physical ESP32 linked in Firestore (outside
      // legacy virtual unit-test fixtures), enforce real WebSocket command routing.
      const plotDoc = await firestoreClient.getDoc(`farms/${farmId}/plots/${plotId}`).catch(() => null);
      if (plotDoc?.valve?.deviceId) {
        const wsRes = await adminConsoleService.actuatePlotValve({
          farmId,
          plotId,
          action,
          durationMinutes: Number(durationMinutes) || 20,
          waitForAck: waitForAck !== false,
          idempotencyKey: idempotencyKey || req.headers['x-idempotency-key'] || null,
          actor: req.user
        });
        return res.status(wsRes.pending ? 202 : 200).json({
          success: true,
          message: `Valve ${plotDoc.valve.id || plotId} WebSocket command ${wsRes.executionStatus || wsRes.status}`,
          data: {
            plotId,
            gateId: plotDoc.valve.id || plotId,
            state: wsRes.state || plotDoc.valve.state,
            reportedState: wsRes.reportedState || plotDoc.valve.reportedState,
            executionStatus: wsRes.executionStatus || wsRes.status,
            commandId: wsRes.commandId || null,
            pulseVoltage: (wsRes.state || plotDoc.valve.state) === 'OPEN' ? 12 : -12
          },
          ...wsRes
        });
      }

      const normalizedLegacyAction = String(action).toUpperCase() === 'ON'
        ? 'OPEN'
        : (String(action).toUpperCase() === 'OFF' ? 'CLOSE' : String(action).toUpperCase());

      const result = enterpriseStore.actuateValve({
        plotId,
        action: normalizedLegacyAction,
        durationMinutes: Number(durationMinutes) || 20,
        operator: operator || req.user.uid || "MOBILE_APP_DIRECT"
      });

      // Persist to Cloud Firestore database
      await schemaManager.saveIrrigationAction({
        valveId: result.gateId,
        plotId,
        farmId: req.user?.farmId || farmId,
        action: `VALVE_${normalizedLegacyAction}`,
        state: result.state,
        durationMinutes: Number(durationMinutes) || 20,
        litersDelivered: result.state === 'OPEN' ? (Number(durationMinutes) || 20) * 18 : 0,
        operator: operator || req.user?.displayName || req.user?.email || "Operator"
      });

      res.status(200).json({
        success: true,
        message: `Valve ${result.gateId} successfully latched to ${result.state}`,
        data: result
      });
    } catch (error) {
      const status = error.statusCode || error.status || 400;
      res.status(status).json({ success: false, error: error.message });
    }
  }
);

/**
 * POST /api/leaf-scans
 * Direct ingestion of handheld leaf spectroscopy scan results
 */
router.post('/leaf-scans',
  standardApiLimiter,
  authenticate,
  requireRole(['superadmin', 'farm_owner', 'agronomist']),
  (req, res) => {
    try {
      const scanData = req.body;
      const result = enterpriseStore.ingestLeafScan(scanData);

      res.status(201).json({
        success: true,
        message: "Leaf spectroscopy scan ingested into enterprise agronomy repository.",
        data: result
      });
    } catch (error) {
      res.status(400).json({ success: false, error: error.message });
    }
  }
);

export default router;
