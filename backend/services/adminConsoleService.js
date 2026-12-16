/**
 * AgriSpectra Super Admin Console Service
 *
 * Strictly Firestore-backed domain service for the redesigned Super Admin Portal:
 *   - Real live aggregations & windowed time-series (1h / 24h / 7d / 30d)
 *   - Identity & RBAC (users CRUD, self-demotion & sole-superadmin guards, session revocation)
 *   - Farms, Plots & Crops CRUD with hardware device-twin enrichment
 *   - Hardware Fleet (ESP32 valve controllers, key rotation, telemetry, peripherals & calibration)
 *   - Irrigation Control, Schedules & ACID Water Accounting
 *   - VIS-NIR Spectroscopy, Soil 8-in-1 & AI Synergy Recommendations
 *   - Hydraulic Safety (Emergency Killswitch, Safety Incidents & Immutable Audit Trail)
 *   - Commercial (Subscription Plans, Subscriptions, Tenant Quotas, Support Tickets)
 *   - Firmware OTA Releases & Jobs, Platform Settings & System Health
 *   - In-process EventEmitter (`adminEvents`) for real-time SSE streaming
 *
 * STRICT ZERO-STATIC-DATA CONTRACT:
 *   Empty collections always return 0 / null / []. Never fabricates mock metrics,
 *   demo tenants, synthetic water volumes, or placeholder charts.
 */

import { EventEmitter } from 'events';
import crypto from 'crypto';
import { firestoreClient } from './firestoreClient.js';
import { enterpriseStore, VALID_ROLES, ROLE_PERMISSIONS } from './enterpriseStore.js';
import { centralStorage } from './centralStorage.js';
import { weatherService } from './weatherService.js';
import { adminSessionStore } from './adminSessionStore.js';
import { resolveLocations, formatLocation } from './geoIpService.js';
import { deviceWsManager, hashDeviceToken, normalizeRelayAction, relayActionToValveState } from './deviceWsManager.js';
import * as valveCommandService from './valveCommandService.js';

export const adminEvents = new EventEmitter();
adminEvents.setMaxListeners(100);

const DEVICE_ONLINE_THRESHOLD_MS = 3 * 60 * 1000; // 3 minutes
// Newest scan docs per collection used to discover peripherals (bounded reads)
const PERIPHERAL_SCAN_WINDOW = 200;
const BULK_MAX_ITEMS = 100;
// Firestore document ids only: no '/', so a bulk id can never reach another path.
const BULK_ID_PATTERN = /^[A-Za-z0-9_.:@+-]{1,200}$/;
const AUDIT_LOG_RETENTION_DAYS = 2555; // ~7 years - standard compliance retention window

const DEFAULT_SETTINGS = {
  overpressureMaxBar: 3.2,
  lowPressureMinBar: 0.4,
  offlineThresholdSec: 180,
  ackTimeoutSec: 30,
  failsafeMinutes: 60,
  calibrationMaxAgeDays: 7,
  enableAiAutoSynergy: false,
  allowDemoPersonas: false,
  maintenanceMode: false
};

const ROLE_ALIASES = {
  superadmin: 'superadmin',
  admin: 'superadmin',
  system_admin: 'superadmin',
  farm_owner: 'farm_owner',
  farmer: 'farm_owner',
  owner: 'farm_owner',
  agronomist: 'agronomist',
  field_operator: 'field_operator',
  field_technician: 'field_operator',
  field_tech: 'field_operator',
  technician: 'field_operator'
};

function createHttpError(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function secureId(prefix) {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
}

function toMillis(val) {
  if (val === null || val === undefined || val === '') return 0;
  if (typeof val.toMillis === 'function') return val.toMillis();
  if (typeof val._seconds === 'number') {
    return (val._seconds * 1000) + Math.floor((val._nanoseconds || 0) / 1e6);
  }
  if (val instanceof Date) return val.getTime();
  if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
  const ms = new Date(val).getTime();
  return Number.isNaN(ms) ? 0 : ms;
}

function toIso(val) {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'string') {
    const ms = new Date(val).getTime();
    return Number.isNaN(ms) ? val : new Date(ms).toISOString();
  }
  const ms = toMillis(val);
  return ms > 0 ? new Date(ms).toISOString() : null;
}

/**
 * Most farms store `location` as a plain string ("36.7783 N, 119.4179 W"),
 * but the original seed farm has it as a real Firestore GeoPoint instance.
 * GeoPoint has no toJSON(), so passing it straight through an API response
 * leaked its internal `_latitude`/`_longitude` fields as a raw object -
 * which then crashed the admin UI's farm row renderer (it expected a
 * string/null, got an object, and appendChild() rejected it outright).
 */
function formatGeoLocation(loc) {
  if (loc === null || loc === undefined) return null;
  if (typeof loc === 'string') return loc;
  const lat = typeof loc.latitude === 'number' ? loc.latitude : loc._latitude;
  const lng = typeof loc.longitude === 'number' ? loc.longitude : loc._longitude;
  if (typeof lat === 'number' && typeof lng === 'number') {
    return `${lat.toFixed(4)}° ${lat >= 0 ? 'N' : 'S'}, ${Math.abs(lng).toFixed(4)}° ${lng >= 0 ? 'E' : 'W'}`;
  }
  return null;
}

