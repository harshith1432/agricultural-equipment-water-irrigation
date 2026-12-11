/**
 * Valve Command Service (WebSocket-Backed Command Lifecycle & ACK Correlation)
 *
 * Tracks every hardware valve command from issuance through acknowledgement
 * in Cloud Firestore (`commands/{commandId}`) and correlates asynchronous
 * device COMMAND_ACK responses over WebSockets without HTTP polling.
 *
 * Lifecycle:
 *   PENDING  --[COMMAND_ACK + SUCCESS]--> CONFIRMED
 *   PENDING  --[COMMAND_ACK + FAILED]---> FAILED
 *   PENDING  --[timeout / expired]------> TIMED_OUT
 *   PENDING  --[WS send failed]---------> FAILED
 */

import crypto from 'crypto';
import { firestoreClient } from './firestoreClient.js';
import { deviceWsManager, normalizeRelayAction, relayActionToValveState } from './deviceWsManager.js';

export const ACK_TIMEOUT_MS = Math.max(
  500,
  Number(process.env.COMMAND_ACK_TIMEOUT_MS) || 10000
);
export const LORA_NODE_ACK_TIMEOUT_MS = Math.max(
  ACK_TIMEOUT_MS,
  Number(process.env.LORA_NODE_ACK_TIMEOUT_MS) || 20000
);
export const COMMAND_TTL_MS = Math.max(
  5000,
  Number(process.env.COMMAND_EXPIRY_TTL_MS) || 60000
);

const pendingByPlot = new Map(); // `${farmId}/${plotId}` -> { commandId, timer, waiters: Set }
const waitersByCommand = new Map(); // commandId -> { timer, farmId, plotId, waiters: Set }
const idempotencyCache = new Map(); // idempotencyKey -> { commandId, createdAtMs }

function plotKey(farmId, plotId) {
  return `${farmId}/${plotId}`;
}

function pruneIdempotencyCache() {
  const cutoff = Date.now() - 5 * 60 * 1000;
  for (const [k, v] of idempotencyCache.entries()) {
    if (!v || v.createdAtMs < cutoff) {
      idempotencyCache.delete(k);
    }
  }
}

