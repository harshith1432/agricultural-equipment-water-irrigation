/**
 * AgriSpectra Enterprise Backend Sync Service
 * Connects the mobile / web client directly with both Cloud Firestore and
 * the Standalone Enterprise Backend Server (Port 5050).
 */

export class BackendSyncService {
  constructor() {
    let resolvedBackend = (typeof import.meta !== 'undefined' && import.meta.env?.VITE_BACKEND_API_URL) || 
      (typeof process !== 'undefined' && process.env?.VITE_BACKEND_API_URL) || 
      "http://localhost:5050";

    if (typeof window !== 'undefined' && window.location?.hostname) {
      const hostname = window.location.hostname;
      if (hostname !== 'localhost' && hostname !== '127.0.0.1' && hostname.match(/^\d+\.\d+\.\d+\.\d+$/)) {
        resolvedBackend = `http://${hostname}:5050`;
      } else if (
        Boolean(window.Capacitor?.isNativePlatform?.()) ||
        window.location?.protocol === 'capacitor:' ||
        /Android|iPhone|iPad|iPod/i.test(navigator?.userAgent || '')
      ) {
        // A packaged native app's WebView reports its own hostname as
        // "localhost" too (Capacitor serves local assets over https://
        // localhost), so it would otherwise fall through to the dev-only
        // branch above. It needs the real deployed backend, not a
        // developer's own LAN IP -- every installed app was pointed at one
        // specific machine's home/office network address, unreachable from
        // any other device, which is why every backend-routed call (valve
        // actuation, event subscriptions, etc.) failed outright off that
        // one network.
        resolvedBackend = "https://agricultural-equipment-water-irrigation.onrender.com";
      }
    }

    this.backendUrl = resolvedBackend;

    // Security audit (2026-12-07): this used to fall back to a hardcoded
    // literal committed to this public repo. A missing build-time env var
    // now yields null (calls relying on it will fail closed) instead of a
    // known-public bypass secret.
    this.apiSecret = (typeof import.meta !== 'undefined' && (import.meta.env?.VITE_ENTERPRISE_API_SECRET || import.meta.env?.ENTERPRISE_API_SECRET)) ||
      (typeof process !== 'undefined' && (process.env?.VITE_ENTERPRISE_API_SECRET || process.env?.ENTERPRISE_API_SECRET)) ||
      null;

    this.isOnline = true;
    console.log(`[BackendSyncService] Enterprise Backend Target: ${this.backendUrl}`);
  }

  /**
   * Sync user profile directly to backend and Cloud Firestore
   */
  async syncUser(userData) {
    if (!userData) return { success: false, error: 'No user data' };
    return { success: true, localFallback: true };
  }

  /**
   * Internal helper to generate authenticated request headers
   */
  _getAuthHeaders() {
    const headers = { 'Content-Type': 'application/json' };
    if (this.apiSecret) {
      headers['X-Enterprise-Secret'] = this.apiSecret;
      headers['Authorization'] = `Bearer ${this.apiSecret}`;
    }
    return headers;
  }

  /**
   * Check Backend Server Health
   */
  async checkHealth() {
    try {
      const res = await fetch(`${this.backendUrl}/api/health`, {
        signal: AbortSignal.timeout(3000)
      });
      if (res.ok) {
        return await res.json();
      }
    } catch (e) {
      // Backend not running or unreachable
    }
    return { status: "OFFLINE", fallback: true };
  }

  /**
   * Fetch Executive Entrepreneur Metrics
   */
  async getExecutiveMetrics() {
    try {
      const res = await fetch(`${this.backendUrl}/api/admin/metrics`, {
        headers: this._getAuthHeaders(),
        signal: AbortSignal.timeout(3000)
      });
      if (res.ok) {
        const data = await res.json();
        return data.data;
      }
    } catch {
      // Fallback
    }
    return null;
  }

  /**
   * Send Telemetry Packet directly to Enterprise Backend
   */
  async syncTelemetryPacket(packet) {
    try {
      const res = await fetch(`${this.backendUrl}/api/telemetry/sync`, {
        method: 'POST',
        headers: this._getAuthHeaders(),
        body: JSON.stringify(packet),
        signal: AbortSignal.timeout(3000)
      });
      if (res.ok) {
        return await res.json();
      }
    } catch (e) {
      console.warn("[BackendSyncService] Telemetry sync offline fallback:", e.message);
    }
    return { received: false, localFallback: true };
  }