function numOrNull(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function normalizeActor(actor) {
  if (!actor) {
    return { actorLabel: 'superadmin_console', actorUid: null, actorEmail: null };
  }
  if (typeof actor === 'string') {
    const trimmed = actor.trim();
    const isEmail = trimmed.includes('@');
    return {
      actorLabel: trimmed,
      actorUid: isEmail ? null : trimmed,
      actorEmail: isEmail ? trimmed.toLowerCase() : null
    };
  }
  const actorUid = actor.uid || actor.id || null;
  const actorEmail = actor.email ? String(actor.email).trim().toLowerCase() : null;
  const actorLabel = actorEmail || actor.name || actor.displayName || actorUid || 'superadmin_console';
  return { actorLabel, actorUid, actorEmail };
}

function normalizeRole(rawRole, { required = false } = {}) {
  if (!rawRole) {
    if (required) throw createHttpError(`Role is required. Allowed: ${VALID_ROLES.join(', ')}`, 400);
    return 'field_operator';
  }
  const key = String(rawRole).trim().toLowerCase().replace(/\s+/g, '_');
  const mapped = ROLE_ALIASES[key] || (VALID_ROLES.includes(key) ? key : null);
  if (!mapped) {
    throw createHttpError(`Invalid role '${rawRole}'. Allowed roles: ${VALID_ROLES.join(', ')}`, 400);
  }
  return mapped;
}

function normalizeUserRecord(u) {
  if (!u) return null;
  const uid = u.uid || u.id;
  const assignedFarms = Array.isArray(u.assignedFarms)
    ? u.assignedFarms
    : (Array.isArray(u.farmIds)
      ? u.farmIds
      : (u.farmId ? [u.farmId] : []));
  const roleKey = String(u.role || 'field_operator').trim().toLowerCase().replace(/\s+/g, '_');
  const normalizedRole = ROLE_ALIASES[roleKey] || u.role || 'field_operator';
  const status = String(u.status || 'active').toLowerCase();

  return {
    id: u.id || uid,
    uid,
    name: u.name || u.displayName || u.email || uid,
    displayName: u.displayName || u.name || u.email || uid,
    email: u.email || null,
    role: normalizedRole,
    status,
    title: u.title || null,
    organization: u.organization || null,
    assignedFarms,
    farmId: u.farmId || assignedFarms[0] || null,
    lastActiveAt: toIso(u.lastActiveAt || u.lastActive || u.lastLoginAt || u.updatedAt),
    createdAt: toIso(u.createdAt || u.registrationDate),
    updatedAt: toIso(u.updatedAt),
    permissions: ROLE_PERMISSIONS[normalizedRole] || u.permissions || []
  };
}

function sanitizeDeviceRecord(d) {
  if (!d) return null;
  const { authToken, secret, apiKey, deviceTokenHash, device_token_hash, ...rest } = d;
  const deviceId = d.deviceId || d.id;
  const liveState = typeof deviceWsManager.getDeviceLiveState === 'function'
    ? deviceWsManager.getDeviceLiveState(deviceId)
    : null;
  const dbLastSeenMs = toMillis(d.lastSeenAt || d.last_seen);
  const liveLastSeenMs = toMillis(liveState?.lastSeenAt);
  const lastSeenMs = Math.max(dbLastSeenMs, liveLastSeenMs);
  const lastSeenIso = lastSeenMs > 0
    ? new Date(lastSeenMs).toISOString()
    : toIso(d.lastSeenAt || d.last_seen);
  const liveWsOnline = liveState ? Boolean(liveState.online) : deviceWsManager.isDeviceOnline(deviceId);
  const online = liveWsOnline || (
    String(d.connectionStatus || d.connection_status || '').toUpperCase() === 'ONLINE' &&
    lastSeenMs > 0 &&
    (Date.now() - lastSeenMs) <= DEVICE_ONLINE_THRESHOLD_MS
  );
  const farmId = d.farmId || d.assignedFarmId || null;
  const plotId = d.plotId || d.assignedPlotId || null;
  const reportedState = d.reportedState || normalizeRelayAction(d.lastHardwareState || d.hardwareState) || 'OFF';
  const rssiDbm = liveState?.rssiDbm != null ? liveState.rssiDbm : d.rssiDbm;

  return {
    deviceId,
    id: d.id || d.deviceId,
    macAddress: d.macAddress || null,
    firmwareVersion: d.firmwareVersion || null,
    hardwareType: d.hardwareType || null,
    deviceType: d.deviceType || 'GATEWAY',
    gatewayId: d.gatewayId || null,
    status: d.status || 'UNASSIGNED',
    connectivity: online ? 'ONLINE' : 'OFFLINE',
    connectionStatus: online ? 'ONLINE' : 'OFFLINE',
    connection_status: online ? 'ONLINE' : 'OFFLINE',
    online,
    farmId,
    plotId,
    assignedFarmId: farmId,
    assignedPlotId: plotId,
    gateId: d.gateId || d.valveId || null,
    valveId: d.valveId || d.gateId || null,
    blocked: d.blocked === true,
    blockReason: d.blockReason || null,
    registeredAt: toIso(d.registeredAt || d.createdAt),
    assignedAt: toIso(d.assignedAt),
    lastSeenAt: lastSeenIso,
    last_seen: lastSeenIso,
    uptimeSeconds: numOrNull(d.uptimeSeconds),
    rssiDbm: numOrNull(rssiDbm),
    batteryMv: numOrNull(d.batteryMv),
    hardwareState: d.hardwareState || d.lastHardwareState || null,
    reportedState,
    desiredState: d.desiredState || null,
    pressureBar: numOrNull(d.pressureBar),
    lastAckAt: toIso(d.lastAckAt),
    otaTargetVersion: d.otaTargetVersion || null,
    otaStatus: d.otaStatus || null,
    keyRotatedAt: toIso(d.keyRotatedAt),
    hasAuthToken: Boolean(deviceTokenHash || device_token_hash || authToken)
  };
}

function resolveWindowSpec(windowStr = '24h') {
  const key = ['1h', '24h', '7d', '30d'].includes(windowStr) ? windowStr : '24h';
  const nowMs = Date.now();
  let bucketCount = 24;
  let bucketMs = 60 * 60 * 1000;
  let labelFn = (d) => `${String(d.getUTCHours()).padStart(2, '0')}:00`;

  if (key === '1h') {
    bucketCount = 12;
    bucketMs = 5 * 60 * 1000;
    labelFn = (d) => `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
  } else if (key === '7d') {
    bucketCount = 7;
    bucketMs = 24 * 60 * 60 * 1000;
    labelFn = (d) => d.toISOString().slice(5, 10);
  } else if (key === '30d') {
    bucketCount = 30;
    bucketMs = 24 * 60 * 60 * 1000;
    labelFn = (d) => d.toISOString().slice(5, 10);
  }

  const totalMs = bucketCount * bucketMs;
  const startMs = nowMs - totalMs;
  const buckets = [];
  for (let i = 0; i < bucketCount; i++) {
    const bStart = startMs + i * bucketMs;
    const bEnd = bStart + bucketMs;
    buckets.push({
      startMs: bStart,
      endMs: bEnd,
      ts: new Date(bStart).toISOString(),
      label: labelFn(new Date(bStart))
    });
  }

  return { window: key, nowMs, startMs, bucketMs, buckets };
}

function deduplicateSpectralScans(rootScans = [], subScans = [], leafScans = []) {
  const map = new Map();

  // Lowest priority first: legacy leafScans
  for (const s of leafScans) {
    const key = s.scanId || s.id;
    if (!key) continue;
    map.set(key, { ...s, id: s.id || key, scanId: key, _collectionSource: 'leafScans' });
  }

  // Subcollection spectralScans
  for (const s of subScans) {
    const key = s.scanId || s.id;
    if (!key) continue;
    const prev = map.get(key) || {};
    map.set(key, { ...prev, ...s, id: s.id || key, scanId: key, _collectionSource: 'spectralScans' });
  }

  // Root spectral_scans (richest canonical store)
  for (const s of rootScans) {
    const key = s.scanId || s.id;
    if (!key) continue;
    const prev = map.get(key) || {};
    map.set(key, { ...prev, ...s, id: s.id || key, scanId: key, _collectionSource: 'spectral_scans' });
  }

  return Array.from(map.values());
}

function plotValveState(p) {
  return String(p?.valve?.state || p?.valveStatus || 'CLOSED').toUpperCase();
}

function matchesStateFilter(p, targetState) {
  return !targetState || plotValveState(p) === targetState;
}

function chunkArray(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function deduplicateIrrigationLogs(rootLogs = [], subLogs = []) {
  const map = new Map();
  for (const l of [...subLogs, ...rootLogs]) {
    const key = l.id || l.logId || `${l.farmId || 'unknown'}_${l.plotId || 'unknown'}_${toIso(l.timestamp) || ''}_${l.action || ''}`;
    const prev = map.get(key) || {};
    map.set(key, { ...prev, ...l, id: l.id || l.logId || key });
  }
  return Array.from(map.values());
}

function normalizeSpectralSummary(s) {
  const chem = s.chemometrics || s.processedData || s.indices || {};
  const ind = s.indices || chem;
  const urgency = chem.irrigationUrgency || s.irrigationUrgency || null;
  const scannedAt = toIso(s.scannedAt || s.timestamps?.scannedAt || s.timestamp || s.syncedAt);

  return {
    id: s.scanId || s.id,
    scanId: s.scanId || s.id,
    farmId: s.farmId || s.location?.farmId || null,
    plotId: s.plotId || s.location?.plotId || null,
    crop: s.crop || s.specimen?.crop || s.plantName || null,
    plantName: s.plantName || s.specimen?.plantName || null,
    plantNumber: s.plantNumber || s.specimen?.plantNumber || null,
    urgency,
    vitalityScore: numOrNull(chem.vitalityScore ?? ind.vitality ?? s.vitalityScore),
    source: s.source || s.connectionMode || s.hardwareLink || 'UNKNOWN',
    ndvi: numOrNull(ind.ndvi ?? chem.ndvi),
    ndre: numOrNull(ind.ndre ?? chem.ndre),
    wbi: numOrNull(ind.wbi ?? chem.leafWaterIndex ?? ind.lwi),
    lwi: numOrNull(chem.leafWaterIndex ?? ind.lwi ?? ind.wbi ?? s.leafWaterIndex),
    cire: numOrNull(ind.cire ?? chem.cire),
    pri: numOrNull(ind.pri ?? chem.pri),
    ureaKgPerHa: numOrNull(chem.nitrogenPrescriptionKg ?? s.nitrogenPrescriptionKg),
    pathogenRisk: chem.diseaseRisk || s.diseaseRisk || null,
    calibrationRef: s.calibrationRef || s.calibrationReference || null,
    deviceSerial: s.deviceId || s.deviceSerial || s.metadata?.deviceSerial || null,
    firmwareVersion: s.firmwareVersion || s.metadata?.firmwareVersion || null,
    scannedAt,
    syncedAt: toIso(s.syncedAt)
  };
}

function auditIntegrityPayload(r) {
  return JSON.stringify({
    category: r.category, severity: r.severity, action: r.action, actor: r.actor,
    actorUid: r.actorUid, farmId: r.farmId, targetId: r.targetId,
    oldState: r.oldState, newState: r.newState, reason: r.reason,
    ipAddress: r.ipAddress, timestamp: r.timestamp
  });
}

function deriveRiskLevel(severity) {
  const s = String(severity || '').toUpperCase();
  if (s === 'CRITICAL') return 'High';
  if (s === 'WARN') return 'Medium';
  return 'Low';
}

function deriveAuditStatus(action, severity) {
  const a = String(action || '').toUpperCase();
  if (a.includes('FAILED') || a.includes('DENIED') || a.includes('BLOCKED') || a.includes('REJECTED')) return 'FAILED';
  if (String(severity || '').toUpperCase() === 'CRITICAL') return 'ALERT';
  return 'SUCCESS';
}

/**
 * Minimal dependency-free User-Agent parse - just enough to show a
 * "Windows · Chrome" style device/OS label and Desktop/Mobile/Tablet
 * classification in the Audit Logs UI. Not a general-purpose UA library.
 */
function parseUserAgent(ua) {
  if (!ua) return { device: null, label: null };
  const isTablet = /iPad|Tablet/i.test(ua);
  const isMobile = !isTablet && /Mobile|Android|iPhone/i.test(ua);
  const device = isTablet ? 'Tablet' : (isMobile ? 'Mobile' : 'Desktop');

  let os = 'Unknown OS';
  if (/Windows/i.test(ua)) os = 'Windows';
  else if (/Mac OS X/i.test(ua)) os = 'macOS';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/iPhone|iPad|iOS/i.test(ua)) os = 'iOS';
  else if (/Linux/i.test(ua)) os = 'Linux';

  let browser = 'Unknown';
  if (/Edg\//i.test(ua)) browser = 'Edge';
  else if (/Chrome\//i.test(ua) && !/Chromium/i.test(ua)) browser = 'Chrome';
  else if (/Firefox\//i.test(ua)) browser = 'Firefox';
  else if (/Safari\//i.test(ua) && !/Chrome/i.test(ua)) browser = 'Safari';

  return { device, label: `${os} · ${browser}` };
}

function normalizeAuditLogRecord(l) {
  const category = l.category || 'SYSTEM';
  const severity = l.severity || 'INFO';
  const action = l.action || 'OPERATION';
  const record = {
    id: l.id,
    category,
    severity,
    action,
    actor: l.actor || l.operatorId || 'SYSTEM',
    actorUid: l.actorUid || null,
    actorRole: l.actorRole || null,
    farmId: l.farmId || null,
    targetId: l.targetId || null,
    oldState: l.oldState !== undefined ? l.oldState : null,
    newState: l.newState !== undefined ? l.newState : null,
    reason: l.reason || l.details || null,
    details: l.details || null,
    ipAddress: l.ipAddress || null,
    userAgent: l.userAgent || null,
    timestamp: toIso(l.timestamp || l.createdAt),
    riskLevel: deriveRiskLevel(severity),
    status: deriveAuditStatus(action, severity)
  };
  // Immutability/tamper-evidence: records written before this hash existed
  // show integrityVerified: null ("unverified", not "tampered") rather than
  // a false "verified" claim.
  if (l.integrityHash) {
    record.integrityVerified = crypto.createHash('sha256').update(auditIntegrityPayload(record)).digest('hex') === l.integrityHash;
  } else {
    record.integrityVerified = null;
  }
  return record;
}

function buildWaterAccountingPayload(logs, farms, window = '30d', farmId = null) {
  const nowMs = Date.now();
  let startMs = 0;
  if (window === '1h') startMs = nowMs - 3600 * 1000;
  else if (window === '24h') startMs = nowMs - 24 * 3600 * 1000;
  else if (window === '7d') startMs = nowMs - 7 * 24 * 3600 * 1000;
  else if (window === '30d') startMs = nowMs - 30 * 24 * 3600 * 1000;

  const farmNameMap = new Map((farms || []).map(f => [f.id, f.name || f.id]));
  const scopedLogs = logs.filter(l => {
    if (farmId && l.farmId !== farmId) return false;
    if (startMs > 0) {
      const ts = toMillis(l.timestamp || l.createdAt);
      if (ts < startMs) return false;
    }
    return true;
  });

  let totalLiters = 0;
  let totalDurationMinutes = 0;
  const byDayMap = new Map();
  const byFarmMap = new Map();
  const byPlotMap = new Map();
  const byTriggerMap = new Map();

  for (const log of scopedLogs) {
    const liters = Number(log.litersDelivered) || 0;
    const dur = Number(log.durationMinutes) || 0;
    const iso = toIso(log.timestamp || log.createdAt);
    const dayKey = iso ? iso.slice(0, 10) : 'unknown';
    const fId = log.farmId || 'unscoped';
    const pId = log.plotId || 'unknown';
    const trig = log.triggeredBy || log.source || 'UNKNOWN';

    totalLiters += liters;
    totalDurationMinutes += dur;

    const dEntry = byDayMap.get(dayKey) || { date: dayKey, liters: 0, sessions: 0 };
    dEntry.liters = Number((dEntry.liters + liters).toFixed(2));
    dEntry.sessions += 1;
    byDayMap.set(dayKey, dEntry);

    const fEntry = byFarmMap.get(fId) || { farmId: fId, farmName: farmNameMap.get(fId) || fId, liters: 0, sessions: 0 };
    fEntry.liters = Number((fEntry.liters + liters).toFixed(2));
    fEntry.sessions += 1;
    byFarmMap.set(fId, fEntry);

    const pKey = `${fId}/${pId}`;
    const pEntry = byPlotMap.get(pKey) || { farmId: fId, plotId: pId, liters: 0, sessions: 0 };
    pEntry.liters = Number((pEntry.liters + liters).toFixed(2));
    pEntry.sessions += 1;
    byPlotMap.set(pKey, pEntry);

    byTriggerMap.set(trig, (byTriggerMap.get(trig) || 0) + 1);
  }

  return {
    ok: true,
    farmId: farmId || null,
    window,
    totalLiters: Number(totalLiters.toFixed(2)),
    totalDurationMinutes: Number(totalDurationMinutes.toFixed(2)),
    totalSessions: scopedLogs.length,
    byDay: Array.from(byDayMap.values()).sort((a, b) => a.date.localeCompare(b.date)),
    byFarm: Array.from(byFarmMap.values()).sort((a, b) => b.liters - a.liters),
    byPlot: Array.from(byPlotMap.values()).sort((a, b) => b.liters - a.liters),
    byTrigger: Object.fromEntries(byTriggerMap.entries())
  };
}

const DEFAULT_READ_CACHE_TTL_MS = 2 * 60 * 1000; // 2 minutes
const READ_CACHE_MAX_ENTRIES = 250;

export class AdminConsoleService {
  constructor() {
    this._readCache = new Map(); // key -> { expiresAt, cachedAt, value }
  }

  _cacheKey(namespace, params = {}) {
    const clean = {};
    for (const k of Object.keys(params || {}).sort()) {
      const v = params[k];
      if (v !== undefined && v !== null && v !== '' && k !== 'forceRefresh' && k !== 'refresh') {
        clean[k] = v;
      }
    }
    return `${namespace}:${JSON.stringify(clean)}`;
  }

  async _cached(namespace, params, loader, { ttlMs = DEFAULT_READ_CACHE_TTL_MS, forceRefresh = false } = {}) {
    // Keep test runs deterministic unless explicitly testing cache behavior
    const useCache = process.env.NODE_ENV !== 'test' || Boolean(this._enableCacheInTest);
    const key = this._cacheKey(namespace, params);
    const now = Date.now();

    if (useCache && !forceRefresh) {
      const hit = this._readCache.get(key);
      if (hit && hit.expiresAt > now) {
        return { ...hit.value, cached: true, cachedAt: hit.cachedAt };
      }
    }

    const value = await loader();
    const cachedAt = new Date().toISOString();

    if (useCache && value && typeof value === 'object') {
      if (this._readCache.size >= READ_CACHE_MAX_ENTRIES) {
        const oldestKey = this._readCache.keys().next().value;
        if (oldestKey) this._readCache.delete(oldestKey);
      }
      this._readCache.set(key, {
        expiresAt: now + ttlMs,
        cachedAt,
        value
      });
    }

    return { ...value, cached: false, cachedAt };
  }

  invalidateReadCache(scope = null) {
    if (!scope || scope === 'all') {
      this._readCache.clear();
      return;
    }
    const scopeMap = {
      users: ['users:', 'overview:'],
      farms: ['farms:', 'plots:', 'overview:', 'quotas:'],
      plots: ['plots:', 'farms:', 'overview:', 'quotas:'],
      crops: ['crops:', 'overview:'],
      devices: ['devices:', 'farms:', 'plots:', 'overview:', 'quotas:'],
      irrigation: ['irrigation_logs:', 'water_accounting:', 'plots:', 'farms:', 'overview:', 'schedules:'],
      schedules: ['schedules:', 'overview:'],
      spectral: ['spectral_scans:', 'overview:', 'quotas:'],
      soil: ['soil_scans:', 'overview:'],
      safety: ['safety_incidents:', 'overview:', 'plots:', 'schedules:'],
      audit: ['audit_logs:'],
      tickets: ['tickets:', 'overview:'],
      settings: ['settings:', 'overview:'],
      subscriptions: ['farms:', 'subscriptions:', 'quotas:', 'overview:'],
      recommendations: ['recommendations:', 'plots:', 'overview:'],
      firmware: ['firmware:', 'ota_jobs:'],
      ota_jobs: ['ota_jobs:', 'firmware:', 'devices:'],
      peripherals: ['peripherals:', 'overview:']
    };
    const prefixes = scopeMap[scope] || [`${scope}:`, 'overview:'];
    for (const key of this._readCache.keys()) {
      if (prefixes.some(p => key.startsWith(p))) {
        this._readCache.delete(key);
      }
    }
  }

  /**
   * Slice an already-filtered list into one table page. `limit` empty/null
   * keeps legacy "return everything" behaviour for non-table callers.
   */
  _pageOf(key, list = [], { limit = null, offset = 0 } = {}, extra = {}) {
    const total = list.length;
    const paged = limit !== null && limit !== undefined && limit !== '';
    const parsedLimit = paged ? Math.min(Math.max(Number(limit) || 10, 1), 200) : total;
    const parsedOffset = paged ? Math.max(Number(offset) || 0, 0) : 0;
    const page = paged ? list.slice(parsedOffset, parsedOffset + parsedLimit) : list;
    return {
      ok: true,
      [key]: page,
      data: page,
      count: page.length,
      total,
      limit: parsedLimit,
      offset: parsedOffset,
      hasMore: parsedOffset + page.length < total,
      ...extra
    };
  }

  emitEvent(eventName, payload) {
    const data = { ...payload, ts: payload?.ts || new Date().toISOString() };
    adminEvents.emit(eventName, data);
    adminEvents.emit('sse', { event: eventName, data });
    deviceWsManager.broadcastClientEvent(eventName, data);
  }

  emitInvalidation(scope, farmId = null, reason = 'mutation') {
    this.invalidateReadCache(scope);
    this.emitEvent('metrics_invalidate', {
      scope,
      farmId,
      reason,
      ts: new Date().toISOString()
    });
  }

  // =========================================================================
  // 1. AUDIT LOGGING (IMMUTABLE TRAIL)
  // =========================================================================

  async writeAuditLog({
    category = 'SYSTEM',
    severity = 'INFO',
    action = 'OPERATION',
    actor = 'superadmin_console',
    actorUid = null,
    actorRole = null,
    farmId = null,
    targetId = null,
    oldState = null,
    newState = null,
    reason = null,
    ipAddress = null,
    userAgent = null
  } = {}) {
    const actorInfo = normalizeActor(actor);
    const id = secureId('audit');
    const timestamp = new Date().toISOString();

    const record = {
      id,
      category: String(category).toUpperCase(),
      severity: String(severity).toUpperCase(),
      action,
      actor: actorInfo.actorLabel,
      actorUid: actorUid || actorInfo.actorUid,
      actorRole: actorRole || (typeof actor === 'object' ? actor?.role : null) || null,
      farmId: farmId || null,
      targetId: targetId || null,
      oldState: oldState !== undefined ? oldState : null,
      newState: newState !== undefined ? newState : null,
      reason: reason || null,
      details: reason || null,
      ipAddress: ipAddress || null,
      userAgent: userAgent || null,
      timestamp
    };
    // Tamper-evidence: a SHA-256 over the immutable fields, verified again on
    // every read (see normalizeAuditLogRecord) so the UI can honestly show
    // whether a given row still matches what was originally written.
    record.integrityHash = crypto.createHash('sha256').update(auditIntegrityPayload(record)).digest('hex');

    await firestoreClient.setDocument(`audit_logs/${id}`, record, { merge: false });
    this.invalidateReadCache('audit');

    // Keep enterpriseStore ring buffer coherent for immediate reads
    enterpriseStore.auditLogs.unshift(record);
    if (enterpriseStore.auditLogs.length > 500) {
      enterpriseStore.auditLogs.pop();
    }

    this.emitEvent('audit_event', record);
    return record;
  }

  async listAuditLogs({
    category = null,
    severity = null,
    action = null,
    actor = null,
    farmId = null,
    search = null,
    status = null,
    riskLevel = null,
    since = null,
    limit = 10,
    offset = 0,
    before = null,
    cursor = null,
    includeStats = false,
    forceRefresh = false
  } = {}) {
    return this._cached(
      'audit_logs',
      { category, severity, action, actor, farmId, search, status, riskLevel, since, limit, offset, before, cursor, includeStats },
      async () => {
        const parsedLimit = Math.min(Math.max(Number(limit) || 10, 1), 1000);
        const parsedOffset = Math.max(Number(offset) || 0, 0);
        const effectiveCursor = cursor || before || null;

        const whereClauses = [];
        if (category) whereClauses.push(['category', '==', String(category).toUpperCase()]);
        if (severity) whereClauses.push(['severity', '==', String(severity).toUpperCase()]);
        if (farmId) whereClauses.push(['farmId', '==', farmId]);

        const hasInMemoryFilters = Boolean(action || actor || search || status || riskLevel || since);

        // Strictly read ONLY the requested page size (e.g. 10 docs) from Firestore
        // when no free-text/in-memory filter requires scanning a wider slice.
        const queryLimit = hasInMemoryFilters
          ? Math.min(Math.max(parsedLimit + parsedOffset + 50, 100), 500)
          : parsedLimit;

        const [pageRes, exactCount] = await Promise.all([
          firestoreClient.queryPage('audit_logs', {
            orderByField: 'timestamp',
            direction: 'desc',
            limit: queryLimit,
            offset: hasInMemoryFilters ? 0 : (effectiveCursor ? 0 : parsedOffset),
            startAfterValue: hasInMemoryFilters ? null : effectiveCursor,
            whereClauses
          }),
          hasInMemoryFilters
            ? Promise.resolve(null)
            : firestoreClient.countCollection('audit_logs', whereClauses).catch(() => null)
        ]);

        const merged = new Map();
        for (const l of (pageRes.docs || [])) {
          const norm = normalizeAuditLogRecord(l);
          merged.set(norm.id, norm);
        }
        // Only merge local in-memory store when Firestore returned nothing or in test/offline mode
        if (!firestoreClient.adminDb || process.env.NODE_ENV === 'test') {
          for (const l of enterpriseStore.auditLogs) {
            const norm = normalizeAuditLogRecord(l);
            merged.set(norm.id, norm);
          }
        }

        let logs = Array.from(merged.values()).sort((a, b) => toMillis(b.timestamp) - toMillis(a.timestamp));

        if (category) {
          const cat = String(category).toUpperCase();
          logs = logs.filter(l => String(l.category || '').toUpperCase() === cat);
        }
        if (severity) {
          const sev = String(severity).toUpperCase();
          logs = logs.filter(l => String(l.severity || '').toUpperCase() === sev);
        }
        if (action) {
          const act = String(action).toLowerCase();
          logs = logs.filter(l => String(l.action || '').toLowerCase().includes(act));
        }
        if (actor) {
          const actr = String(actor).toLowerCase();
          logs = logs.filter(l => String(l.actor || '').toLowerCase().includes(actr) || String(l.actorUid || '').toLowerCase() === actr);
        }
        if (farmId) {
          logs = logs.filter(l => l.farmId === farmId);
        }
        if (search) {
          const q = String(search).trim().toLowerCase();
          logs = logs.filter(l =>
            String(l.action || '').toLowerCase().includes(q) ||
            String(l.actor || '').toLowerCase().includes(q) ||
            String(l.targetId || '').toLowerCase().includes(q) ||
            String(l.reason || '').toLowerCase().includes(q) ||
            String(l.category || '').toLowerCase().includes(q)
          );
        }
        if (effectiveCursor && hasInMemoryFilters) {
          const beforeMs = toMillis(effectiveCursor);
          if (beforeMs > 0) {
            logs = logs.filter(l => toMillis(l.timestamp) < beforeMs);
          }
        }
        if (since) {
          const sinceMs = toMillis(since);
          if (sinceMs > 0) {
            logs = logs.filter(l => toMillis(l.timestamp) >= sinceMs);
          }
        }
        if (status) {
          const st = String(status).toUpperCase();
          logs = logs.filter(l => l.status === st);
        }
        if (riskLevel) {
          const rl = String(riskLevel).toLowerCase();
          logs = logs.filter(l => String(l.riskLevel || '').toLowerCase() === rl);
        }

        const useServerSlice = Boolean(firestoreClient.adminDb) && !hasInMemoryFilters && process.env.NODE_ENV !== 'test';
        const page = useServerSlice
          ? logs.slice(0, parsedLimit)
          : logs.slice(parsedOffset, parsedOffset + parsedLimit);
        const total = useServerSlice && exactCount !== null ? exactCount : logs.length;
        const last = page[page.length - 1];

        const ipLocations = await resolveLocations(page.map(l => l.ipAddress));
        const enrichedPage = page.map(l => {
          const ua = parseUserAgent(l.userAgent);
          return {
            ...l,
            location: l.ipAddress ? formatLocation(ipLocations.get(l.ipAddress)) : null,
            device: ua.device,
            deviceLabel: ua.label
          };
        });

        let stats = null;
        if (includeStats) {
          const [totalEvents, criticalIncidents, securityAlerts, dataModifications, activeSessions] = await Promise.all([
            firestoreClient.countCollection('audit_logs'),
            firestoreClient.countCollection('audit_logs', [['severity', '==', 'CRITICAL']]),
            firestoreClient.countCollection('audit_logs', [['severity', '==', 'WARN']]),
            firestoreClient.countCollection('audit_logs', [['oldState', '!=', null]]),
            adminSessionStore.listActive().then(s => s.length)
          ]);
          stats = { totalEvents, criticalIncidents, securityAlerts, dataModifications, activeSessions };
        }

        return {
          ok: true,
          logs: enrichedPage,
          data: enrichedPage,
          count: enrichedPage.length,
          total,
          totalMatching: total,
          limit: parsedLimit,
          offset: parsedOffset,
          hasMore: useServerSlice
            ? (page.length === parsedLimit && parsedOffset + page.length < total)
            : (parsedOffset + page.length < total),
          nextCursor: last ? last.timestamp : null,
          stats
        };
      },
      { ttlMs: 60 * 1000, forceRefresh }
    );
  }

  /**
   * Deletes audit_logs older than the retention window. Bounded to one
   * pass of up to 2000 matching docs per call (an admin can click Purge
   * again for a further batch) rather than attempting an unbounded delete
   * in a single request.
   */
  async purgeAuditLogs({ olderThanDays = AUDIT_LOG_RETENTION_DAYS, actor = 'superadmin_console', ipAddress = null } = {}) {
    const cutoffMs = Date.now() - Math.max(Number(olderThanDays) || AUDIT_LOG_RETENTION_DAYS, 1) * 24 * 60 * 60 * 1000;
    const cutoffIso = new Date(cutoffMs).toISOString();

    const page = await firestoreClient.queryPage('audit_logs', {
      orderByField: 'timestamp',
      direction: 'asc',
      limit: 2000,
      whereClauses: [['timestamp', '<', cutoffIso]]
    });
    const toDelete = page?.docs || [];

    await Promise.all(toDelete.map(d => firestoreClient.deleteDocument(`audit_logs/${d.id}`)));

    const deletedIds = new Set(toDelete.map(d => d.id));
    enterpriseStore.auditLogs = enterpriseStore.auditLogs.filter(l => !deletedIds.has(l.id));

    await this.writeAuditLog({
      category: 'SYSTEM',
      severity: 'WARN',
      action: 'AUDIT_LOG_PURGE',
      actor,
      ipAddress,
      reason: `Purged ${toDelete.length} audit log(s) older than ${olderThanDays} days (before ${cutoffIso})`
    });

    return { purged: toDelete.length, cutoffIso, retentionDays: Number(olderThanDays) || AUDIT_LOG_RETENTION_DAYS };
  }

  // =========================================================================
  // 2. OVERVIEW, LIVE AGGREGATIONS, HEALTH & SETTINGS
  // =========================================================================

  async getOverview({ farmId = null, window = '24h', forceRefresh = false } = {}) {
    return this._cached('overview', { farmId, window }, async () => {
      return this._computeOverview({ farmId, window });
    }, { ttlMs: 2 * 60 * 1000, forceRefresh });
  }

  async _computeOverview({ farmId = null, window = '24h' } = {}) {
    const winSpec = resolveWindowSpec(window);
    const { nowMs, startMs, bucketMs, buckets } = winSpec;
    const dayAgoMs = nowMs - 24 * 60 * 60 * 1000;

    // Tightly bounded recent slices (instead of pulling 2,000+ historical docs per
    // collection) paired with server-side count() aggregations for accurate totals.
    const [
      farmsRaw,
      plotsRaw,
      usersRaw,
      devicesRaw,
      rootSpectralCount,
      soilScansCount,
      spectralRootPage,
      spectralSubDocs,
      leafSubDocs,
      soilScansPage,
      rootIrrLogsPage,
      subIrrLogs,
      incidentsPage,
      ticketsPage,
      downloadsDoc,
      appEventsTotal,
      appEventsPage,
      peripheralsRaw,
      envReadingsPage,
      settingsRes
    ] = await Promise.all([
      farmId ? firestoreClient.getDoc(`farms/${farmId}`).then(f => (f ? [f] : [])) : firestoreClient.queryPage('farms', { orderByField: null, limit: 100 }).then(r => r.docs || []),
      farmId ? firestoreClient.getCollection(`farms/${farmId}/plots`) : firestoreClient.queryCollectionGroup('plots', { limit: 200 }),
      firestoreClient.queryPage('users', { orderByField: null, limit: 200 }).then(r => r.docs || []),
      firestoreClient.queryPage('devices', { orderByField: null, limit: 200 }).then(r => r.docs || []),
      farmId
        ? firestoreClient.countCollection('spectral_scans', [['farmId', '==', farmId]])
        : firestoreClient.countCollection('spectral_scans'),
      farmId
        ? firestoreClient.countCollection('soil_scans', [['farmId', '==', farmId]])
        : firestoreClient.countCollection('soil_scans'),
      firestoreClient.queryPage('spectral_scans', {
        orderByField: 'syncedAt',
        direction: 'desc',
        limit: 100,
        ...(farmId ? { whereClauses: [['farmId', '==', farmId]] } : {})
      }),
      farmId
        ? firestoreClient.queryPage(`farms/${farmId}/spectralScans`, { orderByField: 'timestamp', direction: 'desc', limit: 50 }).then(r => r.docs || [])
        : firestoreClient.queryCollectionGroup('spectralScans', { orderByField: 'timestamp', direction: 'desc', limit: 50 }),
      farmId
        ? firestoreClient.queryPage(`farms/${farmId}/leafScans`, { orderByField: 'scannedAt', direction: 'desc', limit: 50 }).then(r => r.docs || [])
        : firestoreClient.queryCollectionGroup('leafScans', { orderByField: 'scannedAt', direction: 'desc', limit: 50 }),
      firestoreClient.queryPage('soil_scans', { orderByField: 'timestamp', direction: 'desc', limit: 100 }),
      firestoreClient.queryPage('irrigation_logs', { orderByField: 'timestamp', direction: 'desc', limit: 150 }),
      farmId
        ? firestoreClient.queryPage(`farms/${farmId}/irrigationLogs`, { orderByField: 'timestamp', direction: 'desc', limit: 50 }).then(r => r.docs || [])
        : firestoreClient.queryCollectionGroup('irrigationLogs', { orderByField: 'timestamp', direction: 'desc', limit: 50 }),
      firestoreClient.queryPage('safety_incidents', { orderByField: 'createdAt', direction: 'desc', limit: 50 }),
      firestoreClient.queryPage('support_tickets', { orderByField: 'createdAt', direction: 'desc', limit: 50 }),
      firestoreClient.getDoc('platformStats/downloads'),
      farmId
        ? firestoreClient.countCollection('appEvents', [['farmId', '==', farmId]])
        : firestoreClient.countCollection('appEvents'),
      firestoreClient.queryPage('appEvents', {
        orderByField: 'createdAt',
        direction: 'desc',
        limit: 100,
        ...(farmId ? { whereClauses: [['farmId', '==', farmId]] } : {})
      }),
      firestoreClient.queryPage('peripherals', { orderByField: null, limit: 100 }).then(r => r.docs || []),
      firestoreClient.queryPage('environment_readings', { orderByField: 'timestamp', direction: 'desc', limit: 50 }),
      this.getSettings()
    ]);

    const soilScansRaw = soilScansPage?.docs || [];
    const rootIrrLogs = rootIrrLogsPage?.docs || [];
    const incidentsRaw = incidentsPage?.docs || [];
    const ticketsRaw = ticketsPage?.docs || [];
    const envReadingsRaw = envReadingsPage?.docs || [];

    const farms = (farmsRaw || []).filter(f => !farmId || f.id === farmId);
    const plots = (plotsRaw || []).filter(p => !farmId || p.farmId === farmId);
    const users = (usersRaw || []).map(normalizeUserRecord).filter(u => !farmId || u.assignedFarms.includes(farmId) || u.farmId === farmId);
    const devices = (devicesRaw || []).map(sanitizeDeviceRecord).filter(d => !farmId || d.farmId === farmId);
    const soilScans = (soilScansRaw || []).filter(s => !farmId || s.farmId === farmId);
    const incidents = (incidentsRaw || []).filter(i => !farmId || i.farmId === farmId || i.farmId === 'ALL_FARMS');
    const tickets = (ticketsRaw || []).filter(t => !farmId || t.farmId === farmId);
    const peripherals = (peripheralsRaw || []).filter(p => !farmId || p.farmId === farmId);
    const envReadings = (envReadingsRaw || []).filter(e => !farmId || e.farmId === farmId);

    // Deduplicate spectral scans & irrigation logs across root & subcollections
    const mergedSpectral = deduplicateSpectralScans(
      (spectralRootPage?.docs || []).filter(s => !farmId || (s.farmId || s.location?.farmId) === farmId),
      (spectralSubDocs || []).filter(s => !farmId || (s.farmId || s.location?.farmId) === farmId),
      (leafSubDocs || []).filter(s => !farmId || s.farmId === farmId)
    );
    const mergedIrrLogs = deduplicateIrrigationLogs(
      (rootIrrLogs || []).filter(l => !farmId || l.farmId === farmId),
      (subIrrLogs || []).filter(l => !farmId || l.farmId === farmId)
    );

    // Valve states from real plot docs
    let openValves = 0;
    let closedValves = 0;
    for (const p of plots) {
      const state = String(p.valve?.state || p.valveStatus || 'CLOSED').toUpperCase();
      if (state === 'OPEN') openValves++;
      else closedValves++;
    }

    // Users breakdown
    const rolesBreakdown = {};
    let activeUsers24h = 0;
    let totalFarmers = 0;
    for (const u of users) {
      const r = u.role || 'unknown';
      rolesBreakdown[r] = (rolesBreakdown[r] || 0) + 1;
      if (r === 'farm_owner' || r === 'farmer') totalFarmers++;
      if (toMillis(u.lastActiveAt) >= dayAgoMs) activeUsers24h++;
    }

    // Devices summary
    let onlineDevices = 0;
    let offlineDevices = 0;
    let unassignedDevices = 0;
    let blockedDevices = 0;
    for (const d of devices) {
      if (d.blocked) blockedDevices++;
      if (d.status !== 'ASSIGNED') unassignedDevices++;
      if (d.online) onlineDevices++;
      else offlineDevices++;
    }

    // Water volume & time-series
    const waterSeries = buckets.map(b => ({ label: b.label, ts: b.ts, liters: 0, events: 0 }));
    let totalLitersDelivered = 0;
    let litersInWindow = 0;
    for (const log of mergedIrrLogs) {
      const liters = Number(log.litersDelivered) || 0;
      totalLitersDelivered += liters;
      const ms = toMillis(log.timestamp || log.createdAt);
      if (ms >= startMs && ms <= nowMs) {
        litersInWindow += liters;
        const idx = Math.min(buckets.length - 1, Math.max(0, Math.floor((ms - startMs) / bucketMs)));
        waterSeries[idx].liters = Number((waterSeries[idx].liters + liters).toFixed(2));
        waterSeries[idx].events += 1;
      }
    }

    // Scans time-series
    const scansSeries = buckets.map(b => ({ label: b.label, ts: b.ts, count: 0, criticalCount: 0 }));
    let scansInWindow = 0;
    for (const s of mergedSpectral) {
      const ms = toMillis(s.scannedAt || s.timestamps?.scannedAt || s.timestamp || s.syncedAt);
      if (ms >= startMs && ms <= nowMs) {
        scansInWindow++;
        const idx = Math.min(buckets.length - 1, Math.max(0, Math.floor((ms - startMs) / bucketMs)));
        scansSeries[idx].count += 1;
        const urg = String(s.chemometrics?.irrigationUrgency || s.irrigationUrgency || '').toUpperCase();
        if (urg === 'CRITICAL' || urg === 'HIGH') {
          scansSeries[idx].criticalCount += 1;
        }
      }
    }
    for (const s of soilScans) {
      const ms = toMillis(s.timestamp || s.createdAt);
      if (ms >= startMs && ms <= nowMs) {
        scansInWindow++;
        const idx = Math.min(buckets.length - 1, Math.max(0, Math.floor((ms - startMs) / bucketMs)));
        scansSeries[idx].count += 1;
      }
    }

    // App Events time-series & breakdown
    const eventsSeries = buckets.map(b => ({ label: b.label, ts: b.ts, count: 0 }));
    const appEventsBreakdown = {};
    const appEvents = (appEventsPage?.docs || []).filter(ev => !farmId || ev.farmId === farmId);
    for (const ev of appEvents) {
      const type = ev.eventType || 'UNKNOWN';
      appEventsBreakdown[type] = (appEventsBreakdown[type] || 0) + 1;
      const ms = toMillis(ev.createdAt || ev.clientTimestamp || ev.timestamp);
      if (ms >= startMs && ms <= nowMs) {
        const idx = Math.min(buckets.length - 1, Math.max(0, Math.floor((ms - startMs) / bucketMs)));
        eventsSeries[idx].count += 1;
      }
    }

    const recentAppEvents = appEvents.slice(0, 15).map(e => ({
      id: e.id,
      eventType: e.eventType || 'UNKNOWN',
      uid: e.uid || null,
      email: e.email || null,
      farmId: e.farmId || null,
      timestamp: toIso(e.createdAt || e.clientTimestamp || e.timestamp)
    }));

    const sortedIncidents = [...incidents].sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
    const openIncidents = incidents.filter(i => String(i.status || 'OPEN').toUpperCase() !== 'RESOLVED').length;
    const criticalIncidents = incidents.filter(i =>
      String(i.status || 'OPEN').toUpperCase() !== 'RESOLVED' &&
      String(i.severity || '').toUpperCase() === 'CRITICAL'
    ).length;

    const openTickets = tickets.filter(t => !['resolved', 'closed'].includes(String(t.status || 'open').toLowerCase())).length;

    // Hardware summary across peripherals + discovered scan sensors (reusing already-fetched slices)
    const calibHealth = await this.getCalibrationHealth({
      farmId,
      spectralDocs: spectralRootPage?.docs || [],
      peripheralsRaw: peripheralsRaw || [],
      settingsRes
    });
    const staleCalibration = calibHealth.devices.filter(d => d.status !== 'CALIBRATED').length;

    const soilProbeDevices = new Set();
    for (const p of peripherals) {
      if (String(p.type || '').toUpperCase().includes('SOIL')) soilProbeDevices.add(p.serial || p.id);
    }
    for (const s of soilScans) {
      if (s.deviceId) soilProbeDevices.add(s.deviceId);
    }

    const weatherStationDevices = new Set();
    for (const p of peripherals) {
      if (String(p.type || '').toUpperCase().includes('WEATHER') || String(p.type || '').toUpperCase().includes('ENV')) {
        weatherStationDevices.add(p.serial || p.id);
      }
    }
    for (const e of envReadings) {
      if (e.deviceId) weatherStationDevices.add(e.deviceId);
    }

    const totalSpectralScans = Math.max(rootSpectralCount, mergedSpectral.length);

    return {
      ok: true,
      dataSource: 'firestore-live',
      window: winSpec.window,
      farmId: farmId || null,
      generatedAt: new Date(nowMs).toISOString(),
      kpis: {
        totalFarms: farms.length,
        totalPlots: plots.length,
        openValves,
        closedValves,
        totalUsers: users.length,
        activeUsers24h,
        totalFarmers,
        onlineDevices,
        offlineDevices,
        unassignedDevices,
        blockedDevices,
        totalLitersDelivered: Number(totalLitersDelivered.toFixed(2)),
        litersInWindow: Number(litersInWindow.toFixed(2)),
        totalSpectralScans,
        scansInWindow,
        totalSoilScans: Math.max(soilScansCount, soilScans.length),
        openIncidents,
        criticalIncidents,
        openTickets,
        totalDownloads: Number(downloadsDoc?.count) || 0,
        appEventsCount: appEventsTotal || appEvents.length
      },
      rolesBreakdown,
      hardwareSummary: {
        esp32Valves: {
          total: devices.length,
          online: onlineDevices,
          offline: offlineDevices,
          unassigned: unassignedDevices,
          blocked: blockedDevices
        },
        spectroscopes: {
          total: calibHealth.devices.length,
          staleCalibration
        },
        soilProbes: {
          total: soilProbeDevices.size
        },
        weatherStations: {
          total: weatherStationDevices.size
        }
      },
      charts: {
        waterSeries,
        scansSeries,
        eventsSeries
      },
      recentAppEvents,
      recentIncidents: sortedIncidents.slice(0, 10),
      appEventsBreakdown
    };
  }

  async getSettings() {
    const doc = await firestoreClient.getDoc('platformConfig/settings');
    if (!doc) {
      return {
        ok: true,
        configuredInDb: false,
        updatedAt: null,
        updatedBy: null,
        settings: { ...DEFAULT_SETTINGS }
      };
    }

    const { id, configuredInDb, updatedAt, updatedBy, ...rest } = doc;
    return {
      ok: true,
      configuredInDb: true,
      updatedAt: toIso(updatedAt),
      updatedBy: updatedBy || null,
      settings: {
        ...DEFAULT_SETTINGS,
        ...rest
      }
    };
  }

  async updateSettings(updates = {}, actor = 'superadmin_console') {
    const actorInfo = normalizeActor(actor);
    const current = await this.getSettings();
    const allowedKeys = Object.keys(DEFAULT_SETTINGS);
    const nextSettings = { ...current.settings };

    for (const key of allowedKeys) {
      if (updates[key] !== undefined) {
        nextSettings[key] = updates[key];
      }
    }

    const now = new Date().toISOString();
    const docPayload = {
      ...nextSettings,
      updatedAt: now,
      updatedBy: actorInfo.actorLabel
    };

    await firestoreClient.setDocument('platformConfig/settings', docPayload, { merge: true });

    await this.writeAuditLog({
      category: 'SETTINGS',
      severity: 'WARN',
      action: 'PLATFORM_SETTINGS_UPDATED',
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      targetId: 'platformConfig/settings',
      oldState: current.settings,
      newState: nextSettings,
      reason: updates.reason || 'Platform threshold configuration updated'
    });

    this.emitInvalidation('settings', null, 'settings_updated');

    return {
      ok: true,
      configuredInDb: true,
      settings: nextSettings,
      updatedAt: now,
      updatedBy: actorInfo.actorLabel
    };
  }

  async getSystemHealth({ sseClients = 0 } = {}) {
    const [
      firestoreProbe,
      downloadsDoc,
      downloadEventsCount,
      downloadEventsPage,
      appEventsTotal,
      appEventsPage,
      credDoc,
      usersRaw
    ] = await Promise.all([
      firestoreClient.pingLatencyMs(),
      firestoreClient.getDoc('platformStats/downloads'),
      firestoreClient.countCollection('downloadEvents'),
      firestoreClient.queryPage('downloadEvents', { orderByField: 'timestamp', direction: 'desc', limit: 25 }),
      firestoreClient.countCollection('appEvents'),
      firestoreClient.queryPage('appEvents', { orderByField: 'createdAt', direction: 'desc', limit: 50 }),
      firestoreClient.getDoc('platformConfig/adminCredentials'),
      firestoreClient.countCollection('users', [['role', '==', 'superadmin'], ['status', '==', 'active']]).catch(() => 0)
    ]);

    const byPlatform = {};
    const downloadRecent = (downloadEventsPage?.docs || []).map(e => {
      const plat = e.platform || 'unknown';
      byPlatform[plat] = (byPlatform[plat] || 0) + 1;
      return {
        id: e.id,
        platform: plat,
        timestamp: toIso(e.timestamp || e.createdAt)
      };
    });

    const byEventName = {};
    for (const ev of (appEventsPage?.docs || [])) {
      const name = ev.eventType || 'UNKNOWN';
      byEventName[name] = (byEventName[name] || 0) + 1;
    }

    const bootstrapSuperadminCount = Number(usersRaw) || 0;

    const latestWeather = centralStorage.getLatestWeatherReading();
    const circuitOpen = weatherService.circuitOpenUntil > Date.now();
    const weatherStatus = circuitOpen
      ? 'CIRCUIT_OPEN'
      : (weatherService.failureCount > 0 ? 'DEGRADED' : 'OPERATIONAL');

    return {
      // Named firestoreHealthy (not "ok") so this domain flag never collides
      // with apiRequest()'s generic `data.ok === false` => "request failed"
      // envelope check on the frontend - a degraded probe is valid data to
      // display, not a failed API call.
      firestoreHealthy: firestoreProbe.ok,
      status: firestoreProbe.ok ? 'HEALTHY' : 'DEGRADED',
      uptimeSeconds: Math.floor(process.uptime()),
      memoryMb: Math.round((process.memoryUsage().heapUsed / 1024 / 1024) * 10) / 10,
      firestore: firestoreProbe,
      weather: {
        status: weatherStatus,
        failureCount: weatherService.failureCount || 0,
        lastError: latestWeather?.fallbackReason || null
      },
      sseClients,
      downloads: {
        totalDownloads: Number(downloadsDoc?.count) || 0,
        loggedEventsCount: downloadEventsCount,
        byPlatform,
        recentEvents: downloadRecent.slice(0, 10)
      },
      appEvents: {
        total: appEventsTotal,
        byEventName
      },
      // Security: NEVER return passwordHash or passwordSalt
      adminCredentials: {
        configured: Boolean(credDoc),
        username: credDoc?.username || null,
        syncedAt: toIso(credDoc?.updatedAt) || null,
        bootstrapSuperadminCount
      }
    };
  }

  // =========================================================================
  // 3. USERS & RBAC
  // =========================================================================

  async listUsers({
    search = null,
    role = null,
    status = null,
    farmId = null,
    sortBy = 'lastActiveAt',
    sortDir = 'desc',
    limit = 10,
    offset = 0,
    cursor = null,
    forceRefresh = false
  } = {}) {
    return this._cached(
      'users',
      { search, role, status, farmId, sortBy, sortDir, limit, offset, cursor },
      async () => {
        const parsedLimit = Math.min(Math.max(Number(limit) || 10, 1), 200);
        const parsedOffset = Math.max(Number(offset) || 0, 0);
        const canServerPaginate = Boolean(firestoreClient.adminDb) && !search && !farmId && process.env.NODE_ENV !== 'test';

        if (canServerPaginate) {
          const whereClauses = [];
          if (role) whereClauses.push(['role', '==', normalizeRole(role)]);
          if (status) whereClauses.push(['status', '==', String(status).trim().toLowerCase()]);

          const [pageRes, exactCount, ...roleCounts] = await Promise.all([
            firestoreClient.queryPage('users', {
              orderByField: null,
              direction: 'desc',
              limit: parsedLimit,
              offset: cursor ? 0 : parsedOffset,
              startAfterDocId: cursor || null,
              whereClauses
            }),
            firestoreClient.countCollection('users', whereClauses).catch(() => null),
            ...VALID_ROLES.map(r => firestoreClient.countCollection('users', [['role', '==', r]]).catch(() => 0)),
            firestoreClient.countCollection('users', [['status', '==', 'active']]).catch(() => 0),
            firestoreClient.countCollection('users', [['status', '==', 'suspended']]).catch(() => 0)
          ]);

          const page = (pageRes.docs || []).map(normalizeUserRecord);
          const rolesBreakdown = {};
          VALID_ROLES.forEach((r, idx) => {
            if (roleCounts[idx] > 0) rolesBreakdown[r] = roleCounts[idx];
          });
          const activeCount = roleCounts[VALID_ROLES.length] || 0;
          const suspendedCount = roleCounts[VALID_ROLES.length + 1] || 0;
          const statusBreakdown = {};
          if (activeCount > 0) statusBreakdown.active = activeCount;
          if (suspendedCount > 0) statusBreakdown.suspended = suspendedCount;

          const total = exactCount !== null ? exactCount : page.length;
          return {
            ok: true,
            users: page,
            data: page,
            count: page.length,
            total,
            totalMatching: total,
            limit: parsedLimit,
            offset: parsedOffset,
            hasMore: page.length === parsedLimit && parsedOffset + page.length < total,
            nextCursor: pageRes.lastDocId || null,
            rolesBreakdown,
            statusBreakdown
          };
        }

        const fetchedUsers = await firestoreClient.getCollection('users');
        const rawUsers = fetchedUsers === null ? enterpriseStore.users : fetchedUsers;
        const normalized = rawUsers.map(normalizeUserRecord);

        const rolesBreakdown = {};
        const statusBreakdown = {};
        for (const u of normalized) {
          rolesBreakdown[u.role] = (rolesBreakdown[u.role] || 0) + 1;
          statusBreakdown[u.status] = (statusBreakdown[u.status] || 0) + 1;
        }

        let filtered = [...normalized];
        if (role) {
          const targetRole = normalizeRole(role);
          filtered = filtered.filter(u => u.role === targetRole);
        }
        if (status) {
          const st = String(status).trim().toLowerCase();
          filtered = filtered.filter(u => u.status === st);
        }
        if (farmId) {
          filtered = filtered.filter(u => u.assignedFarms.includes(farmId) || u.farmId === farmId);
        }
        if (search) {
          const q = String(search).trim().toLowerCase();
          filtered = filtered.filter(u =>
            String(u.name || '').toLowerCase().includes(q) ||
            String(u.email || '').toLowerCase().includes(q) ||
            String(u.uid || '').toLowerCase().includes(q) ||
            String(u.title || '').toLowerCase().includes(q) ||
            String(u.organization || '').toLowerCase().includes(q)
          );
        }

        const dir = String(sortDir).toLowerCase() === 'asc' ? 1 : -1;
        filtered.sort((a, b) => {
          if (sortBy === 'name' || sortBy === 'email' || sortBy === 'role') {
            return String(a[sortBy] || '').localeCompare(String(b[sortBy] || '')) * dir;
          }
          const am = toMillis(a[sortBy] || a.lastActiveAt || a.createdAt);
          const bm = toMillis(b[sortBy] || b.lastActiveAt || b.createdAt);
          return (am - bm) * dir;
        });

        const page = filtered.slice(parsedOffset, parsedOffset + parsedLimit);
        const last = page[page.length - 1];

        return {
          ok: true,
          users: page,
          data: page,
          count: page.length,
          total: filtered.length,
          totalMatching: filtered.length,
          limit: parsedLimit,
          offset: parsedOffset,
          hasMore: parsedOffset + page.length < filtered.length,
          nextCursor: last ? (last.id || last.uid) : null,
          rolesBreakdown,
          statusBreakdown
        };
      },
      { ttlMs: 2 * 60 * 1000, forceRefresh }
    );
  }

  async createUser({ name, email, role = 'field_operator', title = null, organization = null, assignedFarms = [], actor = 'superadmin_console' } = {}) {
    if (!name || !email) {
      throw createHttpError("Fields 'name' and 'email' are required.", 400);
    }

    const cleanEmail = String(email).trim().toLowerCase();
    const emailPattern = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
    if (!emailPattern.test(cleanEmail)) {
      throw createHttpError('Invalid email address format.', 400);
    }

    const normalizedRole = normalizeRole(role);
    const fetchedUsers = await firestoreClient.getCollection('users');
    const existingUsers = fetchedUsers === null ? enterpriseStore.users : fetchedUsers;
    if (existingUsers.some(u => String(u.email || '').trim().toLowerCase() === cleanEmail)) {
      throw createHttpError(`User already exists with email '${cleanEmail}'.`, 409);
    }

    const uid = secureId('usr');
    const farmsList = Array.isArray(assignedFarms)
      ? assignedFarms.filter(Boolean).map(String)
      : (assignedFarms ? [String(assignedFarms)] : []);
    const now = new Date().toISOString();

    const userDoc = {
      uid,
      id: uid,
      name: String(name).trim(),
      displayName: String(name).trim(),
      email: cleanEmail,
      role: normalizedRole,
      status: 'active',
      title: title ? String(title).trim() : null,
      organization: organization ? String(organization).trim() : null,
      assignedFarms: farmsList,
      farmIds: farmsList,
      farmId: farmsList[0] || null,
      createdAt: now,
      updatedAt: now,
      lastActiveAt: now,
      permissions: ROLE_PERMISSIONS[normalizedRole] || []
    };

    const persisted = await firestoreClient.setDocument(`users/${uid}`, userDoc, { merge: false });
    if (!persisted && process.env.NODE_ENV !== 'test') {
      throw createHttpError('Failed to persist user in Firestore.', 500);
    }

    // Sync in-memory enterpriseStore
    const idx = enterpriseStore.users.findIndex(u => (u.email || '').toLowerCase() === cleanEmail);
    if (idx >= 0) enterpriseStore.users[idx] = { ...enterpriseStore.users[idx], ...userDoc };
    else enterpriseStore.users.push(userDoc);

    const actorInfo = normalizeActor(actor);
    await this.writeAuditLog({
      category: 'USER_PROVISION',
      severity: 'INFO',
      action: `Created user ${userDoc.email} (${normalizedRole})`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      farmId: userDoc.farmId,
      targetId: uid,
      oldState: null,
      newState: { role: normalizedRole, status: 'active', assignedFarms: farmsList },
      reason: 'User provisioned from Super Admin Portal'
    });

    this.emitInvalidation('users', userDoc.farmId, 'user_created');
    return { ok: true, user: normalizeUserRecord(userDoc) };
  }

  async updateUser(userId, updates = {}, actor = 'superadmin_console') {
    if (!userId) {
      throw createHttpError('userId is required.', 400);
    }

    const fetchedUsers = await firestoreClient.getCollection('users');
    const allUsersRaw = fetchedUsers === null ? enterpriseStore.users : fetchedUsers;
    let existingRaw = await firestoreClient.getDoc(`users/${userId}`);
    if (!existingRaw) {
      existingRaw = allUsersRaw.find(u => u.id === userId || u.uid === userId) || null;
    }
    if (!existingRaw) {
      throw createHttpError(`User '${userId}' not found.`, 404);
    }

    const docId = existingRaw.id || existingRaw.uid || userId;
    const current = normalizeUserRecord(existingRaw);
    const actorInfo = normalizeActor(actor);

    const nextRole = updates.role !== undefined ? normalizeRole(updates.role, { required: true }) : current.role;
    let nextStatus = current.status;
    if (updates.status !== undefined) {
      const st = String(updates.status).trim().toLowerCase();
      if (!['active', 'suspended'].includes(st)) {
        throw createHttpError("Invalid status. Must be 'active' or 'suspended'.", 400);
      }
      nextStatus = st;
    }

    // Self-demotion & sole remaining superadmin guard
    const isCurrentSuperadmin = current.role === 'superadmin';
    const isDemoting = isCurrentSuperadmin && nextRole !== 'superadmin';
    const isSuspending = isCurrentSuperadmin && nextStatus === 'suspended';

    if (isDemoting || isSuspending) {
      const isSelf =
        (actorInfo.actorUid && (actorInfo.actorUid === current.uid || actorInfo.actorUid === current.id)) ||
        (actorInfo.actorEmail && current.email && actorInfo.actorEmail === current.email.toLowerCase());

      if (isSelf) {
        throw createHttpError(
          isDemoting
            ? 'Self-demotion from superadmin is strictly prohibited.'
            : 'Self-suspension of your superadmin account is strictly prohibited.',
          403
        );
      }

      const activeSuperadmins = allUsersRaw
        .map(normalizeUserRecord)
        .filter(u => u.role === 'superadmin' && u.status === 'active');

      if (activeSuperadmins.length <= 1 && activeSuperadmins.some(u => u.id === current.id || u.uid === current.uid)) {
        throw createHttpError('Cannot demote or suspend the sole remaining active superadmin.', 409);
      }
    }

    const now = new Date().toISOString();
    const patch = { updatedAt: now };
    const oldState = {};
    const newState = {};

    if (updates.role !== undefined && nextRole !== current.role) {
      oldState.role = current.role;
      newState.role = nextRole;
      patch.role = nextRole;
      patch.permissions = ROLE_PERMISSIONS[nextRole] || [];
    }
    if (updates.status !== undefined && nextStatus !== current.status) {
      oldState.status = current.status;
      newState.status = nextStatus;
      patch.status = nextStatus;
    }
    if (updates.assignedFarms !== undefined) {
      const farmsList = Array.isArray(updates.assignedFarms)
        ? updates.assignedFarms.filter(Boolean).map(String)
        : [];
      oldState.assignedFarms = current.assignedFarms;
      newState.assignedFarms = farmsList;
      patch.assignedFarms = farmsList;
      patch.farmIds = farmsList;
      patch.farmId = farmsList[0] || null;
    }
    if (updates.title !== undefined) {
      oldState.title = current.title;
      newState.title = updates.title ? String(updates.title).trim() : null;
      patch.title = newState.title;
    }
    if (updates.name !== undefined && String(updates.name).trim()) {
      const cleanName = String(updates.name).trim();
      oldState.name = current.name;
      newState.name = cleanName;
      patch.name = cleanName;
      patch.displayName = cleanName;
    }

    const persisted = await firestoreClient.setDocument(`users/${docId}`, patch, { merge: true });
    if (!persisted && process.env.NODE_ENV !== 'test') {
      throw createHttpError('Failed to persist user update to Firestore.', 500);
    }

    const updatedRaw = { ...existingRaw, ...patch };
    const updatedUser = normalizeUserRecord(updatedRaw);

    // Sync enterpriseStore
    const memIdx = enterpriseStore.users.findIndex(u =>
      u.id === docId || u.uid === docId || (current.email && (u.email || '').toLowerCase() === current.email.toLowerCase())
    );
    if (memIdx >= 0) {
      enterpriseStore.users[memIdx] = { ...enterpriseStore.users[memIdx], ...updatedUser };
    } else {
      enterpriseStore.users.push(updatedUser);
    }

    await this.writeAuditLog({
      category: newState.role ? 'ROLE_UPDATE' : 'USER_UPDATE',
      severity: newState.role || newState.status === 'suspended' ? 'WARN' : 'INFO',
      action: `Updated user ${updatedUser.email || docId}`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      farmId: updatedUser.farmId,
      targetId: docId,
      oldState,
      newState,
      reason: updates.reason || 'User profile/RBAC updated'
    });

    this.emitInvalidation('users', updatedUser.farmId, 'user_updated');
    return { ok: true, user: updatedUser };
  }

  async revokeUserSessions(userId, actor = 'superadmin_console', reason = null) {
    if (!userId) throw createHttpError('userId is required.', 400);

    let existing = await firestoreClient.getDoc(`users/${userId}`);
    if (!existing) {
      const all = (await firestoreClient.getCollection('users')) || [];
      existing = all.find(u => u.id === userId || u.uid === userId) || null;
    }
    if (!existing) {
      throw createHttpError(`User '${userId}' not found.`, 404);
    }

    const uid = existing.uid || existing.id || userId;
    const now = new Date().toISOString();
    let revokedInFirebaseAuth = false;
    let authNote = 'Firebase Admin Auth unavailable; recorded local revocation timestamp.';

    try {
      const { getApps } = await import('firebase-admin/app');
      const { getAuth } = await import('firebase-admin/auth');
      if (getApps().length > 0) {
        await getAuth().revokeRefreshTokens(uid);
        revokedInFirebaseAuth = true;
        authNote = 'Firebase Auth refresh tokens revoked.';
      }
    } catch (err) {
      if (err?.code === 'auth/user-not-found') {
        authNote = 'Local-only user (not present in Firebase Auth); session revocation timestamp recorded.';
      } else {
        authNote = `Firebase Auth revocation skipped: ${err.message}`;
      }
    }

    await firestoreClient.setDocument(`users/${existing.id || uid}`, {
      sessionsRevokedAt: now,
      updatedAt: now
    }, { merge: true });

    const actorInfo = normalizeActor(actor);
    await this.writeAuditLog({
      category: 'SECURITY',
      severity: 'WARN',
      action: `Revoked active sessions for user ${existing.email || uid}`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      farmId: existing.farmId || null,
      targetId: uid,
      oldState: null,
      newState: { sessionsRevokedAt: now, revokedInFirebaseAuth },
      reason: reason || authNote
    });

    return {
      ok: true,
      revoked: true,
      revokedInFirebaseAuth,
      userId: uid,
      revokedAt: now,
      message: authNote
    };
  }

  // =========================================================================
  // 4. FARMS, PLOTS & CROPS CRUD
  // =========================================================================

  /**
   * Was downloading every plot/device/subscription/irrigation-log/telemetry
   * row on the ENTIRE platform on every single Farms Directory page load,
   * just to compute counts for the ~10 farms actually being displayed -
   * real traffic/DB-load problem as the fleet grows. Only the farms
   * collection itself (inherently small - one doc per tenant) is read in
   * full; everything used to enrich a farm row is now scoped with a
   * farmId-in-page-farmIds filter, so the amount of data pulled scales
   * with the page size, not the whole platform.
   */
  async listFarms({ search = null, limit = 10, offset = 0, cursor = null, summaryOnly = false, forceRefresh = false } = {}) {
    return this._cached(
      'farms',
      { search, limit, offset, cursor, summaryOnly: Boolean(summaryOnly) },
      async () => {
        const parsedLimit = Math.min(Math.max(Number(limit) || 10, 1), summaryOnly ? 200 : 50);
        const parsedOffset = Math.max(Number(offset) || 0, 0);

        const mapFarmBase = (f) => ({
          id: f.id,
          name: f.name || f.id,
          location: formatGeoLocation(f.location),
          region: f.region || null,
          totalArea: f.totalArea || null,
          totalHectares: numOrNull(f.totalHectares),
          timezone: f.timezone || null,
          status: f.status || 'active',
          ownerId: f.ownerId || null,
          ownerEmail: f.ownerEmail || null,
          ownerName: f.ownerName || null,
          ownerPhone: f.ownerPhone || null,
          createdAt: toIso(f.createdAt),
          updatedAt: toIso(f.updatedAt)
        });

        let page = [];
        let total = 0;
        let nextCursor = null;

        const canServerPaginate = Boolean(firestoreClient.adminDb) && !search && process.env.NODE_ENV !== 'test';
        if (canServerPaginate) {
          const [pageRes, exactCount] = await Promise.all([
            firestoreClient.queryPage('farms', {
              orderByField: null,
              direction: 'desc',
              limit: parsedLimit,
              offset: cursor ? 0 : parsedOffset,
              startAfterDocId: cursor || null
            }),
            firestoreClient.countCollection('farms').catch(() => null)
          ]);
          page = (pageRes.docs || []).map(mapFarmBase);
          total = exactCount !== null ? exactCount : page.length;
          nextCursor = pageRes.lastDocId || null;
        } else {
          const farmsRaw = (await firestoreClient.getCollection('farms')) || [];
          let bases = farmsRaw.map(mapFarmBase);

          if (search) {
            const q = String(search).trim().toLowerCase().replace(/\s+/g, '');
            const norm = (v) => String(v || '').toLowerCase().replace(/\s+/g, '');
            bases = bases.filter(f =>
              norm(f.id).includes(q) ||
              norm(f.name).includes(q) ||
              norm(f.ownerEmail).includes(q) ||
              norm(f.ownerName).includes(q) ||
              norm(f.ownerPhone).includes(q) ||
              norm(f.region).includes(q)
            );
          }
          bases.sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));

          total = bases.length;
          page = bases.slice(parsedOffset, parsedOffset + parsedLimit);
          nextCursor = page.length ? page[page.length - 1].id : null;
        }

        // Lightweight summary mode (used by scope dropdowns) skips all plot/device/log enrichment reads.
        if (summaryOnly) {
          return {
            ok: true,
            farms: page,
            data: page,
            count: page.length,
            total,
            limit: parsedLimit,
            offset: parsedOffset,
            hasMore: parsedOffset + page.length < total,
            nextCursor
          };
        }

        const pageFarmIds = page.map(f => f.id);
        let enrichedPage = page;
        if (pageFarmIds.length > 0) {
          const idChunks = chunkArray(pageFarmIds, 30);

          const [plotsByFarm, devicesByChunk, subsByChunk, subsByDocId, rootIrrByChunk, subIrrByChunk, telemetryByChunk] = await Promise.all([
            Promise.all(pageFarmIds.map(id =>
              firestoreClient.getCollection(`farms/${id}/plots`).then(list =>
                (list || []).map(p => ({ ...p, farmId: p.farmId || id }))
              ).catch(() => [])
            )),
            Promise.all(idChunks.map(ids => firestoreClient.queryPage('devices', { whereClauses: [['farmId', 'in', ids]], orderByField: null, limit: 100 }))),
            Promise.all(idChunks.map(ids => firestoreClient.queryPage('subscriptions', { whereClauses: [['farmId', 'in', ids]], orderByField: null, limit: 30 }))),
            Promise.all(pageFarmIds.map(id => firestoreClient.getDoc(`subscriptions/${id}`).catch(() => null))),
            Promise.all(idChunks.map(ids => firestoreClient.queryPage('irrigation_logs', { whereClauses: [['farmId', 'in', ids]], orderByField: 'timestamp', direction: 'desc', limit: 100 }))),
            Promise.all(idChunks.map(ids => firestoreClient.queryCollectionGroup('irrigationLogs', { whereClauses: [['farmId', 'in', ids]], limit: 100 }))),
            Promise.all(idChunks.map(ids => firestoreClient.queryPage('telemetry_logs', { whereClauses: [['farmId', 'in', ids]], orderByField: 'timestamp', direction: 'desc', limit: 50 })))
          ]);

          const plots = plotsByFarm.flat();
          const devices = devicesByChunk.flatMap(p => p?.docs || []);
          const subs = [
            ...subsByChunk.flatMap(p => p?.docs || []),
            ...subsByDocId.filter(Boolean)
          ];
          const irrLogs = deduplicateIrrigationLogs(
            rootIrrByChunk.flatMap(p => p?.docs || []),
            subIrrByChunk.flat()
          );
          const telemetry = telemetryByChunk.flatMap(p => p?.docs || []);

          enrichedPage = page.map(f => {
            const farmPlots = plots.filter(p => p.farmId === f.id);
            const farmDevices = devices.filter(d => (d.farmId || d.assignedFarmId) === f.id);
            const openValveCount = farmPlots.filter(p => String(p.valve?.state || p.valveStatus || 'CLOSED').toUpperCase() === 'OPEN').length;
            const farmLogs = irrLogs.filter(l => l.farmId === f.id);
            const totalLitersDelivered = farmLogs.reduce((sum, l) => sum + (Number(l.litersDelivered) || 0), 0);
            const sub = subs.find(s => s.farmId === f.id || s.id === f.id);

            const telemetryTimestamps = [
              ...telemetry.filter(t => t.farmId === f.id).map(t => toMillis(t.timestamp || t.createdAt)),
              ...farmDevices.map(d => toMillis(d.lastSeenAt)),
              ...farmPlots.map(p => toMillis(p.lastUpdated || p.updatedAt))
            ].filter(ms => ms > 0);
            const lastTelemetryMs = telemetryTimestamps.length ? Math.max(...telemetryTimestamps) : 0;

            return {
              ...f,
              plotCount: farmPlots.length,
              deviceCount: farmDevices.length,
              openValveCount,
              totalLitersDelivered: Number(totalLitersDelivered.toFixed(2)),
              subscriptionTier: sub?.planName || sub?.planId || null,
              lastTelemetryAt: lastTelemetryMs > 0 ? new Date(lastTelemetryMs).toISOString() : null
            };
          });
        }

        return {
          ok: true,
          farms: enrichedPage,
          data: enrichedPage,
          count: enrichedPage.length,
          total,
          limit: parsedLimit,
          offset: parsedOffset,
          hasMore: parsedOffset + enrichedPage.length < total,
          nextCursor
        };
      },
      { ttlMs: summaryOnly ? 5 * 60 * 1000 : 2 * 60 * 1000, forceRefresh }
    );
  }

  async createFarm(payload = {}, actor = 'superadmin_console') {
    if (!payload.name || !String(payload.name).trim()) {
      throw createHttpError("Farm 'name' is required.", 400);
    }
    const actorInfo = normalizeActor(actor);
    const farmId = payload.id ? String(payload.id).trim() : secureId('farm');
    const existing = await firestoreClient.getDoc(`farms/${farmId}`);
    if (existing) {
      throw createHttpError(`Farm '${farmId}' already exists.`, 409);
    }

    const now = new Date().toISOString();
    const doc = {
      id: farmId,
      name: String(payload.name).trim(),
      location: payload.location || null,
      region: payload.region || null,
      totalArea: payload.totalArea || (payload.totalHectares ? `${payload.totalHectares} Ha` : null),
      totalHectares: numOrNull(payload.totalHectares),
      timezone: payload.timezone || null,
      status: payload.status || 'active',
      ownerId: payload.ownerId || actorInfo.actorUid || null,
      ownerEmail: payload.ownerEmail ? String(payload.ownerEmail).trim().toLowerCase() : null,
      managers: Array.isArray(payload.managers) ? payload.managers : [],
      operators: Array.isArray(payload.operators) ? payload.operators : [],
      members: Array.isArray(payload.members) ? payload.members : [],
      createdAt: now,
      updatedAt: now
    };

    await firestoreClient.setDocument(`farms/${farmId}`, doc, { merge: false });
    await this.writeAuditLog({
      category: 'FARM_MANAGEMENT',
      severity: 'INFO',
      action: `Created farm '${doc.name}'`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      farmId,
      targetId: farmId,
      newState: doc
    });
    this.emitInvalidation('farms', farmId, 'farm_created');
    return { ok: true, farm: doc };
  }

  async updateFarm(farmId, updates = {}, actor = 'superadmin_console') {
    const existing = await firestoreClient.getDoc(`farms/${farmId}`);
    if (!existing) {
      throw createHttpError(`Farm '${farmId}' not found.`, 404);
    }
    const actorInfo = normalizeActor(actor);
    const now = new Date().toISOString();
    const allowed = ['name', 'location', 'region', 'totalArea', 'totalHectares', 'timezone', 'status', 'ownerId', 'ownerEmail', 'managers', 'operators', 'members'];
    const patch = { updatedAt: now };
    const oldState = {};
    const newState = {};

    for (const key of allowed) {
      if (updates[key] !== undefined) {
        oldState[key] = existing[key] ?? null;
        patch[key] = key === 'totalHectares' ? numOrNull(updates[key]) : updates[key];
        newState[key] = patch[key];
      }
    }

    await firestoreClient.setDocument(`farms/${farmId}`, patch, { merge: true });
    const updated = { ...existing, ...patch, id: farmId };

    await this.writeAuditLog({
      category: 'FARM_MANAGEMENT',
      severity: 'INFO',
      action: `Updated farm '${updated.name || farmId}'`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      farmId,
      targetId: farmId,
      oldState,
      newState
    });
    this.emitInvalidation('farms', farmId, 'farm_updated');
    return { ok: true, farm: updated };
  }

  async deleteFarm(farmId, actor = 'superadmin_console') {
    const existing = await firestoreClient.getDoc(`farms/${farmId}`);
    if (!existing) {
      throw createHttpError(`Farm '${farmId}' not found.`, 404);
    }

    const devices = (await firestoreClient.getCollection('devices')) || [];
    const assignedDevices = devices.filter(d =>
      (d.farmId === farmId || d.assignedFarmId === farmId) &&
      d.status === 'ASSIGNED'
    );
    if (assignedDevices.length > 0) {
      const ids = assignedDevices.map(d => d.id || d.deviceId).join(', ');
      throw createHttpError(`Cannot delete farm '${farmId}' while active ESP32 device(s) [${ids}] are assigned. Unassign them first.`, 409);
    }

    await firestoreClient.deleteDocument(`farms/${farmId}`);

    const actorInfo = normalizeActor(actor);
    await this.writeAuditLog({
      category: 'FARM_MANAGEMENT',
      severity: 'WARN',
      action: `Deleted farm '${existing.name || farmId}'`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      farmId,
      targetId: farmId,
      oldState: existing,
      newState: null
    });
    this.emitInvalidation('farms', farmId, 'farm_deleted');
    return { ok: true, deletedId: farmId };
  }

  /**
   * Bounded read of the plots behind one table page. Only the requested page
   * of plot documents is read from Firestore; totals and the open-valve count
   * come from count() aggregations, and the farm/device/soil/telemetry
   * enrichment is fetched only for the plots on that page.
   *
   * `limit: null` returns every plot in scope (used by per-farm pickers).
   */
  async listPlots({ farmId = null, valveState = null, search = null, limit = null, offset = 0, forceRefresh = false } = {}) {
    const paged = limit !== null && limit !== undefined && limit !== '' && String(limit).toLowerCase() !== 'all';
    const parsedLimit = paged ? Math.min(Math.max(Number(limit) || 10, 1), 100) : null;
    const parsedOffset = paged ? Math.max(Number(offset) || 0, 0) : 0;

    return this._cached('plots', { farmId, valveState, search, limit: parsedLimit, offset: parsedOffset }, async () => {
      const targetState = valveState ? String(valveState).trim().toUpperCase() : null;
      const q = search ? String(search).trim().toLowerCase() : '';
      const stateClauses = targetState ? [['valve.state', '==', targetState]] : [];
      const plotsPath = farmId ? `farms/${farmId}/plots` : null;

      const countPlots = (clauses) => (plotsPath
        ? firestoreClient.countCollection(plotsPath, clauses)
        : firestoreClient.countCollectionGroup('plots', clauses)
      ).catch(() => null);

      const readPlots = ({ whereClauses = [], limit: lim = null, offset: off = 0 } = {}) => (plotsPath
        ? (lim
          ? firestoreClient.queryPage(plotsPath, { orderByField: null, direction: 'asc', limit: lim, offset: off, whereClauses }).then(r => r.docs || [])
          : firestoreClient.getCollection(plotsPath).then(list => (list || []).filter(d => matchesStateFilter(d, targetState))))
        : firestoreClient.queryCollectionGroup('plots', { whereClauses, limit: lim || 2000, offset: off })
      );

      let pagePlots;
      let total;
      let openValves;

      if (paged && !q) {
        // Fast path: read only one page of plot docs + count() aggregations.
        const [docs, matchingCount, openCount] = await Promise.all([
          readPlots({ whereClauses: stateClauses, limit: parsedLimit, offset: parsedOffset }),
          countPlots(stateClauses),
          targetState && targetState !== 'OPEN'
            ? Promise.resolve(0)
            : countPlots([['valve.state', '==', 'OPEN']])
        ]);
        pagePlots = docs || [];
        total = matchingCount !== null ? matchingCount : parsedOffset + pagePlots.length;
        openValves = openCount !== null ? openCount : pagePlots.filter(p => plotValveState(p) === 'OPEN').length;
      } else {
        // Text search (or explicit "all"): bounded scan of plot docs only,
        // filtered in memory, then the page is enriched.
        const docs = (await readPlots({ whereClauses: stateClauses, limit: paged ? 500 : null })) || [];
        let filtered = docs;
        if (q) {
          filtered = filtered.filter(p =>
            String(p.id).toLowerCase().includes(q) ||
            String(p.name || '').toLowerCase().includes(q) ||
            String(p.crop || '').toLowerCase().includes(q) ||
            String(p.farmId || farmId || '').toLowerCase().includes(q) ||
            String(p.valve?.id || p.valveId || '').toLowerCase().includes(q)
          );
        }
        filtered.sort((a, b) => (numOrNull(a.plotNumber) ?? 999) - (numOrNull(b.plotNumber) ?? 999));
        total = filtered.length;
        openValves = filtered.filter(p => plotValveState(p) === 'OPEN').length;
        pagePlots = paged ? filtered.slice(parsedOffset, parsedOffset + parsedLimit) : filtered;
      }

      const enriched = await this._enrichPlots(pagePlots, farmId);
      enriched.sort((a, b) => (a.plotNumber || 999) - (b.plotNumber || 999));

      const limitOut = paged ? parsedLimit : enriched.length;
      return {
        ok: true,
        plots: enriched,
        data: enriched,
        count: enriched.length,
        total,
        totalMatching: total,
        limit: limitOut,
        offset: parsedOffset,
        hasMore: parsedOffset + enriched.length < total,
        openValves
      };
    }, { ttlMs: 30 * 1000, forceRefresh });
  }

  /**
   * Fetches farm names, linked ESP32 devices and the latest soil/telemetry
   * sample for the given plots only (never whole collections).
   */
  async _enrichPlots(plotsRaw = [], farmId = null) {
    if (!plotsRaw.length) return [];
    const plotIds = [...new Set(plotsRaw.map(p => p.id).filter(Boolean))];
    const farmIds = [...new Set(plotsRaw.map(p => p.farmId || farmId).filter(Boolean))];
    const deviceIds = [...new Set(plotsRaw.map(p => p.valve?.deviceId).filter(Boolean))];
    const idChunks = chunkArray(plotIds, 30);

    const queryByPlot = (collection, field, orderByField) => Promise.all(idChunks.map(ids =>
      firestoreClient.queryPage(collection, {
        whereClauses: [[field, 'in', ids]],
        orderByField,
        direction: 'desc',
        limit: Math.max(ids.length * 5, 10)
      }).then(r => r.docs || []).catch(() => [])
    )).then(parts => parts.flat());

    const [farmDocs, devicesById, devicesByPlot, soilByPlot, soilByField, telemetry] = await Promise.all([
      Promise.all(farmIds.map(id => firestoreClient.getDoc(`farms/${id}`).catch(() => null))),
      Promise.all(deviceIds.map(id => firestoreClient.getDoc(`devices/${id}`).catch(() => null))),
      Promise.all(idChunks.map(ids =>
        firestoreClient.queryPage('devices', { whereClauses: [['plotId', 'in', ids]], orderByField: null, limit: Math.max(ids.length * 3, 10) })
          .then(r => r.docs || []).catch(() => [])
      )).then(parts => parts.flat()),
      queryByPlot('soil_scans', 'plotId', 'timestamp'),
      queryByPlot('soil_scans', 'fieldId', 'timestamp'),
      queryByPlot('telemetry_logs', 'plotId', 'timestamp')
    ]);

    const farmMap = new Map();
    farmDocs.forEach((f, idx) => { if (f) farmMap.set(farmIds[idx], f); });
    const deviceById = new Map();
    devicesById.forEach((d, idx) => { if (d) deviceById.set(deviceIds[idx], { id: deviceIds[idx], ...d }); });
    const devices = [...deviceById.values(), ...devicesByPlot];
    const soilSeen = new Set();
    const soilScans = [...soilByPlot, ...soilByField].filter(s => {
      if (soilSeen.has(s.id)) return false;
      soilSeen.add(s.id);
      return true;
    });
    telemetry.sort((a, b) => toMillis(b.timestamp) - toMillis(a.timestamp));

    return (plotsRaw || []).map(p => {
      const pFarmId = p.farmId || farmId || null;
      const farm = pFarmId ? farmMap.get(pFarmId) : null;

      const matchedDevice = deviceById.get(p.valve?.deviceId) || devices.find(d =>
        (p.valve?.deviceId && d.id === p.valve.deviceId) ||
        (d.farmId === pFarmId && d.plotId === p.id)
      );
      const devLastSeenMs = toMillis(matchedDevice?.lastSeenAt);
      const deviceOnline = devLastSeenMs > 0 && (Date.now() - devLastSeenMs) <= DEVICE_ONLINE_THRESHOLD_MS;

      const latestTel = telemetry.find(t => (t.farmId || 'farm-valley-1') === pFarmId && t.plotId === p.id);
      const latestSoilDoc = soilScans
        .filter(s => (s.farmId || 'farm-valley-1') === pFarmId && (s.plotId === p.id || s.fieldId === p.id))
        .sort((a, b) => toMillis(b.timestamp) - toMillis(a.timestamp))[0];

      const latestSoil = latestSoilDoc
        ? {
            moistureVwc: numOrNull(latestSoilDoc.measurements?.moisture),
            soilTempC: numOrNull(latestSoilDoc.measurements?.temperature),
            ecUsCm: numOrNull(latestSoilDoc.measurements?.ec),
            ph: numOrNull(latestSoilDoc.measurements?.ph),
            nitrogen: numOrNull(latestSoilDoc.measurements?.nitrogen),
            phosphorus: numOrNull(latestSoilDoc.measurements?.phosphorus),
            potassium: numOrNull(latestSoilDoc.measurements?.potassium),
            timestamp: toIso(latestSoilDoc.timestamp)
          }
        : (latestTel
          ? {
              moistureVwc: numOrNull(latestTel.measurements?.moisturePercent ?? latestTel.soilMoisture),
              soilTempC: numOrNull(latestTel.measurements?.temperatureC ?? latestTel.soilTemp),
              ecUsCm: numOrNull(latestTel.measurements?.ec),
              ph: null,
              nitrogen: null,
              phosphorus: null,
              potassium: null,
              timestamp: toIso(latestTel.timestamp)
            }
          : null);

      const valveObj = p.valve || {};
      const state = String(valveObj.state || p.valveStatus || 'CLOSED').toUpperCase();

      return {
        id: p.id,
        farmId: pFarmId,
        farmName: farm?.name || pFarmId,
        name: p.name || p.id,
        plotNumber: numOrNull(p.plotNumber),
        crop: p.crop || null,
        stage: p.stage || null,
        areaHa: numOrNull(p.areaHa ?? (p.areaAcres ? Number((p.areaAcres * 0.404686).toFixed(3)) : null)),
        soilType: p.soilType || null,
        targetVwcMin: numOrNull(p.targetVwcMin ?? p.targetMoisturePercent),
        targetVwcMax: numOrNull(p.targetVwcMax),
        soilSensors: p.soilSensors || [],
        totalLitersDelivered: Number(p.totalLitersDelivered) || 0,
        valve: {
          id: valveObj.id || p.valveId || `G${p.plotNumber || ''}`,
          state,
          desiredState: valveObj.desiredState || state,
          hardwareState: valveObj.hardwareState || matchedDevice?.hardwareState || null,
          commandNonce: Number(valveObj.commandNonce) || 0,
          flowRate: numOrNull(valveObj.flowRate ?? valveObj.flowRateLph),
          flowRateLph: numOrNull(valveObj.flowRateLph ?? valveObj.flowRate),
          timerEnd: toIso(valveObj.timerEnd),
          deviceId: valveObj.deviceId || matchedDevice?.id || null,
          deviceOnline,
          lastDeviceAckAt: toIso(valveObj.lastDeviceAckAt || matchedDevice?.lastAckAt),
          batteryMv: numOrNull(valveObj.batteryMv ?? matchedDevice?.batteryMv),
          rssiDbm: numOrNull(valveObj.rssiDbm ?? matchedDevice?.rssiDbm),
          pressureBar: numOrNull(valveObj.pressureBar ?? matchedDevice?.pressureBar)
        },
        latestSoil,
        updatedAt: toIso(p.updatedAt || p.lastUpdated)
      };
    });

  }

  async createPlot(farmId, payload = {}, actor = 'superadmin_console') {
    if (!farmId) throw createHttpError('farmId is required.', 400);
    const farmExists = await firestoreClient.docExists(`farms/${farmId}`);
    if (!farmExists) throw createHttpError(`Farm '${farmId}' not found.`, 404);

    if (!payload.name && !payload.crop) {
      throw createHttpError("Plot 'name' or 'crop' is required.", 400);
    }

    const plotId = payload.id ? String(payload.id).trim() : secureId('plot');
    const now = new Date().toISOString();
    const valveIn = payload.valve || {};
    const flowRate = numOrNull(valveIn.flowRateLph ?? valveIn.flowRate);

    const doc = {
      id: plotId,
      farmId,
      name: payload.name || `Plot ${payload.plotNumber || plotId}`,
      crop: payload.crop || null,
      stage: payload.stage || null,
      plotNumber: numOrNull(payload.plotNumber),
      areaHa: numOrNull(payload.areaHa),
      soilType: payload.soilType || null,
      targetVwcMin: numOrNull(payload.targetVwcMin),
      targetVwcMax: numOrNull(payload.targetVwcMax),
      valve: {
        id: valveIn.id || `G${payload.plotNumber || 1}`,
        state: 'CLOSED',
        desiredState: 'CLOSED',
        hardwareState: null,
        commandNonce: 0,
        flowRate,
        flowRateLph: flowRate,
        timerEnd: null,
        deviceId: valveIn.deviceId || null
      },
      soilSensors: Array.isArray(payload.soilSensors) ? payload.soilSensors : [],
      totalLitersDelivered: 0,
      createdAt: now,
      updatedAt: now
    };

    await firestoreClient.setDocument(`farms/${farmId}/plots/${plotId}`, doc, { merge: false });

    const actorInfo = normalizeActor(actor);
    await this.writeAuditLog({
      category: 'PLOT_MANAGEMENT',
      severity: 'INFO',
      action: `Created plot '${doc.name}' on farm '${farmId}'`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      farmId,
      targetId: plotId,
      newState: doc
    });
    this.emitInvalidation('plots', farmId, 'plot_created');
    return { ok: true, plot: doc };
  }

  async updatePlot(farmId, plotId, updates = {}, actor = 'superadmin_console') {
    if (!farmId || !plotId) throw createHttpError('farmId and plotId are required.', 400);
    const existing = await firestoreClient.getDoc(`farms/${farmId}/plots/${plotId}`);
    if (!existing) throw createHttpError(`Plot '${plotId}' not found in farm '${farmId}'.`, 404);

    const now = new Date().toISOString();
    const patch = { updatedAt: now };
    const allowed = ['name', 'crop', 'stage', 'plotNumber', 'areaHa', 'soilType', 'targetVwcMin', 'targetVwcMax', 'soilSensors'];
    const oldState = {};
    const newState = {};

    for (const key of allowed) {
      if (updates[key] !== undefined) {
        oldState[key] = existing[key] ?? null;
        patch[key] = ['plotNumber', 'areaHa', 'targetVwcMin', 'targetVwcMax'].includes(key)
          ? numOrNull(updates[key])
          : updates[key];
        newState[key] = patch[key];
      }
    }

    if (updates.valve && typeof updates.valve === 'object') {
      oldState.valve = existing.valve || null;
      const mergedValve = { ...(existing.valve || {}), ...updates.valve };
      if (updates.valve.flowRate !== undefined && updates.valve.flowRateLph === undefined) {
        mergedValve.flowRateLph = numOrNull(updates.valve.flowRate);
      }
      if (updates.valve.flowRateLph !== undefined && updates.valve.flowRate === undefined) {
        mergedValve.flowRate = numOrNull(updates.valve.flowRateLph);
      }
      patch.valve = mergedValve;
      newState.valve = mergedValve;
    }

    await firestoreClient.setDocument(`farms/${farmId}/plots/${plotId}`, patch, { merge: true });
    const updated = { ...existing, ...patch, id: plotId, farmId };

    const actorInfo = normalizeActor(actor);
    await this.writeAuditLog({
      category: 'PLOT_MANAGEMENT',
      severity: 'INFO',
      action: `Updated plot '${updated.name || plotId}'`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      farmId,
      targetId: plotId,
      oldState,
      newState
    });
    this.emitInvalidation('plots', farmId, 'plot_updated');
    return { ok: true, plot: updated };
  }

  async deletePlot(farmId, plotId, actor = 'superadmin_console') {
    if (!farmId || !plotId) throw createHttpError('farmId and plotId are required.', 400);
    const existing = await firestoreClient.getDoc(`farms/${farmId}/plots/${plotId}`);
    if (!existing) throw createHttpError(`Plot '${plotId}' not found in farm '${farmId}'.`, 404);

    // Unlink any assigned ESP32 device cleanly
    const devices = (await firestoreClient.getCollection('devices')) || [];
    for (const d of devices) {
      if (d.farmId === farmId && d.plotId === plotId) {
        await firestoreClient.setDocument(`devices/${d.id}`, {
          status: 'UNASSIGNED',
          farmId: null,
          plotId: null,
          updatedAt: new Date().toISOString()
        }, { merge: true });
      }
    }

    await firestoreClient.deleteDocument(`farms/${farmId}/plots/${plotId}`);

    const actorInfo = normalizeActor(actor);
    await this.writeAuditLog({
      category: 'PLOT_MANAGEMENT',
      severity: 'WARN',
      action: `Deleted plot '${existing.name || plotId}' from farm '${farmId}'`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      farmId,
      targetId: plotId,
      oldState: existing,
      newState: null
    });
    this.emitInvalidation('plots', farmId, 'plot_deleted');
    return { ok: true, deletedId: plotId };
  }

  async listCrops({ farmId = null, search = null, limit = null, offset = 0, forceRefresh = false } = {}) {
    const cachedRes = await this._cached('crops', { farmId, search }, async () => ({
      list: await this._loadCrops({ farmId, search })
    }), { ttlMs: 60 * 1000, forceRefresh });
    return this._pageOf('crops', cachedRes.list || [], { limit, offset });
  }

  async _loadCrops({ farmId = null, search = null } = {}) {
    const [rootCrops, subCrops] = await Promise.all([
      firestoreClient.getCollection('crops'),
      farmId
        ? firestoreClient.getCollection(`farms/${farmId}/crops`)
        : firestoreClient.queryCollectionGroup('crops', { limit: 1000 })
    ]);

    const map = new Map();
    for (const c of (rootCrops || [])) {
      if (farmId && c.farmId && c.farmId !== farmId) continue;
      const docPath = `crops/${c.id}`;
      map.set(docPath, { ...c, farmId: c.farmId || null, docPath });
    }
    for (const c of (subCrops || [])) {
      const inferredFarm = (c.docPath && c.docPath.startsWith('farms/'))
        ? c.docPath.split('/')[1]
        : null;
      const effectiveFarm = c.farmId || inferredFarm || farmId || null;
      const docPath = c.docPath || (effectiveFarm ? `farms/${effectiveFarm}/crops/${c.id}` : `crops/${c.id}`);
      map.set(docPath, { ...c, farmId: effectiveFarm, docPath });
    }

    let crops = Array.from(map.values());
    if (search) {
      const q = String(search).trim().toLowerCase();
      crops = crops.filter(c =>
        String(c.name || '').toLowerCase().includes(q) ||
        String(c.scientificName || '').toLowerCase().includes(q) ||
        String(c.category || '').toLowerCase().includes(q)
      );
    }

    crops.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
    return crops;
  }

  async createCrop(payload = {}, actor = 'superadmin_console') {
    if (!payload.name || !String(payload.name).trim()) {
      throw createHttpError("Crop 'name' is required.", 400);
    }
    const cropId = payload.id ? String(payload.id).trim() : secureId('crop');
    const farmId = payload.farmId || null;
    const now = new Date().toISOString();

    const doc = {
      id: cropId,
      name: String(payload.name).trim(),
      scientificName: payload.scientificName || null,
      category: payload.category || null,
      farmId,
      optimalVwcMin: numOrNull(payload.optimalVwcMin),
      optimalVwcMax: numOrNull(payload.optimalVwcMax),
      optimalPhMin: numOrNull(payload.optimalPhMin),
      optimalPhMax: numOrNull(payload.optimalPhMax),
      targetNitrogen: numOrNull(payload.targetNitrogen),
      growthStages: Array.isArray(payload.growthStages) ? payload.growthStages : [],
      defaultCycleDays: numOrNull(payload.defaultCycleDays),
      areaHaDefault: numOrNull(payload.areaHaDefault),
      notes: payload.notes || null,
      createdAt: now,
      updatedAt: now
    };

    const docPath = farmId ? `farms/${farmId}/crops/${cropId}` : `crops/${cropId}`;
    await firestoreClient.setDocument(docPath, doc, { merge: false });

    const actorInfo = normalizeActor(actor);
    await this.writeAuditLog({
      category: 'CROP_CATALOG',
      severity: 'INFO',
      action: `Created crop profile '${doc.name}'`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      farmId,
      targetId: cropId,
      newState: doc
    });
    return { ok: true, crop: doc };
  }

  async _resolveCropDocPath(cropId, farmId = null) {
    if (farmId) {
      const subDoc = await firestoreClient.getDoc(`farms/${farmId}/crops/${cropId}`);
      if (subDoc) return { docPath: `farms/${farmId}/crops/${cropId}`, doc: subDoc };
    }
    const rootDoc = await firestoreClient.getDoc(`crops/${cropId}`);
    if (rootDoc) return { docPath: `crops/${cropId}`, doc: rootDoc };

    const groupDocs = await firestoreClient.queryCollectionGroup('crops', { limit: 1000 });
    const match = groupDocs.find(c => c.id === cropId);
    if (match) {
      const path = match.docPath || `farms/${match.farmId}/crops/${cropId}`;
      return { docPath: path, doc: match };
    }
    return null;
  }

  async updateCrop(cropId, updates = {}, actor = 'superadmin_console') {
    const resolved = await this._resolveCropDocPath(cropId, updates.farmId || null);
    if (!resolved) throw createHttpError(`Crop '${cropId}' not found.`, 404);

    const now = new Date().toISOString();
    const numericKeys = ['optimalVwcMin', 'optimalVwcMax', 'optimalPhMin', 'optimalPhMax', 'targetNitrogen', 'defaultCycleDays', 'areaHaDefault'];
    const allowed = ['name', 'scientificName', 'category', 'growthStages', 'notes', 'description', ...numericKeys];
    const patch = { updatedAt: now };

    for (const key of allowed) {
      if (updates[key] !== undefined) {
        patch[key] = numericKeys.includes(key) ? numOrNull(updates[key]) : updates[key];
      }
    }

    await firestoreClient.setDocument(resolved.docPath, patch, { merge: true });
    const updated = { ...resolved.doc, ...patch, id: cropId };

    const actorInfo = normalizeActor(actor);
    await this.writeAuditLog({
      category: 'CROP_CATALOG',
      severity: 'INFO',
      action: `Updated crop '${updated.name || cropId}'`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      farmId: updated.farmId || null,
      targetId: cropId,
      oldState: resolved.doc,
      newState: patch
    });
    return { ok: true, crop: updated };
  }

  async deleteCrop(cropId, actor = 'superadmin_console', farmId = null) {
    const resolved = await this._resolveCropDocPath(cropId, farmId);
    if (!resolved) throw createHttpError(`Crop '${cropId}' not found.`, 404);

    await firestoreClient.deleteDocument(resolved.docPath);

    const actorInfo = normalizeActor(actor);
    await this.writeAuditLog({
      category: 'CROP_CATALOG',
      severity: 'WARN',
      action: `Deleted crop '${resolved.doc.name || cropId}'`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      farmId: resolved.doc.farmId || null,
      targetId: cropId,
      oldState: resolved.doc
    });
    return { ok: true, deletedId: cropId };
  }

  // =========================================================================
  // 5. HARDWARE FLEET, ESP32 PROVISIONING & PERIPHERALS
  // =========================================================================

  async listDevices({ status = null, search = null, farmId = null, limit = 10, offset = 0, cursor = null, forceRefresh = false } = {}) {
    return this._cached(
      'devices',
      { status, search, farmId, limit, offset, cursor },
      async () => {
        const parsedLimit = Math.min(Math.max(Number(limit) || 10, 1), 200);
        const parsedOffset = Math.max(Number(offset) || 0, 0);
        const st = status ? String(status).trim().toUpperCase() : null;
        const isOnlineDerivedFilter = st === 'ONLINE' || st === 'OFFLINE';
        const canServerPaginate = Boolean(firestoreClient.adminDb) && !search && !isOnlineDerivedFilter && process.env.NODE_ENV !== 'test';

        if (canServerPaginate) {
          const whereClauses = [];
          if (farmId) whereClauses.push(['farmId', '==', farmId]);
          if (st === 'BLOCKED') whereClauses.push(['blocked', '==', true]);
          else if (st) whereClauses.push(['status', '==', st]);

          const [pageRes, exactCount, totalCount, assignedCount, unassignedCount, blockedCount] = await Promise.all([
            firestoreClient.queryPage('devices', {
              orderByField: null,
              direction: 'desc',
              limit: parsedLimit,
              offset: cursor ? 0 : parsedOffset,
              startAfterDocId: cursor || null,
              whereClauses
            }),
            firestoreClient.countCollection('devices', whereClauses).catch(() => null),
            firestoreClient.countCollection('devices').catch(() => 0),
            firestoreClient.countCollection('devices', [['status', '==', 'ASSIGNED']]).catch(() => 0),
            firestoreClient.countCollection('devices', [['status', '==', 'UNASSIGNED']]).catch(() => 0),
            firestoreClient.countCollection('devices', [['blocked', '==', true]]).catch(() => 0)
          ]);

          const page = (pageRes.docs || []).map(sanitizeDeviceRecord);
          const wsOnline = typeof deviceWsManager.getOnlineDeviceIds === 'function'
            ? deviceWsManager.getOnlineDeviceIds().length
            : page.filter(d => d.online).length;
          const total = exactCount !== null ? exactCount : page.length;

          return {
            ok: true,
            devices: page,
            data: page,
            count: page.length,
            total,
            totalMatching: total,
            limit: parsedLimit,
            offset: parsedOffset,
            hasMore: page.length === parsedLimit && parsedOffset + page.length < total,
            nextCursor: pageRes.lastDocId || null,
            summary: {
              total: totalCount,
              online: wsOnline,
              offline: Math.max(0, totalCount - wsOnline),
              assigned: assignedCount,
              unassigned: unassignedCount,
              blocked: blockedCount
            }
          };
        }

        const raw = (await firestoreClient.getCollection('devices')) || [];
        const sanitized = raw.map(sanitizeDeviceRecord);

        const summary = {
          total: sanitized.length,
          online: sanitized.filter(d => d.online).length,
          offline: sanitized.filter(d => !d.online).length,
          assigned: sanitized.filter(d => d.status === 'ASSIGNED').length,
          unassigned: sanitized.filter(d => d.status !== 'ASSIGNED' && d.status !== 'DECOMMISSIONED').length,
          blocked: sanitized.filter(d => d.blocked).length
        };

        let filtered = sanitized;
        if (farmId) {
          filtered = filtered.filter(d => d.farmId === farmId);
        }
        if (st) {
          if (st === 'ONLINE') filtered = filtered.filter(d => d.online);
          else if (st === 'OFFLINE') filtered = filtered.filter(d => !d.online);
          else if (st === 'BLOCKED') filtered = filtered.filter(d => d.blocked);
          else filtered = filtered.filter(d => String(d.status).toUpperCase() === st);
        }
        if (search) {
          const q = String(search).trim().toLowerCase();
          filtered = filtered.filter(d =>
            String(d.deviceId || '').toLowerCase().includes(q) ||
            String(d.macAddress || '').toLowerCase().includes(q) ||
            String(d.firmwareVersion || '').toLowerCase().includes(q) ||
            String(d.farmId || '').toLowerCase().includes(q) ||
            String(d.plotId || '').toLowerCase().includes(q)
          );
        }

        filtered.sort((a, b) => toMillis(b.lastSeenAt || b.registeredAt) - toMillis(a.lastSeenAt || a.registeredAt));
        const page = filtered.slice(parsedOffset, parsedOffset + parsedLimit);
        const last = page[page.length - 1];

        return {
          ok: true,
          devices: page,
          data: page,
          count: page.length,
          total: filtered.length,
          totalMatching: filtered.length,
          limit: parsedLimit,
          offset: parsedOffset,
          hasMore: parsedOffset + page.length < filtered.length,
          nextCursor: last ? (last.id || last.deviceId) : null,
          summary
        };
      },
      { ttlMs: 60 * 1000, forceRefresh }
    );
  }

  async assignDevice(deviceId, { farmId, plotId, gateId = null } = {}, actor = 'superadmin_console') {
    if (!farmId || !plotId) {
      throw createHttpError('farmId and plotId are required.', 400);
    }
    const device = await firestoreClient.getDoc(`devices/${deviceId}`);
    if (!device) {
      throw createHttpError(`Device '${deviceId}' not found.`, 404);
    }
    const plot = await firestoreClient.getDoc(`farms/${farmId}/plots/${plotId}`);
    if (!plot) {
      throw createHttpError(`Plot '${plotId}' not found in farm '${farmId}'.`, 404);
    }

    const now = new Date().toISOString();
    const actorInfo = normalizeActor(actor);
    const patch = {
      status: 'ASSIGNED',
      farmId,
      plotId,
      gateId: gateId || plot.valve?.id || null,
      assignedAt: now,
      assignedBy: actorInfo.actorLabel,
      updatedAt: now
    };

    await firestoreClient.setDocument(`devices/${deviceId}`, patch, { merge: true });
    await firestoreClient.setDocument(`farms/${farmId}/plots/${plotId}`, {
      valve: {
        deviceId,
        ...(gateId ? { id: gateId } : {})
      },
      updatedAt: now
    }, { merge: true });

    const updated = sanitizeDeviceRecord({ ...device, ...patch });
    await this.writeAuditLog({
      category: 'DEVICE_FLEET',
      severity: 'INFO',
      action: `Assigned ESP32 device '${deviceId}' to ${farmId}/${plotId}`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      farmId,
      targetId: deviceId,
      oldState: { status: device.status, farmId: device.farmId || null, plotId: device.plotId || null },
      newState: { status: 'ASSIGNED', farmId, plotId, gateId: patch.gateId }
    });

    this.emitEvent('device_event', { deviceId, action: 'ASSIGNED', farmId, plotId, status: 'ASSIGNED' });
    this.emitInvalidation('devices', farmId, 'device_assigned');
    deviceWsManager.notifyAssignment(deviceId, {
      assigned: true,
      farmId,
      plotId,
      valveId: updated.gateId || updated.valveId || null
    });
    if (device.deviceType === 'NODE' && device.gatewayId) {
      deviceWsManager.notifyNodeAssignment(device.gatewayId, {
        nodeId: deviceId,
        action: 'assign',
        nodeInfo: {
          farmId,
          plotId,
          valveId: updated.gateId || updated.valveId || null
        }
      });
    }
    return { ok: true, device: updated };
  }

  async unassignDevice(deviceId, { reason = null } = {}, actor = 'superadmin_console') {
    const device = await firestoreClient.getDoc(`devices/${deviceId}`);
    if (!device) {
      throw createHttpError(`Device '${deviceId}' not found.`, 404);
    }

    const prevFarmId = device.farmId || device.assignedFarmId || null;
    const prevPlotId = device.plotId || device.assignedPlotId || null;
    const now = new Date().toISOString();

    if (prevFarmId && prevPlotId) {
      const plotExists = await firestoreClient.docExists(`farms/${prevFarmId}/plots/${prevPlotId}`);
      if (plotExists) {
        await firestoreClient.setDocument(`farms/${prevFarmId}/plots/${prevPlotId}`, {
          valve: { deviceId: null },
          updatedAt: now
        }, { merge: true });
      }
    }

    const patch = {
      status: 'UNASSIGNED',
      farmId: null,
      plotId: null,
      gateId: null,
      unassignedAt: now,
      updatedAt: now
    };
    await firestoreClient.setDocument(`devices/${deviceId}`, patch, { merge: true });
    const updated = sanitizeDeviceRecord({ ...device, ...patch });

    const actorInfo = normalizeActor(actor);
    await this.writeAuditLog({
      category: 'DEVICE_FLEET',
      severity: 'INFO',
      action: `Unassigned ESP32 device '${deviceId}'`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      farmId: prevFarmId,
      targetId: deviceId,
      oldState: { status: device.status, farmId: prevFarmId, plotId: prevPlotId },
      newState: { status: 'UNASSIGNED', farmId: null, plotId: null },
      reason
    });

    this.emitEvent('device_event', { deviceId, action: 'UNASSIGNED', farmId: prevFarmId, plotId: prevPlotId, status: 'UNASSIGNED' });
    this.emitInvalidation('devices', prevFarmId, 'device_unassigned');
    deviceWsManager.notifyAssignment(deviceId, {
      assigned: false,
      farmId: null,
      plotId: null,
      valveId: null
    });
    return { ok: true, device: updated };
  }

  // ===== NODE (LoRa) MANAGEMENT =====

  /**
   * Assign a NODE device to a GATEWAY
   * Called via POST /api/devices/:gatewayId/nodes/assign
   */
  async assignNodeToGateway(gatewayId, nodeId, actor = 'superadmin_console') {
    const gateway = await firestoreClient.getDoc(`devices/${gatewayId}`);
    if (!gateway || gateway.deviceType !== 'GATEWAY') {
      throw createHttpError(`Gateway '${gatewayId}' not found or not a GATEWAY type.`, 404);
    }

    const node = await firestoreClient.getDoc(`devices/${nodeId}`);
    if (!node) throw createHttpError(`Node '${nodeId}' not found.`, 404);
    if (node.deviceType !== 'NODE') throw createHttpError(`Device '${nodeId}' is not a NODE type.`, 400);
    if (node.gatewayId && node.gatewayId !== gatewayId) {
      throw createHttpError(`Node already assigned to gateway ${node.gatewayId}`, 400);
    }

    const now = new Date().toISOString();
    const actorInfo = normalizeActor(actor);

    await firestoreClient.setDocument(`devices/${nodeId}`, {
      gatewayId,
      status: 'UNASSIGNED', // Node starts unassigned to farm/plot
      updatedAt: now
    }, { merge: true });

    await this.writeAuditLog({
      category: 'DEVICE_FLEET',
      severity: 'INFO',
      action: `Assigned LoRa node '${nodeId}' to gateway '${gatewayId}'`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      farmId: gateway.farmId || null,
      targetId: nodeId,
      oldState: { gatewayId: node.gatewayId || null },
      newState: { gatewayId }
    });

    this.emitEvent('device_event', { 
      deviceId: nodeId, 
      gatewayId, 
      action: 'NODE_ASSIGNED', 
      status: 'UNASSIGNED' 
    });
    this.emitInvalidation('devices', gateway.farmId, 'node_assigned');
    
    // Notify gateway via WebSocket
    deviceWsManager.notifyNodeAssignment(gatewayId, {
      nodeId,
      action: 'assign',
      nodeInfo: {
        valveId: node.valveId,
        farmId: node.farmId,
        plotId: node.plotId
      }
    });

    return { ok: true, gatewayId, nodeId, message: 'Node assigned to gateway' };
  }

  /**
   * Unassign a NODE device from its GATEWAY
   * Called via POST /api/devices/:gatewayId/nodes/unassign
   */
  async unassignNodeFromGateway(gatewayId, nodeId, actor = 'superadmin_console') {
    const gateway = await firestoreClient.getDoc(`devices/${gatewayId}`);
    if (!gateway || gateway.deviceType !== 'GATEWAY') {
      throw createHttpError(`Gateway '${gatewayId}' not found or not a GATEWAY type.`, 404);
    }

    const node = await firestoreClient.getDoc(`devices/${nodeId}`);
    if (!node) throw createHttpError(`Node '${nodeId}' not found.`, 404);
    if (node.gatewayId !== gatewayId) {
      throw createHttpError(`Node not assigned to this gateway`, 400);
    }

    const now = new Date().toISOString();
    const actorInfo = normalizeActor(actor);

    await firestoreClient.setDocument(`devices/${nodeId}`, {
      gatewayId: null,
      updatedAt: now
    }, { merge: true });

    await this.writeAuditLog({
      category: 'DEVICE_FLEET',
      severity: 'INFO',
      action: `Unassigned LoRa node '${nodeId}' from gateway '${gatewayId}'`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      farmId: gateway.farmId || null,
      targetId: nodeId,
      oldState: { gatewayId },
      newState: { gatewayId: null }
    });

    this.emitEvent('device_event', { 
      deviceId: nodeId, 
      gatewayId, 
      action: 'NODE_UNASSIGNED', 
      status: 'UNASSIGNED' 
    });
    this.emitInvalidation('devices', gateway.farmId, 'node_unassigned');
    
    // Notify gateway via WebSocket
    deviceWsManager.notifyNodeAssignment(gatewayId, {
      nodeId,
      action: 'unassign'
    });

    return { ok: true, gatewayId, nodeId, message: 'Node unassigned from gateway' };
  }

  /**
   * List all gateways with their assigned nodes
   */
  async listGatewaysWithNodes() {
    const allDevices = await firestoreClient.getCollection('devices', {
      orderBy: { field: 'registeredAt', direction: 'DESCENDING' }
    });
    
    const gateways = allDevices.filter(d => d.deviceType === 'GATEWAY');
    const nodes = allDevices.filter(d => d.deviceType === 'NODE');
    
    const result = gateways.map(gw => ({
      ...sanitizeDeviceRecord(gw),
      nodes: nodes
        .filter(n => n.gatewayId === gw.deviceId)
        .map(n => sanitizeDeviceRecord(n))
    }));
    
    return { ok: true, count: result.length, data: result };
  }

  /**
   * Get nodes assigned to a specific gateway
   */
  async getGatewayNodes(gatewayId) {
    const gateway = await firestoreClient.getDoc(`devices/${gatewayId}`);
    if (!gateway || gateway.deviceType !== 'GATEWAY') {
      throw createHttpError(`Gateway '${gatewayId}' not found or not a GATEWAY type.`, 404);
    }
    
    const nodes = await firestoreClient.getCollection('devices', {
      where: [{ field: 'gatewayId', operator: '==', value: gatewayId }],
      orderBy: { field: 'registeredAt', direction: 'DESCENDING' }
    });
    
    return { 
      ok: true, 
      gatewayId, 
      gateway: sanitizeDeviceRecord(gateway),
      count: nodes.length, 
      data: nodes.map(n => sanitizeDeviceRecord(n)) 
    };
  }

  async blockDevice(deviceId, { reason = 'Blocked by administrator' } = {}, actor = 'superadmin_console') {
    const device = await firestoreClient.getDoc(`devices/${deviceId}`);
    if (!device) throw createHttpError(`Device '${deviceId}' not found.`, 404);

    const now = new Date().toISOString();
    const actorInfo = normalizeActor(actor);
    const patch = {
      blocked: true,
      blockedAt: now,
      blockedBy: actorInfo.actorLabel,
      blockReason: reason,
      updatedAt: now
    };

    await firestoreClient.setDocument(`devices/${deviceId}`, patch, { merge: true });
    const updated = sanitizeDeviceRecord({ ...device, ...patch });

    await this.writeAuditLog({
      category: 'DEVICE_FLEET',
      severity: 'WARN',
      action: `Blocked ESP32 device '${deviceId}'`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      farmId: device.farmId || null,
      targetId: deviceId,
      oldState: { blocked: Boolean(device.blocked) },
      newState: { blocked: true },
      reason
    });

    this.emitEvent('device_event', { deviceId, action: 'BLOCKED', farmId: device.farmId || null, plotId: device.plotId || null, status: 'BLOCKED' });
    this.emitInvalidation('devices', device.farmId || null, 'device_blocked');
    deviceWsManager.disconnectDevice(deviceId, 'DEVICE_BLOCKED');
    return { ok: true, device: updated };
  }

  async unblockDevice(deviceId, { reason = null } = {}, actor = 'superadmin_console') {
    const device = await firestoreClient.getDoc(`devices/${deviceId}`);
    if (!device) throw createHttpError(`Device '${deviceId}' not found.`, 404);

    const now = new Date().toISOString();
    const actorInfo = normalizeActor(actor);
    const patch = {
      blocked: false,
      blockedAt: null,
      blockedBy: null,
      blockReason: null,
      updatedAt: now
    };

    await firestoreClient.setDocument(`devices/${deviceId}`, patch, { merge: true });
    const updated = sanitizeDeviceRecord({ ...device, ...patch });

    await this.writeAuditLog({
      category: 'DEVICE_FLEET',
      severity: 'INFO',
      action: `Unblocked ESP32 device '${deviceId}'`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      farmId: device.farmId || null,
      targetId: deviceId,
      oldState: { blocked: Boolean(device.blocked) },
      newState: { blocked: false },
      reason
    });

    this.emitEvent('device_event', { deviceId, action: 'UNBLOCKED', farmId: device.farmId || null, plotId: device.plotId || null, status: updated.status });
    this.emitInvalidation('devices', device.farmId || null, 'device_unblocked');
    return { ok: true, device: updated };
  }

  async rotateDeviceKey(deviceId, actor = 'superadmin_console', reason = null) {
    const device = await firestoreClient.getDoc(`devices/${deviceId}`);
    if (!device) throw createHttpError(`Device '${deviceId}' not found.`, 404);

    const newAuthToken = crypto.randomBytes(32).toString('hex');
    const newHash = hashDeviceToken(newAuthToken);
    const now = new Date().toISOString();
    const actorInfo = normalizeActor(actor);

    await firestoreClient.setDocument(`devices/${deviceId}`, {
      deviceTokenHash: newHash,
      device_token_hash: newHash,
      authToken: null,
      keyRotatedAt: now,
      keyRotatedBy: actorInfo.actorLabel,
      updatedAt: now
    }, { merge: true });

    // Security: never log plaintext token in audit_logs or SSE
    await this.writeAuditLog({
      category: 'SECURITY',
      severity: 'WARN',
      action: `Rotated authentication token for ESP32 device '${deviceId}'`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      farmId: device.farmId || null,
      targetId: deviceId,
      oldState: { keyRotatedAt: toIso(device.keyRotatedAt) },
      newState: { keyRotatedAt: now },
      reason: reason || 'Device API key rotation'
    });

    this.emitEvent('device_event', { deviceId, action: 'KEY_ROTATED', farmId: device.farmId || null, plotId: device.plotId || null, status: device.status });
    
    // If rotating a GATEWAY, also notify it to distribute new tokens to its nodes
    if (device.deviceType === 'GATEWAY') {
      // Get assigned nodes
      const nodes = await firestoreClient.getCollection('devices', {
        where: [{ field: 'gatewayId', operator: '==', value: deviceId }]
      }).catch(() => []);
      const nodeIds = nodes.map(n => n.deviceId);
      
      deviceWsManager.notifyTokenRotated(deviceId, {
        newToken: newAuthToken,
        rotatedNodeIds: nodeIds
      });
    }
    
    deviceWsManager.disconnectDevice(deviceId, 'KEY_ROTATED');
    return { ok: true, deviceId, newAuthToken, deviceToken: newAuthToken, rotatedAt: now };
  }

  async decommissionDevice(deviceId, actor = 'superadmin_console', reason = null) {
    const device = await firestoreClient.getDoc(`devices/${deviceId}`);
    if (!device) throw createHttpError(`Device '${deviceId}' not found.`, 404);

    const prevFarmId = device.farmId || null;
    const prevPlotId = device.plotId || null;
    const now = new Date().toISOString();
    const actorInfo = normalizeActor(actor);

    if (prevFarmId && prevPlotId) {
      const plotExists = await firestoreClient.docExists(`farms/${prevFarmId}/plots/${prevPlotId}`);
      if (plotExists) {
        await firestoreClient.setDocument(`farms/${prevFarmId}/plots/${prevPlotId}`, {
          valve: { deviceId: null },
          updatedAt: now
        }, { merge: true });
      }
    }

    await firestoreClient.setDocument(`devices/${deviceId}`, {
      status: 'DECOMMISSIONED',
      blocked: true,
      farmId: null,
      plotId: null,
      gateId: null,
      deviceTokenHash: null,
      device_token_hash: null,
      authToken: null,
      decommissionedAt: now,
      decommissionedBy: actorInfo.actorLabel,
      updatedAt: now
    }, { merge: true });

    await this.writeAuditLog({
      category: 'DEVICE_FLEET',
      severity: 'WARN',
      action: `Decommissioned ESP32 device '${deviceId}'`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      farmId: prevFarmId,
      targetId: deviceId,
      oldState: { status: device.status, farmId: prevFarmId, plotId: prevPlotId },
      newState: { status: 'DECOMMISSIONED', blocked: true },
      reason
    });

    this.emitEvent('device_event', { deviceId, action: 'DECOMMISSIONED', farmId: prevFarmId, plotId: prevPlotId, status: 'DECOMMISSIONED' });
    this.emitInvalidation('devices', prevFarmId, 'device_decommissioned');
    deviceWsManager.disconnectDevice(deviceId, 'DEVICE_DECOMMISSIONED');
    return { ok: true, deletedDeviceId: deviceId };
  }

  async getDeviceTelemetry(deviceId, { limit = 50 } = {}) {
    const device = await firestoreClient.getDoc(`devices/${deviceId}`);
    if (!device) throw createHttpError(`Device '${deviceId}' not found.`, 404);

    const parsedLimit = Math.min(Math.max(Number(limit) || 50, 1), 500);
    const page = await firestoreClient.queryPage('telemetry_logs', {
      orderByField: 'timestamp',
      direction: 'desc',
      limit: 400
    });

    const filtered = (page.docs || [])
      .filter(t =>
        t.deviceId === deviceId ||
        (device.farmId && device.plotId && t.farmId === device.farmId && t.plotId === device.plotId)
      )
      .slice(0, parsedLimit)
      .map(t => ({
        id: t.id,
        timestamp: toIso(t.timestamp || t.createdAt),
        rssiDbm: numOrNull(t.rssiDbm),
        batteryMv: numOrNull(t.batteryMv ?? (t.batteryVoltage ? t.batteryVoltage * 1000 : null)),
        batteryPercent: numOrNull(t.batteryPercent),
        pressureBar: numOrNull(t.pressureBar ?? t.mainlinePressureBar),
        hardwareState: t.hardwareState || null,
        desiredState: t.desiredState || null,
        uptimeSeconds: numOrNull(t.uptimeSeconds),
        ackLatencyMs: numOrNull(t.ackLatencyMs),
        measurements: t.measurements || null
      }));

    return {
      ok: true,
      deviceId,
      farmId: device.farmId || null,
      plotId: device.plotId || null,
      telemetry: filtered,
      data: filtered,
      count: filtered.length
    };
  }

  /**
   * Peripheral registry + sensors discovered from recent scans.
   * Previously this downloaded every spectral scan, soil scan and environment
   * reading ever stored on each call. It now reads only the newest
   * PERIPHERAL_SCAN_WINDOW docs of each scan collection, caches the merged
   * registry for 2 minutes, and returns one page of rows plus per-type counts.
   */
  async listPeripherals({ type = null, farmId = null, limit = null, offset = 0, forceRefresh = false } = {}) {
    const registry = await this._cached('peripherals', { farmId }, async () => ({
      list: await this._buildPeripheralRegistry({ farmId })
    }), { ttlMs: 2 * 60 * 1000, forceRefresh });

    let list = registry.list || [];
    const summary = { total: list.length, spectroscopes: 0, soilProbes: 0, weatherStations: 0, calibrationDue: 0 };
    for (const p of list) {
      const t = String(p.type || '').toLowerCase();
      if (t.includes('spectro')) summary.spectroscopes++;
      if (t.includes('soil')) summary.soilProbes++;
      if (t.includes('weather') || t.includes('env')) summary.weatherStations++;
      if (p.calibrationStatus === 'CALIBRATION_DUE') summary.calibrationDue++;
    }

    if (type) {
      const wanted = String(type).trim().toUpperCase();
      list = wanted === 'WEATHER'
        ? list.filter(p => /WEATHER|ENV/.test(String(p.type || '').toUpperCase()))
        : list.filter(p => String(p.type || '').toUpperCase().includes(wanted));
    }

    const total = list.length;
    const paged = limit !== null && limit !== undefined && limit !== '';
    const parsedLimit = paged ? Math.min(Math.max(Number(limit) || 10, 1), 200) : total;
    const parsedOffset = paged ? Math.max(Number(offset) || 0, 0) : 0;
    const page = paged ? list.slice(parsedOffset, parsedOffset + parsedLimit) : list;

    return {
      ok: true,
      peripherals: page,
      data: page,
      count: page.length,
      total,
      limit: parsedLimit,
      offset: parsedOffset,
      hasMore: parsedOffset + page.length < total,
      summary,
      cached: registry.cached,
      cachedAt: registry.cachedAt
    };
  }

  async _buildPeripheralRegistry({ farmId = null } = {}) {
    const scopeClauses = farmId ? [['farmId', '==', farmId]] : [];
    const recent = (collection, orderByField) => firestoreClient.queryPage(collection, {
      orderByField,
      direction: 'desc',
      limit: PERIPHERAL_SCAN_WINDOW,
      whereClauses: scopeClauses
    }).then(r => r.docs || []).catch(() => []);

    const [peripheralsRaw, spectralRaw, soilRaw, envRaw, settingsRes] = await Promise.all([
      firestoreClient.queryPage('peripherals', { orderByField: null, limit: 500, whereClauses: scopeClauses }).then(r => r.docs || []).catch(() => []),
      recent('spectral_scans', 'syncedAt'),
      recent('soil_scans', 'timestamp'),
      recent('environment_readings', 'timestamp'),
      this.getSettings()
    ]);

    const maxAgeDays = Number(settingsRes.settings?.calibrationMaxAgeDays) || 7;
    const map = new Map();

    const upsertPeripheral = (entry) => {
      const key = entry.serial || entry.id;
      if (!key) return;
      const existing = map.get(key);
      if (!existing) {
        map.set(key, entry);
      } else {
        const latestSeenMs = Math.max(toMillis(existing.lastSeenAt), toMillis(entry.lastSeenAt));
        const latestCalMs = Math.max(toMillis(existing.lastCalibratedAt), toMillis(entry.lastCalibratedAt));
        map.set(key, {
          ...existing,
          ...entry,
          totalScans: (existing.totalScans || 0) + (entry.totalScans || 0),
          lastSeenAt: latestSeenMs > 0 ? new Date(latestSeenMs).toISOString() : null,
          lastCalibratedAt: latestCalMs > 0 ? new Date(latestCalMs).toISOString() : null
        });
      }
    };

    for (const p of (peripheralsRaw || [])) {
      upsertPeripheral({
        id: p.id,
        type: p.type || 'PERIPHERAL',
        serial: p.serial || p.deviceId || p.id,
        model: p.model || null,
        firmwareVersion: p.firmwareVersion || null,
        farmId: p.farmId || null,
        lastSeenAt: toIso(p.lastSeenAt || p.updatedAt),
        totalScans: Number(p.totalScans) || 0,
        lastCalibratedAt: toIso(p.lastCalibratedAt || p.calibrationTimestamp),
        notes: p.notes || null
      });
    }

    for (const s of (spectralRaw || [])) {
      const serial = s.deviceId || s.deviceSerial || s.metadata?.deviceSerial;
      if (!serial) continue;
      const calTs = s.calibrationRef?.calibratedAt || s.calibrationReference?.calibrationTimestamp || null;
      upsertPeripheral({
        id: serial,
        type: 'SPECTROSCOPY',
        serial,
        model: s.metadata?.sensorModel || s.sensorModel || 'VIS-NIR Micro-Spectrometer',
        firmwareVersion: s.firmwareVersion || s.metadata?.firmwareVersion || null,
        farmId: s.farmId || s.location?.farmId || null,
        lastSeenAt: toIso(s.timestamp || s.scannedAt || s.syncedAt),
        totalScans: 1,
        lastCalibratedAt: toIso(calTs),
        notes: null
      });
    }

    for (const s of (soilRaw || [])) {
      const serial = s.deviceId;
      if (!serial) continue;
      upsertPeripheral({
        id: serial,
        type: 'SOIL_PROBE',
        serial,
        model: s.metadata?.sensorModel || 'LABART 8-in-1 Modbus Probe',
        firmwareVersion: s.metadata?.firmwareVersion || null,
        farmId: s.farmId || null,
        lastSeenAt: toIso(s.timestamp || s.createdAt),
        totalScans: 1,
        lastCalibratedAt: null,
        notes: null
      });
    }

    for (const e of (envRaw || [])) {
      const serial = e.deviceId;
      if (!serial) continue;
      upsertPeripheral({
        id: serial,
        type: 'ENVIRONMENT_STATION',
        serial,
        model: e.model || 'Micro-Climate Ambient Sensor',
        firmwareVersion: e.firmwareVersion || null,
        farmId: e.farmId || null,
        lastSeenAt: toIso(e.timestamp || e.createdAt),
        totalScans: 1,
        lastCalibratedAt: null,
        notes: null
      });
    }

    let list = Array.from(map.values()).map(p => {
      let calibrationStatus = 'UNKNOWN';
      if (p.lastCalibratedAt) {
        const ageDays = (Date.now() - toMillis(p.lastCalibratedAt)) / (24 * 60 * 60 * 1000);
        calibrationStatus = ageDays > maxAgeDays ? 'CALIBRATION_DUE' : 'CALIBRATED';
      }
      return {
        ...p,
        calibrationStatus
      };
    });

    if (farmId) {
      list = list.filter(p => p.farmId === farmId);
    }

    list.sort((a, b) => toMillis(b.lastSeenAt) - toMillis(a.lastSeenAt));
    return list;
  }

  // =========================================================================
  // 6. IRRIGATION CONTROL, SCHEDULES & WATER ACCOUNTING
  // =========================================================================

  /**
   * Requests a valve state change via persistent ESP32 WebSocket (/ws/device).
   * Never marks confirmed hardware state before receiving COMMAND_ACK from the
   * owning ESP32 device. Returns NOOP when already confirmed, 503 when offline,
   * 504 on ACK timeout, or 200 upon confirmed execution.
   */
  async actuatePlotValve({
    farmId,
    plotId,
    action,
    durationMinutes = 20,
    reason = null,
    overrideInterlock = false,
    waitForAck = true,
    timeoutMs = null,
    idempotencyKey = null,
    actor = 'superadmin_console'
  } = {}) {
    if (!farmId || !plotId || !action) {
      throw createHttpError('farmId, plotId, and action are required.', 400);
    }
    const relayAction = normalizeRelayAction(action);
    const normalizedAction = relayActionToValveState(relayAction);
    if (!relayAction || !normalizedAction) {
      throw createHttpError("Parameter 'action' must be 'OPEN'/'ON' or 'CLOSE'/'OFF'.", 400);
    }

    const plot = await firestoreClient.getDoc(`farms/${farmId}/plots/${plotId}`);
    if (!plot) {
      throw createHttpError(`Plot '${plotId}' not found in farm '${farmId}'.`, 404);
    }

    const isOpening = normalizedAction === 'OPEN';
    let interlockWarning = null;

    // Hydraulic safety interlock: block OPEN if an active safety incident exists unless overridden
    if (isOpening) {
      const incidents = (await firestoreClient.getCollection('safety_incidents')) || [];
      const activeBlocking = incidents.filter(i =>
        String(i.status || 'OPEN').toUpperCase() !== 'RESOLVED' &&
        (i.farmId === farmId || i.farmId === 'ALL_FARMS')
      );
      if (activeBlocking.length > 0 && !overrideInterlock) {
        throw createHttpError(
          `Hydraulic safety interlock active (${activeBlocking.length} open safety incident(s)). Resolve incident(s) or set overrideInterlock=true.`,
          409
        );
      }
      if (activeBlocking.length > 0 && overrideInterlock) {
        interlockWarning = `Safety interlock overridden across ${activeBlocking.length} active incident(s).`;
      }
    }

    const valve = plot.valve || {};
    let deviceId = valve.deviceId || null;

    // Enforce 1 ESP32 = 1 Valve lookup fallback if plot doc lacks cached deviceId
    if (!deviceId) {
      const devices = (await firestoreClient.getCollection('devices')) || [];
      const matched = devices.find(
        d => d.farmId === farmId && d.plotId === plotId && d.status === 'ASSIGNED'
      );
      if (matched) deviceId = matched.deviceId || matched.id;
    }

    const prevState = String(valve.state || plot.valveStatus || 'CLOSED').toUpperCase();
    const prevReported = valve.reportedState || normalizeRelayAction(prevState) || 'OFF';
    const nextState = normalizedAction; // 'OPEN' | 'CLOSED'
    const valveId = valve.id || plot.valveId || `G${plot.plotNumber || 1}`;
    const nowIso = new Date().toISOString();
    const actorInfo = normalizeActor(actor);

    if (!deviceId) {
      throw createHttpError(`Plot '${plotId}' has no ESP32 device assigned to its valve.`, 409);
    }

    const deviceDoc = await firestoreClient.getDoc(`devices/${deviceId}`);
    if (!deviceDoc || deviceDoc.status === 'DECOMMISSIONED') {
      throw createHttpError(`Assigned device '${deviceId}' does not exist or is decommissioned.`, 409);
    }
    if (deviceDoc.blocked === true || deviceDoc.status === 'BLOCKED') {
      throw createHttpError(`Assigned device '${deviceId}' is BLOCKED.`, 409);
    }

    // Already confirmed in the requested state - avoid unnecessary hardware command.
    if (
      prevState === nextState &&
      prevReported === relayAction &&
      String(valve.executionStatus || 'CONFIRMED').toUpperCase() !== 'PENDING'
    ) {
      return {
        ok: true,
        noop: true,
        status: 'NOOP',
        executionStatus: 'CONFIRMED',
        state: prevState,
        reportedState: prevReported,
        message: `Valve ${valveId} is already confirmed ${nextState}.`,
        plot,
        ...(interlockWarning ? { interlockWarning } : {})
      };
    }

    // At most one in-flight command per plot unless force-closing during emergency.
    const existingPendingId = valveCommandService.getPendingCommandIdForPlot(farmId, plotId);
    if (existingPendingId) {
      const existing = await valveCommandService.getCommand(existingPendingId);
      if (existing && existing.status === 'PENDING') {
        return {
          ok: true,
          status: 'ALREADY_PENDING',
          executionStatus: 'PENDING',
          commandId: existingPendingId,
          command: existing,
          plot
        };
      }
    }

    const reachable = await valveCommandService.isDeviceReachableAsync(deviceId);
    if (!reachable) {
      await Promise.all([
        firestoreClient.setDocument(`farms/${farmId}/plots/${plotId}`, {
          valve: {
            ...valve,
            desiredState: nextState,
            executionStatus: 'OFFLINE',
            deviceOnline: false,
            connectionStatus: 'OFFLINE'
          },
          updatedAt: nowIso
        }, { merge: true }),
        firestoreClient.setDocument(`devices/${deviceId}`, {
          connectionStatus: 'OFFLINE',
          connection_status: 'OFFLINE',
          online: false
        }, { merge: true })
      ]);

      await this.writeAuditLog({
        category: 'VALVE_CONTROL',
        severity: 'WARN',
        action: `Valve ${valveId} (${farmId}/${plotId}) command to device '${deviceId}' failed - device offline`,
        actor: actorInfo.actorLabel,
        actorUid: actorInfo.actorUid,
        farmId,
        targetId: plotId,
        oldState: { state: prevState, reportedState: prevReported },
        newState: { requested: nextState, executionStatus: 'OFFLINE' },
        reason
      });
      this.emitEvent('valve_ack', {
        farmId,
        plotId,
        deviceId,
        valveId,
        state: prevState,
        reportedState: prevReported,
        desiredState: nextState,
        executionStatus: 'OFFLINE'
      });

      throw createHttpError(
        `Device '${deviceId}' is OFFLINE on WebSocket (/ws/device) - cannot deliver ${relayAction} command.`,
        503
      );
    }

    const commandNonce = (Number(valve.commandNonce) || 0) + 1;
    const { commandId, duplicate, command } = await valveCommandService.createCommand({
      deviceId,
      farmId,
      plotId,
      valveId,
      action: relayAction,
      requestedState: nextState,
      durationMinutes,
      nonce: commandNonce,
      actor: actorInfo.actorLabel,
      reason,
      idempotencyKey
    });

    if (duplicate && command) {
      return {
        ok: true,
        duplicate: true,
        commandId,
        status: command.status,
        executionStatus: command.executionStatus || command.status,
        command,
        plot
      };
    }

    // Write only desiredState + PENDING status BEFORE hardware ACK arrives.
    // Also mirror desiredState onto devices/{deviceId} so Hardware Fleet digital twins stay aligned.
    const isLoRaNode =
      String(deviceDoc?.deviceType || '').toUpperCase() === 'NODE' ||
      Boolean(deviceWsManager.isNodeUnderGateway?.(deviceId));
    const effectiveTimeoutMs =
      timeoutMs || (isLoRaNode ? valveCommandService.LORA_NODE_ACK_TIMEOUT_MS : valveCommandService.ACK_TIMEOUT_MS);

    const pendingValvePatch = {
      ...valve,
      deviceId,
      desiredState: nextState,
      desiredAction: relayAction,
      executionStatus: 'PENDING',
      lastCommandId: commandId,
      commandNonce,
      durationMinutes: isOpening ? (Number(durationMinutes) || 20) : 0
    };
    await Promise.all([
      firestoreClient.setDocument(`farms/${farmId}/plots/${plotId}`, {
        valve: pendingValvePatch,
        updatedAt: nowIso
      }, { merge: true }),
      firestoreClient.setDocument(`devices/${deviceId}`, {
        desiredState: nextState,
        updatedAt: nowIso
      }, { merge: true })
    ]);

    const pendingHandle = valveCommandService.registerPending(
      farmId,
      plotId,
      commandId,
      () => this.handleCommandTimeout({ commandId, farmId, plotId, deviceId, actor: actorInfo.actorLabel }),
      effectiveTimeoutMs
    );

    const delivered = await valveCommandService.publish(deviceId, {
      commandId,
      deviceId,
      valveId,
      action: relayAction,
      desiredState: nextState,
      durationMinutes: isOpening ? (Number(durationMinutes) || 20) : null,
      issuedAt: command.issuedAt,
      expiresAt: command.expiresAt,
      nonce: commandNonce
    });

    if (!delivered) {
      valveCommandService.clearPending(farmId, plotId, commandId);
      await valveCommandService.markCommandFailed(commandId, 'WebSocket connection dropped before command dispatch.');
      await firestoreClient.setDocument(`farms/${farmId}/plots/${plotId}`, {
        valve: { ...valve, desiredState: nextState, executionStatus: 'FAILED', deviceOnline: false },
        updatedAt: new Date().toISOString()
      }, { merge: true });
      this.emitEvent('valve_ack', {
        farmId,
        plotId,
        deviceId,
        valveId,
        state: prevState,
        reportedState: prevReported,
        desiredState: nextState,
        executionStatus: 'FAILED',
        commandId,
        error: 'WebSocket connection dropped before dispatch'
      });
      throw createHttpError('Device WebSocket disconnected before the command could be sent. Please retry.', 503);
    }

    await this.writeAuditLog({
      category: 'VALVE_CONTROL',
      severity: interlockWarning ? 'WARN' : 'INFO',
      action: `Valve command ${commandId} dispatched via WebSocket to '${deviceId}' for ${valveId} (${farmId}/${plotId}): ${prevState} -> ${nextState}`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      farmId,
      targetId: plotId,
      oldState: { state: prevState, reportedState: prevReported },
      newState: { requested: nextState, desiredAction: relayAction, commandId, executionStatus: 'PENDING' },
      reason: interlockWarning || reason || null
    });

    this.emitEvent('valve_ack', {
      farmId,
      plotId,
      deviceId,
      valveId,
      state: prevState,
      reportedState: prevReported,
      desiredState: nextState,
      executionStatus: 'PENDING',
      commandId
    });
    this.emitInvalidation('irrigation', farmId, 'valve_command_sent');

    if (waitForAck === false) {
      return {
        ok: true,
        pending: true,
        status: 'PENDING',
        executionStatus: 'PENDING',
        commandId,
        plot: { ...plot, valve: pendingValvePatch, updatedAt: nowIso },
        ...(interlockWarning ? { interlockWarning } : {})
      };
    }

    // Await real hardware COMMAND_ACK (or timeout/failure)
    const outcome = await pendingHandle.waitForOutcome();
    const latestPlot = await firestoreClient.getDoc(`farms/${farmId}/plots/${plotId}`).catch(() => plot);

    if (outcome?.status === 'CONFIRMED') {
      return {
        ok: true,
        confirmed: true,
        status: 'CONFIRMED',
        executionStatus: 'CONFIRMED',
        state: outcome.command?.actualOutputState || nextState,
        reportedState: outcome.command?.reportedState || relayAction,
        commandId,
        plot: latestPlot,
        ...(interlockWarning ? { interlockWarning } : {})
      };
    }

    if (outcome?.status === 'TIMED_OUT') {
      throw createHttpError(
        `Valve command '${commandId}' timed out waiting for ESP32 WebSocket ACK.`,
        504
      );
    }

    throw createHttpError(
      outcome?.error || `Device '${deviceId}' rejected or failed valve command '${commandId}'.`,
      502
    );
  }

  /** Registered once against deviceWsManager events at server startup (see server.js). */
  initDeviceWsBridge() {
    if (this._deviceWsBound) return;
    this._deviceWsBound = true;

    deviceWsManager.on('ack', (payload) => {
      this.handleValveAck(payload).catch((err) =>
        console.error('[AdminConsoleService] handleValveAck error:', err.message)
      );
    });
    deviceWsManager.on('status', (payload) => {
      this.handleDeviceStatus(payload).catch((err) =>
        console.error('[AdminConsoleService] handleDeviceStatus error:', err.message)
      );
    });
    deviceWsManager.on('state_report', (payload) => {
      this.handleDeviceStateReport(payload).catch((err) =>
        console.error('[AdminConsoleService] handleDeviceStateReport error:', err.message)
      );
    });
    deviceWsManager.on('telemetry', (payload) => {
      this.handleDeviceTelemetry(payload).catch((err) =>
        console.error('[AdminConsoleService] handleDeviceTelemetry error:', err.message)
      );
    });
    deviceWsManager.on('node_status', (payload) => {
      this.handleNodeStatusUpdate(payload).catch((err) =>
        console.error('[AdminConsoleService] handleNodeStatusUpdate error:', err.message)
      );
    });
    deviceWsManager.on('node_telemetry', (payload) => {
      const merged = {
        ...(payload?.telemetry && typeof payload.telemetry === 'object' ? payload.telemetry : {}),
        ...(payload?.rssi !== undefined ? { rssi: payload.rssi } : {}),
        ...(payload?.snr !== undefined ? { snr: payload.snr } : {})
      };
      this.handleDeviceTelemetry({ device_id: payload?.node_id, telemetry: merged }).catch((err) =>
        console.error('[AdminConsoleService] handleNodeTelemetry error:', err.message)
      );
    });
    deviceWsManager.on('node_command_ack', (payload) => {
      this.handleValveAck({
        ...payload,
        device_id: payload?.node_id || payload?.device_id
      }).catch((err) =>
        console.error('[AdminConsoleService] handleNodeCommandAck error:', err.message)
      );
    });
  }

  /**
   * Routes an ESP32's WebSocket COMMAND_ACK into Firestore. Duplicate acks for
   * an already-resolved command, expired commands, or acks whose device_id does
   * not match the target device are ignored safely.
   */
  async handleValveAck({
    device_id,
    deviceId: legacyDeviceId,
    command_id: commandId,
    execution_status,
    reported_state,
    relay_output_state,
    requested_state,
    actual_output_state,
    flow_detected,
    duplicate_ignored,
    error: ackError,
    telemetry
  } = {}) {
    const deviceId = String(device_id || legacyDeviceId || '').trim();
    if (!commandId) return;

    const command = await valveCommandService.getCommand(commandId);
    if (!command || command.deviceId !== deviceId) {
      console.warn(
        `[AdminConsoleService] Ignoring WS COMMAND_ACK for unknown/mismatched command '${commandId}' from device '${deviceId}'.`
      );
      return;
    }
    const normalizedExec = String(execution_status || '').toUpperCase();
    const isSuccess = ['SUCCESS', 'CONFIRMED', 'OK', 'DUPLICATE_IGNORED'].includes(normalizedExec);
    const isLateAfterTimeout = command.status === 'TIMED_OUT' && isSuccess;

    if (command.status !== 'PENDING' && !isLateAfterTimeout) {
      return; // Already finalized (CONFIRMED, FAILED, or TIMED_OUT rejection) - idempotent ignore
    }

    valveCommandService.clearPending(command.farmId, command.plotId, commandId);

    const nowIso = new Date().toISOString();
    const rawReported = reported_state ?? relay_output_state ?? actual_output_state ?? requested_state ?? command.action;
    const reportedRelay = normalizeRelayAction(rawReported) || command.action || 'OFF';
    const outputState = relayActionToValveState(reportedRelay) || 'CLOSED';

    const plot = await firestoreClient.getDoc(`farms/${command.farmId}/plots/${command.plotId}`);
    const valve = plot?.valve || {};
    const prevState = String(valve.state || 'CLOSED').toUpperCase();
    const prevReported = valve.reportedState || normalizeRelayAction(prevState) || 'OFF';

    if (!isSuccess) {
      const reasonMsg = ackError || execution_status || 'Device reported hardware execution failure';
      await valveCommandService.markCommandFailed(commandId, reasonMsg);
      await firestoreClient.setDocument(`farms/${command.farmId}/plots/${command.plotId}`, {
        valve: {
          ...valve,
          executionStatus: 'FAILED',
          reportedState: prevReported,
          hardwareState: prevState,
          lastError: reasonMsg
        },
        updatedAt: nowIso
      }, { merge: true });

      await this.writeAuditLog({
        category: 'VALVE_CONTROL',
        severity: 'WARN',
        action: `Valve command ${commandId} FAILED on device '${deviceId}' for ${command.valveId} (${command.farmId}/${command.plotId})`,
        actor: command.actor || 'superadmin_console',
        farmId: command.farmId,
        targetId: command.plotId,
        oldState: { state: prevState },
        newState: { executionStatus: 'FAILED' },
        reason: reasonMsg
      });
      this.emitEvent('valve_ack', {
        farmId: command.farmId,
        plotId: command.plotId,
        deviceId,
        valveId: command.valveId,
        state: prevState,
        reportedState: prevReported,
        desiredState: valve.desiredState,
        executionStatus: 'FAILED',
        error: reasonMsg,
        commandId
      });
      return;
    }

    let litersDelivered = 0;
    let loggedDurationMin = 0;
    const flowRateLph = Number(valve.flowRateLph ?? valve.flowRate) || 0;
    if (outputState === 'CLOSED' && prevState === 'OPEN' && valve.lastActuatedAt && flowRateLph > 0) {
      const elapsedMin = Math.max(0, (Date.now() - toMillis(valve.lastActuatedAt)) / 60000);
      loggedDurationMin = Number(elapsedMin.toFixed(2));
      litersDelivered = Number(((flowRateLph / 60) * elapsedMin).toFixed(2));
    }

    const durationMins = Number(command.durationMinutes || valve.durationMinutes) || 20;
    const timerEnd = outputState === 'OPEN'
      ? new Date(Date.now() + durationMins * 60000).toISOString()
      : null;

    // Distinguish electrical relay output confirmation from independent water flow sensor feedback
    const flowVerified = Boolean(
      flow_detected === true ||
      (telemetry && Number(telemetry.flowLph) > 0)
    );

    const updatedValve = {
      ...valve,
      deviceId,
      state: outputState,
      hardwareState: outputState,
      reportedState: reportedRelay,
      desiredState: outputState,
      desiredAction: reportedRelay,
      executionStatus: 'CONFIRMED',
      relayOutputConfirmed: true,
      flowVerified,
      deviceOnline: true,
      connectionStatus: 'ONLINE',
      lastAckAt: nowIso,
      lastHardwareAckAt: nowIso,
      lastDeviceAckAt: nowIso,
      lastActuatedAt: outputState === 'OPEN' ? nowIso : (valve.lastActuatedAt || nowIso),
      lastError: null,
      pulseVoltage: outputState === 'OPEN' ? 12 : -12,
      timerEnd
    };
    const newTotalLiters = Number(((Number(plot?.totalLitersDelivered) || 0) + litersDelivered).toFixed(2));

    await Promise.all([
      firestoreClient.setDocument(`farms/${command.farmId}/plots/${command.plotId}`, {
        valve: updatedValve,
        valveStatus: outputState,
        totalLitersDelivered: newTotalLiters,
        lastActuation: nowIso,
        updatedAt: nowIso
      }, { merge: true }),
      firestoreClient.setDocument(`devices/${deviceId}`, {
        connectionStatus: 'ONLINE',
        connection_status: 'ONLINE',
        online: true,
        lastHardwareState: outputState,
        hardwareState: outputState,
        reportedState: reportedRelay,
        desiredState: outputState,
        lastAckAt: nowIso,
        lastSeenAt: nowIso,
        last_seen: nowIso
      }, { merge: true })
    ]);

    // Resolve the command (and wake up any HTTP request blocked in
    // actuatePlotValve's waitForOutcome()) only AFTER the plot write above
    // has actually committed. Doing this before the write - as the previous
    // version did - let the HTTP response's fresh Firestore read race ahead
    // of the write it depended on, so a "CONFIRMED" response could still
    // report the plot's pre-ack (stale) state.
    const ackRes = await valveCommandService.markCommandAcked(commandId, {
      executionStatus: 'CONFIRMED',
      actualOutputState: outputState,
      reportedState: reportedRelay,
      flowVerified: Boolean(flow_detected),
      duplicateIgnored: Boolean(duplicate_ignored) || normalizedExec === 'DUPLICATE_IGNORED',
      allowLateAfterTimeout: isLateAfterTimeout
    });
    if (!ackRes.updated) {
      // Command expired in the narrow window between the PENDING check at
      // the top of this function and now - the plot write above already
      // landed, which is an acceptable rare edge case next to the race this
      // reordering closes for every normal ack.
      return;
    }

    const logId = secureId('irr');
    const logRecord = {
      id: logId,
      logId,
      farmId: command.farmId,
      plotId: command.plotId,
      valveId: command.valveId,
      action: outputState === 'OPEN' ? 'OPEN' : 'CLOSE',
      state: outputState,
      reportedState: reportedRelay,
      relayOutputConfirmed: true,
      flowVerified,
      durationMinutes: loggedDurationMin,
      litersDelivered,
      triggeredBy: 'MANUAL',
      source: 'WEBSOCKET_DEVICE_ACK',
      actor: command.actor || 'superadmin_console',
      operatorId: command.actor || 'superadmin_console',
      reason: command.reason || null,
      notes: command.reason || null,
      commandNonce: valve.commandNonce || 0,
      commandId,
      timestamp: nowIso
    };
    const telId = secureId('tel');
    await Promise.all([
      firestoreClient.setDocument(`irrigation_logs/${logId}`, logRecord, { merge: false }),
      firestoreClient.setDocument(`farms/${command.farmId}/irrigationLogs/${logId}`, logRecord, { merge: false }),
      firestoreClient.setDocument(`telemetry_logs/${telId}`, {
        id: telId,
        deviceId,
        farmId: command.farmId,
        plotId: command.plotId,
        hardwareState: outputState,
        reportedState: reportedRelay,
        desiredState: outputState,
        commandId,
        flowLph: telemetry?.flowLph ?? null,
        pressureBar: telemetry?.pressureBar ?? null,
        rssiDbm: telemetry?.rssi ?? null,
        batteryMv: telemetry?.batteryV ? Math.round(Number(telemetry.batteryV) * 1000) : null,
        timestamp: nowIso
      }, { merge: false })
    ]);

    if (command.farmId === 'farm-valley-1') {
      const memPlot = enterpriseStore.plots.find(p => p.id === command.plotId);
      if (memPlot) {
        memPlot.valve = { ...memPlot.valve, ...updatedValve };
        memPlot.totalLitersDelivered = newTotalLiters;
      }
    }

    await this.writeAuditLog({
      category: 'VALVE_CONTROL',
      severity: 'INFO',
      action: `Valve ${command.valveId} (${command.farmId}/${command.plotId}) confirmed ${outputState} via WebSocket by device '${deviceId}' (command ${commandId})`,
      actor: command.actor || 'superadmin_console',
      farmId: command.farmId,
      targetId: command.plotId,
      oldState: { state: prevState, reportedState: prevReported },
      newState: { state: outputState, reportedState: reportedRelay, commandId, flowVerified },
      reason: null
    });

    this.emitEvent('valve_ack', {
      farmId: command.farmId,
      plotId: command.plotId,
      deviceId,
      valveId: command.valveId,
      state: outputState,
      reportedState: reportedRelay,
      desiredState: outputState,
      hardwareState: outputState,
      relayOutputConfirmed: true,
      flowVerified,
      executionStatus: 'CONFIRMED',
      commandId
    });
    this.emitInvalidation('irrigation', command.farmId, 'valve_command_confirmed');

    if (telemetry) {
      await this.evaluateTelemetrySafety({
        deviceId,
        device: { farmId: command.farmId, plotId: command.plotId, gateId: command.valveId },
        telemetry,
        reportedState: outputState
      });
    }
  }

  /** Invoked by valveCommandService after ACK_TIMEOUT_MS if a command is still unresolved. */
  async handleCommandTimeout({ commandId, farmId, plotId, deviceId, actor }) {
    const res = await valveCommandService.markCommandTimeout(commandId);
    const transitioned = Boolean(res?.transitioned);
    if (!transitioned) return;

    const nowIso = new Date().toISOString();
    const plot = await firestoreClient.getDoc(`farms/${farmId}/plots/${plotId}`).catch(() => null);
    const valve = plot?.valve || {};
    const prevState = String(valve.state || 'CLOSED').toUpperCase();
    const prevReported = valve.reportedState || normalizeRelayAction(prevState) || 'OFF';

    // Never falsify confirmed state on timeout; preserve previous hardware state
    // while keeping devices/{deviceId}.desiredState aligned with plot.valve.desiredState.
    const syncedDesired = valve.desiredState || prevState;
    await Promise.all([
      firestoreClient.setDocument(`farms/${farmId}/plots/${plotId}`, {
        valve: {
          ...valve,
          state: prevState,
          reportedState: prevReported,
          executionStatus: 'TIMEOUT',
          lastTimeoutCommandId: commandId
        },
        updatedAt: nowIso
      }, { merge: true }),
      deviceId
        ? firestoreClient.setDocument(`devices/${deviceId}`, {
            desiredState: syncedDesired,
            executionStatus: 'TIMEOUT',
            lastTimeoutCommandId: commandId,
            updatedAt: nowIso
          }, { merge: true })
        : Promise.resolve()
    ]);

    await this.writeAuditLog({
      category: 'VALVE_CONTROL',
      severity: 'WARN',
      action: `Valve command ${commandId} to device '${deviceId}' (${farmId}/${plotId}) TIMED OUT waiting for WebSocket ACK`,
      actor: normalizeActor(actor).actorLabel,
      farmId,
      targetId: plotId,
      oldState: { state: prevState, reportedState: prevReported },
      newState: { executionStatus: 'TIMEOUT', state: prevState }
    });

    this.emitEvent('valve_ack', {
      farmId,
      plotId,
      deviceId,
      valveId: valve.id || null,
      state: prevState,
      reportedState: prevReported,
      desiredState: valve.desiredState,
      executionStatus: 'TIMEOUT',
      commandId,
      error: 'ESP32 WebSocket ACK timed out'
    });
  }

  /**
   * Tracks per-device connectivity (ONLINE / OFFLINE + last_seen) from persistent
   * WebSocket lifecycle events and performs safe reconnect state reconciliation.
   */
  async handleDeviceStatus({
    deviceId,
    online,
    reportedState = null,
    firmwareVersion = null,
    isReconnect = false,
    batteryMv,
    rssiDbm,
    pressureBar,
    prefetchedDeviceDoc = null
  } = {}) {
    if (!deviceId) return;
    if (!this._statusQueues) this._statusQueues = new Map();
    const prev = this._statusQueues.get(deviceId) || Promise.resolve();
    const next = prev.catch(() => {}).then(() => this._processDeviceStatus({
      deviceId,
      online,
      reportedState,
      firmwareVersion,
      isReconnect,
      batteryMv,
      rssiDbm,
      pressureBar,
      prefetchedDeviceDoc
    }));
    this._statusQueues.set(deviceId, next);
    try {
      await next;
    } finally {
      if (this._statusQueues.get(deviceId) === next) {
        this._statusQueues.delete(deviceId);
      }
    }
  }

  async _processDeviceStatus({
    deviceId,
    online,
    reportedState = null,
    firmwareVersion = null,
    isReconnect = false,
    batteryMv,
    rssiDbm,
    pressureBar,
    prefetchedDeviceDoc = null
  } = {}) {
    const nowIso = new Date().toISOString();
    const deviceDoc = prefetchedDeviceDoc || await firestoreClient.getDoc(`devices/${deviceId}`).catch(() => null);
    const farmId = deviceDoc?.farmId || null;
    const plotId = deviceDoc?.plotId || null;

    const normalizedReported = normalizeRelayAction(reportedState);
    const reportedValveState = relayActionToValveState(normalizedReported);

    const patch = {
      connectionStatus: online ? 'ONLINE' : 'OFFLINE',
      connection_status: online ? 'ONLINE' : 'OFFLINE',
      online: Boolean(online),
      lastSeenAt: nowIso,
      last_seen: nowIso
    };
    if (firmwareVersion) patch.firmwareVersion = String(firmwareVersion).slice(0, 40);
    if (normalizedReported) {
      patch.reportedState = normalizedReported;
      patch.lastHardwareState = reportedValveState;
      patch.hardwareState = reportedValveState;
    }
    if (Number.isFinite(Number(batteryMv))) patch.batteryMv = Number(batteryMv);
    if (Number.isFinite(Number(rssiDbm))) patch.rssiDbm = Number(rssiDbm);
    if (Number.isFinite(Number(pressureBar))) patch.pressureBar = Number(pressureBar);

    await firestoreClient.setDocument(`devices/${deviceId}`, patch, { merge: true });

    if (farmId && plotId) {
      const plot = await firestoreClient.getDoc(`farms/${farmId}/plots/${plotId}`).catch(() => null);
      if (plot) {
        const valve = plot.valve || {};
        const desiredState = String(valve.desiredState || valve.state || 'CLOSED').toUpperCase();

        const plotValvePatch = {
          ...valve,
          deviceOnline: Boolean(online),
          connectionStatus: patch.connectionStatus,
          deviceLastSeen: nowIso
        };

        // Fail pending in-flight command quickly if socket disconnects mid-flight
        if (!online) {
          const pendingId = valveCommandService.getPendingCommandIdForPlot(farmId, plotId);
          if (pendingId) {
            valveCommandService.clearPending(farmId, plotId, pendingId);
            await valveCommandService.markCommandFailed(pendingId, 'Device WebSocket disconnected before ACK.');
            plotValvePatch.executionStatus = 'FAILED';
            this.emitEvent('valve_ack', {
              farmId,
              plotId,
              deviceId,
              valveId: valve.id || null,
              state: valve.state || 'CLOSED',
              reportedState: valve.reportedState || 'OFF',
              desiredState,
              executionStatus: 'FAILED',
              commandId: pendingId,
              error: 'Device disconnected before ACK'
            });
          }
        }

        // Reconnect / heartbeat reconciliation: report truth, NEVER auto-reopen valves!
        let reconciledExpiredDesired = false;
        let promotedConvergence = false;
        const activePendingId = valveCommandService.getPendingCommandIdForPlot(farmId, plotId);
        if (online && reportedValveState) {
          plotValvePatch.hardwareState = reportedValveState;
          plotValvePatch.reportedState = normalizedReported;
          plotValvePatch.state = reportedValveState;

          // Clear stale desiredState when a timed cycle already ended (or a timed-out OPEN left hardware CLOSED).
          const timerEndMs = toMillis(valve.timerEnd);
          const timedOutOpen = String(valve.executionStatus || '').toUpperCase() === 'TIMEOUT';
          if (desiredState === 'OPEN' && reportedValveState === 'CLOSED' && ((timerEndMs > 0 && Date.now() > timerEndMs) || timedOutOpen)) {
            plotValvePatch.desiredState = 'CLOSED';
            plotValvePatch.desiredAction = 'OFF';
            plotValvePatch.timerEnd = null;
            if (timedOutOpen) {
              plotValvePatch.executionStatus = 'CONFIRMED';
              promotedConvergence = true;
            }
            reconciledExpiredDesired = true;
          }

          // When hardware heartbeat confirms the exact desired state after a missed/late ACK, recover cleanly.
          const effectivePlotDesired = plotValvePatch.desiredState || desiredState;
          if (
            !activePendingId &&
            reportedValveState === effectivePlotDesired &&
            ['TIMEOUT', 'PENDING'].includes(String(valve.executionStatus || '').toUpperCase())
          ) {
            plotValvePatch.executionStatus = 'CONFIRMED';
            promotedConvergence = true;
          }

          // Fail-safe: if DB says valve should be CLOSED (e.g. killswitch happened offline)
          // while hardware reports OPEN (and no OFF command is already in flight), send a fresh OFF command.
          if (effectivePlotDesired === 'CLOSED' && reportedValveState === 'OPEN' && !activePendingId) {
            const { commandId, command } = await valveCommandService.createCommand({
              deviceId,
              farmId,
              plotId,
              valveId: valve.id || plot.valveId || 'G1',
              action: 'OFF',
              requestedState: 'CLOSED',
              actor: 'RECONNECT_SAFETY_RECONCILE'
            });
            await valveCommandService.publish(deviceId, {
              commandId,
              deviceId,
              valveId: valve.id || plot.valveId || 'G1',
              action: 'OFF',
              desiredState: 'CLOSED',
              issuedAt: command.issuedAt,
              expiresAt: command.expiresAt
            });
          }
        }

        const effectivePlotDesired = plotValvePatch.desiredState || desiredState;
        const deviceDesired = deviceDoc?.desiredState ? String(deviceDoc.desiredState).toUpperCase() : null;
        const needsDeviceDesiredSync = reconciledExpiredDesired || (deviceDesired !== effectivePlotDesired);

        const plotWrite = firestoreClient.setDocument(`farms/${farmId}/plots/${plotId}`, {
          valve: plotValvePatch,
          ...(online && reportedValveState ? { valveStatus: reportedValveState } : {}),
          updatedAt: nowIso
        }, { merge: true });
        if (needsDeviceDesiredSync) {
          await Promise.all([
            plotWrite,
            firestoreClient.setDocument(`devices/${deviceId}`, {
              desiredState: effectivePlotDesired,
              ...(promotedConvergence ? { executionStatus: 'CONFIRMED' } : {})
            }, { merge: true })
          ]);
        } else {
          await plotWrite;
        }

        if (promotedConvergence) {
          this.emitEvent('valve_ack', {
            farmId,
            plotId,
            deviceId,
            valveId: valve.id || plot.valveId || null,
            state: plotValvePatch.state || reportedValveState,
            reportedState: plotValvePatch.reportedState || normalizedReported,
            desiredState: effectivePlotDesired,
            executionStatus: 'CONFIRMED'
          });
        }
      }
    }

    this.emitEvent('device_event', {
      deviceId,
      farmId,
      plotId,
      action: online ? (isReconnect ? 'RECONNECTED' : 'ONLINE') : 'OFFLINE',
      online: Boolean(online),
      status: patch.connectionStatus,
      reportedState: normalizedReported || deviceDoc?.reportedState || null
    });
  }

  async handleNodeStatusUpdate({
    node_id,
    status,
    reported_state,
    valve_state,
    battery_v,
    rssi
  } = {}) {
    if (!node_id) return;
    const deviceDoc = await firestoreClient.getDoc(`devices/${node_id}`).catch(() => null);
    if (!deviceDoc) return;

    const online = String(status || '').toUpperCase() === 'ONLINE';
    const batteryMv =
      battery_v !== undefined && battery_v !== null && Number.isFinite(Number(battery_v))
        ? Math.round(Number(battery_v) * 1000)
        : undefined;
    const rssiDbm =
      rssi !== undefined && rssi !== null && Number.isFinite(Number(rssi))
        ? Number(rssi)
        : undefined;

    await this.handleDeviceStatus({
      deviceId: node_id,
      online,
      reportedState: reported_state ?? valve_state ?? null,
      batteryMv,
      rssiDbm,
      prefetchedDeviceDoc: deviceDoc
    });
  }

  async handleDeviceStateReport({ device_id, reported_state, hardwareState, reason = null } = {}) {
    if (!device_id) return;
    const reportedRelay = normalizeRelayAction(reported_state ?? hardwareState);
    const valveState = relayActionToValveState(reportedRelay);
    if (!reportedRelay || !valveState) return;

    const isSafetyAutoClose = valveState === 'CLOSED' &&
      ['LOCAL_FAILSAFE_TIMEOUT', 'UNASSIGNED_SAFETY_OFF'].includes(String(reason || '').toUpperCase());

    const nowIso = new Date().toISOString();
    const deviceDoc = await firestoreClient.getDoc(`devices/${device_id}`).catch(() => null);
    await firestoreClient.setDocument(`devices/${device_id}`, {
      reportedState: reportedRelay,
      lastHardwareState: valveState,
      hardwareState: valveState,
      ...(isSafetyAutoClose ? { desiredState: 'CLOSED' } : {}),
      lastSeenAt: nowIso,
      last_seen: nowIso
    }, { merge: true });

    if (deviceDoc?.farmId && deviceDoc?.plotId) {
      const plot = await firestoreClient.getDoc(`farms/${deviceDoc.farmId}/plots/${deviceDoc.plotId}`).catch(() => null);
      if (plot) {
        const nextDesired = isSafetyAutoClose ? 'CLOSED' : (plot.valve?.desiredState || valveState);
        await firestoreClient.setDocument(`farms/${deviceDoc.farmId}/plots/${deviceDoc.plotId}`, {
          valve: {
            ...(plot.valve || {}),
            state: valveState,
            hardwareState: valveState,
            reportedState: reportedRelay,
            ...(isSafetyAutoClose ? { desiredState: 'CLOSED', desiredAction: 'OFF', timerEnd: null } : {})
          },
          valveStatus: valveState,
          updatedAt: nowIso
        }, { merge: true });
        this.emitEvent('valve_ack', {
          farmId: deviceDoc.farmId,
          plotId: deviceDoc.plotId,
          deviceId: device_id,
          state: valveState,
          reportedState: reportedRelay,
          desiredState: nextDesired,
          executionStatus: reason || 'STATE_REPORT'
        });
      }
    }
  }

  async handleDeviceTelemetry({ device_id, farmId, plotId, telemetry, ...flat } = {}) {
    if (!device_id) return;
    const payload = telemetry && typeof telemetry === 'object' ? telemetry : flat;
    const nowIso = new Date().toISOString();
    const device = await firestoreClient.getDoc(`devices/${device_id}`).catch(() => null);
    const resolvedFarmId = farmId || device?.farmId || null;
    const resolvedPlotId = plotId || device?.plotId || null;

    const telId = secureId('tel');
    const telRecord = {
      id: telId,
      deviceId: device_id,
      farmId: resolvedFarmId,
      plotId: resolvedPlotId,
      rssiDbm: numOrNull(payload.rssi ?? payload.rssiDbm),
      batteryMv: numOrNull(payload.batteryV ? Number(payload.batteryV) * 1000 : payload.batteryMv),
      pressureBar: numOrNull(payload.pressureBar),
      flowLph: numOrNull(payload.flowLph),
      soilMoisture: numOrNull(payload.soilMoisture),
      ambientTempC: numOrNull(payload.ambientTempC),
      hardwareState: device?.lastHardwareState || 'CLOSED',
      timestamp: nowIso
    };

    await Promise.all([
      firestoreClient.setDocument(`telemetry_logs/${telId}`, telRecord, { merge: false }),
      firestoreClient.setDocument(`devices/${device_id}`, {
        rssiDbm: telRecord.rssiDbm,
        batteryMv: telRecord.batteryMv,
        pressureBar: telRecord.pressureBar,
        lastTelemetry: telRecord,
        lastSeenAt: nowIso,
        last_seen: nowIso
      }, { merge: true })
    ]);

    if (resolvedFarmId && resolvedPlotId && telRecord.soilMoisture !== null) {
      await firestoreClient.setDocument(`farms/${resolvedFarmId}/plots/${resolvedPlotId}`, {
        valve: {
          rssi: telRecord.rssiDbm,
          batteryV: payload.batteryV ?? null,
          flowRateLph: telRecord.flowLph,
          pressureBar: telRecord.pressureBar
        },
        updatedAt: nowIso
      }, { merge: true });
    }

    // Push the reading to subscribed app clients (/ws/client) so the live valve
    // telemetry grid updates for WS- and LoRa-delivered telemetry, matching the
    // REST /api/devices/telemetry route.
    const liveTelemetry = {};
    if (telRecord.rssiDbm !== null) liveTelemetry.rssi = telRecord.rssiDbm;
    const batteryV = numOrNull(payload.batteryV);
    if (batteryV !== null) liveTelemetry.batteryV = batteryV;
    if (telRecord.flowLph !== null) liveTelemetry.flowLph = telRecord.flowLph;
    if (telRecord.pressureBar !== null) liveTelemetry.pressureBar = telRecord.pressureBar;
    if (telRecord.soilMoisture !== null) liveTelemetry.soilMoisture = telRecord.soilMoisture;
    if (telRecord.ambientTempC !== null) liveTelemetry.ambientTempC = telRecord.ambientTempC;
    deviceWsManager.broadcastClientEvent('device_telemetry', {
      deviceId: device_id,
      farmId: resolvedFarmId,
      plotId: resolvedPlotId,
      hardwareState: telRecord.hardwareState,
      telemetry: liveTelemetry,
      ts: nowIso
    });

    await this.evaluateTelemetrySafety({
      deviceId: device_id,
      device: { farmId: resolvedFarmId, plotId: resolvedPlotId, gateId: device?.gateId || device?.valveId },
      telemetry: payload,
      reportedState: device?.lastHardwareState || 'CLOSED'
    });
  }

  async evaluateTelemetrySafety({ deviceId, device = {}, telemetry = null, reportedState = 'CLOSED' } = {}) {
    if (!telemetry) return null;
    const pressure = Number(telemetry.pressureBar ?? telemetry.mainlinePressureBar);
    const { settings } = await this.getSettings();
    const overpressureMaxBar = Number(settings.overpressureMaxBar) || DEFAULT_SETTINGS.overpressureMaxBar;
    if (Number.isFinite(pressure) && pressure > overpressureMaxBar) {
      const incidentRes = await this.createSafetyIncident({
        severity: 'CRITICAL',
        type: 'OVERPRESSURE_LOCKOUT',
        farmId: device.farmId || null,
        plotId: device.plotId || null,
        deviceId,
        reason: `Mainline overpressure detected (${pressure} bar > ${overpressureMaxBar} bar limit) on device '${deviceId}'.`
      }, 'TELEMETRY_SAFETY_SENTINEL');

      // Emergency close the affected device immediately via WebSocket if online
      if (deviceId && deviceWsManager.isDeviceOnline(deviceId)) {
        const cmdId = `CMD_SAFE_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
        await deviceWsManager.sendCommand(deviceId, {
          type: 'VALVE_COMMAND',
          command_id: cmdId,
          device_id: deviceId,
          valve_id: device.gateId || null,
          action: 'OFF',
          state: 'CLOSED',
          issued_at: new Date().toISOString(),
          expires_at: new Date(Date.now() + 60000).toISOString(),
          nonce: Date.now()
        });
      }

      if (device.farmId && device.plotId) {
        await firestoreClient.setDocument(`farms/${device.farmId}/plots/${device.plotId}`, {
          valve: { state: 'CLOSED', desiredState: 'CLOSED', safetyLocked: true },
          valveStatus: 'CLOSED',
          updatedAt: new Date().toISOString()
        }, { merge: true });
      }
      return incidentRes.incident;
    }
    return null;
  }

  async listSchedules({ farmId = null, enabled = null, limit = null, offset = 0, forceRefresh = false } = {}) {
    const cachedRes = await this._cached('schedules', { farmId, enabled }, async () => ({
      list: await this._loadSchedules({ farmId, enabled })
    }), { ttlMs: 60 * 1000, forceRefresh });
    return this._pageOf('schedules', cachedRes.list || [], { limit, offset });
  }

  async _loadSchedules({ farmId = null, enabled = null } = {}) {
    const raw = (farmId
      ? await firestoreClient.queryPage('irrigation_schedules', { orderByField: null, limit: 1000, whereClauses: [['farmId', '==', farmId]] }).then(r => r.docs || [])
      : await firestoreClient.getCollection('irrigation_schedules')) || [];
    let list = raw.map(s => ({
      id: s.id,
      farmId: s.farmId || null,
      plotId: s.plotId || null,
      valveId: s.valveId || null,
      name: s.name || s.id,
      enabled: s.enabled !== false,
      daysOfWeek: Array.isArray(s.daysOfWeek) ? s.daysOfWeek : [],
      startTime: s.startTime || (Array.isArray(s.slots) && s.slots[0]?.startTime) || null,
      durationMinutes: numOrNull(s.durationMinutes ?? (Array.isArray(s.slots) && s.slots[0]?.durationMinutes)),
      moistureThresholdVwc: numOrNull(s.moistureThresholdVwc),
      slots: Array.isArray(s.slots) ? s.slots : null,
      createdAt: toIso(s.createdAt),
      updatedAt: toIso(s.updatedAt)
    }));

    if (farmId) list = list.filter(s => s.farmId === farmId);
    if (enabled !== null && enabled !== undefined && enabled !== '') {
      const wantEnabled = enabled === true || String(enabled).toLowerCase() === 'true';
      list = list.filter(s => s.enabled === wantEnabled);
    }

    list.sort((a, b) => toMillis(b.updatedAt || b.createdAt) - toMillis(a.updatedAt || a.createdAt));
    return list;
  }

  async createSchedule(payload = {}, actor = 'superadmin_console') {
    if (!payload.farmId || !payload.plotId) {
      throw createHttpError('farmId and plotId are required for schedule creation.', 400);
    }
    const id = payload.id ? String(payload.id).trim() : secureId('sched');
    const now = new Date().toISOString();

    const doc = {
      id,
      farmId: payload.farmId,
      plotId: payload.plotId,
      valveId: payload.valveId || null,
      name: payload.name || `Schedule ${id}`,
      enabled: payload.enabled !== undefined ? Boolean(payload.enabled) : true,
      daysOfWeek: Array.isArray(payload.daysOfWeek) ? payload.daysOfWeek : [],
      startTime: payload.startTime || null,
      durationMinutes: numOrNull(payload.durationMinutes),
      moistureThresholdVwc: numOrNull(payload.moistureThresholdVwc),
      slots: Array.isArray(payload.slots) ? payload.slots : null,
      createdAt: now,
      updatedAt: now
    };

    await firestoreClient.setDocument(`irrigation_schedules/${id}`, doc, { merge: false });
    const actorInfo = normalizeActor(actor);
    await this.writeAuditLog({
      category: 'SCHEDULE',
      severity: 'INFO',
      action: `Created irrigation schedule '${doc.name}'`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      farmId: doc.farmId,
      targetId: id,
      newState: doc
    });
    return { ok: true, schedule: doc };
  }

  async updateSchedule(id, updates = {}, actor = 'superadmin_console') {
    const existing = await firestoreClient.getDoc(`irrigation_schedules/${id}`);
    if (!existing) throw createHttpError(`Schedule '${id}' not found.`, 404);

    const now = new Date().toISOString();
    const allowed = ['name', 'enabled', 'daysOfWeek', 'startTime', 'durationMinutes', 'moistureThresholdVwc', 'slots', 'plotId', 'valveId'];
    const patch = { updatedAt: now };
    for (const k of allowed) {
      if (updates[k] !== undefined) {
        patch[k] = ['durationMinutes', 'moistureThresholdVwc'].includes(k) ? numOrNull(updates[k]) : updates[k];
      }
    }

    await firestoreClient.setDocument(`irrigation_schedules/${id}`, patch, { merge: true });
    const updated = { ...existing, ...patch, id };

    const actorInfo = normalizeActor(actor);
    await this.writeAuditLog({
      category: 'SCHEDULE',
      severity: 'INFO',
      action: `Updated irrigation schedule '${updated.name || id}'`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      farmId: updated.farmId || null,
      targetId: id,
      oldState: existing,
      newState: patch
    });
    return { ok: true, schedule: updated };
  }

  async deleteSchedule(id, actor = 'superadmin_console') {
    const existing = await firestoreClient.getDoc(`irrigation_schedules/${id}`);
    if (!existing) throw createHttpError(`Schedule '${id}' not found.`, 404);

    await firestoreClient.deleteDocument(`irrigation_schedules/${id}`);

    const actorInfo = normalizeActor(actor);
    await this.writeAuditLog({
      category: 'SCHEDULE',
      severity: 'WARN',
      action: `Deleted irrigation schedule '${existing.name || id}'`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      farmId: existing.farmId || null,
      targetId: id,
      oldState: existing
    });
    return { ok: true, deletedId: id };
  }

  async listIrrigationLogs({ farmId = null, plotId = null, action = null, limit = 10, offset = 0, cursor = null, forceRefresh = false } = {}) {
    return this._cached(
      'irrigation_logs',
      { farmId, plotId, action, limit, offset, cursor },
      async () => {
        const parsedLimit = Math.min(Math.max(Number(limit) || 10, 1), 1000);
        const parsedOffset = Math.max(Number(offset) || 0, 0);
        const whereClauses = [];
        if (farmId) whereClauses.push(['farmId', '==', farmId]);
        if (plotId) whereClauses.push(['plotId', '==', plotId]);
        if (action) whereClauses.push(['action', '==', String(action).trim().toUpperCase()]);

        const useServerSlice = Boolean(firestoreClient.adminDb) && process.env.NODE_ENV !== 'test';
        const [rootPage, exactCount] = await Promise.all([
          firestoreClient.queryPage('irrigation_logs', {
            orderByField: 'timestamp',
            direction: 'desc',
            limit: useServerSlice ? parsedLimit : Math.min(Math.max(parsedLimit + parsedOffset + 50, 100), 1000),
            offset: useServerSlice ? (cursor ? 0 : parsedOffset) : 0,
            startAfterValue: useServerSlice ? cursor : null,
            whereClauses
          }),
          useServerSlice
            ? firestoreClient.countCollection('irrigation_logs', whereClauses).catch(() => null)
            : Promise.resolve(null)
        ]);

        let rootDocs = rootPage?.docs || [];
        let subDocs = [];
        // Only touch legacy subcollections when root collection returned fewer than requested
        if (rootDocs.length < parsedLimit) {
          subDocs = farmId
            ? (await firestoreClient.queryPage(`farms/${farmId}/irrigationLogs`, {
                orderByField: 'timestamp',
                direction: 'desc',
                limit: parsedLimit
              })).docs || []
            : (await firestoreClient.queryCollectionGroup('irrigationLogs', {
                orderByField: 'timestamp',
                direction: 'desc',
                limit: parsedLimit
              })) || [];
        }

        let logs = deduplicateIrrigationLogs(rootDocs, subDocs).map(l => ({
          id: l.id,
          farmId: l.farmId || farmId || null,
          plotId: l.plotId || null,
          valveId: l.valveId || null,
          action: l.action || 'VALVE_ACTUATION',
          durationMinutes: Number(l.durationMinutes) || 0,
          litersDelivered: Number(l.litersDelivered) || 0,
          actor: l.actor || l.operator || l.operatorId || 'SYSTEM',
          reason: l.reason || l.notes || null,
          source: l.source || l.triggeredBy || null,
          timestamp: toIso(l.timestamp || l.createdAt)
        }));

        if (farmId) logs = logs.filter(l => l.farmId === farmId);
        if (plotId) logs = logs.filter(l => l.plotId === plotId);
        if (action) {
          const act = String(action).trim().toUpperCase();
          logs = logs.filter(l => String(l.action || '').toUpperCase() === act);
        }

        logs.sort((a, b) => toMillis(b.timestamp) - toMillis(a.timestamp));

        if (cursor && !useServerSlice) {
          const cursorMs = toMillis(cursor);
          if (cursorMs > 0) logs = logs.filter(l => toMillis(l.timestamp) < cursorMs);
        }

        const page = useServerSlice
          ? logs.slice(0, parsedLimit)
          : logs.slice(parsedOffset, parsedOffset + parsedLimit);
        const total = useServerSlice && exactCount !== null ? Math.max(exactCount, page.length) : logs.length;
        const last = page[page.length - 1];

        return {
          ok: true,
          logs: page,
          data: page,
          count: page.length,
          total,
          limit: parsedLimit,
          offset: parsedOffset,
          hasMore: useServerSlice
            ? (page.length === parsedLimit && parsedOffset + page.length < total)
            : (parsedOffset + page.length < total),
          nextCursor: last ? last.timestamp : null
        };
      },
      { ttlMs: 90 * 1000, forceRefresh }
    );
  }

  async getWaterAccounting({ farmId = null, window = '30d', forceRefresh = false } = {}) {
    return this._cached(
      'water_accounting',
      { farmId, window },
      async () => {
        const whereClauses = farmId ? [['farmId', '==', farmId]] : [];
        const [farmsPage, rootPage, subLogs] = await Promise.all([
          firestoreClient.queryPage('farms', { orderByField: null, limit: 100 }),
          firestoreClient.queryPage('irrigation_logs', {
            orderByField: 'timestamp',
            direction: 'desc',
            limit: 200,
            whereClauses
          }),
          farmId
            ? firestoreClient.queryPage(`farms/${farmId}/irrigationLogs`, { orderByField: 'timestamp', direction: 'desc', limit: 100 }).then(r => r.docs || [])
            : firestoreClient.queryCollectionGroup('irrigationLogs', { orderByField: 'timestamp', direction: 'desc', limit: 100 })
        ]);

        const logs = deduplicateIrrigationLogs(rootPage?.docs || [], subLogs || []);
        return buildWaterAccountingPayload(logs, farmsPage?.docs || [], window, farmId);
      },
      { ttlMs: 2 * 60 * 1000, forceRefresh }
    );
  }

  // =========================================================================
  // 7. SPECTROSCOPY, SOIL & AI SYNERGY
  // =========================================================================

  async listSpectralScans({
    farmId = null,
    plotId = null,
    urgency = null,
    source = null,
    search = null,
    limit = 10,
    offset = 0,
    cursor = null,
    forceRefresh = false
  } = {}) {
    return this._cached(
      'spectral_scans',
      { farmId, plotId, urgency, source, search, limit, offset, cursor },
      async () => {
        const parsedLimit = Math.min(Math.max(Number(limit) || 10, 1), 1000);
        const parsedOffset = Math.max(Number(offset) || 0, 0);
        const hasClientFilters = Boolean(plotId || urgency || source || search);
        const whereClauses = farmId ? [['farmId', '==', farmId]] : [];
        const useServerSlice = Boolean(firestoreClient.adminDb) && !hasClientFilters && process.env.NODE_ENV !== 'test';

        const queryLimit = useServerSlice
          ? parsedLimit
          : Math.min(Math.max(parsedLimit + parsedOffset + 50, 100), 500);

        const [rootPage, exactCount] = await Promise.all([
          firestoreClient.queryPage('spectral_scans', {
            orderByField: 'syncedAt',
            direction: 'desc',
            limit: queryLimit,
            offset: useServerSlice ? (cursor ? 0 : parsedOffset) : 0,
            startAfterValue: useServerSlice ? cursor : null,
            whereClauses
          }),
          useServerSlice
            ? firestoreClient.countCollection('spectral_scans', whereClauses).catch(() => null)
            : Promise.resolve(null)
        ]);

        const rootDocs = rootPage?.docs || [];
        let subScans = [];
        let leafScans = [];
        // Only query legacy subcollections when root doesn't satisfy the page
        if (rootDocs.length < parsedLimit) {
          const subLimit = useServerSlice ? parsedLimit : Math.min(queryLimit, 100);
          [subScans, leafScans] = await Promise.all([
            farmId
              ? firestoreClient.queryPage(`farms/${farmId}/spectralScans`, { orderByField: 'timestamp', direction: 'desc', limit: subLimit }).then(r => r.docs || [])
              : firestoreClient.queryCollectionGroup('spectralScans', { orderByField: 'timestamp', direction: 'desc', limit: subLimit }),
            farmId
              ? firestoreClient.queryPage(`farms/${farmId}/leafScans`, { orderByField: 'scannedAt', direction: 'desc', limit: subLimit }).then(r => r.docs || [])
              : firestoreClient.queryCollectionGroup('leafScans', { orderByField: 'scannedAt', direction: 'desc', limit: subLimit })
          ]);
        }

        let merged = deduplicateSpectralScans(rootDocs, subScans || [], leafScans || [])
          .map(normalizeSpectralSummary);

        if (farmId) merged = merged.filter(s => s.farmId === farmId);
        if (plotId) merged = merged.filter(s => s.plotId === plotId);
        if (urgency) {
          const u = String(urgency).trim().toUpperCase();
          merged = merged.filter(s => String(s.urgency || '').toUpperCase() === u);
        }
        if (source) {
          const src = String(source).trim().toUpperCase();
          merged = merged.filter(s => String(s.source || '').toUpperCase() === src);
        }
        if (search) {
          const q = String(search).trim().toLowerCase();
          merged = merged.filter(s =>
            String(s.id || '').toLowerCase().includes(q) ||
            String(s.crop || '').toLowerCase().includes(q) ||
            String(s.plantName || '').toLowerCase().includes(q) ||
            String(s.plantNumber || '').toLowerCase().includes(q) ||
            String(s.plotId || '').toLowerCase().includes(q) ||
            String(s.deviceSerial || '').toLowerCase().includes(q)
          );
        }

        merged.sort((a, b) => toMillis(b.scannedAt || b.syncedAt) - toMillis(a.scannedAt || a.syncedAt));

        if (cursor && !useServerSlice) {
          const cMs = toMillis(cursor);
          if (cMs > 0) merged = merged.filter(s => toMillis(s.scannedAt || s.syncedAt) < cMs);
        }

        const page = useServerSlice
          ? merged.slice(0, parsedLimit)
          : merged.slice(parsedOffset, parsedOffset + parsedLimit);
        const total = useServerSlice && exactCount !== null ? Math.max(exactCount, page.length) : merged.length;
        const last = page[page.length - 1];

        return {
          ok: true,
          scans: page,
          data: page,
          count: page.length,
          total,
          limit: parsedLimit,
          offset: parsedOffset,
          hasMore: useServerSlice
            ? (page.length === parsedLimit && parsedOffset + page.length < total)
            : (parsedOffset + page.length < total),
          nextCursor: last ? (last.syncedAt || last.scannedAt) : null
        };
      },
      { ttlMs: 2 * 60 * 1000, forceRefresh }
    );
  }

  async getSpectralScanDetail(scanId, farmId = null) {
    if (!scanId) throw createHttpError('scanId is required.', 400);

    let doc = null;
    if (farmId) {
      doc = await firestoreClient.getSpectralScan(farmId, scanId);
      if (!doc) doc = await firestoreClient.getDoc(`farms/${farmId}/leafScans/${scanId}`);
    }
    if (!doc) {
      doc = await firestoreClient.getDoc(`spectral_scans/${scanId}`);
      if (doc && doc.farmId) {
        const subDoc = await firestoreClient.getSpectralScan(doc.farmId, scanId);
        if (subDoc) doc = { ...doc, ...subDoc };
      }
    }
    if (!doc) {
      const subMatches = await firestoreClient.queryCollectionGroup('spectralScans', {
        whereClauses: [['scanId', '==', scanId]],
        limit: 1
      });
      if (subMatches[0]) {
        doc = await firestoreClient.getSpectralScan(subMatches[0].farmId, scanId) || subMatches[0];
      }
    }
    if (!doc) {
      const leafAll = await firestoreClient.queryCollectionGroup('leafScans', { limit: 200 });
      doc = leafAll.find(l => l.id === scanId) || null;
    }

    if (!doc) return { ok: true, scan: null };

    const summary = normalizeSpectralSummary(doc);
    const raw18Ch = doc.rawData?.channelCounts || doc.rawCounts || null;
    const reflectance76 = doc.rawReflectance || doc.rawIntensities || doc.rawData?.intensities || doc.rawSpectrumPreview || null;

    return {
      ok: true,
      scan: {
        ...summary,
        raw18Ch: Array.isArray(raw18Ch) ? raw18Ch : null,
        reflectance76: Array.isArray(reflectance76) ? reflectance76 : null,
        envSnapshot: doc.rawData?.environmental || doc.environmental || null
      }
    };
  }

  async listSoilScans({ farmId = null, plotId = null, limit = 10, offset = 0, cursor = null, forceRefresh = false } = {}) {
    return this._cached(
      'soil_scans',
      { farmId, plotId, limit, offset, cursor },
      async () => {
        const parsedLimit = Math.min(Math.max(Number(limit) || 10, 1), 500);
        const parsedOffset = Math.max(Number(offset) || 0, 0);
        const whereClauses = [];
        if (farmId) whereClauses.push(['farmId', '==', farmId]);
        if (plotId) whereClauses.push(['plotId', '==', plotId]);

        const useServerSlice = Boolean(firestoreClient.adminDb) && process.env.NODE_ENV !== 'test';
        const [pageRes, exactCount] = await Promise.all([
          firestoreClient.queryPage('soil_scans', {
            orderByField: 'timestamp',
            direction: 'desc',
            limit: useServerSlice ? parsedLimit : Math.min(Math.max(parsedLimit + parsedOffset + 50, 100), 500),
            offset: useServerSlice ? (cursor ? 0 : parsedOffset) : 0,
            startAfterValue: useServerSlice ? cursor : null,
            whereClauses
          }),
          useServerSlice
            ? firestoreClient.countCollection('soil_scans', whereClauses).catch(() => null)
            : Promise.resolve(null)
        ]);

        let scans = (pageRes?.docs || []).map(s => ({
          id: s.id,
          farmId: s.farmId || null,
          plotId: s.plotId || s.fieldId || null,
          deviceId: s.deviceId || null,
          depthCm: numOrNull(s.depthCm),
          moistureVwc: numOrNull(s.measurements?.moisture ?? s.moisture),
          soilTempC: numOrNull(s.measurements?.temperature ?? s.temperature),
          ecUsCm: numOrNull(s.measurements?.ec ?? s.ec),
          ph: numOrNull(s.measurements?.ph ?? s.ph),
          nitrogen: numOrNull(s.measurements?.nitrogen ?? s.nitrogen),
          phosphorus: numOrNull(s.measurements?.phosphorus ?? s.phosphorus),
          potassium: numOrNull(s.measurements?.potassium ?? s.potassium),
          source: s.sourceMode || s.source || s.connectionMode || 'UNKNOWN',
          timestamp: toIso(s.timestamp || s.createdAt)
        }));

        if (farmId) scans = scans.filter(s => s.farmId === farmId);
        if (plotId) scans = scans.filter(s => s.plotId === plotId);

        scans.sort((a, b) => toMillis(b.timestamp) - toMillis(a.timestamp));

        if (cursor && !useServerSlice) {
          const cMs = toMillis(cursor);
          if (cMs > 0) scans = scans.filter(s => toMillis(s.timestamp) < cMs);
        }

        const page = useServerSlice
          ? scans.slice(0, parsedLimit)
          : scans.slice(parsedOffset, parsedOffset + parsedLimit);
        const total = useServerSlice && exactCount !== null ? exactCount : scans.length;
        const last = page[page.length - 1];

        return {
          ok: true,
          scans: page,
          data: page,
          count: page.length,
          total,
          limit: parsedLimit,
          offset: parsedOffset,
          hasMore: useServerSlice
            ? (page.length === parsedLimit && parsedOffset + page.length < total)
            : (parsedOffset + page.length < total),
          nextCursor: last ? last.timestamp : null
        };
      },
      { ttlMs: 2 * 60 * 1000, forceRefresh }
    );
  }

  async getCalibrationHealth({
    farmId = null,
    spectralDocs = null,
    peripheralsRaw = null,
    settingsRes = null
  } = {}) {
    const [spectralPage, fetchedPeripherals, resolvedSettings] = await Promise.all([
      spectralDocs !== null
        ? Promise.resolve({ docs: spectralDocs })
        : firestoreClient.queryPage('spectral_scans', { orderByField: 'syncedAt', direction: 'desc', limit: 500 }),
      peripheralsRaw !== null
        ? Promise.resolve(peripheralsRaw)
        : firestoreClient.getCollection('peripherals'),
      settingsRes !== null
        ? Promise.resolve(settingsRes)
        : this.getSettings()
    ]);

    const maxAgeDays = Number(resolvedSettings.settings?.calibrationMaxAgeDays) || 7;
    const bySerial = new Map();

    for (const p of (fetchedPeripherals || [])) {
      if (farmId && p.farmId && p.farmId !== farmId) continue;
      if (!String(p.type || '').toUpperCase().includes('SPECTRO')) continue;
      const serial = p.serial || p.deviceId || p.id;
      bySerial.set(serial, {
        deviceSerial: serial,
        model: p.model || 'VIS-NIR MicroSpec',
        firmwareVersion: p.firmwareVersion || null,
        totalScans: Number(p.totalScans) || 0,
        lastCalibratedAt: toIso(p.lastCalibratedAt || p.calibrationTimestamp),
        saturatedCount: Number(p.saturatedCount) || 0,
        darkCurrent: numOrNull(p.darkCurrent),
        whiteReference: numOrNull(p.whiteReference)
      });
    }

    for (const s of (spectralPage?.docs || [])) {
      if (farmId && (s.farmId || s.location?.farmId) !== farmId) continue;
      const serial = s.deviceId || s.deviceSerial || s.metadata?.deviceSerial || s.hardwareLink || 'UNIDENTIFIED_SPECTROMETER';
      const entry = bySerial.get(serial) || {
        deviceSerial: serial,
        model: s.metadata?.sensorModel || s.sensorModel || 'VIS-NIR MicroSpec',
        firmwareVersion: s.firmwareVersion || s.metadata?.firmwareVersion || null,
        totalScans: 0,
        lastCalibratedAt: null,
        saturatedCount: 0,
        darkCurrent: null,
        whiteReference: null
      };

      entry.totalScans += 1;
      if (!entry.firmwareVersion && (s.firmwareVersion || s.metadata?.firmwareVersion)) {
        entry.firmwareVersion = s.firmwareVersion || s.metadata?.firmwareVersion;
      }

      const calObj = s.calibrationRef || s.calibrationReference;
      const calTs = toIso(calObj?.calibratedAt || calObj?.calibrationTimestamp);
      if (calTs && (!entry.lastCalibratedAt || toMillis(calTs) > toMillis(entry.lastCalibratedAt))) {
        entry.lastCalibratedAt = calTs;
        entry.darkCurrent = numOrNull(calObj?.darkCurrent);
        entry.whiteReference = numOrNull(calObj?.whiteReference);
      }

      const intensities = s.rawReflectance || s.rawIntensities || s.rawData?.intensities;
      if (Array.isArray(intensities) && intensities.some(v => Number(v) >= 0.999)) {
        entry.saturatedCount += 1;
      }

      bySerial.set(serial, entry);
    }

    const nowMs = Date.now();
    const devices = Array.from(bySerial.values()).map(d => {
      const ageDays = d.lastCalibratedAt
        ? Number(((nowMs - toMillis(d.lastCalibratedAt)) / (24 * 60 * 60 * 1000)).toFixed(1))
        : null;

      let status = 'UNKNOWN';
      if (ageDays !== null) {
        if (ageDays > maxAgeDays) status = 'STALE_CALIBRATION';
        else if ((d.darkCurrent !== null && d.darkCurrent > 0.08) || (d.whiteReference !== null && d.whiteReference < 0.85)) {
          status = 'DRIFT_WARNING';
        } else {
          status = 'CALIBRATED';
        }
      }

      return {
        deviceSerial: d.deviceSerial,
        model: d.model,
        firmwareVersion: d.firmwareVersion,
        totalScans: d.totalScans,
        lastCalibratedAt: d.lastCalibratedAt,
        ageDays,
        saturatedCount: d.saturatedCount,
        status
      };
    });

    devices.sort((a, b) => toMillis(b.lastCalibratedAt) - toMillis(a.lastCalibratedAt));
    return { ok: true, devices, data: devices, count: devices.length };
  }

  async listRecommendations({ farmId = null, status = null, limit = null, offset = 0, forceRefresh = false } = {}) {
    const cachedRes = await this._cached('recommendations', { farmId, status }, async () => ({
      list: await this._loadRecommendations({ farmId, status })
    }), { ttlMs: 60 * 1000, forceRefresh });
    return this._pageOf('recommendations', cachedRes.list || [], { limit, offset });
  }

  async _loadRecommendations({ farmId = null, status = null } = {}) {
    const raw = farmId
      ? (await firestoreClient.getCollection(`farms/${farmId}/actionRecommendations`)) || []
      : await firestoreClient.queryCollectionGroup('actionRecommendations', { limit: 500 });

    let recs = raw.map(r => ({
      id: r.id || r.recId,
      farmId: r.farmId || farmId || null,
      plotId: r.plotId || null,
      crop: r.crop || null,
      urgency: r.severity || r.urgency || null,
      status: String(r.status || 'PENDING').toUpperCase(),
      triggerReason: r.triggerReason || r.description || r.title || null,
      suggestedAction: r.suggestedAction || r.recommendedAction || null,
      proposedDurationMin: numOrNull(r.suggestedDurationMinutes ?? r.recommendedDurationMin),
      estimatedLiters: numOrNull(r.waterVolumeLiters ?? r.estimatedLiters),
      nitrogenKgHa: numOrNull(r.nitrogenPrescriptionKg ?? r.nitrogenKgHa),
      createdAt: toIso(r.generatedAt || r.createdAt),
      resolvedAt: toIso(r.resolvedAt),
      resolvedBy: r.resolvedBy || null,
      resolutionNote: r.resolutionNote || null
    }));

    if (status) {
      const target = String(status).trim().toUpperCase();
      recs = recs.filter(r => r.status === target);
    }

    recs.sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
    return recs;
  }

  async resolveRecommendation(recId, { farmId = null, action = 'approve', note = null, executeValve = false } = {}, actor = 'superadmin_console') {
    if (!recId) throw createHttpError('recId is required.', 400);

    let targetFarmId = farmId;
    let existing = targetFarmId
      ? await firestoreClient.getDoc(`farms/${targetFarmId}/actionRecommendations/${recId}`)
      : null;

    if (!existing) {
      const all = await firestoreClient.queryCollectionGroup('actionRecommendations', { limit: 1000 });
      const found = all.find(r => r.id === recId || r.recId === recId);
      if (found) {
        existing = found;
        targetFarmId = found.farmId;
      }
    }

    if (!existing || !targetFarmId) {
      throw createHttpError(`Recommendation '${recId}' not found.`, 404);
    }

    const act = String(action).trim().toLowerCase();
    const nextStatus = act === 'dismiss' || act === 'dismissed'
      ? 'DISMISSED'
      : (executeValve ? 'EXECUTED' : 'APPROVED');

    const now = new Date().toISOString();
    const actorInfo = normalizeActor(actor);

    let valveResult = null;
    if (nextStatus === 'EXECUTED' && existing.plotId) {
      const dur = Number(existing.suggestedDurationMinutes ?? existing.recommendedDurationMin) || 20;
      valveResult = await this.actuatePlotValve({
        farmId: targetFarmId,
        plotId: existing.plotId,
        action: existing.suggestedAction === 'CLOSE' ? 'CLOSE' : 'OPEN',
        durationMinutes: dur,
        reason: note || `Executed from AI recommendation ${recId}`,
        actor
      });
    }

    const patch = {
      status: nextStatus,
      resolvedBy: actorInfo.actorLabel,
      resolvedAt: now,
      resolutionNote: note || null,
      updatedAt: now
    };
    await firestoreClient.setDocument(`farms/${targetFarmId}/actionRecommendations/${recId}`, patch, { merge: true });

    await this.writeAuditLog({
      category: 'AI_SYNERGY',
      severity: 'INFO',
      action: `Recommendation '${recId}' marked ${nextStatus}`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      farmId: targetFarmId,
      targetId: recId,
      oldState: { status: existing.status },
      newState: { status: nextStatus },
      reason: note
    });

    return {
      ok: true,
      recommendation: { ...existing, ...patch, id: recId, farmId: targetFarmId },
      ...(valveResult ? { valveResult } : {})
    };
  }

  // =========================================================================
  // 8. HYDRAULIC SAFETY & EMERGENCY KILLSWITCH
  // =========================================================================

  async triggerEmergencyKillswitch({ farmId = null, reason = 'SuperAdmin Emergency Hydraulic Killswitch', actor = 'superadmin_console' } = {}) {
    const now = new Date().toISOString();
    const actorInfo = normalizeActor(actor);

    const [plots, schedules] = await Promise.all([
      farmId
        ? firestoreClient.getCollection(`farms/${farmId}/plots`)
        : firestoreClient.queryCollectionGroup('plots', { limit: 2000 }),
      firestoreClient.getCollection('irrigation_schedules')
    ]);

    const targetPlots = (plots || []).map(p => ({ ...p, farmId: p.farmId || farmId }));
    const affectedFarms = new Set();
    const closedValves = [];

    for (const plot of targetPlots) {
      if (!plot.farmId) continue;
      affectedFarms.add(plot.farmId);
      const prevValve = plot.valve || {};
      const prevState = String(prevValve.state || plot.valveStatus || 'CLOSED').toUpperCase();
      const commandNonce = (Number(prevValve.commandNonce) || 0) + 1;

      const updatedValve = {
        ...prevValve,
        id: prevValve.id || plot.valveId || `G${plot.plotNumber || 1}`,
        state: 'CLOSED',
        desiredState: 'CLOSED',
        pulseVoltage: -12,
        timerEnd: null,
        commandNonce,
        lastActuatedAt: now
      };

      await firestoreClient.setDocument(`farms/${plot.farmId}/plots/${plot.id}`, {
        valve: updatedValve,
        valveStatus: 'CLOSED',
        lastActuation: now,
        updatedAt: now
      }, { merge: true });

      const logId = secureId('kill_irr');
      const logEntry = {
        id: logId,
        logId,
        farmId: plot.farmId,
        plotId: plot.id,
        valveId: updatedValve.id,
        action: 'EMERGENCY_SHUTOFF',
        state: 'CLOSED',
        durationMinutes: 0,
        litersDelivered: 0,
        triggeredBy: 'EMERGENCY',
        source: 'EMERGENCY_KILLSWITCH',
        actor: actorInfo.actorLabel,
        operatorId: actorInfo.actorUid || actorInfo.actorLabel,
        reason,
        timestamp: now
      };
      await Promise.all([
        firestoreClient.setDocument(`irrigation_logs/${logId}`, logEntry, { merge: false }),
        firestoreClient.setDocument(`farms/${plot.farmId}/irrigationLogs/${logId}`, logEntry, { merge: false })
      ]);

      closedValves.push({
        farmId: plot.farmId,
        plotId: plot.id,
        gateId: updatedValve.id,
        priorState: prevState,
        newState: 'CLOSED'
      });

      if (updatedValve.deviceId && deviceWsManager.isDeviceOnline(updatedValve.deviceId)) {
        valveCommandService.createCommand({
          farmId: plot.farmId,
          plotId: plot.id,
          deviceId: updatedValve.deviceId,
          valveId: updatedValve.id,
          action: 'OFF',
          requestedState: 'CLOSED',
          nonce: commandNonce,
          actor: actorInfo.actorLabel
        }).then(({ commandId, command }) => {
          return valveCommandService.publish(updatedValve.deviceId, {
            commandId,
            deviceId: updatedValve.deviceId,
            valveId: updatedValve.id,
            action: 'OFF',
            desiredState: 'CLOSED',
            issuedAt: command.issuedAt,
            expiresAt: command.expiresAt,
            nonce: commandNonce
          });
        }).catch(() => {});
      }

      this.emitEvent('valve_ack', {
        farmId: plot.farmId,
        plotId: plot.id,
        deviceId: updatedValve.deviceId || null,
        state: 'CLOSED',
        desiredState: 'CLOSED',
        executionStatus: 'CONFIRMED',
        ts: now
      });
    }

    // Also broadcast EMERGENCY OFF to any online device not yet caught via plot doc lookup
    const closedDeviceIds = new Set(targetPlots.map(p => p.valve?.deviceId).filter(Boolean));
    for (const onlineDevId of deviceWsManager.getConnectedDeviceIds()) {
      if (!closedDeviceIds.has(onlineDevId)) {
        const cmdId = `CMD_KILL_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
        deviceWsManager.sendCommand(onlineDevId, {
          type: 'VALVE_COMMAND',
          command_id: cmdId,
          device_id: onlineDevId,
          action: 'OFF',
          state: 'CLOSED',
          issued_at: now,
          expires_at: new Date(Date.now() + 60000).toISOString(),
          nonce: Date.now()
        }).catch(() => {});
      }
    }

    // Disable active irrigation schedules in scope
    let disabledSchedulesCount = 0;
    for (const s of (schedules || [])) {
      if (s.enabled !== false && (!farmId || s.farmId === farmId)) {
        await firestoreClient.setDocument(`irrigation_schedules/${s.id}`, {
          enabled: false,
          disabledReason: 'EMERGENCY_KILLSWITCH',
          updatedAt: now
        }, { merge: true });
        disabledSchedulesCount++;
      }
    }

    // Sync enterpriseStore & centralStorage
    if (!farmId || farmId === 'farm-valley-1') {
      const storeClosedValves = [];
      enterpriseStore.lastKillswitchTimestamp = now;
      for (const p of enterpriseStore.plots) {
        const prevState = String(p.valve?.state || 'CLOSED').toUpperCase();
        p.valve.state = 'CLOSED';
        p.valve.pulseVoltage = -12;
        p.valve.timerEnd = null;
        p.valve.lastActuatedAt = now;
        storeClosedValves.push({
          farmId: 'farm-valley-1',
          plotId: p.id,
          gateId: p.valve?.id || `G${p.plotNumber || 1}`,
          priorState: prevState,
          newState: 'CLOSED'
        });
      }
      // Edge resilience: when Cloud Firestore has no plots in scope (offline, quota-exhausted, or unseeded), surface closed edge valves
      if (closedValves.length === 0 && storeClosedValves.length > 0) {
        affectedFarms.add('farm-valley-1');
        closedValves.push(...storeClosedValves);
      }
    }
    if (!farmId) {
      centralStorage.emergencyStop(actorInfo.actorLabel, reason);
    }

    const incidentRes = await this.createSafetyIncident({
      severity: 'CRITICAL',
      type: 'EMERGENCY_KILLSWITCH',
      farmId: farmId || 'ALL_FARMS',
      message: `${reason} (${closedValves.length} valves closed, ${disabledSchedulesCount} schedules disabled)`,
      closedValvesCount: closedValves.length,
      disabledSchedulesCount,
      triggeredBy: actorInfo.actorLabel
    }, actor);

    await this.writeAuditLog({
      category: 'KILLSWITCH',
      severity: 'CRITICAL',
      action: 'EMERGENCY HYDRAULIC KILLSWITCH TRIGGERED',
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      farmId: farmId || 'ALL_FARMS',
      targetId: incidentRes.incident.id,
      oldState: null,
      newState: {
        closedValvesCount: closedValves.length,
        disabledSchedulesCount,
        affectedFarmsCount: affectedFarms.size
      },
      reason
    });

    this.emitInvalidation('safety', farmId, 'emergency_killswitch');

    return {
      ok: true,
      action: 'EMERGENCY_KILLSWITCH',
      farmId: farmId || 'ALL_FARMS',
      affectedFarmsCount: affectedFarms.size,
      closedValvesCount: closedValves.length,
      disabledSchedulesCount,
      incidentId: incidentRes.incident.id,
      incident: incidentRes.incident,
      valves: closedValves,
      timestamp: now
    };
  }

  async listSafetyIncidents({ status = null, severity = null, farmId = null, limit = 10, offset = 0, cursor = null, forceRefresh = false } = {}) {
    return this._cached(
      'safety_incidents',
      { status, severity, farmId, limit, offset, cursor },
      async () => {
        const parsedLimit = Math.min(Math.max(Number(limit) || 10, 1), 200);
        const parsedOffset = Math.max(Number(offset) || 0, 0);
        const whereClauses = [];
        if (status) whereClauses.push(['status', '==', String(status).trim().toUpperCase()]);
        if (severity) whereClauses.push(['severity', '==', String(severity).trim().toUpperCase()]);

        // farmId matches exact farm OR 'ALL_FARMS', so keep farm filter in-memory when set
        const useServerSlice = Boolean(firestoreClient.adminDb) && !farmId && process.env.NODE_ENV !== 'test';
        const [pageRes, exactCount] = await Promise.all([
          firestoreClient.queryPage('safety_incidents', {
            orderByField: 'createdAt',
            direction: 'desc',
            limit: useServerSlice ? parsedLimit : Math.min(Math.max(parsedLimit + parsedOffset + 50, 100), 500),
            offset: useServerSlice ? (cursor ? 0 : parsedOffset) : 0,
            startAfterValue: useServerSlice ? cursor : null,
            whereClauses
          }),
          useServerSlice
            ? firestoreClient.countCollection('safety_incidents', whereClauses).catch(() => null)
            : Promise.resolve(null)
        ]);

        const raw = pageRes?.docs || [];
        let list = raw.map(i => ({
          id: i.id,
          severity: String(i.severity || 'HIGH').toUpperCase(),
          type: i.type || 'HYDRAULIC_ALERT',
          farmId: i.farmId || null,
          plotId: i.plotId || null,
          deviceId: i.deviceId || null,
          message: i.message || i.reason || null,
          status: String(i.status || 'OPEN').toUpperCase(),
          createdAt: toIso(i.createdAt),
          acknowledgedBy: i.acknowledgedBy || null,
          acknowledgedAt: toIso(i.acknowledgedAt),
          ackNote: i.ackNote || null,
          resolvedBy: i.resolvedBy || null,
          resolvedAt: toIso(i.resolvedAt),
          resolutionNote: i.resolutionNote || null
        }));

        if (status) {
          const st = String(status).trim().toUpperCase();
          list = list.filter(i => i.status === st);
        }
        if (severity) {
          const sev = String(severity).trim().toUpperCase();
          list = list.filter(i => i.severity === sev);
        }
        if (farmId) {
          list = list.filter(i => i.farmId === farmId || i.farmId === 'ALL_FARMS');
        }

        list.sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));
        const pageItems = useServerSlice
          ? list.slice(0, parsedLimit)
          : list.slice(parsedOffset, parsedOffset + parsedLimit);
        const total = useServerSlice && exactCount !== null ? exactCount : list.length;
        const last = pageItems[pageItems.length - 1];

        return {
          ok: true,
          incidents: pageItems,
          data: pageItems,
          count: pageItems.length,
          total,
          limit: parsedLimit,
          offset: parsedOffset,
          hasMore: useServerSlice
            ? (pageItems.length === parsedLimit && parsedOffset + pageItems.length < total)
            : (parsedOffset + pageItems.length < total),
          nextCursor: last ? last.createdAt : null
        };
      },
      { ttlMs: 90 * 1000, forceRefresh }
    );
  }

  async createSafetyIncident(data = {}, actor = 'SYSTEM') {
    const id = data.id || secureId('inc');
    const now = new Date().toISOString();
    const actorInfo = normalizeActor(actor);

    const doc = {
      id,
      severity: String(data.severity || 'HIGH').toUpperCase(),
      type: data.type || 'HYDRAULIC_ANOMALY',
      farmId: data.farmId || null,
      plotId: data.plotId || null,
      deviceId: data.deviceId || null,
      message: data.message || data.reason || 'Safety threshold triggered',
      status: String(data.status || 'OPEN').toUpperCase(),
      triggeredBy: data.triggeredBy || actorInfo.actorLabel,
      closedValvesCount: numOrNull(data.closedValvesCount),
      disabledSchedulesCount: numOrNull(data.disabledSchedulesCount),
      createdAt: now,
      updatedAt: now,
      acknowledgedBy: null,
      acknowledgedAt: null,
      resolvedBy: null,
      resolvedAt: null,
      resolutionNote: null
    };

    await firestoreClient.setDocument(`safety_incidents/${id}`, doc, { merge: false });
    this.emitEvent('safety_incident', doc);
    return { ok: true, incident: doc };
  }

  async acknowledgeIncident(id, note = null, actor = 'superadmin_console') {
    const existing = await firestoreClient.getDoc(`safety_incidents/${id}`);
    if (!existing) throw createHttpError(`Safety incident '${id}' not found.`, 404);

    const now = new Date().toISOString();
    const actorInfo = normalizeActor(actor);
    const patch = {
      status: 'ACKNOWLEDGED',
      acknowledgedBy: actorInfo.actorLabel,
      acknowledgedAt: now,
      ackNote: note || null,
      updatedAt: now
    };

    await firestoreClient.setDocument(`safety_incidents/${id}`, patch, { merge: true });
    const updated = { ...existing, ...patch, id };

    await this.writeAuditLog({
      category: 'SAFETY_INCIDENT',
      severity: 'INFO',
      action: `Acknowledged safety incident '${id}'`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      farmId: updated.farmId || null,
      targetId: id,
      oldState: { status: existing.status },
      newState: { status: 'ACKNOWLEDGED' },
      reason: note
    });

    this.emitEvent('safety_incident', updated);
    return { ok: true, incident: updated };
  }

  async resolveIncident(id, resolutionNote = null, actor = 'superadmin_console') {
    const existing = await firestoreClient.getDoc(`safety_incidents/${id}`);
    if (!existing) throw createHttpError(`Safety incident '${id}' not found.`, 404);

    const now = new Date().toISOString();
    const actorInfo = normalizeActor(actor);
    const patch = {
      status: 'RESOLVED',
      resolvedBy: actorInfo.actorLabel,
      resolvedAt: now,
      resolutionNote: resolutionNote || 'Resolved by superadmin',
      updatedAt: now
    };

    await firestoreClient.setDocument(`safety_incidents/${id}`, patch, { merge: true });
    const updated = { ...existing, ...patch, id };

    await this.writeAuditLog({
      category: 'SAFETY_INCIDENT',
      severity: 'INFO',
      action: `Resolved safety incident '${id}'`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      farmId: updated.farmId || null,
      targetId: id,
      oldState: { status: existing.status },
      newState: { status: 'RESOLVED' },
      reason: patch.resolutionNote
    });

    this.emitEvent('safety_incident', updated);
    this.emitInvalidation('safety', updated.farmId || null, 'incident_resolved');
    return { ok: true, incident: updated };
  }

  // =========================================================================
  // 9. COMMERCIAL (PLANS, SUBSCRIPTIONS, QUOTAS, SUPPORT TICKETS)
  // =========================================================================

  async listPlans() {
    const raw = (await firestoreClient.getCollection('subscription_plans')) || [];
    const plans = raw.map(p => ({
      id: p.id,
      name: p.name || p.id,
      code: p.code || p.id,
      monthlyPriceUsd: numOrNull(p.monthlyPriceUsd),
      annualPriceUsd: numOrNull(p.annualPriceUsd),
      maxZones: numOrNull(p.maxZones ?? p.maxPlots),
      maxDevices: numOrNull(p.maxDevices),
      maxMonthlyScans: numOrNull(p.maxMonthlyScans),
      maxUsers: numOrNull(p.maxUsers),
      otaEnabled: Boolean(p.otaEnabled),
      aiSynergyEnabled: Boolean(p.aiSynergyEnabled),
      status: p.status || (p.active === false ? 'archived' : 'active'),
      createdAt: toIso(p.createdAt),
      updatedAt: toIso(p.updatedAt)
    })).sort((a, b) => (a.monthlyPriceUsd ?? 0) - (b.monthlyPriceUsd ?? 0));

    return { ok: true, plans, data: plans, count: plans.length, total: plans.length };
  }

  async createPlan(data = {}, actor = 'superadmin_console') {
    if (!data.name) throw createHttpError("Plan 'name' is required.", 400);
    const id = data.id ? String(data.id).trim() : secureId('plan');
    const now = new Date().toISOString();

    const doc = {
      id,
      name: String(data.name).trim(),
      code: data.code || id,
      monthlyPriceUsd: numOrNull(data.monthlyPriceUsd) ?? 0,
      annualPriceUsd: numOrNull(data.annualPriceUsd),
      maxZones: numOrNull(data.maxZones ?? data.maxPlots),
      maxDevices: numOrNull(data.maxDevices),
      maxMonthlyScans: numOrNull(data.maxMonthlyScans),
      maxUsers: numOrNull(data.maxUsers),
      otaEnabled: Boolean(data.otaEnabled),
      aiSynergyEnabled: Boolean(data.aiSynergyEnabled),
      status: data.status || 'active',
      createdAt: now,
      updatedAt: now
    };

    await firestoreClient.setDocument(`subscription_plans/${id}`, doc, { merge: false });
    const actorInfo = normalizeActor(actor);
    await this.writeAuditLog({
      category: 'COMMERCIAL',
      severity: 'INFO',
      action: `Created subscription plan '${doc.name}'`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      targetId: id,
      newState: doc
    });
    return { ok: true, plan: doc };
  }

  async updatePlan(id, updates = {}, actor = 'superadmin_console') {
    const existing = await firestoreClient.getDoc(`subscription_plans/${id}`);
    if (!existing) throw createHttpError(`Subscription plan '${id}' not found.`, 404);

    const now = new Date().toISOString();
    const numericKeys = ['monthlyPriceUsd', 'annualPriceUsd', 'maxZones', 'maxDevices', 'maxMonthlyScans', 'maxUsers'];
    const allowed = ['name', 'code', 'otaEnabled', 'aiSynergyEnabled', 'status', ...numericKeys];
    const patch = { updatedAt: now };

    for (const key of allowed) {
      if (updates[key] !== undefined) {
        patch[key] = numericKeys.includes(key) ? numOrNull(updates[key]) : updates[key];
      }
    }
    if (updates.maxPlots !== undefined && updates.maxZones === undefined) {
      patch.maxZones = numOrNull(updates.maxPlots);
    }

    await firestoreClient.setDocument(`subscription_plans/${id}`, patch, { merge: true });
    const updated = { ...existing, ...patch, id };

    const actorInfo = normalizeActor(actor);
    await this.writeAuditLog({
      category: 'COMMERCIAL',
      severity: 'INFO',
      action: `Updated subscription plan '${updated.name || id}'`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      targetId: id,
      oldState: existing,
      newState: patch
    });
    return { ok: true, plan: updated };
  }

  async listSubscriptions({ status = null, search = null, limit = null, offset = 0, forceRefresh = false } = {}) {
    const cachedRes = await this._cached('subscriptions', { status, search }, async () => ({
      list: await this._loadSubscriptions({ status, search })
    }), { ttlMs: 60 * 1000, forceRefresh });
    const result = this._pageOf('subscriptions', cachedRes.list || [], { limit, offset });

    // Resolve farm display names only for the rows on this page (instead of
    // reading the whole farms collection on every call).
    const missing = [...new Set(result.subscriptions.filter(s => s.farmName === s.farmId).map(s => s.farmId))];
    if (missing.length) {
      const farms = await Promise.all(missing.map(id => firestoreClient.getDoc(`farms/${id}`).catch(() => null)));
      const names = new Map();
      farms.forEach((f, i) => { if (f?.name) names.set(missing[i], f.name); });
      const page = result.subscriptions.map(s => (names.has(s.farmId) ? { ...s, farmName: names.get(s.farmId) } : s));
      result.subscriptions = page;
      result.data = page;
    }
    return result;
  }

  async _loadSubscriptions({ status = null, search = null } = {}) {
    const subsRaw = await firestoreClient.getCollection('subscriptions');
    const farmMap = new Map();

    let list = (subsRaw || []).map(s => ({
      id: s.id,
      farmId: s.farmId || s.id,
      farmName: s.farmName || farmMap.get(s.farmId || s.id) || s.farmId || s.id,
      planId: s.planId || null,
      planName: s.planName || null,
      status: String(s.status || 'active').toLowerCase(),
      billingProvider: s.billingProvider || null,
      externalCustomerId: s.externalCustomerId || null,
      currentPeriodEnd: toIso(s.currentPeriodEnd),
      mrrCents: numOrNull(s.mrrCents),
      quotaOverride: s.quotaOverride || null,
      updatedAt: toIso(s.updatedAt || s.createdAt)
    }));

    if (status) {
      const st = String(status).trim().toLowerCase();
      list = list.filter(s => s.status === st);
    }
    if (search) {
      const q = String(search).trim().toLowerCase();
      list = list.filter(s =>
        String(s.farmId || '').toLowerCase().includes(q) ||
        String(s.farmName || '').toLowerCase().includes(q) ||
        String(s.planName || '').toLowerCase().includes(q)
      );
    }

    list.sort((a, b) => toMillis(b.updatedAt) - toMillis(a.updatedAt));
    return list;
  }

  async upsertSubscription(farmId, data = {}, actor = 'superadmin_console') {
    if (!farmId) throw createHttpError('farmId is required.', 400);

    const [existing, farmDoc, planDoc] = await Promise.all([
      firestoreClient.getDoc(`subscriptions/${farmId}`),
      firestoreClient.getDoc(`farms/${farmId}`),
      data.planId ? firestoreClient.getDoc(`subscription_plans/${data.planId}`) : Promise.resolve(null)
    ]);

    if (data.planId && !planDoc) {
      throw createHttpError(`Subscription plan '${data.planId}' not found.`, 404);
    }

    const now = new Date().toISOString();
    const doc = {
      id: farmId,
      farmId,
      farmName: data.farmName || farmDoc?.name || existing?.farmName || farmId,
      planId: data.planId ?? existing?.planId ?? null,
      planName: data.planName || planDoc?.name || existing?.planName || null,
      status: String(data.status || existing?.status || 'active').toLowerCase(),
      billingProvider: data.billingProvider ?? existing?.billingProvider ?? null,
      externalCustomerId: data.externalCustomerId ?? existing?.externalCustomerId ?? null,
      currentPeriodEnd: toIso(data.currentPeriodEnd ?? existing?.currentPeriodEnd),
      mrrCents: numOrNull(data.mrrCents ?? (planDoc ? Math.round((planDoc.monthlyPriceUsd || 0) * 100) : existing?.mrrCents)),
      quotaOverride: data.quotaOverride !== undefined ? data.quotaOverride : (existing?.quotaOverride || null),
      createdAt: existing?.createdAt || now,
      updatedAt: now
    };

    await firestoreClient.setDocument(`subscriptions/${farmId}`, doc, { merge: true });
    const actorInfo = normalizeActor(actor);
    await this.writeAuditLog({
      category: 'COMMERCIAL',
      severity: 'INFO',
      action: `Upserted subscription for farm '${farmId}'`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      farmId,
      targetId: farmId,
      oldState: existing || null,
      newState: doc
    });
    return { ok: true, subscription: doc };
  }

  async getTenantQuotas({ farmId = null } = {}) {
    const [farmsRaw, subsRaw, plansRaw, plotsRaw, devicesRaw, usersRaw, scansPage] = await Promise.all([
      firestoreClient.getCollection('farms'),
      firestoreClient.getCollection('subscriptions'),
      firestoreClient.getCollection('subscription_plans'),
      farmId ? firestoreClient.getCollection(`farms/${farmId}/plots`) : firestoreClient.queryCollectionGroup('plots', { limit: 2000 }),
      firestoreClient.getCollection('devices'),
      firestoreClient.getCollection('users'),
      firestoreClient.queryPage('spectral_scans', { orderByField: 'syncedAt', direction: 'desc', limit: 1000 })
    ]);

    const farms = (farmsRaw || []).filter(f => !farmId || f.id === farmId);
    const planMap = new Map((plansRaw || []).map(p => [p.id, p]));
    const nowDate = new Date();
    const monthStartMs = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), 1);
    const nowMs = Date.now();

    const quotas = farms.map(f => {
      const sub = (subsRaw || []).find(s => s.farmId === f.id || s.id === f.id);
      const plan = sub?.planId ? planMap.get(sub.planId) : null;

      // Apply time-bounded override only if not expired
      const override = sub?.quotaOverride;
      const overrideActive = Boolean(
        override && (!override.expiresAt || toMillis(override.expiresAt) > nowMs)
      );

      const limits = {
        maxZones: numOrNull((overrideActive ? override.maxZones : null) ?? plan?.maxZones ?? plan?.maxPlots),
        maxDevices: numOrNull((overrideActive ? override.maxDevices : null) ?? plan?.maxDevices),
        maxMonthlyScans: numOrNull((overrideActive ? override.maxMonthlyScans : null) ?? plan?.maxMonthlyScans),
        maxUsers: numOrNull((overrideActive ? override.maxUsers : null) ?? plan?.maxUsers)
      };

      const zonesUsed = (plotsRaw || []).filter(p => (p.farmId || farmId) === f.id).length;
      const devicesUsed = (devicesRaw || []).filter(d => (d.farmId || d.assignedFarmId) === f.id).length;
      const usersUsed = (usersRaw || []).filter(u =>
        u.farmId === f.id ||
        (Array.isArray(u.assignedFarms) && u.assignedFarms.includes(f.id)) ||
        (Array.isArray(u.farmIds) && u.farmIds.includes(f.id))
      ).length;
      const monthlyScansUsed = (scansPage?.docs || []).filter(s => {
        const sFarm = s.farmId || s.location?.farmId;
        const sMs = toMillis(s.syncedAt || s.scannedAt || s.timestamp);
        return sFarm === f.id && sMs >= monthStartMs;
      }).length;

      const usage = {
        zones: zonesUsed,
        devices: devicesUsed,
        monthlyScans: monthlyScansUsed,
        users: usersUsed
      };

      const pcts = [];
      if (limits.maxZones > 0) pcts.push((usage.zones / limits.maxZones) * 100);
      if (limits.maxDevices > 0) pcts.push((usage.devices / limits.maxDevices) * 100);
      if (limits.maxMonthlyScans > 0) pcts.push((usage.monthlyScans / limits.maxMonthlyScans) * 100);
      if (limits.maxUsers > 0) pcts.push((usage.users / limits.maxUsers) * 100);

      const highestUtilizationPct = pcts.length ? Number(Math.max(...pcts).toFixed(1)) : null;

      return {
        farmId: f.id,
        farmName: f.name || f.id,
        planName: sub?.planName || plan?.name || null,
        subscriptionStatus: sub?.status || null,
        limits,
        usage,
        highestUtilizationPct,
        softAlert: highestUtilizationPct !== null && highestUtilizationPct >= 80
      };
    });

    return { ok: true, quotas, data: quotas, count: quotas.length };
  }

  async listTickets({ status = null, priority = null, farmId = null, search = null, limit = 10, offset = 0, cursor = null, forceRefresh = false } = {}) {
    return this._cached(
      'tickets',
      { status, priority, farmId, search, limit, offset, cursor },
      async () => {
        const parsedLimit = Math.min(Math.max(Number(limit) || 10, 1), 200);
        const parsedOffset = Math.max(Number(offset) || 0, 0);
        const whereClauses = [];
        if (status) whereClauses.push(['status', '==', String(status).trim().toLowerCase()]);
        if (priority) whereClauses.push(['priority', '==', String(priority).trim().toLowerCase()]);
        if (farmId) whereClauses.push(['farmId', '==', farmId]);

        const useServerSlice = Boolean(firestoreClient.adminDb) && !search && process.env.NODE_ENV !== 'test';
        const [pageRes, exactCount] = await Promise.all([
          firestoreClient.queryPage('support_tickets', {
            orderByField: 'createdAt',
            direction: 'desc',
            limit: useServerSlice ? parsedLimit : Math.min(Math.max(parsedLimit + parsedOffset + 50, 100), 500),
            offset: useServerSlice ? (cursor ? 0 : parsedOffset) : 0,
            startAfterValue: useServerSlice ? cursor : null,
            whereClauses
          }),
          useServerSlice
            ? firestoreClient.countCollection('support_tickets', whereClauses).catch(() => null)
            : Promise.resolve(null)
        ]);

        const raw = pageRes?.docs || [];
        let list = raw.map(t => ({
          id: t.id,
          farmId: t.farmId || null,
          subject: t.subject || t.title || null,
          category: t.category || 'GENERAL',
          priority: String(t.priority || 'medium').toLowerCase(),
          status: String(t.status || 'open').toLowerCase(),
          description: t.description || null,
          deviceId: t.deviceId || null,
          plotId: t.plotId || null,
          reporterEmail: t.reporterEmail || null,
          assignedTo: t.assignedTo || null,
          notes: Array.isArray(t.notes) ? t.notes : [],
          telemetrySnapshot: t.telemetrySnapshot || null,
          createdAt: toIso(t.createdAt),
          updatedAt: toIso(t.updatedAt)
        }));

        if (status) {
          const st = String(status).trim().toLowerCase();
          list = list.filter(t => t.status === st);
        }
        if (priority) {
          const pr = String(priority).trim().toLowerCase();
          list = list.filter(t => t.priority === pr);
        }
        if (farmId) {
          list = list.filter(t => t.farmId === farmId);
        }
        if (search) {
          const q = String(search).trim().toLowerCase();
          list = list.filter(t =>
            String(t.subject || '').toLowerCase().includes(q) ||
            String(t.description || '').toLowerCase().includes(q) ||
            String(t.reporterEmail || '').toLowerCase().includes(q) ||
            String(t.deviceId || '').toLowerCase().includes(q)
          );
        }

        list.sort((a, b) => toMillis(b.updatedAt || b.createdAt) - toMillis(a.updatedAt || a.createdAt));
        const pageItems = useServerSlice
          ? list.slice(0, parsedLimit)
          : list.slice(parsedOffset, parsedOffset + parsedLimit);
        const total = useServerSlice && exactCount !== null ? exactCount : list.length;
        const last = pageItems[pageItems.length - 1];

        return {
          ok: true,
          tickets: pageItems,
          data: pageItems,
          count: pageItems.length,
          total,
          limit: parsedLimit,
          offset: parsedOffset,
          hasMore: useServerSlice
            ? (pageItems.length === parsedLimit && parsedOffset + pageItems.length < total)
            : (parsedOffset + pageItems.length < total),
          nextCursor: last ? last.createdAt : null
        };
      },
      { ttlMs: 90 * 1000, forceRefresh }
    );
  }

  async createTicket(data = {}, actor = 'superadmin_console') {
    if (!data.subject && !data.title) {
      throw createHttpError("Ticket 'subject' is required.", 400);
    }

    const id = data.id || secureId('tkt');
    const now = new Date().toISOString();
    const actorInfo = normalizeActor(actor);

    let telemetrySnapshot = null;
    if (data.deviceId) {
      const dev = await firestoreClient.getDoc(`devices/${data.deviceId}`);
      if (dev) telemetrySnapshot = sanitizeDeviceRecord(dev);
    }

    const doc = {
      id,
      farmId: data.farmId || null,
      subject: String(data.subject || data.title).trim(),
      category: data.category || 'GENERAL',
      priority: String(data.priority || 'medium').toLowerCase(),
      status: String(data.status || 'open').toLowerCase(),
      description: data.description || null,
      deviceId: data.deviceId || null,
      plotId: data.plotId || null,
      reporterEmail: data.reporterEmail || actorInfo.actorEmail || null,
      assignedTo: data.assignedTo || null,
      notes: Array.isArray(data.notes) ? data.notes : [],
      telemetrySnapshot,
      createdAt: now,
      updatedAt: now
    };

    await firestoreClient.setDocument(`support_tickets/${id}`, doc, { merge: false });
    await this.writeAuditLog({
      category: 'SUPPORT',
      severity: 'INFO',
      action: `Created support ticket '${doc.subject}'`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      farmId: doc.farmId,
      targetId: id,
      newState: { status: doc.status, priority: doc.priority }
    });

    this.emitEvent('ticket_event', { id, status: doc.status, priority: doc.priority, farmId: doc.farmId, subject: doc.subject });
    return { ok: true, ticket: doc };
  }

  async updateTicket(id, updates = {}, actor = 'superadmin_console') {
    const existing = await firestoreClient.getDoc(`support_tickets/${id}`);
    if (!existing) throw createHttpError(`Support ticket '${id}' not found.`, 404);

    const now = new Date().toISOString();
    const actorInfo = normalizeActor(actor);
    const patch = { updatedAt: now };

    for (const k of ['status', 'priority', 'assignedTo', 'category', 'subject', 'description', 'resolution']) {
      if (updates[k] !== undefined) {
        patch[k] = ['status', 'priority'].includes(k)
          ? String(updates[k]).trim().toLowerCase()
          : updates[k];
      }
    }

    const notes = Array.isArray(existing.notes) ? [...existing.notes] : [];
    if (updates.note) {
      notes.push({
        author: actorInfo.actorLabel,
        text: String(updates.note),
        createdAt: now
      });
      patch.notes = notes;
    } else if (Array.isArray(updates.notes)) {
      patch.notes = updates.notes;
    }

    await firestoreClient.setDocument(`support_tickets/${id}`, patch, { merge: true });
    const updated = { ...existing, ...patch, id };

    await this.writeAuditLog({
      category: 'SUPPORT',
      severity: 'INFO',
      action: `Updated support ticket '${updated.subject || id}'`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      farmId: updated.farmId || null,
      targetId: id,
      oldState: { status: existing.status, priority: existing.priority },
      newState: { status: updated.status, priority: updated.priority }
    });

    this.emitEvent('ticket_event', { id, status: updated.status, priority: updated.priority, farmId: updated.farmId, subject: updated.subject });
    return { ok: true, ticket: updated };
  }

  // =========================================================================
  // 10. FIRMWARE RELEASES & OTA JOBS
  // =========================================================================

  async listFirmwareReleases({ limit = null, offset = 0, forceRefresh = false } = {}) {
    const cachedRes = await this._cached('firmware', {}, async () => ({
      list: await this._loadFirmwareReleases()
    }), { ttlMs: 60 * 1000, forceRefresh });
    return this._pageOf('releases', cachedRes.list || [], { limit, offset });
  }

  async _loadFirmwareReleases() {
    const raw = (await firestoreClient.getCollection('firmware_releases')) || [];
    const releases = raw.map(r => ({
      id: r.id,
      targetHardware: r.targetHardware || r.hardwareModel || 'ESP32_VALVE_CONTROLLER',
      version: r.version,
      channel: r.channel || 'stable',
      sha256Checksum: r.sha256Checksum || r.checksumSha256 || null,
      binaryUrl: r.binaryUrl || null,
      releaseNotes: r.releaseNotes || null,
      minRequiredVersion: r.minRequiredVersion || null,
      status: r.status || 'active',
      createdAt: toIso(r.createdAt),
      updatedAt: toIso(r.updatedAt)
    })).sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));

    return releases;
  }

  async createFirmwareRelease(data = {}, actor = 'superadmin_console') {
    if (!data.version) throw createHttpError("Firmware 'version' is required.", 400);

    const id = data.id || secureId('fw');
    const now = new Date().toISOString();
    const doc = {
      id,
      targetHardware: data.targetHardware || data.hardwareModel || 'ESP32_VALVE_CONTROLLER',
      version: String(data.version).trim(),
      channel: data.channel || 'stable',
      sha256Checksum: data.sha256Checksum || data.checksumSha256 || null,
      binaryUrl: data.binaryUrl || null,
      releaseNotes: data.releaseNotes || null,
      minRequiredVersion: data.minRequiredVersion || null,
      status: data.status || 'active',
      createdAt: now,
      updatedAt: now
    };

    await firestoreClient.setDocument(`firmware_releases/${id}`, doc, { merge: false });
    const actorInfo = normalizeActor(actor);
    await this.writeAuditLog({
      category: 'FIRMWARE_OTA',
      severity: 'INFO',
      action: `Published firmware release ${doc.version} (${doc.targetHardware})`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      targetId: id,
      newState: doc
    });
    return { ok: true, release: doc };
  }

  async updateFirmwareRelease(id, updates = {}, actor = 'superadmin_console') {
    const existing = await firestoreClient.getDoc(`firmware_releases/${id}`);
    if (!existing) throw createHttpError(`Firmware release '${id}' not found.`, 404);

    const now = new Date().toISOString();
    const allowed = ['status', 'channel', 'releaseNotes', 'minRequiredVersion', 'binaryUrl', 'sha256Checksum'];
    const patch = { updatedAt: now };
    for (const k of allowed) {
      if (updates[k] !== undefined) patch[k] = updates[k];
    }

    await firestoreClient.setDocument(`firmware_releases/${id}`, patch, { merge: true });
    const updated = { ...existing, ...patch, id };

    const actorInfo = normalizeActor(actor);
    await this.writeAuditLog({
      category: 'FIRMWARE_OTA',
      severity: 'WARN',
      action: `Updated firmware release ${updated.version || id}`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      targetId: id,
      oldState: existing,
      newState: patch
    });
    return { ok: true, release: updated };
  }

  async listOtaJobs({ limit = null, offset = 0, forceRefresh = false } = {}) {
    const cachedRes = await this._cached('ota_jobs', {}, async () => ({
      list: await this._loadOtaJobs()
    }), { ttlMs: 60 * 1000, forceRefresh });
    return this._pageOf('jobs', cachedRes.list || [], { limit, offset });
  }

  async _loadOtaJobs() {
    const raw = (await firestoreClient.getCollection('ota_jobs')) || [];
    const jobs = raw.map(j => ({
      id: j.id,
      releaseId: j.releaseId,
      targetVersion: j.targetVersion || null,
      targetRing: j.targetRing || 'canary',
      targetDeviceId: j.targetDeviceId || null,
      targetFarmId: j.targetFarmId || null,
      maintenanceWindow: j.maintenanceWindow || null,
      autoPauseFailurePct: numOrNull(j.autoPauseFailurePct),
      status: j.status || 'QUEUED',
      progress: j.progress || { total: 0, pending: 0, applied: 0, failed: 0 },
      rollbackReason: j.rollbackReason || null,
      createdAt: toIso(j.createdAt),
      updatedAt: toIso(j.updatedAt)
    })).sort((a, b) => toMillis(b.createdAt) - toMillis(a.createdAt));

    return jobs;
  }

  async createOtaJob(data = {}, actor = 'superadmin_console') {
    if (!data.releaseId) throw createHttpError("OTA 'releaseId' is required.", 400);
    const release = await firestoreClient.getDoc(`firmware_releases/${data.releaseId}`);
    if (!release) throw createHttpError(`Firmware release '${data.releaseId}' not found.`, 404);

    const devices = (await firestoreClient.getCollection('devices')) || [];
    const targetedDevices = devices.filter(d => {
      if (d.blocked || d.status === 'DECOMMISSIONED') return false;
      if (data.targetDeviceId) return d.id === data.targetDeviceId;
      if (data.targetFarmId) return d.farmId === data.targetFarmId;
      return true;
    });

    const id = data.id || secureId('ota');
    const now = new Date().toISOString();
    const previousVersions = {};
    for (const d of targetedDevices) {
      previousVersions[d.id] = d.firmwareVersion || null;
      await firestoreClient.setDocument(`devices/${d.id}`, {
        otaTargetVersion: release.version,
        otaStatus: 'PENDING',
        updatedAt: now
      }, { merge: true });
    }

    const doc = {
      id,
      releaseId: data.releaseId,
      targetVersion: release.version,
      targetRing: data.targetRing || (data.targetDeviceId ? 'device' : 'fleet'),
      targetDeviceId: data.targetDeviceId || null,
      targetFarmId: data.targetFarmId || null,
      maintenanceWindow: data.maintenanceWindow || null,
      autoPauseFailurePct: numOrNull(data.autoPauseFailurePct) ?? 20,
      status: 'IN_PROGRESS',
      progress: {
        total: targetedDevices.length,
        pending: targetedDevices.length,
        applied: 0,
        failed: 0
      },
      previousVersions,
      createdAt: now,
      updatedAt: now
    };

    await firestoreClient.setDocument(`ota_jobs/${id}`, doc, { merge: false });
    const actorInfo = normalizeActor(actor);
    await this.writeAuditLog({
      category: 'FIRMWARE_OTA',
      severity: 'INFO',
      action: `Created OTA rollout job '${id}' for version ${release.version} (${targetedDevices.length} device(s))`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      farmId: data.targetFarmId || null,
      targetId: id,
      newState: { releaseId: data.releaseId, targetVersion: release.version, deviceCount: targetedDevices.length }
    });

    this.emitEvent('device_event', { deviceId: data.targetDeviceId || 'FLEET', action: 'OTA_QUEUED', farmId: data.targetFarmId || null, status: 'PENDING' });
    return { ok: true, job: doc };
  }

  async rollbackOtaJob(jobId, reason = 'Manual rollback by superadmin', actor = 'superadmin_console') {
    const existing = await firestoreClient.getDoc(`ota_jobs/${jobId}`);
    if (!existing) throw createHttpError(`OTA job '${jobId}' not found.`, 404);

    const now = new Date().toISOString();
    const actorInfo = normalizeActor(actor);

    const prevMap = existing.previousVersions || {};
    for (const [devId, prevVer] of Object.entries(prevMap)) {
      const exists = await firestoreClient.docExists(`devices/${devId}`);
      if (exists) {
        await firestoreClient.setDocument(`devices/${devId}`, {
          otaTargetVersion: prevVer || null,
          otaStatus: 'ROLLED_BACK',
          updatedAt: now
        }, { merge: true });
      }
    }

    const patch = {
      status: 'ROLLED_BACK',
      rollbackReason: reason,
      rolledBackBy: actorInfo.actorLabel,
      rolledBackAt: now,
      updatedAt: now
    };
    await firestoreClient.setDocument(`ota_jobs/${jobId}`, patch, { merge: true });
    const updated = { ...existing, ...patch, id: jobId };

    await this.writeAuditLog({
      category: 'FIRMWARE_OTA',
      severity: 'WARN',
      action: `Rolled back OTA job '${jobId}'`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      farmId: existing.targetFarmId || null,
      targetId: jobId,
      oldState: { status: existing.status },
      newState: { status: 'ROLLED_BACK' },
      reason
    });

    this.emitEvent('device_event', { deviceId: existing.targetDeviceId || 'FLEET', action: 'OTA_ROLLED_BACK', farmId: existing.targetFarmId || null, status: 'ROLLED_BACK' });
    return { ok: true, job: updated };
  }

  // =========================================================================
  // 13. BULK TABLE ACTIONS (multi-select delete / edit in admin tables)
  // =========================================================================

  async deleteUser(userId, actor = 'superadmin_console', reason = null) {
    if (!userId) throw createHttpError('userId is required.', 400);

    const fetchedUsers = await firestoreClient.getCollection('users');
    const allUsersRaw = fetchedUsers === null ? enterpriseStore.users : fetchedUsers;
    let existingRaw = await firestoreClient.getDoc(`users/${userId}`);
    if (!existingRaw) {
      existingRaw = allUsersRaw.find(u => u.id === userId || u.uid === userId) || null;
    }
    if (!existingRaw) throw createHttpError(`User '${userId}' not found.`, 404);

    const docId = existingRaw.id || existingRaw.uid || userId;
    const current = normalizeUserRecord(existingRaw);
    const actorInfo = normalizeActor(actor);

    const isSelf =
      (actorInfo.actorUid && (actorInfo.actorUid === current.uid || actorInfo.actorUid === current.id)) ||
      (actorInfo.actorEmail && current.email && actorInfo.actorEmail === current.email.toLowerCase());
    if (isSelf) {
      throw createHttpError('You cannot delete your own account.', 403);
    }
    if (current.role === 'superadmin' && current.status === 'active') {
      const activeSuperadmins = allUsersRaw
        .map(normalizeUserRecord)
        .filter(u => u.role === 'superadmin' && u.status === 'active');
      if (activeSuperadmins.length <= 1) {
        throw createHttpError('Cannot delete the sole remaining active superadmin.', 409);
      }
    }

    await firestoreClient.deleteDocument(`users/${docId}`);
    const memIdx = enterpriseStore.users.findIndex(u =>
      u.id === docId || u.uid === docId || (current.email && (u.email || '').toLowerCase() === current.email.toLowerCase())
    );
    if (memIdx >= 0) enterpriseStore.users.splice(memIdx, 1);

    await this.writeAuditLog({
      category: 'USER_UPDATE',
      severity: 'WARN',
      action: `Deleted user ${current.email || docId}`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      farmId: current.farmId || null,
      targetId: docId,
      oldState: { email: current.email, role: current.role, status: current.status },
      newState: null,
      reason: reason || 'User deleted by administrator'
    });
    this.emitInvalidation('users', current.farmId || null, 'user_deleted');
    return { ok: true, deletedId: docId };
  }

  /**
   * Deletes every listed copy of one record (some records, like leaf scans,
   * live both in a root collection and a farm subcollection) and writes one
   * audit entry. 404 when none of the paths exist.
   */
  async _deleteRecordDocs(paths, { category, label, scope, farmId = null, targetId }, actor) {
    const docs = await Promise.all(paths.map(p => firestoreClient.getDoc(p)));
    const existing = docs.find(Boolean);
    if (!existing) throw createHttpError(`${label} '${targetId}' not found.`, 404);

    for (let i = 0; i < paths.length; i += 1) {
      if (docs[i]) await firestoreClient.deleteDocument(paths[i]);
    }

    const actorInfo = normalizeActor(actor);
    await this.writeAuditLog({
      category,
      severity: 'WARN',
      action: `Deleted ${label.toLowerCase()} '${targetId}'`,
      actor: actorInfo.actorLabel,
      actorUid: actorInfo.actorUid,
      farmId: farmId || existing.farmId || null,
      targetId,
      oldState: existing,
      newState: null
    });
    this.emitInvalidation(scope, farmId || existing.farmId || null, `${scope}_deleted`);
    return { ok: true, deletedId: targetId };
  }

  _bulkResources() {
    const docs = (category, label, scope, pathsFor) => async (item, actor) =>
      this._deleteRecordDocs(pathsFor(item), { category, label, scope, farmId: item.farmId, targetId: item.id }, actor);
    const needFarm = (item) => {
      if (!item.farmId) throw createHttpError(`farmId is required for '${item.id}'.`, 400);
      return item.farmId;
    };

    return {
      users: {
        delete: (item, actor) => this.deleteUser(item.id, actor),
        fields: { role: VALID_ROLES, status: ['active', 'suspended'] },
        update: (item, patch, actor) => this.updateUser(item.id, patch, actor)
      },
      farms: {
        delete: (item, actor) => this.deleteFarm(item.id, actor),
        fields: { status: ['active', 'suspended', 'archived'] },
        update: (item, patch, actor) => this.updateFarm(item.id, patch, actor)
      },
      plots: {
        delete: (item, actor) => this.deletePlot(needFarm(item), item.id, actor),
        fields: { crop: 'text', stage: 'text' },
        update: (item, patch, actor) => this.updatePlot(needFarm(item), item.id, patch, actor)
      },
      crops: {
        delete: (item, actor) => this.deleteCrop(item.id, actor, item.farmId || null),
        fields: { category: 'text', notes: 'text' },
        update: (item, patch, actor) => this.updateCrop(item.id, { ...patch, farmId: item.farmId || null }, actor)
      },
      devices: {
        delete: (item, actor) => this.decommissionDevice(item.id, actor, 'Bulk decommission from admin table'),
        fields: { access: ['blocked', 'unblocked'] },
        update: (item, patch, actor) => (patch.access === 'blocked'
          ? this.blockDevice(item.id, { reason: 'Bulk block from admin table' }, actor)
          : this.unblockDevice(item.id, { reason: 'Bulk unblock from admin table' }, actor))
      },
      gateway_nodes: {
        delete: (item, actor) => {
          if (!item.gatewayId) throw createHttpError(`gatewayId is required for '${item.id}'.`, 400);
          return this.unassignNodeFromGateway(item.gatewayId, item.id, actor);
        }
      },
      peripherals: {
        delete: docs('HARDWARE', 'Peripheral', 'peripherals', i => [`peripherals/${i.id}`])
      },
      spectral_scans: {
        delete: docs('SPECTROSCOPY', 'Leaf scan', 'spectral', i => [
          `spectral_scans/${i.id}`,
          ...(i.farmId ? [`farms/${i.farmId}/spectralScans/${i.id}`, `farms/${i.farmId}/leafScans/${i.id}`] : [])
        ])
      },
      soil_scans: {
        delete: docs('SPECTROSCOPY', 'Soil scan', 'soil', i => [`soil_scans/${i.id}`])
      },
      recommendations: {
        delete: docs('AI_RECOMMENDATION', 'Recommendation', 'recommendations', i => [`farms/${needFarm(i)}/actionRecommendations/${i.id}`]),
        fields: { status: ['APPROVED', 'DISMISSED'] },
        update: (item, patch, actor) => this.resolveRecommendation(item.id, {
          farmId: item.farmId || null,
          action: patch.status === 'DISMISSED' ? 'dismiss' : 'approve',
          executeValve: false
        }, actor)
      },
      irrigation_logs: {
        delete: docs('IRRIGATION', 'Irrigation log', 'irrigation', i => [
          `irrigation_logs/${i.id}`,
          ...(i.farmId ? [`farms/${i.farmId}/irrigationLogs/${i.id}`] : [])
        ])
      },
      schedules: {
        delete: (item, actor) => this.deleteSchedule(item.id, actor),
        fields: { enabled: [true, false] },
        update: (item, patch, actor) => this.updateSchedule(item.id, patch, actor)
      },
      incidents: {
        delete: docs('SAFETY', 'Safety incident', 'safety', i => [`safety_incidents/${i.id}`]),
        fields: { status: ['ACKNOWLEDGED', 'RESOLVED'] },
        update: (item, patch, actor) => (patch.status === 'RESOLVED'
          ? this.resolveIncident(item.id, 'Bulk resolved from admin table', actor)
          : this.acknowledgeIncident(item.id, 'Bulk acknowledged from admin table', actor))
      },
      plans: {
        delete: docs('COMMERCIAL', 'Subscription plan', 'subscriptions', i => [`subscription_plans/${i.id}`]),
        fields: { status: ['active', 'archived'] },
        update: (item, patch, actor) => this.updatePlan(item.id, patch, actor)
      },
      subscriptions: {
        delete: docs('COMMERCIAL', 'Subscription', 'subscriptions', i => [`subscriptions/${i.id}`]),
        fields: { status: ['active', 'trialing', 'past_due', 'canceled'] },
        update: (item, patch, actor) => this.upsertSubscription(item.id, patch, actor)
      },
      tickets: {
        delete: docs('SUPPORT', 'Support ticket', 'tickets', i => [`support_tickets/${i.id}`]),
        fields: {
          status: ['open', 'in_progress', 'waiting_customer', 'resolved', 'closed'],
          priority: ['P1', 'P2', 'P3', 'low', 'medium', 'high', 'critical']
        },
        update: (item, patch, actor) => this.updateTicket(item.id, patch, actor)
      },
      firmware: {
        delete: docs('FIRMWARE_OTA', 'Firmware release', 'firmware', i => [`firmware_releases/${i.id}`]),
        fields: { status: ['active', 'staged', 'deprecated', 'revoked'] },
        update: (item, patch, actor) => this.updateFirmwareRelease(item.id, patch, actor)
      },
      ota_jobs: {
        delete: docs('FIRMWARE_OTA', 'OTA job', 'ota_jobs', i => [`ota_jobs/${i.id}`])
      },
      download_events: {
        delete: docs('SYSTEM', 'Download event', 'settings', i => [`downloadEvents/${i.id}`])
      }
    };
  }

  /**
   * Applies one delete or edit to up to BULK_MAX_ITEMS rows of an admin table.
   * Each row goes through the same per-record service method (guards, audit
   * log, cache invalidation) as the single-row action, so a bulk run can
   * partially succeed: failures are reported per row instead of aborting.
   */
  async bulkTableAction({ resource, action, items, patch = null } = {}, actor = 'superadmin_console') {
    const registry = this._bulkResources();
    const def = Object.prototype.hasOwnProperty.call(registry, resource) ? registry[resource] : null;
    if (!def) throw createHttpError(`Unsupported bulk resource '${resource}'.`, 400);
    if (action !== 'delete' && action !== 'update') {
      throw createHttpError("action must be 'delete' or 'update'.", 400);
    }
    if (action === 'update' && !def.update) {
      throw createHttpError(`Bulk edit is not available for '${resource}'.`, 400);
    }
    if (!Array.isArray(items) || items.length === 0) {
      throw createHttpError('items must be a non-empty array.', 400);
    }
    if (items.length > BULK_MAX_ITEMS) {
      throw createHttpError(`At most ${BULK_MAX_ITEMS} rows can be changed at once.`, 400);
    }

    const cleanItems = items.map((raw) => {
      const item = {};
      for (const key of ['id', 'farmId', 'gatewayId']) {
        const val = raw && typeof raw === 'object' ? raw[key] : undefined;
        if (val === undefined || val === null || val === '') continue;
        if (typeof val !== 'string' || !BULK_ID_PATTERN.test(val) || val === '.' || val === '..') {
          throw createHttpError(`Invalid ${key} in bulk request.`, 400);
        }
        item[key] = val;
      }
      if (!item.id) throw createHttpError('Every bulk item needs an id.', 400);
      return item;
    });

    let cleanPatch = null;
    if (action === 'update') {
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        throw createHttpError('patch must be an object.', 400);
      }
      cleanPatch = {};
      for (const [key, allowedValues] of Object.entries(def.fields || {})) {
        if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
        const val = patch[key];
        if (allowedValues === 'text') {
          if (typeof val !== 'string' || val.length > 200) {
            throw createHttpError(`'${key}' must be text of at most 200 characters.`, 400);
          }
          cleanPatch[key] = val.trim();
        } else if (allowedValues.includes(val)) {
          cleanPatch[key] = val;
        } else {
          throw createHttpError(`Invalid value for '${key}'.`, 400);
        }
      }
      if (Object.keys(cleanPatch).length === 0) {
        throw createHttpError('Choose at least one field to change.', 400);
      }
    }

    const succeeded = [];
    const failed = [];
    for (const item of cleanItems) {
      try {
        if (action === 'delete') await def.delete(item, actor);
        else await def.update(item, cleanPatch, actor);
        succeeded.push(item.id);
      } catch (err) {
        failed.push({ id: item.id, error: err.message || 'Failed', status: err.status || 500 });
      }
    }

    return { ok: true, allSucceeded: failed.length === 0, resource, action, succeeded, failed };
  }
}

export const adminConsoleService = new AdminConsoleService();
