/**
 * Enterprise Admin & Entrepreneur Management Endpoints (Hardened)
 * Secured with strict RBAC, rate-limiting, tenant isolation, and input sanitization.
 */
import { Router } from 'express';
import { enterpriseStore, VALID_ROLES } from '../services/enterpriseStore.js';
import { authenticate, requireAdmin, requireRole, sanitizeUserInput } from '../middleware/authMiddleware.js';
import { adminLimiter, standardApiLimiter, loginLimiter } from '../middleware/rateLimiter.js';
import { adminCredentials } from '../services/adminCredentials.js';
import { firestoreClient } from '../services/firestoreClient.js';

const router = Router();

/**
 * POST /api/admin/login
 * Registered BEFORE the blanket '/admin' authenticate middleware below so
 * this one route stays reachable without a prior credential.
 * ADMIN_USERNAME / ADMIN_PASSWORD env vars are the source of truth;
 * adminCredentials.syncAndVerify() mirrors them into Firestore (hashed, not
 * plaintext) on every call if they've changed, then checks the submitted
 * credentials against the synced record - so changing the env vars in
 * Render automatically updates what's accepted on the very next login.
 * On success returns the same enterprise secret the mobile app already
 * uses as its superadmin bearer credential, so the dashboard's subsequent
 * /api/admin/* calls reuse the existing, already-hardened authenticate() +
 * requireAdmin() middleware below rather than introducing a second auth path.
 */
