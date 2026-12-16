/**
 * AgriSpectra Persistent WebSocket Valve Control — Comprehensive E2E Verification Suite
 *
 * Verifies ALL 7 required operational & resilience scenarios directly against the
 * Express + WebSocket (`ws`) backend:
 *   Test 1: Single Device ON/OFF WebSocket actuation, hashed auth, ACK confirmation & NOOP check
 *   Test 2: Multiple Devices Isolation (ESP32_001..ESP32_005 = Valve 1..5, zero broadcast)
 *   Test 3: Connection Loss, Offline Rejection (503), Stale Socket Replacement, Safe Reconnect
 *   Test 4: Duplicate Command & Expiry Idempotency
 *   Test 5: ACK Timeout (504) & Hardware Failure (502) without falsifying confirmed valve state
 *   Test 6: Security & Regression (No MAC-only auth, tenant RBAC, killswitch over WS, telemetry)
 *   Test 7: Complete HTTP Polling & MQTT Elimination Verification
 */

process.env.NODE_ENV = 'test';
process.env.ENROLLMENT_KEY = process.env.ENROLLMENT_KEY || 'test_ws_enrollment_key_2026';

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import WebSocket from 'ws';

import { app, attachWebSockets } from '../server.js';
import { firestoreClient } from '../services/firestoreClient.js';
import { deviceWsManager } from '../services/deviceWsManager.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const API_SECRET = process.env.ENTERPRISE_API_SECRET || (process.env.ENTERPRISE_API_SECRET = `test_${crypto.randomBytes(16).toString('hex')}`);
const ENROLLMENT_KEY = process.env.ENROLLMENT_KEY;

function setupIsolatedMemoryDb() {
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
          data: () => (exists ? structuredClone(val) : undefined)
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

  function makeQuery(basePath, isGroup) {
    return {
      where() { return this; },
      orderBy() { return this; },
      limit() { return this; },
      doc(id) { return makeDoc(`${basePath}/${id}`); },
      async get() {
        const prefix = isGroup ? `/${basePath}/` : `${basePath}/`;
        const docs = [];
        for (const [k, v] of store.entries()) {
          if (isGroup) {
            if (!k.includes(prefix)) continue;
            const after = k.split(prefix).pop();
            if (after && !after.includes('/')) {
              docs.push({ id: after, ref: makeDoc(k), data: () => structuredClone(v) });
            }
          } else {
            if (!k.startsWith(prefix)) continue;
            const rem = k.slice(prefix.length);
            if (rem && !rem.includes('/')) {
              docs.push({ id: rem, ref: makeDoc(k), data: () => structuredClone(v) });
            }
          }
        }
        return { docs, empty: docs.length === 0, size: docs.length };
      }
    };
  }

  firestoreClient.adminDb = {
    doc: (p) => makeDoc(p),
    collection: (c) => makeQuery(c, false),
    collectionGroup: (c) => makeQuery(c, true)
  };
  firestoreClient.isConnected = true;
  firestoreClient.authProvider = 'In-Memory WS Test Store';
  return store;
}

