/**
 * AgriSpectra Super Admin API Client & SSE Stream Manager
 */

const TOKEN_STORAGE_KEY = 'agrispectra_admin_token';
const PROD_BACKEND_URL = 'https://agricultural-equipment-water-irrigation.onrender.com';

let currentToken = null;
let onUnauthorizedHandler = null;

export function resolveBackendUrl() {
  if (typeof window !== 'undefined' && typeof window.__AGRISPECTRA_API_BASE__ === 'string') {
    return window.__AGRISPECTRA_API_BASE__.replace(/\/+$/, '');
  }
  if (typeof window !== 'undefined' && window.location) {
    const { hostname, port } = window.location;
    if (hostname === 'localhost' || hostname === '127.0.0.1') {
      return port === '5050' ? '' : 'http://127.0.0.1:5050';
    }
  }
  return PROD_BACKEND_URL;
}

export function setAuthToken(token, remember = true) {
  currentToken = token || null;
  try {
    localStorage.removeItem(TOKEN_STORAGE_KEY);
    sessionStorage.removeItem(TOKEN_STORAGE_KEY);
    if (token) {
      if (remember) localStorage.setItem(TOKEN_STORAGE_KEY, token);
      else sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
    }
  } catch (_) {
    // Ignore storage failures in restricted browsing modes
  }
}

export function getStoredToken() {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY) || sessionStorage.getItem(TOKEN_STORAGE_KEY);
  } catch (_) {
    return null;
  }
}

export function restoreStoredToken() {
  const token = getStoredToken();
  currentToken = token || null;
  return currentToken;
}

export function getAuthToken() {
  return currentToken;
}

export function clearAuthToken() {
  setAuthToken(null);
}

export function setUnauthorizedHandler(fn) {
  onUnauthorizedHandler = fn;
}

function buildUrl(path, query = null) {
  const base = resolveBackendUrl();
  if (!query || Object.keys(query).length === 0) {
    return `${base}${path}`;
  }
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== '') {
      params.set(k, String(v));
    }
  }
  const qs = params.toString();
  return qs ? `${base}${path}?${qs}` : `${base}${path}`;
}