router.post('/admin/login', standardApiLimiter, loginLimiter, async (req, res) => {
  try {
    const { username, password } = req.body || {};
    const { configured, valid } = await adminCredentials.syncAndVerify(username, password);

    if (!configured) {
      return res.status(503).json({ success: false, error: 'Admin login is not configured on this server.' });
    }
    if (!valid) {
      return res.status(401).json({ success: false, error: 'Invalid username or password.' });
    }

    const enterpriseSecret = process.env.ENTERPRISE_API_SECRET || 'agrispectra_enterprise_sec_2026_99x';
    res.status(200).json({ success: true, token: enterpriseSecret });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Apply administrative rate limiter and base authentication to all other /admin/* endpoints
router.use('/admin', standardApiLimiter, adminLimiter, authenticate);

/**
 * GET /api/admin/metrics
 * Executive entrepreneur dashboard metrics
 * Requires: Admin or Superadmin
 */
router.get('/admin/metrics', requireAdmin, (req, res) => {
  try {
    const metrics = enterpriseStore.getExecutiveMetrics();
    res.status(200).json({
      success: true,
      timestamp: new Date().toISOString(),
      data: metrics
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/admin/fleet
 * Hydraulic zone/valve control state for the Hardware Fleet tab. The
 * valve state itself is real and controllable (killswitch/actuate write
 * through to this exact data, now persisted to Firestore) - but the
 * starting soilSensors/crop values are seed configuration, not a live
 * sensor feed, since no soil/microclimate hardware is currently streaming
 * telemetry into this backend. isLiveTelemetry flags that honestly so the
 * dashboard never implies a fabricated reading is a real one.
 * Requires: Admin or Superadmin
 */
router.get('/admin/fleet', requireAdmin, (req, res) => {
  try {
    const zones = enterpriseStore.plots.map(plot => ({
      plotId: plot.id,
      zoneName: plot.name,
      valve: plot.valve,
      totalLitersDelivered: plot.totalLitersDelivered,
      isLiveTelemetry: false
    }));
    res.status(200).json({
      success: true,
      timestamp: new Date().toISOString(),
      data: { zones }
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/admin/users
 * Enterprise user directory with tenant scoping, filtering and statistics
 * Requires: Admin, Superadmin, or Farm Owner (scoped to their farm)
 */
router.get('/admin/users', requireRole(['superadmin', 'admin', 'farm_owner']), (req, res) => {
  try {
    const { role, search, farmId } = req.query;
    let users = enterpriseStore.getUsers({ role, search });

    // Multi-tenant isolation: If user is scoped to specific farms, filter user list
    const userFarms = req.user.assignedFarms || [];
    if (!userFarms.includes('*')) {
      users = users.filter(u => u.assignedFarms?.some(f => userFarms.includes(f)));
    } else if (farmId) {
      users = users.filter(u => u.assignedFarms?.includes(farmId));
    }

    // Pagination applied last, after all filtering/tenant scoping - "load more"
    // pattern: 20 rows per page by default, matching the rest of the dashboard.
    const totalMatching = users.length;
    const offset = Math.max(Number(req.query.offset) || 0, 0);
    const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 200);
    const page = users.slice(offset, offset + limit);

    res.status(200).json({
      success: true,
      count: page.length,
      totalMatching,
      offset,
      limit,
      hasMore: offset + limit < totalMatching,
      rolesBreakdown: {
        superadmin: enterpriseStore.users.filter(u => u.role === 'superadmin').length,
        farm_owner: enterpriseStore.users.filter(u => u.role === 'farm_owner').length,
        agronomist: enterpriseStore.users.filter(u => u.role === 'agronomist').length,
        field_operator: enterpriseStore.users.filter(u => u.role === 'field_operator').length
      },
      data: page
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/admin/users
 * Register/provision a new user with input sanitization
 * Requires: Superadmin
 */
router.post('/admin/users', requireAdmin, sanitizeUserInput, async (req, res) => {
  try {
    const { name, email, role, title, organization, assignedFarms } = req.body;
    if (!name || !email) {
      return res.status(400).json({ success: false, error: "Fields 'name' and 'email' are mandatory." });
    }
    const newUser = await enterpriseStore.createUser({ name, email, role, title, organization, assignedFarms });
    res.status(201).json({ success: true, message: "User provisioned successfully", data: newUser });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/admin/users/role
 * Update user permissions/role with strict RBAC privilege escalation defense
 * Requires: Superadmin
 */
router.post('/admin/users/role', requireAdmin, sanitizeUserInput, async (req, res) => {
  try {
    const { userId, email, role, newRole, updatedBy } = req.body;
    const targetRole = newRole || role;

    if (!targetRole) {
      return res.status(400).json({
        success: false,
        error: `Missing target role. Allowed roles: ${VALID_ROLES.join(', ')}`
      });
    }

    if (!userId && !email) {
      return res.status(400).json({
        success: false,
        error: "Either 'userId' or 'email' must be provided to identify the user."
      });
    }

    const updatedUser = await enterpriseStore.updateUserRole({
      userId,
      email,
      newRole: targetRole,
      updatedBy: updatedBy || req.user.uid || "enterprise_admin_api"
    });

    res.status(200).json({
      success: true,
      message: `User permissions and role updated to '${targetRole}'`,
      data: updatedUser
    });
  } catch (error) {
    res.status(400).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/admin/emergency-killswitch
 * Enterprise-grade emergency shutdown of all hydraulic valves across all farms.
 * Requires: Superadmin
 */
router.post('/admin/emergency-killswitch', requireAdmin, (req, res) => {
  try {
    const { operatorId, reason } = req.body;
    const result = enterpriseStore.emergencyKillswitch({
      operatorId: operatorId || req.user.uid || "EMERGENCY_DASHBOARD_1_TAP",
      reason: reason || "Enterprise hydraulic emergency killswitch activated via REST API"
    });

    res.status(200).json({
      success: true,
      alert: "CRITICAL: ALL HYDRAULIC VALVES ISOLATED",
      data: result
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/admin/audit-logs
 * Enterprise audit trail (logins, valve actuations, leaf scans, killswitches)
 * Requires: Superadmin
 */
router.get('/admin/audit-logs', requireAdmin, async (req, res) => {
  try {
    const { category, severity, limit, before } = req.query;
    const { logs, hasMore, nextCursor } = await enterpriseStore.getAuditLogs({ category, severity, limit, before });
    res.status(200).json({
      success: true,
      hasMore,
      nextCursor,
      count: logs.length,
      data: logs
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * GET /api/admin/devices
 * Lists every ESP32 valve controller that has self-registered via
 * functions/valveDeviceBridge.js (registerDevice). Never exposes authToken.
 * Requires: Admin or Superadmin
 */
router.get('/admin/devices', requireAdmin, async (req, res) => {
  try {
    const devices = await firestoreClient.getCollection('devices');
    const list = (devices || [])
      .map(d => ({
        deviceId: d.id,
        status: d.status || 'UNASSIGNED',
        blocked: d.blocked === true,
        farmId: d.farmId || null,
        plotId: d.plotId || null,
        firmwareVersion: d.firmwareVersion || null,
        registeredAt: d.registeredAt || null,
        assignedAt: d.assignedAt || null,
        lastSeenAt: d.lastSeenAt || null
      }))
      .sort((a, b) => String(b.lastSeenAt || '').localeCompare(String(a.lastSeenAt || '')));

    const totalMatching = list.length;
    const offset = Math.max(Number(req.query.offset) || 0, 0);
    const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 200);
    const page = list.slice(offset, offset + limit);

    res.status(200).json({
      success: true,
      count: page.length,
      totalMatching,
      offset,
      limit,
      hasMore: offset + limit < totalMatching,
      data: page
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/admin/devices/:deviceId/assign
 * Body: { farmId, plotId }
 * Claims a self-registered ESP32 onto a real farm/plot (or reassigns an
 * already-claimed one) - no firmware reflash required either way.
 * Requires: Superadmin
 */
router.post('/admin/devices/:deviceId/assign', requireAdmin, async (req, res) => {
  try {
    const { deviceId } = req.params;
    const { farmId, plotId } = req.body || {};
    if (!farmId || !plotId) {
      return res.status(400).json({ success: false, error: "farmId and plotId are required." });
    }

    const device = await firestoreClient.getDoc(`devices/${deviceId}`);
    if (!device) {
      return res.status(404).json({ success: false, error: `Device ${deviceId} has not registered itself yet.` });
    }

    const plotExists = await firestoreClient.docExists(`farms/${farmId}/plots/${plotId}`);
    if (!plotExists) {
      return res.status(404).json({ success: false, error: `Plot ${plotId} not found in farm ${farmId}.` });
    }

    await firestoreClient.updateDocument(`devices/${deviceId}`, {
      status: 'ASSIGNED',
      farmId,
      plotId,
      assignedAt: new Date().toISOString()
    });
    // Nested object, not a dotted key - see note in valveDeviceRoutes.js ack
    // handler: set(..., {merge:true}) deep-merges nested maps but does not
    // parse dotted string keys as field paths the way update() does.
    await firestoreClient.updateDocument(`farms/${farmId}/plots/${plotId}`, {
      valve: { deviceId }
    });

    res.status(200).json({ success: true, message: `Device ${deviceId} assigned to ${farmId}/${plotId}.` });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/admin/devices/:deviceId/block
 * Immediately disables a device: the bridge tells it to stay CLOSED and
 * stops accepting its state reports, without deleting its registration
 * or auth token (so it can be unblocked later without re-provisioning).
 * Requires: Superadmin
 */
router.post('/admin/devices/:deviceId/block', requireAdmin, async (req, res) => {
  try {
    const { deviceId } = req.params;
    const device = await firestoreClient.getDoc(`devices/${deviceId}`);
    if (!device) {
      return res.status(404).json({ success: false, error: `Device ${deviceId} not found.` });
    }

    await firestoreClient.updateDocument(`devices/${deviceId}`, {
      blocked: true,
      blockedAt: new Date().toISOString(),
      blockedBy: req.user?.uid || 'ADMIN_DASHBOARD'
    });

    res.status(200).json({ success: true, message: `Device ${deviceId} blocked - it will stay closed and stop reporting state.` });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

/**
 * POST /api/admin/devices/:deviceId/unblock
 * Requires: Superadmin
 */
router.post('/admin/devices/:deviceId/unblock', requireAdmin, async (req, res) => {
  try {
    const { deviceId } = req.params;
    const device = await firestoreClient.getDoc(`devices/${deviceId}`);
    if (!device) {
      return res.status(404).json({ success: false, error: `Device ${deviceId} not found.` });
    }

    await firestoreClient.updateDocument(`devices/${deviceId}`, {
      blocked: false,
      blockedAt: null,
      blockedBy: null
    });

    res.status(200).json({ success: true, message: `Device ${deviceId} unblocked.` });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

export default router;
