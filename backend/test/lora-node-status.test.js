process.env.NODE_ENV = 'test';
process.env.ENROLLMENT_KEY = process.env.ENROLLMENT_KEY || 'test_ws_enrollment_key_2026';

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import WebSocket from 'ws';

import { app, attachWebSockets } from '../server.js';
import { firestoreClient } from '../services/firestoreClient.js';
import { deviceWsManager } from '../services/deviceWsManager.js';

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

  function makeQuery(basePath, isGroup, filters = []) {
    return {
      where(field, op, value) {
        return makeQuery(basePath, isGroup, [...filters, { field, op, value }]);
      },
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
            if (!after || after.includes('/')) continue;
          } else {
            if (!k.startsWith(prefix)) continue;
            const rem = k.slice(prefix.length);
            if (!rem || rem.includes('/')) continue;
          }
          const matched = filters.every(({ field, op, value }) => (op === '==' ? v?.[field] === value : true));
          if (!matched) continue;
          const id = k.split('/').pop();
          docs.push({ id, ref: makeDoc(k), data: () => structuredClone(v) });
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
  firestoreClient.authProvider = 'In-Memory LoRa Test Store';
  return store;
}

describe('LoRa Gateway <-> Child Node Online Status & Valve Control E2E', () => {
  let server;
  let port;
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
          resolve({ status: res.statusCode, body: parsed });
        });
      });
      req.on('error', reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  function connectGatewayWs(deviceId, token) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/device`);
      openSockets.add(ws);
      const msgs = [];

      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8'));
        msgs.push(msg);
        if (msg.type === 'REGISTER_ACK') {
          if (msg.ok) resolve({ ws, msgs });
          else reject(new Error(msg.error || 'REGISTER_ACK failed'));
        }
        if (msg.type === 'FORWARD_TO_NODE') {
          ws.send(JSON.stringify({
            type: 'NODE_COMMAND_ACK',
            node_id: msg.target_node_id,
            command_id: msg.gateway_command_id,
            execution_status: 'SUCCESS',
            reported_state: msg.state || 'OPEN'
          }));
        }
      });

      ws.on('open', () => {
        ws.send(JSON.stringify({
          type: 'DEVICE_REGISTER',
          device_id: deviceId,
          device_token: token,
          firmware_version: '1.0.0',
          reported_state: 'OFF'
        }));
      });
      ws.on('error', reject);
    });
  }

  before(async () => {
    await firestoreClient.ensureReady().catch(() => {});
    setupIsolatedMemoryDb();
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
    await new Promise((resolve) => server.close(resolve));
  });

  it('tracks LoRa node online status, telemetry, valve actuation, and gateway disconnect', async () => {
    const gwId = 'ESP32_GW_LORA_01';
    const nodeId = 'NODE_LORA_CHILD_01';
    const farmId = 'farm_lora_test';
    const plotG2 = 'plot_g2';

    const gwReg = await request('POST', '/api/devices/register', {
      deviceId: gwId,
      deviceType: 'GATEWAY',
      firmwareVersion: '1.0.0'
    }, { 'X-Enrollment-Key': ENROLLMENT_KEY });
    assert.equal(gwReg.status, 201);
    const gwToken = gwReg.body.deviceToken;

    const nodeReg = await request('POST', '/api/devices/register', {
      deviceId: nodeId,
      deviceType: 'NODE',
      gatewayId: gwId,
      firmwareVersion: '3.0.0-node'
    }, { 'X-Enrollment-Key': ENROLLMENT_KEY });
    assert.equal(nodeReg.status, 201);

    await firestoreClient.setDocument(`farms/${farmId}`, { id: farmId, name: 'LoRa Farm', ownerId: 'owner_1' });
    await firestoreClient.setDocument(`farms/${farmId}/plots/${plotG2}`, {
      id: plotG2,
      farmId,
      valve: { id: 'G2', state: 'CLOSED', desiredState: 'CLOSED', reportedState: 'OFF' }
    });

    const assignNode = await request('POST', `/api/admin/devices/${nodeId}/assign`, {
      farmId,
      plotId: plotG2,
      gateId: 'G2'
    });
    assert.equal(assignNode.status, 200);

    const { ws, msgs } = await connectGatewayWs(gwId, gwToken);

    // Before NODE_STATUS_UPDATE, node must remain OFFLINE
    assert.equal(deviceWsManager.isDeviceOnline(gwId), true);
    assert.equal(deviceWsManager.isDeviceOnline(nodeId), false);

    // Gateway forwards LoRa heartbeat status + telemetry for the node
    ws.send(JSON.stringify({
      type: 'NODE_STATUS_UPDATE',
      node_id: nodeId,
      status: 'online',
      valve_state: 'CLOSED',
      reported_state: 'OFF',
      battery_v: 3.72,
      rssi: -68,
      snr: 11.2
    }));
    ws.send(JSON.stringify({
      type: 'LORA_TELEMETRY',
      node_id: nodeId,
      rssi: -68,
      snr: 11.2,
      telemetry: { rssi: -68, snr: 11.2, batteryV: 3.72 }
    }));

    // Wait briefly for async Firestore bridge persistence & ACKs
    await new Promise(r => setTimeout(r, 120));

    assert.equal(deviceWsManager.isDeviceOnline(nodeId), true);
    assert.ok(msgs.some(m => m.type === 'NODE_STATUS_ACK' && m.node_id === nodeId));
    assert.ok(msgs.some(m => m.type === 'LORA_TELEMETRY_ACK' && m.node_id === nodeId));

    const devList = await request('GET', '/api/admin/devices');
    assert.equal(devList.status, 200);
    const nodeRec = devList.body.devices.find(d => d.deviceId === nodeId);
    assert.ok(nodeRec);
    assert.equal(nodeRec.connectivity, 'ONLINE');
    assert.equal(nodeRec.online, true);
    assert.equal(nodeRec.hardwareState, 'CLOSED');
    assert.equal(nodeRec.rssiDbm, -68);
    assert.equal(nodeRec.batteryMv, 3720);

    const gwList = await request('GET', '/api/admin/gateways');
    assert.equal(gwList.status, 200);
    assert.equal(gwList.body.data[0].nodes[0].connectivity, 'ONLINE');

    // Open G2 assigned to the LoRa node via admin valve endpoint -> FORWARD_TO_NODE -> NODE_COMMAND_ACK
    const actuateRes = await request('POST', `/api/admin/farms/${farmId}/plots/${plotG2}/valve`, {
      action: 'OPEN',
      durationMinutes: 5,
      timeoutMs: 3000
    });
    assert.equal(actuateRes.status, 200);
    assert.equal(actuateRes.body.confirmed, true);
    assert.equal(actuateRes.body.state, 'OPEN');

    const forwarded = msgs.find(m => m.type === 'FORWARD_TO_NODE' && m.target_node_id === nodeId);
    assert.ok(forwarded);
    assert.equal(forwarded.action, 'ON');

    // Disconnecting gateway must mark child LoRa node OFFLINE as well
    ws.close();
    await new Promise(r => setTimeout(r, 120));
    assert.equal(deviceWsManager.isDeviceOnline(nodeId), false);
    const afterCloseList = await request('GET', '/api/admin/devices');
    const nodeAfterClose = afterCloseList.body.devices.find(d => d.deviceId === nodeId);
    assert.equal(nodeAfterClose.connectivity, 'OFFLINE');
    assert.equal(nodeAfterClose.online, false);
  });

  it('merges live HEARTBEAT rssi/lastSeenAt and clears expired timed desiredState mismatch on reconnect', async () => {
    const farmId = 'farm_live_hb_test';
    const plotId = 'plot-hb-1';
    const gwId = 'GW_HB_LIVE_01';

    await firestoreClient.setDocument(`farms/${farmId}`, { id: farmId, name: 'Live HB Farm', ownerId: 'owner_hb' });
    await firestoreClient.setDocument(`farms/${farmId}/plots/${plotId}`, {
      id: plotId,
      farmId,
      name: 'Zone HB',
      valve: {
        id: 'G1',
        state: 'OPEN',
        desiredState: 'OPEN',
        hardwareState: 'OPEN',
        timerEnd: new Date(Date.now() - 120000).toISOString()
      }
    });

    const enrollRes = await request('POST', '/api/devices/register', {
      deviceId: gwId,
      deviceType: 'GATEWAY',
      firmwareVersion: '1.0.0'
    }, { 'X-Enrollment-Key': ENROLLMENT_KEY });
    assert.equal(enrollRes.status, 201);
    const gwToken = enrollRes.body.deviceToken;

    const assignRes = await request('POST', `/api/admin/devices/${gwId}/assign`, { farmId, plotId, gateId: 'G1' });
    assert.equal(assignRes.status, 200);

    const { ws } = await connectGatewayWs(gwId, gwToken);
    await new Promise(r => setTimeout(r, 80));

    // Backdate DB lastSeenAt so HEARTBEAT merge proves live memory freshness takes precedence
    await firestoreClient.setDocument(`devices/${gwId}`, {
      lastSeenAt: '2026-01-01T00:00:00.000Z',
      last_seen: '2026-01-01T00:00:00.000Z'
    }, { merge: true });

    ws.send(JSON.stringify({
      type: 'HEARTBEAT',
      device_id: gwId,
      rssi: -59
    }));
    await new Promise(r => setTimeout(r, 80));

    const devList = await request('GET', '/api/admin/devices');
    const gwRec = devList.body.devices.find(d => d.deviceId === gwId);
    assert.equal(gwRec.connectivity, 'ONLINE');
    assert.equal(gwRec.rssiDbm, -59);
    assert.ok(Date.parse(gwRec.lastSeenAt) > Date.parse('2026-06-01T00:00:00.000Z'));
    assert.equal(gwRec.desiredState, 'CLOSED');
    assert.equal(gwRec.hardwareState, 'CLOSED');

    const updatedPlot = await firestoreClient.getDoc(`farms/${farmId}/plots/${plotId}`);
    assert.equal(updatedPlot.valve.desiredState, 'CLOSED');
    assert.equal(updatedPlot.valve.timerEnd, null);

    // Also verify LOCAL_FAILSAFE_TIMEOUT STATE_REPORT clears active desiredState to CLOSED
    await firestoreClient.setDocument(`farms/${farmId}/plots/${plotId}`, {
      valve: { ...updatedPlot.valve, state: 'OPEN', desiredState: 'OPEN', hardwareState: 'OPEN' }
    }, { merge: true });
    ws.send(JSON.stringify({
      type: 'STATE_REPORT',
      device_id: gwId,
      reported_state: 'OFF',
      reason: 'LOCAL_FAILSAFE_TIMEOUT'
    }));
    await new Promise(r => setTimeout(r, 80));

    const afterFailsafeDev = await firestoreClient.getDoc(`devices/${gwId}`);
    const afterFailsafePlot = await firestoreClient.getDoc(`farms/${farmId}/plots/${plotId}`);
    assert.equal(afterFailsafeDev.desiredState, 'CLOSED');
    assert.equal(afterFailsafePlot.valve.desiredState, 'CLOSED');

    ws.close();
  });

  it('syncs LoRa node desiredState on CLOSE, recovers late NODE_COMMAND_ACK after timeout, and clears heartbeat mismatch', async () => {
    const farmId = 'farm_lora_close_recover';
    const plotId = 'plot-g2-close';
    const gwId = 'ESP32_GW_CLOSE_01';
    const nodeId = 'NODE_CLOSE_01';

    const gwReg = await request('POST', '/api/devices/register', {
      deviceId: gwId,
      deviceType: 'GATEWAY',
      firmwareVersion: '3.0.0-gateway'
    }, { 'X-Enrollment-Key': ENROLLMENT_KEY });
    assert.equal(gwReg.status, 201);

    const nodeReg = await request('POST', '/api/devices/register', {
      deviceId: nodeId,
      deviceType: 'NODE',
      gatewayId: gwId,
      firmwareVersion: '3.0.0-node'
    }, { 'X-Enrollment-Key': ENROLLMENT_KEY });
    assert.equal(nodeReg.status, 201);

    await firestoreClient.setDocument(`farms/${farmId}`, { id: farmId, name: 'LoRa Recover Farm', ownerId: 'owner_lr' });
    await firestoreClient.setDocument(`farms/${farmId}/plots/${plotId}`, {
      id: plotId,
      farmId,
      name: 'Zone G2',
      valve: {
        id: 'G2',
        state: 'OPEN',
        desiredState: 'OPEN',
        hardwareState: 'OPEN',
        reportedState: 'ON',
        executionStatus: 'CONFIRMED'
      }
    });
    await firestoreClient.setDocument(`devices/${nodeId}`, {
      desiredState: 'OPEN',
      hardwareState: 'OPEN',
      lastHardwareState: 'OPEN',
      reportedState: 'ON'
    }, { merge: true });

    const assignRes = await request('POST', `/api/admin/devices/${nodeId}/assign`, {
      farmId,
      plotId,
      gateId: 'G2'
    });
    assert.equal(assignRes.status, 200);

    // Connect a silent gateway initially so CLOSE times out at 320ms
    const silentWs = new WebSocket(`ws://127.0.0.1:${port}/ws/device`);
    openSockets.add(silentWs);
    const forwardedMsgs = [];
    await new Promise((resolve, reject) => {
      silentWs.on('message', (raw) => {
        const msg = JSON.parse(raw.toString('utf8'));
        forwardedMsgs.push(msg);
        if (msg.type === 'REGISTER_ACK') {
          if (msg.ok) resolve();
          else reject(new Error(msg.error));
        }
      });
      silentWs.on('open', () => {
        silentWs.send(JSON.stringify({
          type: 'DEVICE_REGISTER',
          device_id: gwId,
          device_token: gwReg.body.deviceToken,
          firmware_version: '3.0.0-gateway',
          reported_state: 'OFF'
        }));
      });
      silentWs.on('error', reject);
    });

    silentWs.send(JSON.stringify({
      type: 'NODE_STATUS_UPDATE',
      node_id: nodeId,
      status: 'online',
      valve_state: 'OPEN',
      reported_state: 'ON',
      battery_v: 3.9,
      rssi: -70
    }));
    await new Promise(r => setTimeout(r, 80));

    // Issue CLOSE with short timeout so HTTP returns 504 TIMEOUT
    const closeTimeoutRes = await request('POST', `/api/admin/farms/${farmId}/plots/${plotId}/valve`, {
      action: 'CLOSE',
      timeoutMs: 320
    });
    assert.equal(closeTimeoutRes.status, 504);

    // Even immediately after timeout, device digital twin desiredState must reflect CLOSED (not stale OPEN)
    const devAfterTimeout = await firestoreClient.getDoc(`devices/${nodeId}`);
    assert.equal(devAfterTimeout.desiredState, 'CLOSED');

    const fwd = forwardedMsgs.find(m => m.type === 'FORWARD_TO_NODE' && m.target_node_id === nodeId);
    assert.ok(fwd);

    // Simulate delayed LoRa retry ACK arriving AFTER timeout -> backend reconciles plot & device cleanly
    silentWs.send(JSON.stringify({
      type: 'NODE_COMMAND_ACK',
      device_id: gwId,
      node_id: nodeId,
      command_id: fwd.gateway_command_id,
      execution_status: 'SUCCESS',
      reported_state: 'CLOSED'
    }));
    await new Promise(r => setTimeout(r, 120));

    const devAfterLateAck = await firestoreClient.getDoc(`devices/${nodeId}`);
    const plotAfterLateAck = await firestoreClient.getDoc(`farms/${farmId}/plots/${plotId}`);
    assert.equal(devAfterLateAck.desiredState, 'CLOSED');
    assert.equal(devAfterLateAck.hardwareState, 'CLOSED');
    assert.equal(plotAfterLateAck.valve.state, 'CLOSED');
    assert.equal(plotAfterLateAck.valve.desiredState, 'CLOSED');
    assert.equal(plotAfterLateAck.valve.executionStatus, 'CONFIRMED');

    // Simulate legacy stale device twin (desiredState: OPEN, hardwareState: CLOSED) while plot already CLOSED + TIMEOUT
    await firestoreClient.setDocument(`devices/${nodeId}`, { desiredState: 'OPEN' }, { merge: true });
    await firestoreClient.setDocument(`farms/${farmId}/plots/${plotId}`, {
      valve: { ...plotAfterLateAck.valve, desiredState: 'CLOSED', executionStatus: 'TIMEOUT' }
    }, { merge: true });

    silentWs.send(JSON.stringify({
      type: 'NODE_STATUS_UPDATE',
      node_id: nodeId,
      status: 'online',
      valve_state: 'CLOSED',
      reported_state: 'OFF',
      battery_v: 3.9,
      rssi: -72
    }));
    await new Promise(r => setTimeout(r, 100));

    const devSynced = await firestoreClient.getDoc(`devices/${nodeId}`);
    const plotSynced = await firestoreClient.getDoc(`farms/${farmId}/plots/${plotId}`);
    assert.equal(devSynced.desiredState, 'CLOSED');
    assert.equal(devSynced.hardwareState, 'CLOSED');
    assert.equal(plotSynced.valve.executionStatus, 'CONFIRMED');

    silentWs.close();
  });
});