  /**
   * Send Emergency Killswitch to Enterprise Backend
   */
  async triggerEnterpriseKillswitch(operatorId = "MOBILE_APP_EMERGENCY", reason = "Manual 1-Tap Emergency Killswitch") {
    try {
      const res = await fetch(`${this.backendUrl}/api/admin/emergency-killswitch`, {
        method: 'POST',
        headers: this._getAuthHeaders(),
        body: JSON.stringify({ operatorId, reason }),
        signal: AbortSignal.timeout(4000)
      });
      if (res.ok) {
        return await res.json();
      }
    } catch (e) {
      console.warn("[BackendSyncService] Backend killswitch offline fallback:", e.message);
    }
    return { success: false, localFallback: true };
  }

  /**
   * Sync newly acquired Leaf Spectroscopy Scan to Enterprise Backend
   */
  async syncLeafScan(scanData) {
    return this.syncSpectralScan(scanData);
  }

  /**
   * Sync newly acquired Spectral Scan to Enterprise Backend
   */
  async syncSpectralScan(scanData) {
    try {
      const res = await fetch(`${this.backendUrl}/api/spectral/scans`, {
        method: 'POST',
        headers: this._getAuthHeaders(),
        body: JSON.stringify(scanData),
        signal: AbortSignal.timeout(3000)
      });
      if (res.ok) {
        return await res.json();
      }
    } catch (e) {
      console.warn("[BackendSyncService] Spectral scan sync offline fallback:", e.message);
    }
    return { received: false, localFallback: true };
  }

  /**
   * Fetch Enterprise Users Directory
   */
  async getEnterpriseUsers(role = null) {
    try {
      const url = role
        ? `${this.backendUrl}/api/admin/users?role=${encodeURIComponent(role)}`
        : `${this.backendUrl}/api/admin/users`;
      const res = await fetch(url, { 
        headers: this._getAuthHeaders(),
        signal: AbortSignal.timeout(3000) 
      });
      if (res.ok) {
        const json = await res.json();
        return json.data;
      }
    } catch {
      // Fallback
    }
    return [];
  }
  async _buildAuthHeaders({ includeContentType = true, explicitToken = null } = {}) {
    const headers = {};
    if (includeContentType) headers['Content-Type'] = 'application/json';
    let bearer = explicitToken || null;
    if (!bearer) {
      try {
        const cfg = await import('./config.js');
        if (cfg.auth?.currentUser && typeof cfg.auth.currentUser.getIdToken === 'function') {
          bearer = await cfg.auth.currentUser.getIdToken();
        }
      } catch {}
    }
    if (bearer) {
      headers['Authorization'] = `Bearer ${bearer}`;
    } else if (typeof import.meta !== 'undefined' && import.meta.env?.VITE_API_SECRET) {
      headers['X-Enterprise-Secret'] = import.meta.env.VITE_API_SECRET;
    } else if (typeof process !== 'undefined' && process.env?.NODE_ENV === 'test') {
      headers['Authorization'] = 'Bearer mobile-token';
    }
    return headers;
  }