export async function loginAdmin(username, password) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 45000);
  try {
    const res = await fetch(`${resolveBackendUrl()}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
      signal: controller.signal
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || (!data.ok && !data.success) || !data.token) {
      throw new Error(data.error || 'Invalid username or password.');
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

// Short-TTL GET response cache. Switching between sections (or back to one
// already visited) previously re-fetched everything from scratch even when
// nothing had changed in the last few seconds. Only GET requests are ever
// cached; mutations always hit the network. SSE already pushes live updates
// for anything time-critical (incidents, device/audit events), so a short
// staleness window here is safe.
const GET_CACHE_TTL_MS = 8000;
const getCache = new Map(); // key -> { expiresAt, promise }

function cacheKey(path, query) {
  const qs = query ? JSON.stringify(Object.entries(query).sort()) : '';
  return `${path}?${qs}`;
}

export function invalidateCache(pathPrefix = null) {
  if (!pathPrefix) {
    getCache.clear();
    return;
  }
  for (const key of getCache.keys()) {
    if (key.startsWith(pathPrefix)) getCache.delete(key);
  }
}

export async function logoutAdmin() {
  if (!currentToken) return;
  try {
    await fetch(`${resolveBackendUrl()}/api/admin/logout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${currentToken}` }
    });
  } catch (_) {
    // Best-effort - clearing the local token still ends the browser session
    // even if the revoke call fails (offline, server restart, etc).
  }
}

async function performRequest(path, { method, query, body, timeoutMs }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const headers = {};
  if (currentToken) {
    headers['Authorization'] = `Bearer ${currentToken}`;
  }
  if (body !== null && body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  try {
    const res = await fetch(buildUrl(path, query), {
      method,
      headers,
      body: body !== null && body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal
    });

    if (res.status === 401 || res.status === 403) {
      if (onUnauthorizedHandler) onUnauthorizedHandler(res.status);
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.error || 'Administrator session expired.');
    }

    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.ok === false || data.success === false) {
      throw new Error(data.error || `Request failed (${res.status})`);
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

export async function apiRequest(path, { method = 'GET', query = null, body = null, timeoutMs = 45000, forceRefresh = false } = {}) {
  const isGet = method === 'GET';

  if (!isGet) {
    // Any mutation can change data that a cached GET reflects - rather than
    // track exactly which paths each mutation affects, just drop the whole
    // short-TTL cache. It's at most 8s of staleness we're giving up early.
    const result = await performRequest(path, { method, query, body, timeoutMs });
    getCache.clear();
    return result;
  }

  const key = cacheKey(path, query);
  if (!forceRefresh) {
    const cached = getCache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.promise;
    }
  }

  const promise = performRequest(path, { method, query, body, timeoutMs }).catch((err) => {
    getCache.delete(key); // Never cache a failed request
    throw err;
  });
  getCache.set(key, { expiresAt: Date.now() + GET_CACHE_TTL_MS, promise });
  return promise;
}

export async function downloadCsv(path, query = {}, filenamePrefix = 'agrispectra_export') {
  const headers = {};
  if (currentToken) {
    headers['Authorization'] = `Bearer ${currentToken}`;
  }
  const res = await fetch(buildUrl(path, { ...query, format: 'csv' }), {
    method: 'GET',
    headers
  });
  if (res.status === 401 || res.status === 403) {
    if (onUnauthorizedHandler) onUnauthorizedHandler(res.status);
    throw new Error('Administrator session expired.');
  }
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(errText || `CSV export failed (${res.status})`);
  }
  const blob = await res.blob();
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = `${filenamePrefix}_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.csv`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(objectUrl);
}

export function triggerJsonDownload(payload, filenamePrefix = 'agrispectra_export') {
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
  const objectUrl = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = objectUrl;
  link.download = `${filenamePrefix}_${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(objectUrl);
}

/**
 * Authenticated fetch ReadableStream SSE client with exponential backoff.
 * Never passes auth tokens in URL query parameters.
 */
export function createAdminStreamController({ onEvent, onStatus }) {
  let controller = null;
  let retryTimer = null;
  let attempt = 0;
  let paused = false;
  let activeFarmId = '';
  let stopped = true;

  function parseSseBlock(rawBlock) {
    const lines = rawBlock.split(/\r?\n/);
    let eventName = 'message';
    const dataLines = [];
    for (const line of lines) {
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) return;
    const rawData = dataLines.join('\n');
    let parsed = rawData;
    try {
      parsed = JSON.parse(rawData);
    } catch (_) {
      // keep raw string
    }
    try {
      if (onEvent) onEvent(eventName, parsed);
    } catch (cbErr) {
      console.error('[AdminStream] Event listener failed:', cbErr);
    }
  }

  async function openConnection() {
    if (stopped || paused || !currentToken) return;
    if (controller) controller.abort();
    const myController = new AbortController();
    controller = myController;
    onStatus?.(attempt > 0 ? 'reconnecting' : 'connecting');

    let reader = null;
    try {
      const res = await fetch(buildUrl('/api/admin/stream', activeFarmId ? { farmId: activeFarmId } : {}), {
        method: 'GET',
        headers: {
          'Authorization': `Bearer ${currentToken}`,
          'Accept': 'text/event-stream'
        },
        signal: myController.signal
      });

      if (stopped || paused || myController.signal.aborted) return;

      if (res.status === 401 || res.status === 403) {
        onStatus?.('error');
        onUnauthorizedHandler?.(res.status);
        return;
      }

      if (!res.ok || !res.body) {
        throw new Error(`Stream error ${res.status}`);
      }

      attempt = 0;
      onStatus?.('live');

      reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';

      while (!stopped && !paused && !myController.signal.aborted) {
        const { value, done } = await reader.read();
        if (done) {
          buffer += decoder.decode();
          if (buffer.trim()) parseSseBlock(buffer);
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        let splitIdx;
        while ((splitIdx = buffer.search(/\r?\n\r?\n/)) !== -1) {
          const match = buffer.match(/\r?\n\r?\n/);
          const sepLen = match ? match[0].length : 2;
          const block = buffer.slice(0, splitIdx);
          buffer = buffer.slice(splitIdx + sepLen);
          parseSseBlock(block);
        }
      }

      if (!stopped && !paused && !myController.signal.aborted) {
        onStatus?.('reconnecting');
        scheduleReconnect();
      }
    } catch (err) {
      if (err?.name === 'AbortError' || stopped || paused) return;
      onStatus?.('reconnecting');
      scheduleReconnect();
    } finally {
      if (reader) {
        reader.cancel().catch(() => {});
      }
    }
  }

  function scheduleReconnect() {
    clearTimeout(retryTimer);
    if (stopped || paused) return;
    const delayMs = Math.min(15000, 1000 * (2 ** Math.min(attempt, 4)));
    attempt += 1;
    retryTimer = setTimeout(() => {
      openConnection();
    }, delayMs);
  }

  return {
    start(farmId = '') {
      stopped = false;
      paused = false;
      activeFarmId = farmId || '';
      clearTimeout(retryTimer);
      openConnection();
    },
    setFarmId(farmId = '') {
      if (activeFarmId === (farmId || '')) return;
      activeFarmId = farmId || '';
      if (!stopped && !paused) openConnection();
    },
    pause() {
      paused = true;
      clearTimeout(retryTimer);
      if (controller) controller.abort();
      onStatus?.('paused');
    },
    resume() {
      if (!paused) return;
      paused = false;
      stopped = false;
      openConnection();
    },
    stop() {
      stopped = true;
      clearTimeout(retryTimer);
      if (controller) controller.abort();
      onStatus?.('paused');
    },
    isPaused: () => paused
  };
}
