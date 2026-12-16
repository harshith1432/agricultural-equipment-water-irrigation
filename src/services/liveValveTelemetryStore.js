/**
 * Live Valve Telemetry Store
 *
 * Holds the latest real-time valve state and sensor readings per plot (zone),
 * fed by the backend WebSocket bridge (/ws/client) events:
 *   - valve_ack         -> valve state / execution status (PENDING, CONFIRMED, FAILED, TIMEOUT, OFFLINE)
 *   - device_event      -> controller online / offline
 *   - device_telemetry  -> flow, pressure, soil moisture, battery, RSSI
 *
 * The store outlives any one screen, so the telemetry grid can be rebuilt
 * (tab switch, locale change) without losing the last readings it showed.
 */

export const STREAM_STATUS = Object.freeze({
  IDLE: 'idle',
  CONNECTING: 'connecting',
  LIVE: 'live',
  RECONNECTING: 'reconnecting',
  UNAVAILABLE: 'unavailable'
});

const TELEMETRY_FIELDS = ['flowLph', 'pressureBar', 'soilMoisture', 'batteryV', 'rssi', 'ambientTempC'];

function finiteOrUndefined(value) {
  if (value === null || value === undefined || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

export class LiveValveTelemetryStore {
  constructor() {
    this.zones = new Map();
    this.listeners = new Set();
    this.streamStatus = STREAM_STATUS.IDLE;
    this.lastEventAt = null;
  }

  subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  _notify(change) {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(change, this);
      } catch (err) {
        console.warn('[LiveValveTelemetryStore] listener error:', err?.message || err);
      }
    }
  }

  getZone(plotId) {
    return plotId ? this.zones.get(plotId) || null : null;
  }

  getStreamStatus() {
    return this.streamStatus;
  }

  setStreamStatus(status) {
    if (!status || status === this.streamStatus) return;
    this.streamStatus = status;
    this._notify({ type: 'status', status });
  }

  _patchZone(plotId, patch) {
    const prev = this.zones.get(plotId) || { plotId, telemetry: {} };
    const next = {
      ...prev,
      ...patch,
      telemetry: { ...prev.telemetry, ...(patch.telemetry || {}) }
    };
    this.zones.set(plotId, next);
    return next;
  }

  /**
   * Apply one event from the WebSocket bridge. Returns true when it changed a zone.
   */
  ingest(eventName, payload) {
    if (!payload || typeof payload !== 'object') return false;
    const plotId = payload.plotId;
    if (!plotId) return false;

    const ts = payload.ts || new Date().toISOString();
    let zone = null;

    if (eventName === 'valve_ack') {
      const patch = { updatedAt: ts };
      if (payload.deviceId) patch.deviceId = payload.deviceId;
      if (payload.state) patch.state = String(payload.state).toUpperCase();
      if (payload.reportedState) patch.reportedState = payload.reportedState;
      if (payload.desiredState) patch.desiredState = String(payload.desiredState).toUpperCase();
      if (payload.executionStatus) patch.executionStatus = String(payload.executionStatus).toUpperCase();
      patch.error = payload.error || null;
      if (patch.executionStatus === 'OFFLINE') patch.online = false;
      if (patch.executionStatus === 'CONFIRMED') patch.online = true;
      zone = this._patchZone(plotId, patch);
    } else if (eventName === 'device_event') {
      const patch = { updatedAt: ts };
      if (payload.deviceId) patch.deviceId = payload.deviceId;
      if (payload.online !== undefined) patch.online = Boolean(payload.online);
      else if (payload.action === 'ONLINE' || payload.action === 'RECONNECTED') patch.online = true;
      else if (payload.action === 'OFFLINE') patch.online = false;
      zone = this._patchZone(plotId, patch);
    } else if (eventName === 'device_telemetry') {
      const raw = payload.telemetry && typeof payload.telemetry === 'object' ? payload.telemetry : {};
      const telemetry = {};
      for (const key of TELEMETRY_FIELDS) {
        const v = finiteOrUndefined(raw[key]);
        if (v !== undefined) telemetry[key] = v;
      }
      const patch = { telemetry, updatedAt: ts, telemetryAt: ts, online: true };
      if (payload.deviceId) patch.deviceId = payload.deviceId;
      zone = this._patchZone(plotId, patch);
    } else {
      return false;
    }

    this.lastEventAt = ts;
    this._notify({ type: 'zone', eventName, plotId, zone });
    return true;
  }

  reset() {
    this.zones.clear();
    this.lastEventAt = null;
    this.streamStatus = STREAM_STATUS.IDLE;
    this._notify({ type: 'reset' });
  }
}

export const liveValveTelemetryStore = new LiveValveTelemetryStore();