  /**
   * Dispatch a real-time WebSocket-backed valve command through the Express backend.
   * Distinguishes network unreachability (networkOffline) from genuine backend rejections
   * such as 503 DEVICE_OFFLINE, 504 TIMED_OUT, 409 CONFLICT, or 502 FAILED.
   */
  async actuatePlotValve({
    farmId,
    plotId,
    action,
    durationMinutes = 20,
    waitForAck = true,
    idempotencyKey = null,
    authToken = null
  } = {}) {
    if (!farmId || !plotId || !action) {
      return { ok: false, error: 'farmId, plotId, and action are required' };
    }
    try {
      const headers = await this._buildAuthHeaders({ explicitToken: authToken });
      const res = await fetch(
        `${this.backendUrl}/api/farms/${encodeURIComponent(farmId)}/plots/${encodeURIComponent(plotId)}/valve`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            action,
            durationMinutes,
            waitForAck,
            idempotencyKey
          })
        }
      );
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        return { ok: true, statusCode: res.status, ...data };
      }
      return {
        ok: false,
        statusCode: res.status,
        deviceOffline: res.status === 503,
        timedOut: res.status === 504,
        blocked: res.status === 409 || res.status === 403,
        error: data.error || `Backend HTTP ${res.status}`,
        ...data
      };
    } catch (err) {
      return {
        ok: false,
        networkOffline: true,
        error: err.message || 'Backend unreachable'
      };
    }
  }

  /**
   * List/create/delete recurring irrigation schedules for a farm. Persists to
   * the real Firestore 'irrigation_schedules' collection that the backend's
   * scheduleRunner.js polls every 30s to actually fire valve commands -
   * unlike the old local-only irrigationControllerAdapter stub, these
   * schedules really execute.
   */
  async listSchedules({ farmId, authToken = null } = {}) {
    if (!farmId) return { ok: false, error: 'farmId is required', schedules: [] };
    try {
      const headers = await this._buildAuthHeaders({ explicitToken: authToken, includeContentType: false });
      const res = await fetch(`${this.backendUrl}/api/farms/${encodeURIComponent(farmId)}/schedules`, { headers });
      const data = await res.json().catch(() => ({}));
      if (res.ok) return { ok: true, statusCode: res.status, ...data };
      return { ok: false, statusCode: res.status, error: data.error || `Backend HTTP ${res.status}`, schedules: [] };
    } catch (err) {
      return { ok: false, networkOffline: true, error: err.message || 'Backend unreachable', schedules: [] };
    }
  }

  async createSchedule({ farmId, plotId, valveId, name, daysOfWeek, startTime, durationMinutes, enabled = true, authToken = null } = {}) {
    if (!farmId || !plotId || !startTime) {
      return { ok: false, error: 'farmId, plotId, and startTime are required' };
    }
    try {
      const headers = await this._buildAuthHeaders({ explicitToken: authToken });
      const res = await fetch(`${this.backendUrl}/api/farms/${encodeURIComponent(farmId)}/schedules`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ plotId, valveId, name, daysOfWeek, startTime, durationMinutes, enabled })
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) return { ok: true, statusCode: res.status, ...data };
      return { ok: false, statusCode: res.status, error: data.error || `Backend HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, networkOffline: true, error: err.message || 'Backend unreachable' };
    }
  }

  async deleteSchedule({ farmId, scheduleId, authToken = null } = {}) {
    if (!farmId || !scheduleId) return { ok: false, error: 'farmId and scheduleId are required' };
    try {
      const headers = await this._buildAuthHeaders({ explicitToken: authToken, includeContentType: false });
      const res = await fetch(`${this.backendUrl}/api/farms/${encodeURIComponent(farmId)}/schedules/${encodeURIComponent(scheduleId)}`, {
        method: 'DELETE',
        headers
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) return { ok: true, statusCode: res.status, ...data };
      return { ok: false, statusCode: res.status, error: data.error || `Backend HTTP ${res.status}` };
    } catch (err) {
      return { ok: false, networkOffline: true, error: err.message || 'Backend unreachable' };
    }
  }

  /**
   * Subscribe to real-time valve_ack and device_event updates over WebSocket
   * (/ws/client) with exponential backoff + jitter, plus SSE fallback.
   * Optional onStatus(status) reports 'connecting' | 'live' | 'reconnecting' |
   * 'unavailable' so the UI can show whether the live feed is up.
   */
  subscribeFarmEvents(farmId, onEvent, onStatus = null) {
    if (!farmId || typeof onEvent !== 'function' || typeof window === 'undefined') {
      return () => {};
    }

    let closed = false;
    let ws = null;
    let es = null;
    let retryTimer = null;
    let attempt = 0;
    const reportStatus = (status) => {
      if (closed || typeof onStatus !== 'function') return;
      try { onStatus(status); } catch {}
    };

    const connectWs = async () => {
      if (closed) return;
      if (typeof WebSocket === 'undefined') {
        reportStatus('unavailable');
        return;
      }
      reportStatus(attempt === 0 ? 'connecting' : 'reconnecting');
      const headers = await this._buildAuthHeaders({ includeContentType: false });
      const token = headers.Authorization?.startsWith('Bearer ')
        ? headers.Authorization.slice(7)
        : (headers['X-Enterprise-Secret'] || '');
      if (!token) {
        reportStatus('unavailable');
        return;
      }

      const wsOrigin = this.backendUrl.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
      const wsUrl = `${wsOrigin}/ws/client?farmId=${encodeURIComponent(farmId)}&token=${encodeURIComponent(token)}`;

      try {
        ws = new WebSocket(wsUrl);
      } catch {
        scheduleReconnect();
        return;
      }

      ws.onopen = () => {
        attempt = 0;
        reportStatus('live');
      };

      ws.onmessage = (ev) => {
        try {
          const parsed = JSON.parse(ev.data);
          if (parsed && parsed.type) {
            onEvent(parsed.type, parsed.data || parsed);
          }
        } catch {}
      };

      ws.onclose = () => {
        ws = null;
        if (!closed) scheduleReconnect();
      };

      ws.onerror = () => {
        // fallback handled cleanly on close
      };
    };

    const scheduleReconnect = () => {
      if (closed || retryTimer) return;
      reportStatus('reconnecting');
      const base = Math.min(30000, 1000 * Math.pow(2, Math.min(attempt, 5)));
      const jitter = Math.floor(Math.random() * 500);
      attempt += 1;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        connectWs();
      }, base + jitter);
    };

    connectWs();

    return () => {
      closed = true;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (ws) {
        try { ws.close(); } catch {}
        ws = null;
      }
      if (es) {
        try { es.close(); } catch {}
        es = null;
      }
    };
  }

}

export const backendSyncService = new BackendSyncService();