describe('AgriSpectra Persistent WebSocket Valve Control (Tests 1-7)', () => {
  let server;
  let port;
  let memStore;
  const openSockets = new Set();

  async function request(method, reqPath, body = null, extraHeaders = {}) {
    return new Promise((resolve, reject) => {
      const payload = body !== null ? JSON.stringify(body) : null;
      const req = http.request({
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers: {
          'X-Enterprise-Secret': API_SECRET,
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...extraHeaders
        }
      }, (res) => {
        let raw = '';
        res.on('data', chunk => { raw += chunk; });
        res.on('end', () => {
          let parsed = null;
          try { parsed = raw ? JSON.parse(raw) : null; } catch { parsed = { raw }; }
          resolve({ status: res.statusCode, headers: res.headers, body: parsed });
        });
      });
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  async function provisionAndPairDevice({ deviceId, farmId, plotId, valveId }) {
    const reg = await request('POST', '/api/devices/register', {
      deviceId,
      firmwareVersion: '3.0.0-ws',
      valveId
    }, { 'X-Enrollment-Key': ENROLLMENT_KEY });
    assert.equal(reg.status, 201);
    const token = reg.body.deviceToken;

    await firestoreClient.setDocument(`farms/${farmId}`, {
      id: farmId,
      name: `WS Farm ${farmId}`,
      ownerId: 'usr_farm_ws_1'
    }, { merge: false });

    await firestoreClient.setDocument(`farms/${farmId}/plots/${plotId}`, {
      id: plotId,
      farmId,
      plotNumber: Number(plotId.replace(/\D+/g, '')) || 1,
      crop: 'Tomato',
      valve: {
        id: valveId,
        state: 'CLOSED',
        desiredState: 'CLOSED',
        reportedState: 'OFF',
        flowRate: 480
      }
    }, { merge: false });

    const assign = await request('POST', `/api/admin/devices/${deviceId}/assign`, {
      farmId,
      plotId,
      gateId: valveId
    });
    assert.equal(assign.status, 200);
    return { token };
  }

  function connectEsp32Client({ deviceId, token, reportedState = 'OFF', autoAck = true, failAck = false, ackDelayMs = 10 }) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/device`);
      openSockets.add(ws);
      const receivedCommands = [];
      const seenCommandIds = new Set();
      let currentReported = reportedState;

      ws.on('open', () => {
        if (deviceId !== undefined && token !== undefined) {
          ws.send(JSON.stringify({
            type: 'DEVICE_REGISTER',
            device_id: deviceId,
            device_token: token,
            firmware_version: '3.0.0-ws',
            reported_state: currentReported
          }));
        }
      });

      ws.on('message', (buf) => {
        const msg = JSON.parse(buf.toString('utf8'));
        if (msg.type === 'REGISTER_ACK') {
          if (msg.ok) {
            resolve({
              ws,
              receivedCommands,
              getReportedState: () => currentReported,
              sendRaw: (obj) => ws.send(JSON.stringify(obj))
            });
          } else {
            reject(new Error(`REGISTER_ACK failed: ${msg.error}`));
          }
          return;
        }
        if (msg.type === 'VALVE_COMMAND') {
          receivedCommands.push(msg);
          if (!autoAck) return;

          setTimeout(() => {
            if (ws.readyState !== WebSocket.OPEN) return;
            if (failAck) {
              ws.send(JSON.stringify({
                type: 'COMMAND_ACK',
                command_id: msg.command_id,
                device_id: deviceId,
                execution_status: 'FAILED',
                reported_state: currentReported,
                error: 'SOLENOID_STUCK'
              }));
              return;
            }
            const duplicate = seenCommandIds.has(msg.command_id);
            if (!duplicate) {
              seenCommandIds.add(msg.command_id);
              currentReported = msg.action === 'ON' ? 'ON' : 'OFF';
            }
            ws.send(JSON.stringify({
              type: 'COMMAND_ACK',
              command_id: msg.command_id,
              device_id: deviceId,
              execution_status: duplicate ? 'DUPLICATE_IGNORED' : 'SUCCESS',
              reported_state: currentReported,
              relay_output_state: currentReported,
              timestamp: new Date().toISOString(),
              flow_detected: false,
              duplicate_ignored: duplicate
            }));
          }, ackDelayMs);
        }
      });

      ws.on('close', (code, reasonBuf) => {
        openSockets.delete(ws);
        reject(new Error(`WS closed (${code}): ${reasonBuf?.toString('utf8') || ''}`));
      });

      ws.on('error', (err) => reject(err));
    });
  }

  before(async () => {
    // firestoreClient's constructor kicks off a real (async) Admin SDK init
    // as soon as the module is first imported. If that settles AFTER we
    // inject the in-memory mock below, it overwrites `adminDb` right back to
    // the real (and currently quota-exhausted) Firestore client out from
    // under us. Let it finish first so our mock is the last writer.
    await firestoreClient.ensureReady().catch(() => {});
    memStore = setupIsolatedMemoryDb();
    server = http.createServer(app);
    attachWebSockets(server);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
  });

  after(async () => {
    for (const ws of openSockets) {
      try { ws.terminate(); } catch {}
    }
    openSockets.clear();
    deviceWsManager.close();
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('Test 1: Single Device ON/OFF via persistent WebSocket + NOOP check + real-time client push', async () => {
    const farmId = 'farm_ws_single';
    const plotId = 'plot-1';
    const deviceId = 'ESP32_SINGLE_001';
    const { token } = await provisionAndPairDevice({ deviceId, farmId, plotId, valveId: 'G1' });

    // Connect real-time mobile /ws/client listener
    const clientEvents = [];
    const clientWs = await new Promise((resolve, reject) => {
      const cws = new WebSocket(`ws://127.0.0.1:${port}/ws/client?farmId=${farmId}&token=${encodeURIComponent(API_SECRET)}`);
      openSockets.add(cws);
      cws.on('message', (d) => {
        const ev = JSON.parse(d.toString('utf8'));
        clientEvents.push(ev);
        if (ev.type === 'CONNECTED') resolve(cws);
      });
      cws.on('error', reject);
    });

    const esp = await connectEsp32Client({ deviceId, token });
    assert.equal(deviceWsManager.isDeviceOnline(deviceId), true);

    // 1. Turn ON -> receives VALVE_COMMAND (ON), ACKs, confirms DB state OPEN / ON
    const onRes = await request('POST', `/api/farms/${farmId}/plots/${plotId}/valve`, {
      action: 'ON',
      durationMinutes: 15
    });
    assert.equal(onRes.status, 200);
    assert.equal(onRes.body.executionStatus, 'CONFIRMED');
    assert.equal(onRes.body.state, 'OPEN');
    assert.equal(onRes.body.reportedState, 'ON');
    assert.equal(esp.receivedCommands.length, 1);
    assert.equal(esp.receivedCommands[0].action, 'ON');
    assert.ok(esp.receivedCommands[0].expires_at);

    // Real-time /ws/client received PENDING then CONFIRMED
    await new Promise(r => setTimeout(r, 30));
    const statuses = clientEvents
      .filter(e => e.type === 'valve_ack' && e.data?.plotId === plotId)
      .map(e => e.data.executionStatus);
    assert.ok(statuses.includes('PENDING'), 'Client should receive real-time PENDING update');
    assert.ok(statuses.includes('CONFIRMED'), 'Client should receive real-time CONFIRMED update');

    // 2. Repeat ON -> short-circuited NOOP without hitting hardware
    const noopRes = await request('POST', `/api/farms/${farmId}/plots/${plotId}/valve`, { action: 'ON' });
    assert.equal(noopRes.status, 200);
    assert.equal(noopRes.body.noop, true);
    assert.equal(esp.receivedCommands.length, 1, 'NOOP must not re-send hardware command');

    // 3. Turn OFF -> confirmed OFF / CLOSED
    const offRes = await request('POST', `/api/farms/${farmId}/plots/${plotId}/valve`, { action: 'OFF' });
    assert.equal(offRes.status, 200);
    assert.equal(offRes.body.state, 'CLOSED');
    assert.equal(offRes.body.reportedState, 'OFF');
    assert.equal(esp.receivedCommands.length, 2);

    // Verify stored command audit doc in Firestore commands collection
    const cmdDoc = await firestoreClient.getDoc(`commands/${offRes.body.commandId}`);
    assert.equal(cmdDoc.status, 'CONFIRMED');
    assert.equal(cmdDoc.deviceId, deviceId);
    assert.ok(cmdDoc.acknowledgedAt);

    esp.ws.close();
    clientWs.close();
  });

  it('Test 2: Multiple Devices Isolation (5 ESP32s = 5 Valves, strict per-device routing, no spoofing)', async () => {
    const farmId = 'farm_ws_multi';
    const devices = [];

    for (let i = 1; i <= 5; i++) {
      const deviceId = `ESP32_00${i}`;
      const plotId = `plot-${i}`;
      const valveId = `G${i}`;
      const { token } = await provisionAndPairDevice({ deviceId, farmId, plotId, valveId });
      const client = await connectEsp32Client({ deviceId, token });
      devices.push({ deviceId, plotId, valveId, client });
    }

    // Command ONLY Valve 3 (ESP32_003) ON
    const res = await request('POST', `/api/farms/${farmId}/plots/plot-3/valve`, { action: 'ON' });
    assert.equal(res.status, 200);
    assert.equal(res.body.state, 'OPEN');

    for (const d of devices) {
      if (d.deviceId === 'ESP32_003') {
        assert.equal(d.client.receivedCommands.length, 1);
        assert.equal(d.client.receivedCommands[0].device_id, 'ESP32_003');
      } else {
        assert.equal(d.client.receivedCommands.length, 0, `${d.deviceId} must NOT receive broadcast commands`);
      }
    }

    // Security: ESP32_002 tries to send a spoofed COMMAND_ACK pretending to be ESP32_003
    devices[1].client.sendRaw({
      type: 'COMMAND_ACK',
      command_id: 'CMD_SPOOFED',
      device_id: 'ESP32_003',
      execution_status: 'SUCCESS',
      reported_state: 'OFF'
    });
    const spoofWait = await new Promise(resolve => {
      const onMsg = (buf) => {
        const m = JSON.parse(buf.toString('utf8'));
        if (m.error === 'DEVICE_ID_MISMATCH') {
          devices[1].client.ws.off('message', onMsg);
          resolve(true);
        }
      };
      devices[1].client.ws.on('message', onMsg);
    });
    assert.equal(spoofWait, true);

    for (const d of devices) d.client.ws.close();
  });

  it('Test 3: Connection Loss -> Offline 503, Duplicate Stale Replacement, & Safe Reconnect Reconciliation', async () => {
    const farmId = 'farm_ws_reconnect';
    const plotId = 'plot-1';
    const deviceId = 'ESP32_RECON_001';
    const { token } = await provisionAndPairDevice({ deviceId, farmId, plotId, valveId: 'G1' });

    const esp1 = await connectEsp32Client({ deviceId, token });
    assert.equal(deviceWsManager.isDeviceOnline(deviceId), true);

    // 1. Stale duplicate connection replacement must NOT cause false OFFLINE
    const esp2 = await connectEsp32Client({ deviceId, token });
    await new Promise(r => setTimeout(r, 40));
    assert.equal(deviceWsManager.isDeviceOnline(deviceId), true, 'New connection must remain ONLINE after superseding old socket');

    // 2. Drop esp2 abruptly -> DB marks OFFLINE & subsequent command rejects with 503
    esp2.ws.terminate();
    await new Promise(r => setTimeout(r, 50));
    assert.equal(deviceWsManager.isDeviceOnline(deviceId), false);

    const offlineDevDoc = await firestoreClient.getDoc(`devices/${deviceId}`);
    assert.equal(offlineDevDoc.connectionStatus, 'OFFLINE');

    const offlineCmd = await request('POST', `/api/farms/${farmId}/plots/${plotId}/valve`, { action: 'ON' });
    assert.equal(offlineCmd.status, 503, 'Offline ESP32 must return clear 503 OFFLINE response');

    const plotAfterOffline = await firestoreClient.getDoc(`farms/${farmId}/plots/${plotId}`);
    assert.equal(plotAfterOffline.valve.state, 'CLOSED', 'Offline attempt must never mark valve OPEN');

    // 3. Reconnect with safe OFF -> must NOT blindly auto-open
    const esp3 = await connectEsp32Client({ deviceId, token, reportedState: 'OFF' });
    await new Promise(r => setTimeout(r, 40));
    assert.equal(esp3.receivedCommands.length, 0, 'Reconnect must NOT auto-open from prior failed attempt');

    // Now valid ON command succeeds
    const res = await request('POST', `/api/farms/${farmId}/plots/${plotId}/valve`, { action: 'ON' });
    assert.equal(res.status, 200);
    assert.equal(res.body.state, 'OPEN');

    // 4. Fail-safe reconciliation: DB says CLOSED while reconnecting ESP32 reports OPEN -> sends fresh OFF safety cmd
    esp3.ws.terminate();
    await new Promise(r => setTimeout(r, 40));
    await firestoreClient.setDocument(`farms/${farmId}/plots/${plotId}`, {
      valve: { state: 'CLOSED', desiredState: 'CLOSED', reportedState: 'OFF' }
    }, { merge: true });

    const esp4 = await connectEsp32Client({ deviceId, token, reportedState: 'ON' });
    await new Promise(r => setTimeout(r, 50));
    assert.equal(esp4.receivedCommands.length, 1);
    assert.equal(esp4.receivedCommands[0].action, 'OFF', 'Must immediately issue fail-safe OFF if DB=CLOSED and HW=ON');

    esp4.ws.close();
  });

  it('Test 4: Duplicate & Idempotency Key Protection', async () => {
    const farmId = 'farm_ws_dedup';
    const plotId = 'plot-1';
    const deviceId = 'ESP32_DEDUP_001';
    const { token } = await provisionAndPairDevice({ deviceId, farmId, plotId, valveId: 'G1' });

    const esp = await connectEsp32Client({ deviceId, token, ackDelayMs: 60 });

    // Send two simultaneous ON requests -> second hits ALREADY_PENDING without double command
    const [r1, r2] = await Promise.all([
      request('POST', `/api/farms/${farmId}/plots/${plotId}/valve`, { action: 'ON', idempotencyKey: 'tap-same-1' }),
      request('POST', `/api/farms/${farmId}/plots/${plotId}/valve`, { action: 'ON' })
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.equal(esp.receivedCommands.length, 1, 'Duplicate in-flight tap must execute only ONCE');

    // Replay same idempotencyKey -> deduplicated without hitting device again
    const r3 = await request('POST', `/api/farms/${farmId}/plots/${plotId}/valve`, {
      action: 'OFF',
      idempotencyKey: 'tap-same-1'
    });
    assert.equal(r3.status, 200);
    assert.equal(esp.receivedCommands.length, 1, 'Idempotency key replay must not trigger extra hardware send');

    esp.ws.close();
  });

  it('Test 5: Acknowledgement Timeout (504) and Hardware Error ACK (502)', async () => {
    const farmId = 'farm_ws_timeout';
    const plotId = 'plot-1';
    const deviceId = 'ESP32_TIMEOUT_001';
    const { token } = await provisionAndPairDevice({ deviceId, farmId, plotId, valveId: 'G1' });

    // 1. Silent device (never sends COMMAND_ACK) -> timeout triggers cleanly
    const silentEsp = await connectEsp32Client({ deviceId, token, autoAck: false });
    const timeoutRes = await request('POST', `/api/farms/${farmId}/plots/${plotId}/valve`, {
      action: 'ON',
      timeoutMs: 450
    });
    assert.equal(timeoutRes.status, 504);

    const plotAfterTimeout = await firestoreClient.getDoc(`farms/${farmId}/plots/${plotId}`);
    assert.equal(plotAfterTimeout.valve.executionStatus, 'TIMEOUT');
    assert.equal(plotAfterTimeout.valve.state, 'CLOSED', 'Timed out ON command must NEVER mark valve OPEN');
    silentEsp.ws.close();

    // 2. Hardware reports FAILED ACK -> 502 error & state stays CLOSED
    await new Promise(r => setTimeout(r, 30));
    const failEsp = await connectEsp32Client({ deviceId, token, failAck: true });
    const failRes = await request('POST', `/api/farms/${farmId}/plots/${plotId}/valve`, {
      action: 'ON'
    });
    assert.equal(failRes.status, 502);

    const plotAfterFail = await firestoreClient.getDoc(`farms/${farmId}/plots/${plotId}`);
    assert.equal(plotAfterFail.valve.executionStatus, 'FAILED');
    assert.equal(plotAfterFail.valve.state, 'CLOSED');
    failEsp.ws.close();
  });

  it('Test 6: Auth Security, Tenant Isolation, Token Non-Leak, Killswitch & Telemetry', async () => {
    const farmId = 'farm_ws_sec';
    const plotId = 'plot-1';
    const deviceId = 'ESP32_SEC_001';
    const { token } = await provisionAndPairDevice({ deviceId, farmId, plotId, valveId: 'G1' });

    // 1. MAC-only auth (missing device_id / device_token) must be rejected
    await assert.rejects(
      () => connectEsp32Client({ deviceId: '', token: '' }),
      /WS closed|REGISTER_ACK failed/
    );

    // 2. Wrong device_token must be rejected
    await assert.rejects(
      () => connectEsp32Client({ deviceId, token: 'wrong_token_0000000000000000' }),
      /WS closed|REGISTER_ACK failed/
    );

    // 3. Token & hash never leak via admin device listing
    const devList = await request('GET', `/api/admin/devices?farmId=${farmId}`);
    assert.equal(devList.status, 200);
    const listed = devList.body.devices.find(d => d.deviceId === deviceId);
    assert.ok(listed);
    assert.equal('authToken' in listed, false);
    assert.equal('deviceTokenHash' in listed, false);
    assert.equal('device_token_hash' in listed, false);

    // 4. Cross-tenant farmer blocked (403). Must override the helper's default
    // X-Enterprise-Secret with an empty value - authenticate() checks that
    // header before the Authorization Bearer token, so leaving it in place
    // would authenticate this request as superadmin and never actually
    // exercise the farmer-token/tenant-isolation path at all.
    const crossTenant = await request('POST', `/api/farms/${farmId}/plots/${plotId}/valve`, {
      action: 'ON'
    }, { Authorization: 'Bearer farmer-token', 'X-Enterprise-Secret': '' }); // farmer-token is only assigned farm-valley-1
    assert.equal(crossTenant.status, 403);

    // 5. Connect real ESP32, open valve, then test Emergency Killswitch over WebSocket
    const esp = await connectEsp32Client({ deviceId, token });
    const onRes = await request('POST', `/api/farms/${farmId}/plots/${plotId}/valve`, { action: 'ON' });
    assert.equal(onRes.status, 200);

    const ksRes = await request('POST', '/api/admin/emergency-killswitch', {
      farmId,
      confirmPhrase: 'EMERGENCY STOP',
      reason: 'WS Security Drill'
    });
    assert.equal(ksRes.status, 200);
    await new Promise(r => setTimeout(r, 40));
    assert.ok(esp.receivedCommands.some(c => c.action === 'OFF'), 'Killswitch must push OFF over WebSocket');

    // 6. Existing soil/environmental telemetry still works via REST
    const telRes = await request('POST', '/api/devices/telemetry', {
      deviceId,
      telemetry: { rssi: -62, batteryV: 12.6, flowLph: 450, pressureBar: 1.9, soilMoisture: 24.5 }
    }, { 'X-Device-Api-Key': token });
    assert.equal(telRes.status, 200);
    assert.equal(telRes.body.ok, true);

    esp.ws.close();
  });

  it('Test 6b: WebSocket TELEMETRY is pushed live to /ws/client for the valve telemetry grid', async () => {
    const farmId = 'farm_ws_live_grid';
    const plotId = 'plot-3';
    const deviceId = 'ESP32_GRID_003';
    const { token } = await provisionAndPairDevice({ deviceId, farmId, plotId, valveId: 'G3' });

    const clientEvents = [];
    await new Promise((resolve, reject) => {
      const cws = new WebSocket(`ws://127.0.0.1:${port}/ws/client?farmId=${farmId}&token=${encodeURIComponent(API_SECRET)}`);
      openSockets.add(cws);
      cws.on('message', (d) => {
        const ev = JSON.parse(d.toString('utf8'));
        clientEvents.push(ev);
        if (ev.type === 'CONNECTED') resolve(cws);
      });
      cws.on('error', reject);
    });

    const esp = await connectEsp32Client({ deviceId, token });
    esp.sendRaw({
      type: 'TELEMETRY',
      device_id: deviceId,
      telemetry: { rssi: -71, batteryV: 12.4, flowLph: 432, pressureBar: 2.05, soilMoisture: 27.5 }
    });

    let liveEvent = null;
    for (let i = 0; i < 50 && !liveEvent; i++) {
      await new Promise(r => setTimeout(r, 20));
      liveEvent = clientEvents.find(e => e.type === 'device_telemetry' && e.data?.deviceId === deviceId);
    }
    assert.ok(liveEvent, 'Client should receive device_telemetry for WS-delivered telemetry');
    assert.equal(liveEvent.data.farmId, farmId);
    assert.equal(liveEvent.data.plotId, plotId);
    assert.equal(liveEvent.data.telemetry.flowLph, 432);
    assert.equal(liveEvent.data.telemetry.pressureBar, 2.05);
    assert.equal(liveEvent.data.telemetry.soilMoisture, 27.5);
    assert.equal(liveEvent.data.telemetry.batteryV, 12.4);
    assert.equal(liveEvent.data.telemetry.rssi, -71);

    esp.ws.close();
  });

  it('Test 7: HTTP Command Polling & MQTT Artifacts Completely Eliminated', async () => {
    // 1. Legacy HTTP polling & HTTP poll-ACK endpoints return 410 Gone
    const pollRes = await request('GET', '/api/devices/command?deviceId=ESP32_SINGLE_001');
    assert.equal(pollRes.status, 410);
    assert.equal(pollRes.body.code, 'HTTP_POLLING_REMOVED');

    const ackHttpRes = await request('POST', '/api/devices/ack', { deviceId: 'ESP32_SINGLE_001' });
    assert.equal(ackHttpRes.status, 410);
    assert.equal(ackHttpRes.body.code, 'HTTP_POLLING_ACK_REMOVED');

    // 2. MQTT bridge and HTTP command cache files do not exist
    const backendDir = path.resolve(__dirname, '..');
    assert.equal(fs.existsSync(path.join(backendDir, 'services/mqttBridge.js')), false);
    assert.equal(fs.existsSync(path.join(backendDir, 'services/deviceCommandCache.js')), false);

    // 3. backend/package.json has ws & ioredis, NOT mqtt
    const pkg = JSON.parse(fs.readFileSync(path.join(backendDir, 'package.json'), 'utf8'));
    assert.equal(Boolean(pkg.dependencies?.mqtt), false);
    assert.ok(pkg.dependencies?.ws);

    // 4. ESP32 firmware source has WebSockets & ZERO HTTP command polling
    const inoPath = path.resolve(backendDir, '../firmware/ESP32_TTGO_LoRa32_IrrigationValve/ESP32_TTGO_LoRa32_IrrigationValve.ino');
    const ino = fs.readFileSync(inoPath, 'utf8');
    assert.equal(ino.includes('GET_COMMAND_URL'), false);
    assert.equal(ino.includes('/api/devices/command'), false);
    assert.equal(ino.includes('POLL_INTERVAL_MS'), false);
    assert.ok(ino.includes('WebSocketsClient.h'));
    assert.ok(ino.includes('DEVICE_REGISTER'));
    assert.ok(ino.includes('VALVE_COMMAND'));
    assert.ok(ino.includes('COMMAND_ACK'));
  });
});
