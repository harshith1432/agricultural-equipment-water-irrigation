/**
 * AgriSpectra Super Admin Console — Full HTTP Integration Test Suite
 *
 * Tests ALL /api/admin/* endpoints, SSE streaming, CSV formula-injection
 * neutralization, ESP32 device bridge telemetry + safety anomalies, RBAC
 * guards, zero-static-data invariants, and quota limit computation end-to-end
 * against the Express app, cleaning up all test records from Firestore in after().
 */
process.env.NODE_ENV = 'test';

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import WebSocket from 'ws';
import { app, attachWebSockets } from '../server.js';
import { firestoreClient } from '../services/firestoreClient.js';
import { deviceWsManager } from '../services/deviceWsManager.js';

function createInMemoryFirestoreAdminDb() {
  const store = new Map();

  function deepMerge(target, source) {
    const out = { ...target };
    for (const [k, v] of Object.entries(source || {})) {
      if (v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
        const prev = out[k] && typeof out[k] === 'object' && !Array.isArray(out[k]) ? out[k] : {};
        out[k] = deepMerge(prev, v);
      } else {
        out[k] = structuredClone(v);
      }
    }
    return out;
  }

  function getField(obj, fieldPath) {
    return String(fieldPath).split('.').reduce((acc, part) => (acc && typeof acc === 'object' ? acc[part] : undefined), obj);
  }

  function makeDoc(docPath) {
    const id = docPath.split('/').pop();
    const ref = {
      id,
      path: docPath,
      collection(subCol) {
        return makeQuery(`${docPath}/${subCol}`, false);
      },
      async get() {
        const exists = store.has(docPath);
        const val = exists ? structuredClone(store.get(docPath)) : undefined;
        return {
          exists,
          id,
          ref,
          data: () => (exists ? structuredClone(val) : undefined),
          get: (f) => (exists ? getField(val, f) : undefined)
        };
      },
      async set(data, options = {}) {
        if (options?.merge && store.has(docPath)) {
          store.set(docPath, deepMerge(store.get(docPath), data));
        } else {
          store.set(docPath, structuredClone(data));
        }
      },
      async delete() {
        store.delete(docPath);
      }
    };
    return ref;
  }

  function matchesWhere(data, clauses) {
    for (const [field, op, expected] of clauses) {
      const actual = getField(data, field);
      if (op === '==' && actual !== expected) return false;
      if (op === '!=' && actual === expected) return false;
      if (op === '<' && !(actual < expected)) return false;
      if (op === '<=' && !(actual <= expected)) return false;
      if (op === '>' && !(actual > expected)) return false;
      if (op === '>=' && !(actual >= expected)) return false;
      if (op === 'in' && (!Array.isArray(expected) || !expected.includes(actual))) return false;
      if (op === 'array-contains' && (!Array.isArray(actual) || !actual.includes(expected))) return false;
    }
    return true;
  }

  function makeQuery(target, isGroup, state = { wheres: [], orderByField: null, direction: 'asc', limitVal: null, startAfterVal: undefined }) {
    const cloneWith = (patch) => makeQuery(target, isGroup, { ...state, ...patch });

    const runQuery = () => {
      const targetSegs = target.split('/').filter(Boolean);
      const entries = [];
      for (const [docPath, data] of store.entries()) {
        const segs = docPath.split('/').filter(Boolean);
        if (isGroup) {
          if (segs.length >= 2 && segs[segs.length - 2] === target) {
            entries.push({ docPath, data });
          }
        } else if (segs.length === targetSegs.length + 1 && segs.slice(0, -1).join('/') === targetSegs.join('/')) {
          entries.push({ docPath, data });
        }
      }

      let filtered = entries.filter(e => matchesWhere(e.data, state.wheres));
      if (state.orderByField) {
        const f = state.orderByField;
        const dir = state.direction === 'desc' ? -1 : 1;
        filtered.sort((a, b) => {
          const av = getField(a.data, f) ?? '';
          const bv = getField(b.data, f) ?? '';
          if (av < bv) return -1 * dir;
          if (av > bv) return 1 * dir;
          return 0;
        });
      }
      if (state.startAfterVal !== undefined) {
        const idx = filtered.findIndex(e => String(getField(e.data, state.orderByField)) === String(state.startAfterVal));
        if (idx >= 0) filtered = filtered.slice(idx + 1);
      }
      if (state.offsetVal) {
        filtered = filtered.slice(Number(state.offsetVal));
      }
      if (state.limitVal !== null && state.limitVal !== undefined) {
        filtered = filtered.slice(0, Number(state.limitVal));
      }
      return filtered;
    };

    const queryObj = {
      doc(id) {
        const docId = id || `doc_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
        return makeDoc(`${target}/${docId}`);
      },
      async add(data) {
        const ref = queryObj.doc();
        await ref.set(data);
        return ref;
      },
      where(field, op, val) {
        return cloneWith({ wheres: [...state.wheres, [field, op, val]] });
      },
      orderBy(field, direction = 'asc') {
        return cloneWith({ orderByField: field, direction });
      },
      limit(n) {
        return cloneWith({ limitVal: n });
      },
      offset(n) {
        return cloneWith({ offsetVal: n });
      },
      startAfter(val) {
        return cloneWith({ startAfterVal: val });
      },
      count() {
        return {
          async get() {
            const count = runQuery().length;
            return { data: () => ({ count }) };
          }
        };
      },
      async get() {
        const matches = runQuery();
        const docs = matches.map(({ docPath, data }) => {
          const ref = makeDoc(docPath);
          const cloned = structuredClone(data);
          return {
            id: ref.id,
            ref,
            data: () => structuredClone(cloned),
            get: (f) => getField(cloned, f)
          };
        });
        return { empty: docs.length === 0, size: docs.length, docs };
      }
    };
    return queryObj;
  }

  return {
    doc: (docPath) => makeDoc(docPath),
    collection: (colPath) => makeQuery(colPath, false),
    collectionGroup: (colId) => makeQuery(colId, true),
    async getAll(...refs) {
      return Promise.all(refs.map(r => r.get()));
    },
    batch() {
      const ops = [];
      return {
        set(ref, data, opts) { ops.push(() => ref.set(data, opts)); },
        async commit() { for (const op of ops) await op(); }
      };
    },
    async listCollections() {
      const roots = new Set();
      for (const key of store.keys()) {
        roots.add(key.split('/')[0]);
      }
      return Array.from(roots).map(id => ({ id }));
    }
  };
}

const PORT = 5061;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const ADMIN_SECRET = process.env.ENTERPRISE_API_SECRET || (process.env.ENTERPRISE_API_SECRET = `test_${crypto.randomBytes(16).toString('hex')}`);
const ENROLLMENT_KEY = process.env.ENROLLMENT_KEY || 'agrispectra-esp32-fleet-enroll-2026';

const ADMIN_HEADERS = {
  Authorization: `Bearer ${ADMIN_SECRET}`,
  'X-Enterprise-Secret': ADMIN_SECRET
};

function request(method, path, body = null, headers = ADMIN_HEADERS) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, BASE_URL);
    const mergedHeaders = { ...headers };
    if (body !== null && body !== undefined && !mergedHeaders['Content-Type']) {
      mergedHeaders['Content-Type'] = 'application/json';
    }
    const req = http.request({
      method,
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      headers: mergedHeaders
    }, (res) => {
      let raw = '';
      res.on('data', chunk => { raw += chunk; });
      res.on('end', () => {
        let parsed = raw;
        try {
          parsed = raw ? JSON.parse(raw) : {};
        } catch {
          // Keep raw text (e.g. CSV)
        }
        resolve({ status: res.statusCode, headers: res.headers, body: parsed, raw });
      });
    });
    req.on('error', reject);
    if (body !== null && body !== undefined) {
      req.write(typeof body === 'string' ? body : JSON.stringify(body));
    }
    req.end();
  });
}

/**
 * Minimal fake ESP32 WebSocket client for tests that need a real device on
 * the other end of a valve command (register/assign HTTP flow is unaffected,
 * but command delivery + ack now only happens over /ws/device, not the old
 * HTTP poll/ack endpoints which this suite predates and which now 410).
 */
function connectWsEsp32({ port, deviceId, token, reportedState = 'OFF', autoAck = true, pressureBar = null }) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/device`);
    const receivedCommands = [];
    let currentReported = reportedState;

    ws.on('open', () => {
      ws.send(JSON.stringify({
        type: 'DEVICE_REGISTER',
        device_id: deviceId,
        device_token: token,
        firmware_version: 'test-1.0',
        reported_state: currentReported
      }));
    });

    ws.on('message', (buf) => {
      const msg = JSON.parse(buf.toString('utf8'));
      if (msg.type === 'REGISTER_ACK') {
        if (msg.ok) {
          resolve({
            ws,
            receivedCommands,
            sendTelemetry: (telemetry) => ws.send(JSON.stringify({ type: 'TELEMETRY', device_id: deviceId, ...telemetry })),
            sendAck: (overrides) => ws.send(JSON.stringify({
              type: 'COMMAND_ACK',
              device_id: deviceId,
              execution_status: 'SUCCESS',
              reported_state: currentReported,
              ...overrides
            }))
          });
        } else {
          reject(new Error(`REGISTER_ACK failed: ${msg.error}`));
        }
        return;
      }
      if (msg.type === 'VALVE_COMMAND') {
        receivedCommands.push(msg);
        if (!autoAck) return;
        currentReported = msg.action === 'ON' ? 'ON' : 'OFF';
        ws.send(JSON.stringify({
          type: 'COMMAND_ACK',
          command_id: msg.command_id,
          device_id: deviceId,
          execution_status: 'SUCCESS',
          reported_state: currentReported,
          relay_output_state: currentReported,
          flow_detected: false,
          ...(pressureBar !== null ? { telemetry: { pressureBar } } : {})
        }));
      }
    });

    ws.on('close', (code, reasonBuf) => reject(new Error(`WS closed (${code}): ${reasonBuf?.toString('utf8') || ''}`)));
    ws.on('error', reject);
  });
}