export async function createCommand({
  farmId,
  plotId,
  deviceId,
  valveId = null,
  action,
  requestedState,
  durationMinutes = null,
  nonce = 1,
  actor = 'system',
  reason = null,
  idempotencyKey = null,
  ttlMs = COMMAND_TTL_MS
}) {
  pruneIdempotencyCache();
  if (idempotencyKey) {
    const existing = idempotencyCache.get(`${farmId}:${plotId}:${idempotencyKey}`);
    if (existing) {
      const existingDoc = await getCommand(existing.commandId);
      if (existingDoc) {
        return {
          commandId: existing.commandId,
          duplicate: true,
          command: existingDoc
        };
      }
    }
  }

  const normalizedAction = normalizeRelayAction(action || requestedState);
  if (!normalizedAction) {
    throw new Error(`Invalid valve action '${action || requestedState}'`);
  }
  const normalizedValveState = relayActionToValveState(normalizedAction);

  const commandId = `CMD_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const issuedAtMs = Date.now();
  const issuedAt = new Date(issuedAtMs).toISOString();
  const effectiveTtl = Math.max(2000, Number(ttlMs) || COMMAND_TTL_MS);
  const expiresAt = new Date(issuedAtMs + effectiveTtl).toISOString();

  const record = {
    id: commandId,
    command_id: commandId,
    deviceId,
    device_id: deviceId,
    farmId,
    farm_id: farmId,
    plotId,
    plot_id: plotId,
    valveId: valveId || null,
    valve_id: valveId || null,
    action: normalizedAction, // 'ON' | 'OFF'
    requestedState: normalizedValveState, // 'OPEN' | 'CLOSED'
    desired_state: normalizedAction,
    durationMinutes: durationMinutes ? Number(durationMinutes) : null,
    nonce: Number(nonce) || 1,
    actor: typeof actor === 'string' ? actor : (actor?.actorLabel || actor?.uid || 'system'),
    reason: reason || null,
    status: 'PENDING',
    executionStatus: 'PENDING',
    issuedAt,
    issued_at: issuedAt,
    created_at: issuedAt,
    createdAt: issuedAt,
    expiresAt,
    expires_at: expiresAt,
    acknowledgedAt: null,
    acknowledged_at: null,
    errorMessage: null,
    error_message: null,
    idempotencyKey: idempotencyKey || null
  };

  await firestoreClient.setDocument(`commands/${commandId}`, record, { merge: false });
  if (idempotencyKey) {
    idempotencyCache.set(`${farmId}:${plotId}:${idempotencyKey}`, {
      commandId,
      createdAtMs: issuedAtMs
    });
  }

  return {
    commandId,
    duplicate: false,
    command: record
  };
}

export async function getCommand(commandId) {
  if (!commandId) return null;
  return firestoreClient.getDoc(`commands/${commandId}`);
}

function resolveWaiters(commandId, outcome) {
  const entry = waitersByCommand.get(commandId);
  if (!entry) return;
  if (entry.timer) clearTimeout(entry.timer);
  waitersByCommand.delete(commandId);
  const k = plotKey(entry.farmId, entry.plotId);
  const currentPlotPending = pendingByPlot.get(k);
  if (currentPlotPending && currentPlotPending.commandId === commandId) {
    pendingByPlot.delete(k);
  }
  for (const resolve of entry.waiters) {
    try {
      resolve(outcome);
    } catch {}
  }
  entry.waiters.clear();
}

export async function markCommandAcked(
  commandId,
  { executionStatus = 'CONFIRMED', actualOutputState = null, reportedState = null, flowVerified = false, duplicateIgnored = false, allowLateAfterTimeout = false } = {}
) {
  if (!commandId) return { updated: false, command: null };
  const current = await getCommand(commandId);
  if (!current) return { updated: false, command: null };

  const wasTimedOut = current.status === 'TIMED_OUT';
  // Ignore duplicate or finalized ACKs idempotently (unless reconciling a late LoRa ACK after timeout)
  if (current.status !== 'PENDING' && !(allowLateAfterTimeout && wasTimedOut)) {
    return { updated: false, duplicate: true, command: current };
  }

  const nowMs = Date.now();
  const expiresMs = current.expiresAt ? Date.parse(current.expiresAt) : 0;
  if (!wasTimedOut && expiresMs && nowMs > expiresMs) {
    // Command already expired before device acknowledged
    const expiredPatch = {
      status: 'TIMED_OUT',
      executionStatus: 'TIMED_OUT',
      errorMessage: 'Command ACK arrived after expires_at deadline.',
      error_message: 'Command ACK arrived after expires_at deadline.'
    };
    await firestoreClient.setDocument(`commands/${commandId}`, expiredPatch, { merge: true });
    resolveWaiters(commandId, {
      status: 'TIMED_OUT',
      expired: true,
      commandId,
      command: { ...current, ...expiredPatch }
    });
    return { updated: false, expired: true, command: { ...current, ...expiredPatch } };
  }

  const now = new Date(nowMs).toISOString();
  const normalizedReported =
    normalizeRelayAction(reportedState || actualOutputState) ||
    current.action ||
    null;

  const patch = {
    status: executionStatus === 'CONFIRMED' ? 'CONFIRMED' : executionStatus,
    executionStatus,
    acknowledgedAt: now,
    acknowledged_at: now,
    reportedState: normalizedReported,
    reported_state: normalizedReported,
    actualOutputState: actualOutputState || relayActionToValveState(normalizedReported) || null,
    flowVerified: Boolean(flowVerified),
    duplicateIgnored: Boolean(duplicateIgnored),
    ...(wasTimedOut ? { lateAckReceived: true, errorMessage: null, error_message: null } : {})
  };

  await firestoreClient.setDocument(`commands/${commandId}`, patch, { merge: true });
  const updated = { ...current, ...patch };
  resolveWaiters(commandId, { status: 'CONFIRMED', commandId, command: updated });
  return { updated: true, command: updated };
}

export async function markCommandFailed(commandId, reason = 'Hardware actuation failed') {
  if (!commandId) return { updated: false, command: null };
  const current = await getCommand(commandId);
  if (!current) return { updated: false, command: null };
  if (current.status !== 'PENDING') {
    return { updated: false, command: current };
  }
  const now = new Date().toISOString();
  const patch = {
    status: 'FAILED',
    executionStatus: 'FAILED',
    acknowledgedAt: now,
    acknowledged_at: now,
    errorMessage: reason,
    error_message: reason
  };
  await firestoreClient.setDocument(`commands/${commandId}`, patch, { merge: true });
  const updated = { ...current, ...patch };
  resolveWaiters(commandId, { status: 'FAILED', error: reason, commandId, command: updated });
  return { updated: true, command: updated };
}

export async function markCommandTimeout(commandId) {
  if (!commandId) return { transitioned: false, command: null };
  const current = await getCommand(commandId);
  if (!current || current.status !== 'PENDING') {
    return { transitioned: false, command: current };
  }
  const now = new Date().toISOString();
  const patch = {
    status: 'TIMED_OUT',
    executionStatus: 'TIMED_OUT',
    timedOutAt: now,
    errorMessage: 'ESP32 WebSocket acknowledgement timed out.',
    error_message: 'ESP32 WebSocket acknowledgement timed out.'
  };
  await firestoreClient.setDocument(`commands/${commandId}`, patch, { merge: true });
  const updated = { ...current, ...patch };
  resolveWaiters(commandId, {
    status: 'TIMED_OUT',
    error: patch.errorMessage,
    commandId,
    command: updated
  });
  return { transitioned: true, command: updated };
}

export function getPendingCommandIdForPlot(farmId, plotId) {
  const entry = pendingByPlot.get(plotKey(farmId, plotId));
  return entry ? entry.commandId : null;
}

export function clearPending(farmId, plotId, expectedCommandId = null) {
  const key = plotKey(farmId, plotId);
  const entry = pendingByPlot.get(key);
  if (!entry) return;
  if (expectedCommandId && entry.commandId !== expectedCommandId) return;
  if (entry.timer) clearTimeout(entry.timer);
  pendingByPlot.delete(key);
  const waiterEntry = waitersByCommand.get(entry.commandId);
  if (waiterEntry?.timer) clearTimeout(waiterEntry.timer);
}

/**
 * Registers an ACK deadline timer for an issued command and returns a Promise
 * that resolves when COMMAND_ACK arrives or timeout fires.
 */
export function registerPending(farmId, plotId, commandId, onTimeout, timeoutMs = ACK_TIMEOUT_MS) {
  const key = plotKey(farmId, plotId);
  const prev = pendingByPlot.get(key);
  if (prev && prev.timer) clearTimeout(prev.timer);

  const boundedTimeoutMs = Math.max(300, Math.min(Number(timeoutMs) || ACK_TIMEOUT_MS, 60000));
  const waiters = new Set();

  let resolvePromise;
  const promise = new Promise((resolve) => {
    resolvePromise = resolve;
    waiters.add(resolve);
  });

  const timer = setTimeout(() => {
    pendingByPlot.delete(key);
    Promise.resolve(onTimeout?.()).catch((err) => {
      console.error('[ValveCommandService] timeout handler error:', err.message);
    });
  }, boundedTimeoutMs);

  if (typeof timer.unref === 'function') timer.unref();

  pendingByPlot.set(key, { commandId, timer });
  waitersByCommand.set(commandId, { timer, farmId, plotId, waiters });

  return {
    waitForOutcome: () => promise,
    resolveEarly: resolvePromise
  };
}

export function isDeviceReachable(deviceId) {
  return deviceWsManager.isDeviceOnline(deviceId);
}

export async function isDeviceReachableAsync(deviceId) {
  return deviceWsManager.isDeviceReachableAsync(deviceId);
}

export async function publish(deviceId, command) {
  const normalizedAction = normalizeRelayAction(command.action || command.desiredState);
  const normalizedState = relayActionToValveState(normalizedAction);

  const wireCommand = {
    type: 'VALVE_COMMAND',
    command_id: command.commandId || command.command_id,
    device_id: deviceId,
    valve_id: command.valveId || command.valve_id || null,
    action: normalizedAction, // 'ON' | 'OFF'
    state: normalizedState,   // 'OPEN' | 'CLOSED'
    duration_minutes: command.durationMinutes ? Number(command.durationMinutes) : null,
    issued_at: command.issuedAt || new Date().toISOString(),
    expires_at: command.expiresAt || new Date(Date.now() + COMMAND_TTL_MS).toISOString(),
    nonce: Number(command.nonce) || 1
  };

  return deviceWsManager.sendCommand(deviceId, wireCommand);
}
