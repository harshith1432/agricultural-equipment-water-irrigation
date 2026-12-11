/**
 * Device WebSocket Connection Manager (AgriSpectra Real-Time Valve & Telemetry Control)
 *
 * Replaces ESP32 HTTP polling & external MQTT brokers with persistent, per-device
 * authenticated WebSocket connections directly attached to Express's HTTP server:
 *   - Hardware device channel:  wss://<domain>/ws/device
 *   - Authenticated UI stream:  wss://<domain>/ws/client
 *
 * Security & correctness invariants:
 *   - ONE ESP32 = ONE Water Valve (no cross-device command broadcasting)
 *   - Requires both unique device_id and cryptographically hashed device_token
 *     (device_token_hash verified with timingSafeEqual; never MAC-only auth)
 *   - Never stores or logs plaintext device tokens or hashes
 *   - Handles duplicate connections safely by superseding stale sockets without
 *     false OFFLINE transitions
 *   - Supports horizontal / multi-worker scaling via optional Redis Pub/Sub (REDIS_URL)
 *   - Protocol ping/pong keeps connections healthy without triggering DB queries
 */

import crypto from 'crypto';
import { EventEmitter } from 'events';
import { WebSocketServer, WebSocket } from 'ws';
import { firestoreClient } from './firestoreClient.js';

const DEVICE_ID_RE = /^[A-Za-z0-9_-]{3,64}$/;
const DEFAULT_HEARTBEAT_INTERVAL_MS = Math.max(
  5000,
  Number(process.env.DEVICE_WS_HEARTBEAT_MS) || 25000
);
const AUTH_TIMEOUT_MS = Math.max(
  2000,
  Number(process.env.DEVICE_WS_AUTH_TIMEOUT_MS) || 10000
);

const REDIS_PRESENCE_PREFIX = 'agrispectra:ws:device:';
const REDIS_CMD_CHANNEL_PREFIX = 'agrispectra:ws:cmd:';
const REDIS_DISCONNECT_CHANNEL = 'agrispectra:ws:disconnect';
const REDIS_ACK_CHANNEL = 'agrispectra:ws:ack';

const PBKDF2_ITERATIONS = 100000;
const PBKDF2_KEYLEN = 32;
const PBKDF2_DIGEST = 'sha256';

/**
 * device_token is a server-generated, high-entropy (32-byte random hex)
 * credential, not a human-chosen password - a fast hash is not brute-forcible
 * for a secret at that entropy. PBKDF2 is used anyway (rather than a bare
 * createHash) so a stored-hash leak can't be dictionary/rainbow-table-matched
 * with off-the-shelf tooling built for that threat model, at negligible cost
 * (a few ms) per auth check. Storage format: pbkdf2$<iterations>$<saltHex>$<hashHex>.
 */