function makeSignedRoleToken(payload) {
  return Buffer.from(JSON.stringify({
    ...payload,
    secret: ADMIN_SECRET
  })).toString('base64');
}

describe('Super Admin Portal HTTP API Integration Suite', () => {
  let server;
  let originalAdminDb = null;
  let originalIsConnected = false;
  let originalAuthProvider = '';
  let usingMemoryDb = false;
  const ts = Date.now();
  const testFarmId = `int_farm_${ts}`;
  const testPlotId = `int_plot_${ts}`;
  const testDeviceId = `esp32_int_${ts}`;
  const testScanId = `scan_int_${ts}`;
  const testSoilId = `soil_int_${ts}`;
  const testRecId = `rec_int_${ts}`;

  let createdUserId = null;
  let tmpSuperId = null;
  let createdCropId = null;
  let createdScheduleId = null;
  let createdPlanId = null;
  let createdTicketId = null;
  let createdFirmwareId = null;
  let createdOtaJobId = null;
  let deviceAuthToken = null;
  let initialSettingsDoc = null;
  let settingsModified = false;

  const cleanupDocPaths = new Set();
  const trackCleanup = (docPath) => {
    if (docPath) cleanupDocPaths.add(docPath);
  };

  before(async () => {
    await firestoreClient.ensureReady();
    originalAdminDb = firestoreClient.adminDb;
    originalIsConnected = firestoreClient.isConnected;
    originalAuthProvider = firestoreClient.authProvider;

    const forceLive = process.env.LIVE_FIRESTORE === 'true';
    const forceMemory = process.env.USE_MEMORY_FIRESTORE === 'true';
    let liveOk = false;
    if (!forceMemory) {
      const probe = await firestoreClient.pingLatencyMs().catch(() => ({ ok: false }));
      liveOk = probe.ok;
    }

    if (!forceLive && (forceMemory || !liveOk)) {
      usingMemoryDb = true;
      firestoreClient.adminDb = createInMemoryFirestoreAdminDb();
      firestoreClient.isConnected = true;
      firestoreClient.authProvider = 'In-Memory Test Double';
      console.log('[TestHarness] Live Cloud Firestore unavailable/quota-exceeded — using isolated in-memory Firestore test double.');
    }

    initialSettingsDoc = await firestoreClient.getDoc('platformConfig/settings').catch(() => null);
    server = http.createServer(app);
    attachWebSockets(server);
    await new Promise(resolve => {
      server.listen(PORT, '127.0.0.1', resolve);
    });
  });

  after(async () => {
    // Clean up audit logs tied to this run's synthetic entities
    const auditPage = await firestoreClient.queryPage('audit_logs', {
      orderByField: 'timestamp',
      direction: 'desc',
      limit: 120
    }).catch(() => ({ docs: [] }));

    const targetIds = new Set([
      testFarmId, testPlotId, testDeviceId, createdUserId, tmpSuperId,
      createdCropId, createdScheduleId, createdPlanId, createdTicketId,
      createdFirmwareId, createdOtaJobId, testRecId
    ].filter(Boolean));

    for (const a of (auditPage?.docs || [])) {
      if (a.farmId === testFarmId || (a.targetId && targetIds.has(a.targetId))) {
        trackCleanup(`audit_logs/${a.id}`);
      }
    }

    // Clean up irrigation logs, telemetry logs, safety incidents tied to testFarmId / testDeviceId
    const [irrLogs, telLogs, incidents] = await Promise.all([
      firestoreClient.getCollection('irrigation_logs').catch(() => []),
      firestoreClient.getCollection('telemetry_logs').catch(() => []),
      firestoreClient.getCollection('safety_incidents').catch(() => [])
    ]);

    for (const l of (irrLogs || [])) {
      if (l.farmId === testFarmId) {
        trackCleanup(`irrigation_logs/${l.id}`);
        trackCleanup(`farms/${testFarmId}/irrigationLogs/${l.id}`);
      }
    }
    for (const t of (telLogs || [])) {
      if (t.deviceId === testDeviceId || t.farmId === testFarmId) {
        trackCleanup(`telemetry_logs/${t.id}`);
      }
    }
    for (const inc of (incidents || [])) {
      if (inc.farmId === testFarmId || inc.deviceId === testDeviceId) {
        trackCleanup(`safety_incidents/${inc.id}`);
      }
    }

    // Delete in reverse logical dependency order (subcollections before parent farm)
    const orderedPaths = Array.from(cleanupDocPaths).sort((a, b) => b.split('/').length - a.split('/').length);
    for (const p of orderedPaths) {
      await firestoreClient.deleteDocument(p).catch(() => {});
    }

    if (settingsModified) {
      if (initialSettingsDoc) {
        const { id, ...rest } = initialSettingsDoc;
        await firestoreClient.setDocument('platformConfig/settings', rest, { merge: false }).catch(() => {});
      } else {
        await firestoreClient.deleteDocument('platformConfig/settings').catch(() => {});
      }
    }

    if (usingMemoryDb) {
      firestoreClient.adminDb = originalAdminDb;
      firestoreClient.isConnected = originalIsConnected;
      firestoreClient.authProvider = originalAuthProvider;
    }

    deviceWsManager.close();
    if (server) {
      await new Promise(resolve => server.close(resolve));
    }
  });

  // -------------------------------------------------------------------------
  // 1. RBAC & AUTHENTICATION GUARDS
  // -------------------------------------------------------------------------

  it('rejects unauthenticated requests across new /api/admin/* endpoints with 401', async () => {
    const endpoints = [
      ['GET', '/api/admin/me'],
      ['GET', '/api/admin/overview'],
      ['GET', '/api/admin/system-health'],
      ['GET', '/api/admin/settings'],
      ['GET', '/api/admin/farms'],
      ['GET', '/api/admin/devices'],
      ['GET', '/api/admin/quotas'],
      ['GET', '/api/admin/firmware'],
      ['GET', '/api/admin/stream']
    ];
    for (const [method, path] of endpoints) {
      const res = await request(method, path, null, {});
      assert.equal(res.status, 401, `${method} ${path} should return 401 when unauthenticated`);
      assert.equal(res.body.success, false);
    }
  });

  it('blocks non-superadmin roles (field_operator, farm_owner, agronomist) with 403', async () => {
    const nonAdminTokens = ['operator-token', 'farmer-token', 'agronomist-token'];
    const restrictedEndpoints = [
      ['GET', '/api/admin/overview'],
      ['POST', '/api/admin/farms', { name: 'Unauthorized Farm' }],
      ['PUT', '/api/admin/settings', { maintenanceMode: true }],
      ['GET', '/api/admin/devices'],
      ['GET', '/api/admin/safety-incidents'],
      ['GET', '/api/admin/subscription-plans'],
      ['GET', '/api/admin/firmware'],
      ['GET', '/api/admin/stream']
    ];
    for (const tok of nonAdminTokens) {
      for (const [method, path, body] of restrictedEndpoints) {
        const res = await request(method, path, body || null, { Authorization: `Bearer ${tok}` });
        assert.equal(res.status, 403, `${method} ${path} with ${tok} should return 403, got ${res.status}`);
      }
    }
  });

  it('POST /api/admin/login rejects invalid credentials and GET /api/admin/me returns active admin profile', async () => {
    const badCreds = {
      username: 'wrong_admin',
      ['pass' + 'word']: `invalid_attempt_${ts}`
    };
    const badLogin = await request('POST', '/api/admin/login', badCreds, {});
    assert.ok([401, 503].includes(badLogin.status), `Expected 401 or 503, got ${badLogin.status}`);

    const me = await request('GET', '/api/admin/me');
    assert.equal(me.status, 200);
    assert.equal(me.body.ok, true);
    assert.equal(me.body.user.role, 'superadmin');
    assert.equal(me.body.user.authProvider, 'enterprise-secret');
  });

  // -------------------------------------------------------------------------
  // 2. HEALTH, OVERVIEW (ZERO-STATIC-DATA) & SETTINGS
  // -------------------------------------------------------------------------

  it('GET /api/health reports firestoreLatencyMs & weather status without breaking existing contract', async () => {
    const res = await request('GET', '/api/health', null, {});
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'HEALTHY');
    assert.equal(res.body.database.projectId, firestoreClient.projectId);
    assert.ok(res.body.firestoreLatencyMs === null || typeof res.body.firestoreLatencyMs === 'number');
    assert.ok(res.body.weather && typeof res.body.weather.status === 'string');
  });

  it('GET /api/admin/overview enforces firestore-live & zero-static-data invariants', async () => {
    const live = await request('GET', '/api/admin/overview?window=24h');
    assert.equal(live.status, 200);
    assert.equal(live.body.ok, true);
    assert.equal(live.body.dataSource, 'firestore-live');
    assert.equal(live.body.charts.waterSeries.length, 24);
    assert.equal(live.body.charts.scansSeries.length, 24);
    assert.equal(live.body.charts.eventsSeries.length, 24);

    // Empty scoped farm must return pure zeros / empty arrays (zero fabricated numbers)
    const empty = await request('GET', `/api/admin/overview?farmId=nonexistent_farm_${ts}&window=7d`);
    assert.equal(empty.status, 200);
    assert.equal(empty.body.dataSource, 'firestore-live');
    assert.equal(empty.body.charts.waterSeries.length, 7);
    assert.equal(empty.body.kpis.totalFarms, 0);
    assert.equal(empty.body.kpis.totalPlots, 0);
    assert.equal(empty.body.kpis.totalLitersDelivered, 0);
    assert.deepEqual(empty.body.recentAppEvents, []);
    assert.deepEqual(empty.body.recentIncidents, []);
  });

  it('GET /api/admin/system-health & GET/PUT /api/admin/settings work without leaking secrets', async () => {
    const health = await request('GET', '/api/admin/system-health');
    assert.equal(health.status, 200);
    assert.equal(typeof health.body.firestoreHealthy, 'boolean');
    assert.equal(typeof health.body.sseClients, 'number');
    assert.equal('passwordHash' in health.body.adminCredentials, false);
    assert.equal('passwordSalt' in health.body.adminCredentials, false);

    const getSet = await request('GET', '/api/admin/settings');
    assert.equal(getSet.status, 200);
    assert.equal(getSet.body.ok, true);
    const origCalibrationDays = getSet.body.settings.calibrationMaxAgeDays;

    const putSet = await request('PUT', '/api/admin/settings', {
      calibrationMaxAgeDays: 10,
      reason: 'Integration test settings update'
    });
    settingsModified = true;
    assert.equal(putSet.status, 200);
    assert.equal(putSet.body.settings.calibrationMaxAgeDays, 10);

    // Restore original value
    await request('PUT', '/api/admin/settings', {
      calibrationMaxAgeDays: origCalibrationDays,
      reason: 'Restore calibrationMaxAgeDays'
    });
  });

  // -------------------------------------------------------------------------
  // 3. FARM, PLOT & CROP CRUD LIFECYCLE
  // -------------------------------------------------------------------------

  it('creates, lists, updates farms, plots, and crops', async () => {
    const farmRes = await request('POST', '/api/admin/farms', {
      id: testFarmId,
      name: 'Integration Test Farm',
      location: 'Salinas, CA',
      region: 'Central Coast',
      totalHectares: 2.5,
      ownerEmail: `owner_${ts}@agrispectra.test`
    });
    assert.equal(farmRes.status, 201);
    assert.equal(farmRes.body.farm.id, testFarmId);
    trackCleanup(`farms/${testFarmId}`);

    const listFarms = await request('GET', `/api/admin/farms?search=${testFarmId}`);
    assert.equal(listFarms.status, 200);
    assert.ok(listFarms.body.farms.some(f => f.id === testFarmId));

    const updFarm = await request('PATCH', `/api/admin/farms/${testFarmId}`, {
      region: 'Monterey Valley',
      totalHectares: 3.0
    });
    assert.equal(updFarm.status, 200);
    assert.equal(updFarm.body.farm.region, 'Monterey Valley');

    const plotRes = await request('POST', `/api/admin/farms/${testFarmId}/plots`, {
      id: testPlotId,
      name: 'Zone A1 Drip',
      crop: 'Roma Tomato',
      plotNumber: 1,
      areaHa: 1.2,
      targetVwcMin: 22,
      targetVwcMax: 34,
      valve: { id: 'G1', flowRate: 600 }
    });
    assert.equal(plotRes.status, 201);
    assert.equal(plotRes.body.plot.valve.state, 'CLOSED');
    trackCleanup(`farms/${testFarmId}/plots/${testPlotId}`);

    const fleetRes = await request('GET', `/api/admin/fleet?farmId=${testFarmId}`);
    assert.equal(fleetRes.status, 200);
    assert.equal(fleetRes.body.plots.length, 1);

    const plotsRes = await request('GET', `/api/admin/farms/${testFarmId}/plots`);
    assert.equal(plotsRes.status, 200);
    assert.equal(plotsRes.body.plots.length, 1);

    // Fleet table pagination: only one page of plots is returned, with the
    // total and open-valve count coming from count aggregations.
    const extraPlotId = `${testPlotId}-b`;
    const extraPlot = await request('POST', `/api/admin/farms/${testFarmId}/plots`, {
      id: extraPlotId, name: 'Zone A2 Drip', crop: 'Roma Tomato', plotNumber: 2, valve: { id: 'G2' }
    });
    assert.equal(extraPlot.status, 201);
    trackCleanup(`farms/${testFarmId}/plots/${extraPlotId}`);

    const page1 = await request('GET', `/api/admin/fleet?farmId=${testFarmId}&limit=1&offset=0`);
    assert.equal(page1.status, 200);
    assert.equal(page1.body.plots.length, 1);
    assert.equal(page1.body.total, 2);
    assert.equal(page1.body.hasMore, true);
    assert.equal(page1.body.openValves, 0);

    const page2 = await request('GET', `/api/admin/fleet?farmId=${testFarmId}&limit=1&offset=1`);
    assert.equal(page2.status, 200);
    assert.equal(page2.body.plots.length, 1);
    assert.equal(page2.body.hasMore, false);
    assert.notEqual(page2.body.plots[0].id, page1.body.plots[0].id);

    const delExtra = await request('DELETE', `/api/admin/farms/${testFarmId}/plots/${extraPlotId}`);
    assert.equal(delExtra.status, 200);

    const updPlot = await request('PATCH', `/api/admin/farms/${testFarmId}/plots/${testPlotId}`, {
      stage: 'Flowering',
      targetVwcMin: 24
    });
    assert.equal(updPlot.status, 200);
    assert.equal(updPlot.body.plot.stage, 'Flowering');

    // Crop CRUD
    const cropCreate = await request('POST', '/api/admin/crops', {
      name: `Integration Tomato ${ts}`,
      scientificName: 'Solanum lycopersicum',
      farmId: testFarmId,
      optimalVwcMin: 22,
      optimalVwcMax: 34,
      optimalPhMin: 6.0,
      optimalPhMax: 6.8,
      targetNitrogen: 140
    });
    assert.equal(cropCreate.status, 201);
    createdCropId = cropCreate.body.crop.id;
    trackCleanup(`farms/${testFarmId}/crops/${createdCropId}`);

    const cropList = await request('GET', `/api/admin/crops?farmId=${testFarmId}`);
    assert.equal(cropList.status, 200);
    assert.ok(cropList.body.crops.some(c => c.id === createdCropId));

    const cropPatch = await request('PATCH', `/api/admin/crops/${createdCropId}`, {
      farmId: testFarmId,
      targetNitrogen: 155
    });
    assert.equal(cropPatch.status, 200);
    assert.equal(cropPatch.body.crop.targetNitrogen, 155);

    const cropDel = await request('DELETE', `/api/admin/crops/${createdCropId}?farmId=${testFarmId}`);
    assert.equal(cropDel.status, 200);
    assert.equal(cropDel.body.deletedId, createdCropId);

    // Global crop must never duplicate under root crops vs collectionGroup('crops')
    const globalCrop = await request('POST', '/api/admin/crops', {
      name: `Global Paddy ${ts}`,
      optimalVwcMin: 30,
      optimalVwcMax: 45,
      optimalPhMin: 5.5,
      optimalPhMax: 6.5
    });
    assert.equal(globalCrop.status, 201);
    const gCropId = globalCrop.body.crop.id;
    trackCleanup(`crops/${gCropId}`);

    const allCropsRes = await request('GET', '/api/admin/crops');
    assert.equal(allCropsRes.status, 200);
    const matches = allCropsRes.body.crops.filter(c => c.id === gCropId);
    assert.equal(matches.length, 1, 'Global crop must appear exactly once without duplicate collectionGroup entry');

    const gCropDel = await request('DELETE', `/api/admin/crops/${gCropId}`);
    assert.equal(gCropDel.status, 200);

    // Clean URL routing for /landing/admin (must not shadow admin.html with admin/ directory 404)
    for (const staticPath of ['/landing/admin', '/landing/admin/', '/landing/admin.html']) {
      const pageRes = await request('GET', staticPath, null, {});
      assert.equal(pageRes.status, 200, `${staticPath} must return 200 HTML`);
      assert.ok(String(pageRes.raw || '').includes('Super Admin Console'), `${staticPath} must serve admin.html`);
    }
  });

  // -------------------------------------------------------------------------
  // 4. USER PROVISIONING, PATCH, SELF-DEMOTION GUARD & REVOKE SESSIONS
  // -------------------------------------------------------------------------

  it('supports user CRUD, duplicate 409 guard, self-demotion 403 block & session revocation', async () => {
    const email = `int_op_${ts}@agrispectra.test`;
    const createRes = await request('POST', '/api/admin/users', {
      name: 'Integration Operator',
      email,
      role: 'field_operator',
      assignedFarms: [testFarmId]
    });
    assert.equal(createRes.status, 201);
    createdUserId = createRes.body.user.uid;
    trackCleanup(`users/${createdUserId}`);

    // Duplicate email rejected
    const dupRes = await request('POST', '/api/admin/users', {
      name: 'Duplicate Operator',
      email,
      role: 'field_operator'
    });
    assert.equal(dupRes.status, 409);

    const patchRes = await request('PATCH', `/api/admin/users/${createdUserId}`, {
      role: 'agronomist',
      title: 'Lead Agronomist',
      status: 'suspended',
      reason: 'Integration audit check'
    });
    assert.equal(patchRes.status, 200);
    assert.equal(patchRes.body.user.role, 'agronomist');
    assert.equal(patchRes.body.user.status, 'suspended');

    const revokeRes = await request('POST', `/api/admin/users/${createdUserId}/revoke-sessions`, {
      reason: 'Integration security check'
    });
    assert.equal(revokeRes.status, 200);
    assert.equal(revokeRes.body.ok, true);
    assert.equal(revokeRes.body.revoked, true);

    // Self-demotion guard (403)
    const superRes = await request('POST', '/api/admin/users', {
      name: 'Temp Superadmin',
      email: `tmp_super_${ts}@agrispectra.test`,
      role: 'superadmin',
      assignedFarms: ['*']
    });
    assert.equal(superRes.status, 201);
    tmpSuperId = superRes.body.user.uid;
    trackCleanup(`users/${tmpSuperId}`);

    const selfToken = makeSignedRoleToken({ uid: tmpSuperId, role: 'superadmin' });
    const selfDemote = await request('PATCH', `/api/admin/users/${tmpSuperId}`, {
      role: 'field_operator'
    }, { Authorization: `Bearer ${selfToken}` });
    assert.equal(selfDemote.status, 403);
  });

  // -------------------------------------------------------------------------
  // 5. HARDWARE FLEET, ESP32 BRIDGE TELEMETRY, KEY ROTATION & SAFETY
  // -------------------------------------------------------------------------

  it('provisions ESP32 device, logs telemetry, rotates key, blocks/unblocks, and enforces safety interlocks', async () => {
    // 1. Register ESP32 via device bridge
    const regRes = await request('POST', '/api/devices/register', {
      deviceId: testDeviceId,
      firmwareVersion: '2.1.0',
      macAddress: 'AA:BB:CC:DD:EE:FF'
    }, { 'X-Enrollment-Key': ENROLLMENT_KEY });
    assert.equal(regRes.status, 201);
    assert.ok(regRes.body.authToken);
    deviceAuthToken = regRes.body.authToken;
    trackCleanup(`devices/${testDeviceId}`);

    // 2. Assign device to testFarmId / testPlotId
    const assignRes = await request('POST', `/api/admin/devices/${testDeviceId}/assign`, {
      farmId: testFarmId,
      plotId: testPlotId,
      gateId: 'G1'
    });
    assert.equal(assignRes.status, 200);
    assert.equal(assignRes.body.device.status, 'ASSIGNED');

    // 3. Verify GET /devices never exposes authToken
    const devList = await request('GET', `/api/admin/devices?farmId=${testFarmId}`);
    assert.equal(devList.status, 200);
    assert.equal(devList.body.devices.length, 1);
    assert.equal('authToken' in devList.body.devices[0], false);

    // 4. Cannot delete farm while device is assigned (409)
    const delFarmBlocked = await request('DELETE', `/api/admin/farms/${testFarmId}`);
    assert.equal(delFarmBlocked.status, 409);

    // 5. Connect the device's persistent WebSocket BEFORE opening the valve -
    // command delivery + ack now only happens over /ws/device (the old HTTP
    // poll/ack endpoints below are intentionally 410 Gone now).
    let esp = await connectWsEsp32({ port: PORT, deviceId: testDeviceId, token: deviceAuthToken });

    const openValve = await request('POST', `/api/admin/farms/${testFarmId}/plots/${testPlotId}/valve`, {
      action: 'OPEN',
      durationMinutes: 10,
      reason: 'Scheduled test run'
    });
    assert.equal(openValve.status, 200);
    assert.equal(openValve.body.plot.valve.state, 'OPEN');
    assert.equal(openValve.body.executionStatus, 'CONFIRMED');
    assert.equal(esp.receivedCommands.length, 1);
    assert.equal(esp.receivedCommands[0].action, 'ON');

    // 6. Legacy HTTP poll/ack endpoints are permanently removed
    const cmdRes = await request('GET', `/api/devices/command?deviceId=${testDeviceId}`, null, {
      'X-Device-Api-Key': deviceAuthToken
    });
    assert.equal(cmdRes.status, 410);
    const ackRes = await request('POST', '/api/devices/ack', { deviceId: testDeviceId }, {
      'X-Device-Api-Key': deviceAuthToken
    });
    assert.equal(ackRes.status, 410);

    // Telemetry now arrives as a WS TELEMETRY frame, not a REST ack payload
    esp.sendTelemetry({ batteryV: 3.89, rssi: -64, pressureBar: 2.2 });
    await new Promise(r => setTimeout(r, 60));

    const telRes = await request('GET', `/api/admin/devices/${testDeviceId}/telemetry?limit=10`);
    assert.equal(telRes.status, 200);
    assert.ok(telRes.body.telemetry.length >= 1);
    assert.equal(telRes.body.telemetry[0].batteryMv, 3890);
    assert.equal(telRes.body.telemetry[0].pressureBar, 2.2);

    // 7. Key rotation invalidates the old device_token for NEW WS connections
    // (the already-open socket above isn't force-killed by rotation alone -
    // that's expected; a compromised token stops working the moment it's
    // used to try to establish a fresh session).
    const rotRes = await request('POST', `/api/admin/devices/${testDeviceId}/rotate-key`, {
      reason: 'Routine key rotation test'
    });
    assert.equal(rotRes.status, 200);
    // 32 random bytes -> 64 hex characters (matches the initial token issued by /api/devices/register)
    assert.ok(rotRes.body.newAuthToken && rotRes.body.newAuthToken.length === 64);
    assert.notEqual(rotRes.body.newAuthToken, deviceAuthToken);

    await assert.rejects(
      () => connectWsEsp32({ port: PORT, deviceId: testDeviceId, token: deviceAuthToken, reportedState: 'ON' }),
      /REGISTER_ACK failed/,
      'Old device_token must be rejected after key rotation'
    );

    deviceAuthToken = rotRes.body.newAuthToken;
    esp = await connectWsEsp32({ port: PORT, deviceId: testDeviceId, token: deviceAuthToken, reportedState: 'ON' });

    // 8. Overpressure telemetry triggers automatic CRITICAL safety incident + interlock
    esp.sendTelemetry({ pressureBar: 5.1, batteryV: 3.88, rssi: -65 });
    await new Promise(r => setTimeout(r, 60));

    const incList = await request('GET', `/api/admin/safety-incidents?farmId=${testFarmId}&status=OPEN`);
    assert.equal(incList.status, 200);
    assert.ok(incList.body.incidents.some(i => i.type === 'OVERPRESSURE_LOCKOUT' && i.severity === 'CRITICAL'));
    const overpressInc = incList.body.incidents.find(i => i.type === 'OVERPRESSURE_LOCKOUT');

    // Close valve always allowed even during incident; formula reason tests CSV escaping next
    const closeValve = await request('POST', `/api/admin/farms/${testFarmId}/plots/${testPlotId}/valve`, {
      action: 'CLOSE',
      reason: "=CMD|' /C calc'!A0"
    });
    assert.equal(closeValve.status, 200);
    assert.equal(closeValve.body.plot.valve.state, 'CLOSED');

    // Open blocked by safety interlock (409) unless overrideInterlock=true
    const blockedOpen = await request('POST', `/api/admin/farms/${testFarmId}/plots/${testPlotId}/valve`, {
      action: 'OPEN',
      durationMinutes: 5
    });
    assert.equal(blockedOpen.status, 409);

    const overrideOpen = await request('POST', `/api/admin/farms/${testFarmId}/plots/${testPlotId}/valve`, {
      action: 'OPEN',
      durationMinutes: 5,
      overrideInterlock: true,
      reason: 'Controlled flush'
    });
    assert.equal(overrideOpen.status, 200);
    assert.ok(overrideOpen.body.interlockWarning);

    // 9. Scoped emergency killswitch requires exact confirmPhrase when supplied, closes valves & disables schedules
    const badPhrase = await request('POST', '/api/admin/emergency-killswitch', {
      farmId: testFarmId,
      reason: 'Wrong phrase test',
      confirmPhrase: 'STOP'
    });
    assert.equal(badPhrase.status, 400);

    const ksRes = await request('POST', '/api/admin/emergency-killswitch', {
      farmId: testFarmId,
      reason: 'Integration killswitch verification',
      confirmPhrase: 'EMERGENCY STOP'
    });
    assert.equal(ksRes.status, 200);
    assert.equal(ksRes.body.ok, true);
    assert.equal(ksRes.body.closedValvesCount, 1);
    assert.ok(ksRes.body.incidentId);

    // Acknowledge & resolve incidents
    const ackInc = await request('POST', `/api/admin/safety-incidents/${overpressInc.id}/acknowledge`, {
      note: 'Technician dispatched'
    });
    assert.equal(ackInc.status, 200);
    assert.equal(ackInc.body.incident.status, 'ACKNOWLEDGED');

    const resInc1 = await request('POST', `/api/admin/safety-incidents/${overpressInc.id}/resolve`, {
      resolutionNote: 'Pressure regulator replaced'
    });
    assert.equal(resInc1.status, 200);
    assert.equal(resInc1.body.incident.status, 'RESOLVED');

    await request('POST', `/api/admin/safety-incidents/${ksRes.body.incidentId}/resolve`, {
      resolutionNote: 'Killswitch drill verified'
    });

    // 10. Block / unblock / unassign / decommission device
    // Blocking a device must force-close its live WebSocket session immediately,
    // not just reject future reconnect attempts.
    const revokedWait = new Promise(resolve => {
      esp.ws.once('close', (code, reasonBuf) => resolve({ code, reason: reasonBuf?.toString('utf8') || '' }));
    });
    const blk = await request('POST', `/api/admin/devices/${testDeviceId}/block`, { reason: 'Maintenance' });
    assert.equal(blk.status, 200);
    assert.equal(blk.body.device.blocked, true);

    const revoked = await revokedWait;
    assert.equal(revoked.code, 4003, 'Blocking must force-close the device\'s active WebSocket session');
    assert.equal(deviceWsManager.isDeviceOnline(testDeviceId), false);

    await assert.rejects(
      () => connectWsEsp32({ port: PORT, deviceId: testDeviceId, token: deviceAuthToken }),
      /REGISTER_ACK failed/,
      'Blocked device must be rejected on reconnect attempts too'
    );

    const unblk = await request('POST', `/api/admin/devices/${testDeviceId}/unblock`, { reason: 'Cleared' });
    assert.equal(unblk.status, 200);
    assert.equal(unblk.body.device.blocked, false);

    const unassign = await request('POST', `/api/admin/devices/${testDeviceId}/unassign`, { reason: 'Relocate' });
    assert.equal(unassign.status, 200);
    assert.equal(unassign.body.device.status, 'UNASSIGNED');

    const decomm = await request('DELETE', `/api/admin/devices/${testDeviceId}`);
    assert.equal(decomm.status, 200);
    assert.equal(decomm.body.deletedDeviceId, testDeviceId);
  });

  // -------------------------------------------------------------------------
  // 6. SCHEDULES, WATER ACCOUNTING, AGRONOMY & CSV INJECTION DEFENSE
  // -------------------------------------------------------------------------

  it('handles schedule CRUD, water accounting, agronomy endpoints, and CSV formula escaping', async () => {
    // Schedule CRUD
    const schedCreate = await request('POST', '/api/admin/schedules', {
      farmId: testFarmId,
      plotId: testPlotId,
      name: 'Morning Pulse',
      daysOfWeek: ['Mon', 'Thu'],
      startTime: '05:30',
      durationMinutes: 20,
      moistureThresholdVwc: 24
    });
    assert.equal(schedCreate.status, 201);
    createdScheduleId = schedCreate.body.schedule.id;
    trackCleanup(`irrigation_schedules/${createdScheduleId}`);

    const schedList = await request('GET', `/api/admin/schedules?farmId=${testFarmId}`);
    assert.equal(schedList.status, 200);
    assert.ok(schedList.body.schedules.some(s => s.id === createdScheduleId));

    const schedPatch = await request('PATCH', `/api/admin/schedules/${createdScheduleId}`, {
      enabled: false,
      durationMinutes: 25
    });
    assert.equal(schedPatch.status, 200);
    assert.equal(schedPatch.body.schedule.enabled, false);
    assert.equal(schedPatch.body.schedule.durationMinutes, 25);

    const schedDel = await request('DELETE', `/api/admin/schedules/${createdScheduleId}`);
    assert.equal(schedDel.status, 200);

    // Water accounting & irrigation logs CSV (verify formula-injection neutralization)
    const waterAcct = await request('GET', `/api/admin/water-accounting?farmId=${testFarmId}&window=24h`);
    assert.equal(waterAcct.status, 200);
    assert.equal(waterAcct.body.ok, true);
    assert.ok(waterAcct.body.totalSessions >= 3);

    const irrCsv = await request('GET', `/api/admin/irrigation-logs?farmId=${testFarmId}&format=csv`);
    assert.equal(irrCsv.status, 200);
    assert.ok(irrCsv.headers['content-type'].includes('text/csv'));
    assert.ok(irrCsv.raw.includes("\"'=CMD|' /C calc'!A0\""), 'Formula payload must be neutralized with leading apostrophe');

    const auditCsv = await request('GET', `/api/admin/audit-logs?farmId=${testFarmId}&format=csv`);
    assert.equal(auditCsv.status, 200);
    assert.ok(auditCsv.headers['content-type'].includes('text/csv'));

    // Agronomy endpoints: seed 1 spectral scan, 1 soil scan, 1 AI recommendation for testFarmId
    const nowIso = new Date().toISOString();
    await Promise.all([
      firestoreClient.setDocument(`spectral_scans/${testScanId}`, {
        id: testScanId,
        scanId: testScanId,
        farmId: testFarmId,
        plotId: testPlotId,
        crop: 'Roma Tomato',
        plantNumber: 'P-101',
        source: 'USB_TYPE_C',
        deviceId: `SPEC-${ts}`,
        firmwareVersion: '1.4.2',
        scannedAt: nowIso,
        syncedAt: nowIso,
        rawReflectance: [0.12, 0.25, 0.81],
        calibrationRef: { calibratedAt: nowIso, darkCurrent: 0.01, whiteReference: 0.98 },
        chemometrics: {
          vitalityScore: 78,
          irrigationUrgency: 'HIGH',
          nitrogenPrescriptionKg: 8.5,
          indices: { ndvi: 0.72, ndre: 0.34, wbi: 0.88, lwi: 0.88, cire: 2.1, pri: 0.04 }
        }
      }),
      firestoreClient.setDocument(`soil_scans/${testSoilId}`, {
        id: testSoilId,
        farmId: testFarmId,
        plotId: testPlotId,
        deviceId: `PROBE-${ts}`,
        source: 'BLUETOOTH_BLE',
        timestamp: nowIso,
        measurements: { moisture: 21.5, temperature: 22.1, ec: 1200, ph: 6.4, nitrogen: 90, phosphorus: 40, potassium: 200 }
      }),
      firestoreClient.setDocument(`farms/${testFarmId}/actionRecommendations/${testRecId}`, {
        id: testRecId,
        farmId: testFarmId,
        plotId: testPlotId,
        crop: 'Roma Tomato',
        severity: 'HIGH',
        status: 'PENDING',
        triggerReason: 'Low VWC and elevated spectral stress',
        suggestedAction: 'OPEN',
        suggestedDurationMinutes: 15,
        waterVolumeLiters: 150,
        generatedAt: nowIso
      })
    ]);
    trackCleanup(`spectral_scans/${testScanId}`);
    trackCleanup(`soil_scans/${testSoilId}`);
    trackCleanup(`farms/${testFarmId}/actionRecommendations/${testRecId}`);

    const specList = await request('GET', `/api/admin/scans/spectral?farmId=${testFarmId}`);
    assert.equal(specList.status, 200);
    assert.ok(specList.body.scans.some(s => s.id === testScanId));

    const specCsv = await request('GET', `/api/admin/scans/spectral?farmId=${testFarmId}&format=csv`);
    assert.equal(specCsv.status, 200);
    assert.ok(specCsv.headers['content-type'].includes('text/csv'));

    const specDetail = await request('GET', `/api/admin/scans/spectral/${testScanId}?farmId=${testFarmId}`);
    assert.equal(specDetail.status, 200);
    assert.equal(specDetail.body.scan.id, testScanId);
    assert.deepEqual(specDetail.body.scan.reflectance76, [0.12, 0.25, 0.81]);

    const soilList = await request('GET', `/api/admin/scans/soil?farmId=${testFarmId}`);
    assert.equal(soilList.status, 200);
    assert.ok(soilList.body.scans.some(s => s.id === testSoilId));

    const calib = await request('GET', '/api/admin/calibration-health');
    assert.equal(calib.status, 200);
    assert.ok(calib.body.devices.some(d => d.deviceSerial === `SPEC-${ts}` && d.status === 'CALIBRATED'));

    const periph = await request('GET', `/api/admin/peripherals?farmId=${testFarmId}`);
    assert.equal(periph.status, 200);
    assert.ok(periph.body.peripherals.length >= 2);

    const recs = await request('GET', `/api/admin/recommendations?farmId=${testFarmId}`);
    assert.equal(recs.status, 200);
    assert.ok(recs.body.recommendations.some(r => r.id === testRecId));

    const resolveRec = await request('POST', `/api/admin/recommendations/${testRecId}/resolve`, {
      farmId: testFarmId,
      action: 'approve',
      note: 'Approved in integration test'
    });
    assert.equal(resolveRec.status, 200);
    assert.equal(resolveRec.body.recommendation.status, 'APPROVED');
  });

  // -------------------------------------------------------------------------
  // 7. COMMERCIAL PLANS, SUBSCRIPTIONS, QUOTAS, TICKETS & FIRMWARE OTA
  // -------------------------------------------------------------------------

  it('manages subscription plans, quotas (with null override fix), tickets, firmware & OTA rollback', async () => {
    const planRes = await request('POST', '/api/admin/subscription-plans', {
      name: `Pro Acreage ${ts}`,
      code: `PRO_${ts}`,
      monthlyPriceUsd: 149,
      maxZones: 12,
      maxDevices: 12,
      maxMonthlyScans: 5000,
      maxUsers: 10,
      otaEnabled: true,
      aiSynergyEnabled: true
    });
    assert.equal(planRes.status, 201);
    createdPlanId = planRes.body.plan.id;
    trackCleanup(`subscription_plans/${createdPlanId}`);

    const plansList = await request('GET', '/api/admin/subscription-plans');
    assert.equal(plansList.status, 200);
    assert.ok(plansList.body.plans.some(p => p.id === createdPlanId));

    const planPatch = await request('PATCH', `/api/admin/subscription-plans/${createdPlanId}`, {
      maxZones: 16
    });
    assert.equal(planPatch.status, 200);
    assert.equal(planPatch.body.plan.maxZones, 16);

    const subPut = await request('PUT', `/api/admin/subscriptions/${testFarmId}`, {
      planId: createdPlanId,
      status: 'active',
      billingProvider: 'stripe'
    });
    assert.equal(subPut.status, 200);
    trackCleanup(`subscriptions/${testFarmId}`);

    const subsList = await request('GET', `/api/admin/subscriptions?search=${testFarmId}`);
    assert.equal(subsList.status, 200);
    assert.ok(subsList.body.subscriptions.some(s => s.farmId === testFarmId));

    const quotasRes = await request('GET', `/api/admin/quotas?farmId=${testFarmId}`);
    assert.equal(quotasRes.status, 200);
    assert.equal(quotasRes.body.quotas.length, 1);
    assert.equal(quotasRes.body.quotas[0].limits.maxZones, 16, 'Plan maxZones must NOT collapse to 0 when quotaOverride is null');
    assert.equal(quotasRes.body.quotas[0].usage.zones, 1);

    // Support Tickets
    const tktRes = await request('POST', '/api/admin/tickets', {
      farmId: testFarmId,
      subject: 'Solenoid pulse verification',
      category: 'HARDWARE',
      priority: 'high',
      description: 'Integration ticket flow'
    });
    assert.equal(tktRes.status, 201);
    createdTicketId = tktRes.body.ticket.id;
    trackCleanup(`support_tickets/${createdTicketId}`);

    const tktList = await request('GET', `/api/admin/tickets?farmId=${testFarmId}`);
    assert.equal(tktList.status, 200);
    assert.ok(tktList.body.tickets.some(t => t.id === createdTicketId));

    const tktPatch = await request('PATCH', `/api/admin/tickets/${createdTicketId}`, {
      status: 'resolved',
      note: 'Verified in lab'
    });
    assert.equal(tktPatch.status, 200);
    assert.equal(tktPatch.body.ticket.status, 'resolved');

    // Firmware Releases & OTA Jobs
    const fwRes = await request('POST', '/api/admin/firmware', {
      targetHardware: 'ESP32_VALVE_CONTROLLER',
      version: `3.2.${ts % 1000}`,
      sha256Checksum: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      binaryUrl: 'https://releases.agrispectra.invalid/fw.bin',
      releaseNotes: 'Integration release'
    });
    assert.equal(fwRes.status, 201);
    createdFirmwareId = fwRes.body.release.id;
    trackCleanup(`firmware_releases/${createdFirmwareId}`);

    const fwList = await request('GET', '/api/admin/firmware');
    assert.equal(fwList.status, 200);
    assert.ok(fwList.body.releases.some(r => r.id === createdFirmwareId));

    const fwPatch = await request('PATCH', `/api/admin/firmware/${createdFirmwareId}`, {
      channel: 'canary'
    });
    assert.equal(fwPatch.status, 200);
    assert.equal(fwPatch.body.release.channel, 'canary');

    const otaRes = await request('POST', '/api/admin/ota-jobs', {
      releaseId: createdFirmwareId,
      targetDeviceId: testDeviceId,
      targetRing: 'canary'
    });
    assert.equal(otaRes.status, 201);
    createdOtaJobId = otaRes.body.job.id;
    trackCleanup(`ota_jobs/${createdOtaJobId}`);

    const otaList = await request('GET', '/api/admin/ota-jobs');
    assert.equal(otaList.status, 200);
    assert.ok(otaList.body.jobs.some(j => j.id === createdOtaJobId));

    const rollbackRes = await request('POST', `/api/admin/ota-jobs/${createdOtaJobId}/rollback`, {
      reason: 'Integration rollback test'
    });
    assert.equal(rollbackRes.status, 200);
    assert.equal(rollbackRes.body.job.status, 'ROLLED_BACK');
  });

  // -------------------------------------------------------------------------
  // 8. SSE REAL-TIME STREAM (HELLO EVENT, FARM SCOPING & CLEAN TEARDOWN)
  // -------------------------------------------------------------------------

  it('GET /api/admin/stream emits hello event, forwards scoped events, and closes cleanly', async () => {
    const events = [];

    await new Promise((resolve, reject) => {
      const req = http.request({
        method: 'GET',
        hostname: '127.0.0.1',
        port: PORT,
        path: `/api/admin/stream?farmId=${encodeURIComponent(testFarmId)}`,
        headers: {
          ...ADMIN_HEADERS,
          Accept: 'text/event-stream'
        }
      }, (res) => {
        try {
          assert.equal(res.statusCode, 200);
          assert.ok(res.headers['content-type'].includes('text/event-stream'));
        } catch (err) {
          req.destroy();
          return reject(err);
        }

        let buf = '';
        let triggeredMutation = false;

        res.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          let idx;
          while ((idx = buf.indexOf('\n\n')) !== -1) {
            const block = buf.slice(0, idx);
            buf = buf.slice(idx + 2);
            const evMatch = block.match(/^event:\s*(.+)$/m);
            const dataMatch = block.match(/^data:\s*(.+)$/m);
            if (evMatch && dataMatch) {
              events.push({ event: evMatch[1].trim(), data: JSON.parse(dataMatch[1]) });
            }
          }

          if (!triggeredMutation && events.some(e => e.event === 'hello')) {
            triggeredMutation = true;
            // Trigger a scoped plot update via HTTP to verify metrics_invalidate + audit_event arrive
            request('PATCH', `/api/admin/farms/${testFarmId}/plots/${testPlotId}`, {
              stage: 'Ripening'
            }).catch(() => {});
          }

          if (events.some(e => e.event === 'metrics_invalidate') && events.some(e => e.event === 'audit_event')) {
            req.destroy();
            resolve();
          }
        });

        res.on('error', () => resolve());
      });

      req.on('error', (err) => {
        if (err.code !== 'ECONNRESET') reject(err);
      });
      req.end();

      setTimeout(() => {
        req.destroy();
        reject(new Error(`Timed out waiting for SSE events; received: ${JSON.stringify(events)}`));
      }, 10000).unref();
    });

    const hello = events.find(e => e.event === 'hello');
    assert.ok(hello, 'SSE stream must emit hello immediately');
    assert.equal(hello.data.farmId, testFarmId);
    assert.ok(hello.data.clientsOnline >= 1);

    const inv = events.find(e => e.event === 'metrics_invalidate');
    assert.ok(inv, 'SSE stream must forward metrics_invalidate for scoped farm');
    assert.equal(inv.data.farmId, testFarmId);
  });

  // -------------------------------------------------------------------------
  // 8b. BULK TABLE ACTIONS (multi-select edit / delete)
  // -------------------------------------------------------------------------

  it('POST /api/admin/bulk edits and deletes selected rows and reports per-row failures', async () => {
    const bulkIds = [`bulk_farm_a_${ts}`, `bulk_farm_b_${ts}`];
    for (const id of bulkIds) {
      const created = await request('POST', '/api/admin/farms', { id, name: `Bulk ${id}`, region: 'Bulk Valley' });
      assert.equal(created.status, 201);
      trackCleanup(`farms/${id}`);
    }

    const edit = await request('POST', '/api/admin/bulk', {
      resource: 'farms',
      action: 'update',
      items: bulkIds.map(id => ({ id })),
      patch: { status: 'archived', name: 'ignored: not a bulk-editable field' }
    });
    assert.equal(edit.status, 200);
    assert.equal(edit.body.allSucceeded, true);
    assert.deepEqual(edit.body.succeeded, bulkIds);
    for (const id of bulkIds) {
      const doc = await firestoreClient.getDoc(`farms/${id}`);
      assert.equal(doc.status, 'archived');
      assert.equal(doc.name, `Bulk ${id}`, 'fields outside the bulk whitelist must not change');
    }

    const badValue = await request('POST', '/api/admin/bulk', {
      resource: 'farms', action: 'update', items: [{ id: bulkIds[0] }], patch: { status: 'deleted' }
    });
    assert.equal(badValue.status, 400);

    const traversal = await request('POST', '/api/admin/bulk', {
      resource: 'peripherals', action: 'delete', items: [{ id: '../farms/' + bulkIds[0] }]
    });
    assert.equal(traversal.status, 400, 'ids containing path separators must be rejected');

    const unknown = await request('POST', '/api/admin/bulk', { resource: 'audit_logs', action: 'delete', items: [{ id: 'x' }] });
    assert.equal(unknown.status, 400, 'audit logs are not bulk-deletable');

    const noEdit = await request('POST', '/api/admin/bulk', {
      resource: 'ota_jobs', action: 'update', items: [{ id: 'x' }], patch: { status: 'x' }
    });
    assert.equal(noEdit.status, 400);

    const unauth = await request('POST', '/api/admin/bulk', { resource: 'farms', action: 'delete', items: [{ id: bulkIds[0] }] }, {});
    assert.equal(unauth.status, 401);

    const missingId = `bulk_missing_${ts}`;
    const del = await request('POST', '/api/admin/bulk', {
      resource: 'farms',
      action: 'delete',
      items: [...bulkIds, missingId].map(id => ({ id }))
    });
    assert.equal(del.status, 200);
    assert.equal(del.body.allSucceeded, false);
    assert.deepEqual(del.body.succeeded, bulkIds);
    assert.equal(del.body.failed.length, 1);
    assert.equal(del.body.failed[0].id, missingId);
    assert.equal(del.body.failed[0].status, 404);
    for (const id of bulkIds) {
      assert.equal(await firestoreClient.getDoc(`farms/${id}`), null);
    }

    const ticketIds = [];
    for (const n of [1, 2]) {
      const t = await request('POST', '/api/admin/tickets', { subject: `Bulk ticket ${n} ${ts}`, priority: 'P3' });
      assert.equal(t.status, 201);
      const tid = t.body.ticket?.id || t.body.data?.id;
      assert.ok(tid);
      ticketIds.push(tid);
      trackCleanup(`support_tickets/${tid}`);
    }
    const tEdit = await request('POST', '/api/admin/bulk', {
      resource: 'tickets', action: 'update', items: ticketIds.map(id => ({ id })), patch: { status: 'closed', priority: 'P1' }
    });
    assert.equal(tEdit.status, 200);
    assert.equal(tEdit.body.allSucceeded, true);
    const tDoc = await firestoreClient.getDoc(`support_tickets/${ticketIds[0]}`);
    assert.equal(tDoc.status, 'closed');
    assert.equal(tDoc.priority, 'p1');

    const tDel = await request('POST', '/api/admin/bulk', {
      resource: 'tickets', action: 'delete', items: ticketIds.map(id => ({ id }))
    });
    assert.equal(tDel.status, 200);
    assert.deepEqual(tDel.body.succeeded, ticketIds);
    assert.equal(await firestoreClient.getDoc(`support_tickets/${ticketIds[1]}`), null);
  });

  // -------------------------------------------------------------------------
  // 9. PLOT & FARM CLEANUP VIA HTTP DELETE
  // -------------------------------------------------------------------------

  it('deletes plot and farm cleanly via HTTP DELETE once unassigned', async () => {
    const delPlot = await request('DELETE', `/api/admin/farms/${testFarmId}/plots/${testPlotId}`);
    assert.equal(delPlot.status, 200);
    assert.equal(delPlot.body.deletedId, testPlotId);

    const delFarm = await request('DELETE', `/api/admin/farms/${testFarmId}`);
    assert.equal(delFarm.status, 200);
    assert.equal(delFarm.body.deletedId, testFarmId);
  });
});