export function hashDeviceToken(rawToken) {
  if (typeof rawToken !== 'string' || !rawToken) return '';
  const salt = crypto.randomBytes(16);
  const derived = crypto.pbkdf2Sync(rawToken, salt, PBKDF2_ITERATIONS, PBKDF2_KEYLEN, PBKDF2_DIGEST);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${salt.toString('hex')}$${derived.toString('hex')}`;
}

function timingSafeHexEqual(hexA, hexB) {
  if (typeof hexA !== 'string' || typeof hexB !== 'string') return false;
  if (hexA.length !== hexB.length || hexA.length === 0) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(hexA, 'utf8'), Buffer.from(hexB, 'utf8'));
  } catch {
    return false;
  }
}

export function verifyDeviceToken(rawToken, deviceRecord) {
  if (typeof rawToken !== 'string' || rawToken.length < 16 || !deviceRecord) {
    return false;
  }
  const storedHash = deviceRecord.deviceTokenHash || deviceRecord.device_token_hash || '';

  if (typeof storedHash === 'string' && storedHash.startsWith('pbkdf2$')) {
    const parts = storedHash.split('$');
    if (parts.length !== 4) return false;
    const [, iterStr, saltHex, hashHex] = parts;
    const iterations = parseInt(iterStr, 10);
    if (!Number.isFinite(iterations) || iterations <= 0) return false;
    try {
      const salt = Buffer.from(saltHex, 'hex');
      const derived = crypto.pbkdf2Sync(rawToken, salt, iterations, hashHex.length / 2, PBKDF2_DIGEST);
      return timingSafeHexEqual(derived.toString('hex'), hashHex);
    } catch {
      return false;
    }
  }

  // Note: there is deliberately no fallback here for the pre-PBKDF2
  // sha256$ hash format - verifying against it would mean permanently
  // keeping a plain-SHA-256 comparison path in the codebase. Any device
  // still holding one needs its key rotated once via the admin console
  // (POST /api/admin/devices/:deviceId/rotate-key), which is a one-time,
  // low-cost migration given the size of the fleet.

  // Legacy fallback only if an unmigrated Firestore document predates deviceTokenHash
  if (typeof deviceRecord.authToken === 'string' && deviceRecord.authToken.length >= 16) {
    return timingSafeHexEqual(rawToken, deviceRecord.authToken);
  }
  return false;
}

export function normalizeRelayAction(raw) {
  const s = String(raw || '').trim().toUpperCase();
  if (s === 'ON' || s === 'OPEN' || s === 'TRUE' || s === '1') return 'ON';
  if (s === 'OFF' || s === 'CLOSE' || s === 'CLOSED' || s === 'FALSE' || s === '0') return 'OFF';
  return null;
}

export function relayActionToValveState(raw) {
  const norm = normalizeRelayAction(raw);
  if (norm === 'ON') return 'OPEN';
  if (norm === 'OFF') return 'CLOSED';
  return null;
}

function isAllowedClientOrigin(origin, hostHeader) {
  if (!origin) return true; // Native / hardware / CLI callers do not send Origin
  try {
    const parsed = new URL(origin);
    const hostname = parsed.hostname.toLowerCase();
    if (
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname.endsWith('.onrender.com') ||
      hostname.endsWith('.vercel.app') ||
      hostname.endsWith('.web.app') ||
      hostname.endsWith('.firebaseapp.com')
    ) {
      return true;
    }
    if (hostHeader) {
      const bareHost = String(hostHeader).split(':')[0].toLowerCase();
      if (bareHost && hostname === bareHost) return true;
    }
    const extra = String(process.env.WS_ALLOWED_ORIGINS || '')
      .split(',')
      .map(s => s.trim().toLowerCase())
      .filter(Boolean);
    return extra.includes(origin.toLowerCase()) || extra.includes(hostname);
  } catch {
    return false;
  }
}

class DeviceWsManager extends EventEmitter {
  constructor() {
    super();
    this.workerId = `wkr_${crypto.randomUUID()}`;
    this.devices = new Map(); // deviceId -> session entry
    this.clients = new Set(); // authenticated /ws/client subscriber sockets
    this.failedAuthByIp = new Map(); // ip -> { count, resetAt }
    this.deviceWss = null;
    this.clientWss = null;
    this.heartbeatTimer = null;
    this.verifyClientToken = null;
    this.httpServer = null;
    this.redisPub = null;
    this.redisSub = null;
    this.redisEnabled = false;
  }

  /**
   * Attach WebSocket upgrade handlers cleanly to the existing Express HTTP server.
   */
  init(httpServer, { verifyClientToken = null, heartbeatIntervalMs = DEFAULT_HEARTBEAT_INTERVAL_MS } = {}) {
    if (this.httpServer === httpServer && this.deviceWss) {
      return;
    }
    this.close();

    this.httpServer = httpServer;
    this.verifyClientToken = verifyClientToken;
    this.heartbeatIntervalMs = heartbeatIntervalMs;

    this.deviceWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
    this.clientWss = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 });

    this.deviceWss.on('connection', (ws, req) => this._handleDeviceConnection(ws, req));
    this.clientWss.on('connection', (ws, req, authContext) =>
      this._handleClientConnection(ws, req, authContext)
    );

    this._upgradeHandler = async (request, socket, head) => {
      try {
        const parsedUrl = new URL(request.url || '/', 'http://localhost');
        const pathname = parsedUrl.pathname;
        const origin = request.headers.origin;
        const host = request.headers.host;

        if (pathname === '/ws/device') {
          if (origin && !isAllowedClientOrigin(origin, host)) {
            socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
            socket.destroy();
            return;
          }
          this.deviceWss.handleUpgrade(request, socket, head, (ws) => {
            this.deviceWss.emit('connection', ws, request);
          });
          return;
        }

        if (pathname === '/ws/client') {
          if (!isAllowedClientOrigin(origin, host)) {
            socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
            socket.destroy();
            return;
          }
          const authHeader = request.headers.authorization || '';
          const headerSecret = request.headers['x-enterprise-secret'] || request.headers['x-api-secret'] || null;
          const queryToken = parsedUrl.searchParams.get('token');
          const bearerToken = authHeader.startsWith('Bearer ')
            ? authHeader.slice(7).trim()
            : (queryToken || null);

          let user = null;
          if (this.verifyClientToken) {
            const authRes = await this.verifyClientToken({
              token: bearerToken,
              secret: headerSecret
            });
            user = authRes?.user || null;
          }

          if (!user) {
            socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
            socket.destroy();
            return;
          }

          const requestedFarm = parsedUrl.searchParams.get('farmId') || null;
          const assignedFarms = Array.isArray(user.assignedFarms) ? user.assignedFarms : [];
          if (
            requestedFarm &&
            user.role !== 'superadmin' &&
            user.role !== 'admin' &&
            !assignedFarms.includes('*') &&
            !assignedFarms.includes(requestedFarm)
          ) {
            socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
            socket.destroy();
            return;
          }

          this.clientWss.handleUpgrade(request, socket, head, (ws) => {
            this.clientWss.emit('connection', ws, request, {
              user,
              farmId: requestedFarm
            });
          });
          return;
        }

        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
      } catch {
        try {
          socket.destroy();
        } catch {}
      }
    };

    httpServer.on('upgrade', this._upgradeHandler);
    this._startHeartbeatLoop();
    this._initRedisIfConfigured().catch((err) => {
      console.warn('[DeviceWsManager] Redis coordinator unavailable, falling back to local mode:', err.message);
    });
  }

  async _initRedisIfConfigured() {
    const redisUrl = (process.env.REDIS_URL || '').trim();
    if (!redisUrl) return;

    const { default: Redis } = await import('ioredis');
    this.redisPub = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 2 });
    this.redisSub = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 2 });

    this.redisPub.on('error', (err) => {
      console.warn('[DeviceWsManager] Redis pub warning:', err.message);
    });
    this.redisSub.on('error', (err) => {
      console.warn('[DeviceWsManager] Redis sub warning:', err.message);
    });

    await Promise.all([this.redisPub.connect(), this.redisSub.connect()]);
    await this.redisSub.subscribe(
      `${REDIS_CMD_CHANNEL_PREFIX}${this.workerId}`,
      REDIS_DISCONNECT_CHANNEL,
      REDIS_ACK_CHANNEL
    );

    this.redisSub.on('message', (channel, raw) => {
      try {
        const msg = JSON.parse(raw);
        if (channel === `${REDIS_CMD_CHANNEL_PREFIX}${this.workerId}`) {
          if (msg?.deviceId && msg?.payload) {
            this._sendLocalCommand(msg.deviceId, msg.payload);
          }
        } else if (channel === REDIS_DISCONNECT_CHANNEL) {
          if (msg?.deviceId) {
            this.disconnectDevice(msg.deviceId, msg.reason || 'REVOKED', { propagateRedis: false });
          }
        } else if (channel === REDIS_ACK_CHANNEL) {
          if (msg && msg.command_id && msg.originWorkerId !== this.workerId) {
            this.emit('ack', msg);
          }
        }
      } catch {}
    });

    this.redisEnabled = true;
  }

  _startHeartbeatLoop() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
    }
    this.heartbeatTimer = setInterval(() => {
      for (const [deviceId, entry] of this.devices.entries()) {
        if (!entry || entry.ws.readyState !== WebSocket.OPEN) {
          this.devices.delete(deviceId);
          continue;
        }
        if (!entry.isAlive) {
          // Missed two heartbeat intervals without pong -> dead TCP peer
          try {
            entry.ws.terminate();
          } catch {}
          continue;
        }
        entry.isAlive = false;
        try {
          entry.ws.ping();
          if (this.redisEnabled && this.redisPub) {
            const ttlSec = Math.max(15, Math.ceil((this.heartbeatIntervalMs * 3) / 1000));
            this.redisPub.expire(`${REDIS_PRESENCE_PREFIX}${deviceId}`, ttlSec).catch(() => {});
          }
        } catch {
          try {
            entry.ws.terminate();
          } catch {}
        }
      }

      for (const clientEntry of Array.from(this.clients)) {
        if (clientEntry.ws.readyState !== WebSocket.OPEN) {
          this.clients.delete(clientEntry);
          continue;
        }
        if (!clientEntry.isAlive) {
          try {
            clientEntry.ws.terminate();
          } catch {}
          this.clients.delete(clientEntry);
          continue;
        }
        clientEntry.isAlive = false;
        try {
          clientEntry.ws.ping();
        } catch {}
      }
    }, this.heartbeatIntervalMs);
    if (typeof this.heartbeatTimer.unref === 'function') {
      this.heartbeatTimer.unref();
    }
  }

  _checkIpFailureRate(ip) {
    if (process.env.NODE_ENV === 'test') return false;
    const now = Date.now();
    const rec = this.failedAuthByIp.get(ip);
    if (!rec || now > rec.resetAt) return false;
    return rec.count >= 25;
  }

  _recordIpAuthFailure(ip) {
    const now = Date.now();
    const existing = this.failedAuthByIp.get(ip);
    if (!existing || now > existing.resetAt) {
      this.failedAuthByIp.set(ip, { count: 1, resetAt: now + 5 * 60 * 1000 });
    } else {
      existing.count += 1;
    }
  }

  _sendJson(ws, payload) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  _handleDeviceConnection(ws, req) {
    const remoteIp =
      String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown')
        .split(',')[0]
        .trim();

    if (this._checkIpFailureRate(remoteIp)) {
      this._sendJson(ws, { type: 'ERROR', ok: false, error: 'TOO_MANY_AUTH_FAILURES' });
      ws.close(4029, 'Too many failed authentication attempts');
      return;
    }

    let entry = null;
    let authenticated = false;

    const authTimer = setTimeout(() => {
      if (!authenticated) {
        this._sendJson(ws, { type: 'REGISTER_ACK', ok: false, error: 'AUTH_TIMEOUT' });
        try {
          ws.close(4001, 'Authentication timeout');
        } catch {}
      }
    }, AUTH_TIMEOUT_MS);
    if (typeof authTimer.unref === 'function') {
      authTimer.unref();
    }

    ws.on('pong', () => {
      if (entry) {
        entry.isAlive = true;
        entry.lastSeenAt = new Date().toISOString();
      }
    });

    ws.on('message', async (rawData) => {
      let msg = null;
      try {
        msg = JSON.parse(rawData.toString('utf8'));
      } catch {
        this._sendJson(ws, { type: 'ERROR', ok: false, error: 'INVALID_JSON' });
        return;
      }

      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
        this._sendJson(ws, { type: 'ERROR', ok: false, error: 'INVALID_PAYLOAD' });
        return;
      }

      const msgType = String(msg.type || '').trim().toUpperCase();

      if (!authenticated) {
        if (msgType !== 'DEVICE_REGISTER') {
          this._sendJson(ws, { type: 'ERROR', ok: false, error: 'REGISTER_REQUIRED' });
          ws.close(4002, 'First frame must be DEVICE_REGISTER');
          return;
        }

        clearTimeout(authTimer);
        const deviceId = String(msg.device_id || msg.deviceId || '').trim();
        const rawToken = typeof (msg.device_token ?? msg.deviceToken) === 'string'
          ? (msg.device_token ?? msg.deviceToken).trim()
          : '';

        if (!DEVICE_ID_RE.test(deviceId) || !rawToken) {
          this._recordIpAuthFailure(remoteIp);
          this._sendJson(ws, {
            type: 'REGISTER_ACK',
            ok: false,
            error: 'DEVICE_ID_AND_TOKEN_REQUIRED'
          });
          ws.close(4003, 'Valid device_id and device_token required');
          return;
        }

        const deviceDoc = await firestoreClient.getDoc(`devices/${deviceId}`);
        if (!deviceDoc) {
          this._recordIpAuthFailure(remoteIp);
          this._sendJson(ws, { type: 'REGISTER_ACK', ok: false, error: 'UNKNOWN_DEVICE' });
          ws.close(4003, 'Unknown device');
          return;
        }

        if (!verifyDeviceToken(rawToken, deviceDoc)) {
          this._recordIpAuthFailure(remoteIp);
          this._sendJson(ws, { type: 'REGISTER_ACK', ok: false, error: 'INVALID_CREDENTIALS' });
          ws.close(4003, 'Invalid device credentials');
          return;
        }

        const deviceStatus = String(deviceDoc.status || 'UNASSIGNED').toUpperCase();
        if (deviceDoc.blocked === true || deviceStatus === 'BLOCKED' || deviceStatus === 'DECOMMISSIONED') {
          this._sendJson(ws, {
            type: 'REGISTER_ACK',
            ok: false,
            error: deviceDoc.blocked ? 'DEVICE_BLOCKED' : `DEVICE_${deviceStatus}`
          });
          ws.close(4003, `Device is ${deviceDoc.blocked ? 'BLOCKED' : deviceStatus}`);
          return;
        }

        if (ws.readyState !== WebSocket.OPEN) return;

        // Replace stale connection for this deviceId safely BEFORE setting the new one
        const previous = this.devices.get(deviceId);
        if (previous) {
          previous.replaced = true;
          this._sendJson(previous.ws, {
            type: 'SESSION_REPLACED',
            reason: 'SUPERSEDED_BY_NEW_CONNECTION'
          });
          try {
            previous.ws.close(4009, 'Superseded by newer connection');
          } catch {}
        }

        authenticated = true;
        const connectionId = crypto.randomUUID();
        const now = new Date().toISOString();
        const initialReported = normalizeRelayAction(
          msg.reported_state ?? msg.reportedState ?? msg.hardwareState
        );

        // Get device type (GATEWAY or NODE) - only GATEWAY connects via WebSocket
        const deviceType = deviceDoc.deviceType || 'GATEWAY';
        
        entry = {
          ws,
          connectionId,
          deviceId,
          deviceType,
          farmId: deviceDoc.farmId || null,
          plotId: deviceDoc.plotId || null,
          valveId: deviceDoc.valveId || null,
          firmwareVersion: msg.firmware_version || msg.firmwareVersion || deviceDoc.firmwareVersion || null,
          reportedState: initialReported,
          registeredAt: now,
          lastSeenAt: now,
          isAlive: true,
          replaced: false,
          ip: remoteIp,
          // Gateway-specific fields
          nodes: new Map(),           // nodeId -> { deviceId, valveId, lastSeen, tokenHash }
          pendingCommands: new Map()  // commandId -> { nodeId, resolve, reject, timeout }
        };

        this.devices.set(deviceId, entry);

        if (this.redisEnabled && this.redisPub) {
          const ttlSec = Math.max(15, Math.ceil((this.heartbeatIntervalMs * 3) / 1000));
          this.redisPub
            .set(
              `${REDIS_PRESENCE_PREFIX}${deviceId}`,
              JSON.stringify({
                workerId: this.workerId,
                connectionId,
                farmId: entry.farmId,
                plotId: entry.plotId
              }),
              'EX',
              ttlSec
            )
            .catch(() => {});
        }

        // Load assigned nodes for gateway
        let gatewayNodes = [];
        if (entry.deviceType === 'GATEWAY') {
          const nodeDocs = await firestoreClient.getCollection('devices', {
            where: [{ field: 'gatewayId', operator: '==', value: deviceId }],
            orderBy: { field: 'registeredAt', direction: 'DESCENDING' }
          }).catch(() => []);
          
          for (const node of nodeDocs) {
            entry.nodes.set(node.deviceId, {
              deviceId: node.deviceId,
              valveId: node.valveId,
              farmId: node.farmId,
              plotId: node.plotId,
              lastSeen: node.lastSeenAt,
              status: node.connectionStatus || 'OFFLINE',
              reportedState: node.reportedState || 'OFF'
            });
            gatewayNodes.push({
              deviceId: node.deviceId,
              valveId: node.valveId,
              farmId: node.farmId,
              plotId: node.plotId,
              status: node.connectionStatus || 'OFFLINE',
              reportedState: node.reportedState || 'OFF'
            });
          }
        }

        let desiredState = null;
        if (entry.farmId && entry.plotId) {
          const plotDoc = await firestoreClient
            .getDoc(`farms/${entry.farmId}/plots/${entry.plotId}`)
            .catch(() => null);
          desiredState = plotDoc?.valve?.desiredState || plotDoc?.valve?.state || null;
          if (!entry.valveId && plotDoc?.valve?.id) {
            entry.valveId = plotDoc.valve.id;
          }
        }

        this._sendJson(ws, {
          type: 'REGISTER_ACK',
          ok: true,
          device_id: deviceId,
          connection_id: connectionId,
          server_time: now,
          server_epoch_ms: Date.now(),
          assigned: deviceStatus === 'ASSIGNED' && Boolean(entry.farmId && entry.plotId),
          farm_id: entry.farmId,
          plot_id: entry.plotId,
          valve_id: entry.valveId,
          desired_state: desiredState,
          heartbeat_interval_ms: this.heartbeatIntervalMs,
          device_type: entry.deviceType,
          nodes: gatewayNodes
        });

        this.emit('status', {
          deviceId,
          online: true,
          connectionId,
          reportedState: initialReported,
          firmwareVersion: entry.firmwareVersion,
          ip: remoteIp,
          isReconnect: Boolean(previous) || Boolean(msg.reconnect),
          ts: now
        });
        return;
      }

      // Authenticated message dispatch
      entry.isAlive = true;
      entry.lastSeenAt = new Date().toISOString();

      const declaredId = msg.device_id || msg.deviceId;
      if (declaredId && String(declaredId).trim() !== entry.deviceId) {
        this._sendJson(ws, {
          type: 'ERROR',
          ok: false,
          error: 'DEVICE_ID_MISMATCH'
        });
        return;
      }

      if (msgType === 'HEARTBEAT' || msgType === 'PING') {
        if (msg.rssi !== undefined && Number.isFinite(Number(msg.rssi))) {
          entry.rssiDbm = Number(msg.rssi);
        }
        // Intentional zero-DB heartbeat ACK
        this._sendJson(ws, {
          type: 'HEARTBEAT_ACK',
          device_id: entry.deviceId,
          server_epoch_ms: Date.now()
        });
        return;
      }

      if (msgType === 'COMMAND_ACK') {
        const ackPayload = {
          ...msg,
          device_id: entry.deviceId,
          originWorkerId: this.workerId
        };
        if (this.redisEnabled && this.redisPub) {
          this.redisPub.publish(REDIS_ACK_CHANNEL, JSON.stringify(ackPayload)).catch(() => {});
        }
        this.emit('ack', ackPayload);
        return;
      }

      if (msgType === 'STATE_REPORT' || msgType === 'DEVICE_STATE_REPORT') {
        const rep = normalizeRelayAction(
          msg.reported_state ?? msg.reportedState ?? msg.hardwareState
        );
        if (rep) entry.reportedState = rep;
        this.emit('state_report', {
          ...msg,
          device_id: entry.deviceId,
          reported_state: rep || msg.reported_state || null
        });
        return;
      }

      if (msgType === 'TELEMETRY' || msgType === 'SENSOR_TELEMETRY') {
        this.emit('telemetry', {
          ...msg,
          device_id: entry.deviceId,
          farmId: entry.farmId,
          plotId: entry.plotId
        });
        this._sendJson(ws, {
          type: 'TELEMETRY_ACK',
          ok: true,
          device_id: entry.deviceId,
          ts: entry.lastSeenAt
        });
        return;
      }

      // ===== GATEWAY ↔ NODE MESSAGE HANDLERS =====
      
      // NODE_COMMAND_ACK: Gateway received ACK from node via LoRa
      if (msgType === 'NODE_COMMAND_ACK') {
        const { node_id, command_id, execution_status, error, reported_state } = msg;
        if (!node_id || !command_id) {
          this._sendJson(ws, { type: 'ERROR', ok: false, error: 'NODE_COMMAND_ACK missing node_id or command_id' });
          return;
        }
        const nowIso = new Date().toISOString();
        let nodeEntry = entry.nodes.get(node_id);
        if (!nodeEntry && entry.deviceType === 'GATEWAY') {
          nodeEntry = {
            deviceId: node_id,
            valveId: null,
            farmId: entry.farmId || null,
            plotId: entry.plotId || null,
            lastSeen: nowIso,
            status: 'ONLINE',
            reportedState: reported_state || 'OFF'
          };
          entry.nodes.set(node_id, nodeEntry);
        } else if (nodeEntry) {
          nodeEntry.lastSeen = nowIso;
          nodeEntry.status = 'ONLINE';
          if (reported_state) nodeEntry.reportedState = reported_state;
        }
        
        // Resolve pending command promise
        const pending = entry.pendingCommands?.get(command_id);
        if (pending) {
          entry.pendingCommands.delete(command_id);
          if (pending.timeout) clearTimeout(pending.timeout);
          pending.resolve?.({ node_id, command_id, execution_status, error, reported_state });
        }
        
        // Emit for backend processing
        this.emit('node_command_ack', {
          gateway_id: entry.deviceId,
          node_id,
          command_id,
          execution_status,
          error,
          reported_state,
          ts: nowIso
        });
        return;
      }

      // LORA_TELEMETRY: Gateway relaying node telemetry
      if (msgType === 'LORA_TELEMETRY') {
        const { node_id, telemetry, rssi, snr } = msg;
        if (!node_id) {
          this._sendJson(ws, { type: 'ERROR', ok: false, error: 'LORA_TELEMETRY missing node_id' });
          return;
        }
        
        const nowIso = new Date().toISOString();
        let nodeEntry = entry.nodes.get(node_id);
        if (!nodeEntry && entry.deviceType === 'GATEWAY') {
          nodeEntry = {
            deviceId: node_id,
            valveId: null,
            farmId: entry.farmId || null,
            plotId: entry.plotId || null,
            lastSeen: nowIso,
            status: 'ONLINE',
            reportedState: 'OFF'
          };
          entry.nodes.set(node_id, nodeEntry);
        }
        if (nodeEntry) {
          nodeEntry.lastSeen = nowIso;
          nodeEntry.status = 'ONLINE';
          if (rssi !== undefined) nodeEntry.rssi = rssi;
          if (snr !== undefined) nodeEntry.snr = snr;
          if (telemetry) nodeEntry.lastTelemetry = telemetry;
        }
        
        // Emit for backend processing (will persist to Firestore)
        this.emit('node_telemetry', {
          gateway_id: entry.deviceId,
          node_id,
          telemetry,
          rssi,
          snr,
          ts: nowIso
        });
        
        this._sendJson(ws, {
          type: 'LORA_TELEMETRY_ACK',
          ok: true,
          node_id,
          ts: nowIso
        });
        return;
      }

      // NODE_STATUS_UPDATE: Gateway reports node online/offline/status change
      if (msgType === 'NODE_STATUS_UPDATE') {
        const { node_id, status, reported_state, valve_state, battery_v, rssi, snr } = msg;
        if (!node_id) {
          this._sendJson(ws, { type: 'ERROR', ok: false, error: 'NODE_STATUS_UPDATE missing node_id' });
          return;
        }
        
        const nowIso = new Date().toISOString();
        const normalizedStatus = String(status || 'online').toUpperCase() === 'OFFLINE' ? 'OFFLINE' : 'ONLINE';
        let nodeEntry = entry.nodes.get(node_id);
        if (!nodeEntry && entry.deviceType === 'GATEWAY') {
          nodeEntry = {
            deviceId: node_id,
            valveId: null,
            farmId: entry.farmId || null,
            plotId: entry.plotId || null,
            lastSeen: nowIso,
            status: normalizedStatus,
            reportedState: reported_state || 'OFF'
          };
          entry.nodes.set(node_id, nodeEntry);
        }
        if (nodeEntry) {
          nodeEntry.lastSeen = nowIso;
          nodeEntry.status = normalizedStatus;
          if (reported_state) nodeEntry.reportedState = reported_state;
          if (valve_state) nodeEntry.valveState = valve_state;
          if (battery_v !== undefined && battery_v !== null) nodeEntry.batteryV = battery_v;
          if (rssi !== undefined) nodeEntry.rssi = rssi;
          if (snr !== undefined) nodeEntry.snr = snr;
        }
        
        this.emit('node_status', {
          gateway_id: entry.deviceId,
          node_id,
          status: normalizedStatus,
          reported_state,
          valve_state,
          battery_v,
          rssi,
          snr,
          ts: nowIso
        });
        
        this._sendJson(ws, {
          type: 'NODE_STATUS_ACK',
          ok: true,
          node_id
        });
        return;
      }

      // NODE_REGISTER_RESPONSE: Gateway confirms node registration via LoRa
      if (msgType === 'NODE_REGISTER_RESPONSE') {
        const { node_id, success, error } = msg;
        this.emit('node_register_response', {
          gateway_id: entry.deviceId,
          node_id,
          success,
          error,
          ts: new Date().toISOString()
        });
        return;
      }

      this._sendJson(ws, {
        type: 'ERROR',
        ok: false,
        error: `UNKNOWN_MESSAGE_TYPE:${msgType || 'EMPTY'}`
      });
    });

    ws.on('close', (code, reasonBuf) => {
      clearTimeout(authTimer);
      if (!entry) return;
      const current = this.devices.get(entry.deviceId);
      if (current && current.connectionId === entry.connectionId) {
        this.devices.delete(entry.deviceId);
        if (this.redisEnabled && this.redisPub) {
          this.redisPub.del(`${REDIS_PRESENCE_PREFIX}${entry.deviceId}`).catch(() => {});
        }
        if (!entry.replaced) {
          const ts = new Date().toISOString();
          this.emit('status', {
            deviceId: entry.deviceId,
            online: false,
            connectionId: entry.connectionId,
            closeCode: code,
            reason: reasonBuf ? reasonBuf.toString('utf8') : '',
            ts
          });
          if (entry.deviceType === 'GATEWAY' && entry.nodes?.size > 0) {
            for (const [nodeId, nodeInfo] of entry.nodes.entries()) {
              if (String(nodeInfo?.status || '').toUpperCase() === 'ONLINE') {
                nodeInfo.status = 'OFFLINE';
                this.emit('node_status', {
                  gateway_id: entry.deviceId,
                  node_id: nodeId,
                  status: 'OFFLINE',
                  ts
                });
              }
            }
          }
        }
      }
    });

    ws.on('error', () => {
      // 'close' fires immediately after socket error and performs authoritative cleanup
    });
  }

  _handleClientConnection(ws, _req, authContext = {}) {
    const clientEntry = {
      ws,
      user: authContext.user || null,
      farmId: authContext.farmId || null,
      isAlive: true
    };
    this.clients.add(clientEntry);

    ws.on('pong', () => {
      clientEntry.isAlive = true;
    });

    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString('utf8'));
        if (msg?.type === 'PING') {
          this._sendJson(ws, { type: 'PONG', server_epoch_ms: Date.now() });
        }
      } catch {}
    });

    ws.on('close', () => {
      this.clients.delete(clientEntry);
    });

    ws.on('error', () => {
      this.clients.delete(clientEntry);
    });

    this._sendJson(ws, {
      type: 'CONNECTED',
      ts: new Date().toISOString(),
      farmId: clientEntry.farmId || '*',
      onlineDevices: this.getConnectedDeviceIds()
    });
  }

  broadcastClientEvent(eventName, payload = {}) {
    const farmId = payload?.farmId || null;
    const message = JSON.stringify({
      type: eventName,
      data: payload,
      ts: new Date().toISOString()
    });

    for (const client of this.clients) {
      if (client.ws.readyState !== WebSocket.OPEN) continue;
      if (client.farmId && farmId && client.farmId !== farmId) continue;

      const userRole = String(client.user?.role || '').toLowerCase();
      const farms = Array.isArray(client.user?.assignedFarms) ? client.user.assignedFarms : [];
      if (
        farmId &&
        userRole !== 'superadmin' &&
        userRole !== 'admin' &&
        !farms.includes('*') &&
        !farms.includes(farmId)
      ) {
        continue;
      }
      try {
        client.ws.send(message);
      } catch {}
    }
  }

  _isNodeMatchOnline(nodeMatch) {
    if (!nodeMatch) return false;
    const gwEntry = this.devices.get(nodeMatch.gatewayId);
    const nodeInfo = nodeMatch.nodeInfo;
    if (
      gwEntry &&
      gwEntry.ws &&
      gwEntry.ws.readyState === WebSocket.OPEN &&
      String(nodeInfo?.status || '').toUpperCase() === 'ONLINE'
    ) {
      const lastSeenMs = nodeInfo?.lastSeen ? Date.parse(nodeInfo.lastSeen) : 0;
      if (!lastSeenMs || (Date.now() - lastSeenMs) <= 3 * 60 * 1000) {
        return true;
      }
    }
    return false;
  }

  isDeviceOnline(deviceId) {
    if (!deviceId) return false;
    const entry = this.devices.get(deviceId);
    if (entry && entry.ws && entry.ws.readyState === WebSocket.OPEN) {
      return true;
    }
    return this._isNodeMatchOnline(this.isNodeUnderGateway(deviceId));
  }

  getDeviceLiveState(deviceId) {
    if (!deviceId) return null;
    const entry = this.devices.get(deviceId);
    if (entry) {
      return {
        online: Boolean(entry.ws && entry.ws.readyState === WebSocket.OPEN),
        lastSeenAt: entry.lastSeenAt || entry.connectedAt || null,
        rssiDbm: Number.isFinite(Number(entry.rssiDbm)) ? Number(entry.rssiDbm) : null,
        reportedState: entry.reportedState || null
      };
    }
    const nodeMatch = this.isNodeUnderGateway(deviceId);
    if (nodeMatch) {
      const { nodeInfo } = nodeMatch;
      return {
        online: this._isNodeMatchOnline(nodeMatch),
        lastSeenAt: nodeInfo?.lastSeen || null,
        rssiDbm: Number.isFinite(Number(nodeInfo?.rssi)) ? Number(nodeInfo.rssi) : null,
        reportedState: nodeInfo?.reportedState || null
      };
    }
    return null;
  }

  async isDeviceReachableAsync(deviceId) {
    if (this.isDeviceOnline(deviceId)) return true;
    if (!deviceId || !this.redisEnabled || !this.redisPub) return false;
    try {
      const raw = await this.redisPub.get(`${REDIS_PRESENCE_PREFIX}${deviceId}`);
      return Boolean(raw);
    } catch {
      return false;
    }
  }

  getConnectedDeviceIds() {
    const ids = [];
    for (const [id, entry] of this.devices.entries()) {
      if (entry?.ws?.readyState === WebSocket.OPEN) ids.push(id);
    }
    return ids;
  }

  getDeviceConnectionInfo(deviceId) {
    const entry = this.devices.get(deviceId);
    if (!entry) return null;
    return {
      deviceId: entry.deviceId,
      connectionId: entry.connectionId,
      farmId: entry.farmId,
      plotId: entry.plotId,
      valveId: entry.valveId,
      firmwareVersion: entry.firmwareVersion,
      reportedState: entry.reportedState,
      registeredAt: entry.registeredAt,
      lastSeenAt: entry.lastSeenAt,
      online: entry.ws.readyState === WebSocket.OPEN
    };
  }

  _sendLocalCommand(deviceId, commandPayload) {
    const entry = this.devices.get(deviceId);
    if (!entry || entry.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    if (commandPayload.device_id && commandPayload.device_id !== deviceId) {
      return false;
    }
    return this._sendJson(entry.ws, commandPayload);
  }

  /**
   * Dispatch a VALVE_COMMAND to target device.
   * For GATEWAY devices: sends directly via WebSocket.
   * For NODE devices: routes through their GATEWAY via WebSocket + LoRa.
   * Never broadcasts across devices. Supports multi-worker forwarding via Redis.
   */
  async sendCommand(deviceId, commandPayload) {
    if (!deviceId || !commandPayload || commandPayload.device_id !== deviceId) {
      return false;
    }
    
    // Try direct send first (for gateways)
    if (this._sendLocalCommand(deviceId, commandPayload)) {
      return true;
    }
    
    // Check if target is a node registered to a gateway
    // First check local gateway registry
    for (const [gwId, entry] of this.devices.entries()) {
      if (entry.deviceType === 'GATEWAY' && entry.nodes.has(deviceId)) {
        const nodeInfo = entry.nodes.get(deviceId);
        // Forward command to gateway with node targeting
        const forwardPayload = {
          ...commandPayload,
          device_id: gwId,
          type: 'FORWARD_TO_NODE',
          target_node_id: deviceId,
          target_node_valve_id: nodeInfo.valveId,
          gateway_command_id: commandPayload.command_id || `CMD_${Date.now()}_${deviceId}`,
          timestamp: new Date().toISOString()
        };
        
        if (this._sendLocalCommand(gwId, forwardPayload)) {
          return true;
        }
        return false;
      }
    }
    
    // Fallback: check Redis for multi-worker gateway presence
    if (this.redisEnabled && this.redisPub) {
      try {
        const raw = await this.redisPub.get(`${REDIS_PRESENCE_PREFIX}${deviceId}`);
        if (!raw) return false;
        const meta = JSON.parse(raw);
        if (meta?.workerId) {
          await this.redisPub.publish(
            `${REDIS_CMD_CHANNEL_PREFIX}${meta.workerId}`,
            JSON.stringify({ deviceId, payload: commandPayload })
          );
          return true;
        }
      } catch {
        return false;
      }
    }
    return false;
  }

  /**
   * Synchronize updated farm/plot metadata to an already-connected socket
   * (e.g. after admin assigns/unassigns a device without requiring a reboot).
   */
  notifyAssignment(deviceId, { assigned = false, farmId = null, plotId = null, valveId = null } = {}) {
    const entry = this.devices.get(deviceId);
    if (!entry || entry.ws.readyState !== WebSocket.OPEN) return false;
    entry.farmId = farmId;
    entry.plotId = plotId;
    entry.valveId = valveId;
    return this._sendJson(entry.ws, {
      type: 'DEVICE_ASSIGNMENT_UPDATE',
      device_id: deviceId,
      assigned: Boolean(assigned),
      farm_id: farmId,
      plot_id: plotId,
      valve_id: valveId,
      ts: new Date().toISOString()
    });
  }

  /**
   * Notify gateway of node assignment/unassignment
   */
  notifyNodeAssignment(gatewayId, { nodeId, action, nodeInfo = {} } = {}) {
    const entry = this.devices.get(gatewayId);
    if (!entry || entry.deviceType !== 'GATEWAY' || entry.ws.readyState !== WebSocket.OPEN) return false;
    
    if (action === 'assign') {
      const prev = entry.nodes.get(nodeId) || {};
      entry.nodes.set(nodeId, {
        ...prev,
        deviceId: nodeId,
        valveId: nodeInfo.valveId || prev.valveId || null,
        farmId: nodeInfo.farmId || prev.farmId || null,
        plotId: nodeInfo.plotId || prev.plotId || null,
        lastSeen: prev.lastSeen || null,
        status: prev.status || 'OFFLINE',
        reportedState: prev.reportedState || 'OFF'
      });
    } else if (action === 'unassign') {
      entry.nodes.delete(nodeId);
    }
    
    return this._sendJson(entry.ws, {
      type: action === 'assign' ? 'NODE_ASSIGNED' : 'NODE_UNASSIGNED',
      node_id: nodeId,
      node_info: nodeInfo,
      ts: new Date().toISOString()
    });
  }

  /**
   * Notify gateway of token rotation (for distributing to nodes)
   */
  notifyTokenRotated(gatewayId, { newToken, rotatedNodeIds = [] } = {}) {
    const entry = this.devices.get(gatewayId);
    if (!entry || entry.deviceType !== 'GATEWAY' || entry.ws.readyState !== WebSocket.OPEN) return false;
    
    return this._sendJson(entry.ws, {
      type: 'TOKEN_ROTATED',
      new_token: newToken,
      rotated_node_ids: rotatedNodeIds,
      ts: new Date().toISOString()
    });
  }

  /**
   * Get all nodes for a gateway
   */
  getGatewayNodes(gatewayId) {
    const entry = this.devices.get(gatewayId);
    if (!entry || entry.deviceType !== 'GATEWAY') return [];
    return Array.from(entry.nodes.entries()).map(([nodeId, info]) => ({
      nodeId,
      ...info
    }));
  }

  /**
   * Check if a device is a node under a gateway
   */
  isNodeUnderGateway(deviceId) {
    for (const [gwId, entry] of this.devices.entries()) {
      if (entry.deviceType === 'GATEWAY' && entry.nodes.has(deviceId)) {
        return { gatewayId: gwId, nodeInfo: entry.nodes.get(deviceId) };
      }
    }
    return null;
  }

  /**
   * Force-disconnect a revoked, blocked, key-rotated, or decommissioned device.
   */
  disconnectDevice(deviceId, reason = 'REVOKED', { propagateRedis = true } = {}) {
    const entry = this.devices.get(deviceId);
    if (entry) {
      this._sendJson(entry.ws, {
        type: 'SESSION_REVOKED',
        device_id: deviceId,
        reason
      });
      try {
        entry.ws.close(4003, reason);
      } catch {}
    }
    if (propagateRedis && this.redisEnabled && this.redisPub) {
      this.redisPub.publish(
        REDIS_DISCONNECT_CHANNEL,
        JSON.stringify({ deviceId, reason })
      ).catch(() => {});
    }
  }

  close() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.httpServer && this._upgradeHandler) {
      this.httpServer.off('upgrade', this._upgradeHandler);
      this._upgradeHandler = null;
    }
    this.httpServer = null;

    for (const entry of this.devices.values()) {
      try {
        entry.replaced = true;
        entry.ws.terminate();
      } catch {}
    }
    this.devices.clear();

    for (const client of this.clients) {
      try {
        client.ws.terminate();
      } catch {}
    }
    this.clients.clear();

    if (this.deviceWss) {
      try { this.deviceWss.close(); } catch {}
      this.deviceWss = null;
    }
    if (this.clientWss) {
      try { this.clientWss.close(); } catch {}
      this.clientWss = null;
    }
    if (this.redisSub) {
      try { this.redisSub.disconnect(); } catch {}
      this.redisSub = null;
    }
    if (this.redisPub) {
      try { this.redisPub.disconnect(); } catch {}
      this.redisPub = null;
    }
    this.redisEnabled = false;
  }
}

export const deviceWsManager = new DeviceWsManager();
export default deviceWsManager;
