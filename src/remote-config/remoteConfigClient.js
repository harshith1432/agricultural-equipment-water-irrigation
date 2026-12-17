/**
 * Remote config - app-side client.
 *
 * Lifecycle:
 *   1. Boot synchronously from the last valid cached payload (or the
 *      built-in config) so the first paint never waits for the network.
 *   2. Fetch GET /api/app-config with the cached ETag; a 304 costs nothing.
 *   3. Validate (structure + SHA-256 checksum), refuse anything older than
 *      what is already applied, then apply live and cache it.
 *   4. Re-check on a timer (server-controlled interval), when the app comes
 *      back to the foreground, when the network returns, at the next
 *      scheduled change, and immediately on an `app_config_published` push.
 *   5. Report the outcome (applied / rejected / failed) plus batched feature
 *      usage so the admin dashboard can monitor rollout health.
 *
 * It never throws into the UI: on any failure the app keeps running on
 * the configuration it already had.
 */
import {
  buildBuiltInConfig,
  sanitizeResolvedConfig,
  verifyChecksum,
  compareVersions
} from './configSchema.js';
import { APP_VERSION, getPlatform, getDeviceId, getDeviceInfo } from './appInfo.js';

const CACHE_KEY = 'agrispectra_remote_config_v1';
const REPORT_QUEUE_KEY = 'agrispectra_remote_config_reports_v1';
const USAGE_KEY = 'agrispectra_remote_config_usage_v1';
const MIN_FETCH_GAP_MS = 30 * 1000;
const MAX_BACKOFF_MS = 30 * 60 * 1000;
const FETCH_TIMEOUT_MS = 10000;
const USAGE_FLUSH_MS = 10 * 60 * 1000;

function readJson(key) {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeJson(key, value) {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

export class RemoteConfigClient {
  constructor({ backendUrl = '', fetchImpl = null, getContext = null, getAuthHeaders = null, now = () => Date.now(), autoStart = false } = {}) {
    this.backendUrl = backendUrl;
    this.fetchImpl = fetchImpl;
    this.getContext = getContext || (() => ({}));
    this.getAuthHeaders = getAuthHeaders || (async () => ({}));
    this.now = now;
    this.listeners = new Set();
    this.timer = null;
    this.changeTimer = null;
    this.inFlight = null;
    this.lastFetchAt = 0;
    this.failures = 0;
    this.started = false;
    this.status = { state: 'idle', lastCheckedAt: null, lastAppliedAt: null, lastError: null, source: 'built-in' };
    this.usage = readJson(USAGE_KEY) || {};
    this.lastUsageFlush = this.now();
    this.config = buildBuiltInConfig();
    this.etag = null;
    this._loadCache();
    if (autoStart) this.start();
  }

  // -------------------------------------------------------------------------
  // Reading configuration (what the UI calls)
  // -------------------------------------------------------------------------

  getConfig() {
    return this.config;
  }

  getVersion() {
    return this.config.version;
  }

  isFeatureEnabled(key) {
    if (!key) return true;
    const v = this.config.features[key];
    return v === undefined ? true : v === true;
  }

  getTabs() {
    return this.config.navigation.tabs.filter(t => t.id.startsWith('page:') ? this.isFeatureEnabled('dynamic_pages') : true);
  }

  getHomeLayout() {
    return this.config.home;
  }

  getMenuItem(id) {
    return this.config.menu[id] || { visible: true, enabled: true };
  }

  getTheme() {
    return this.config.theme;
  }

  getAnnouncements(placement = null) {
    if (!this.isFeatureEnabled('announcements')) return [];
    const now = this.now();
    return this.config.content.announcements.filter(a =>
      (!placement || a.placement === placement) && (!a.endAt || Date.parse(a.endAt) > now)
    );
  }

  getPage(id) {
    return this.config.content.pages[id] || null;
  }

  getSetting(key, fallback = undefined) {
    const v = this.config.settings[key];
    return v === undefined ? fallback : v;
  }

  getLabel(key, locale = 'en') {
    const labels = this.config.labels || {};
    const exact = labels[locale]?.[key];
    if (exact) return exact;
    const short = String(locale || '').split('-')[0];
    return labels[short]?.[key] || labels.default?.[key] || null;
  }

  /** null, or { required, available, url, message, latestVersion } */
  getUpdateRequirement() {
    const app = this.config.app;
    const required = Boolean(app.minSupportedVersion && compareVersions(APP_VERSION, app.minSupportedVersion) < 0) || app.updateRequired;
    const available = Boolean(app.latestVersion && compareVersions(APP_VERSION, app.latestVersion) < 0) || app.updateAvailable;
    if (!required && !available) return null;
    return { required, available, url: app.updateUrl, message: app.updateMessage, latestVersion: app.latestVersion, currentVersion: APP_VERSION };
  }

  getStatus() {
    return { ...this.status, version: this.config.version, channel: this.config.channel };
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Count a feature being used; flushed with the next report. */
  trackUsage(featureKey) {
    if (!featureKey || !/^[a-z][a-z0-9_]{1,63}$/.test(featureKey)) return;
    this.usage[featureKey] = (this.usage[featureKey] || 0) + 1;
    writeJson(USAGE_KEY, this.usage);
  }

  // -------------------------------------------------------------------------
  // Cache
  // -------------------------------------------------------------------------

  _allowHttpHosts() {
    try {
      const u = new URL(this.backendUrl);
      return u.protocol === 'http:' ? [u.host] : [];
    } catch {
      return [];
    }
  }

  _loadCache() {
    const cached = readJson(CACHE_KEY);
    if (!cached || !cached.payload) return;
    const result = sanitizeResolvedConfig(cached.payload, { allowHttpHosts: this._allowHttpHosts() });
    if (!result.ok) return;
    this.config = result.config;
    this.etag = typeof cached.etag === 'string' ? cached.etag : null;
    this.status.source = 'cache';
    this.status.lastAppliedAt = cached.appliedAt || null;
  }

  _saveCache(payload, etag) {
    writeJson(CACHE_KEY, { payload, etag, appliedAt: new Date(this.now()).toISOString() });
  }

  // -------------------------------------------------------------------------
  // Sync
  // -------------------------------------------------------------------------

  start() {
    if (this.started) return;
    this.started = true;
    if (typeof window !== 'undefined' && window.addEventListener) {
      this._onOnline = () => {
        this.refresh({ reason: 'online' });
        this._flushReports();
      };
      this._onVisible = () => {
        if (typeof document !== 'undefined' && document.visibilityState === 'visible') this.refresh({ reason: 'foreground' });
      };
      window.addEventListener('online', this._onOnline);
      if (typeof document !== 'undefined' && document.addEventListener) document.addEventListener('visibilitychange', this._onVisible);
    }
    this.refresh({ reason: 'startup', force: true });
  }

  stop() {
    this.started = false;
    clearTimeout(this.timer);
    clearTimeout(this.changeTimer);
    if (typeof window !== 'undefined' && window.removeEventListener && this._onOnline) window.removeEventListener('online', this._onOnline);
    if (typeof document !== 'undefined' && document.removeEventListener && this._onVisible) document.removeEventListener('visibilitychange', this._onVisible);
  }

  _schedule() {
    clearTimeout(this.timer);
    clearTimeout(this.changeTimer);
    if (!this.started) return;
    const base = this.getSetting('config_poll_interval_sec', 900) * 1000;
    const backoff = this.failures > 0 ? Math.min(MAX_BACKOFF_MS, 30000 * 2 ** (this.failures - 1)) : base;
    this.timer = setTimeout(() => this.refresh({ reason: 'poll' }), this.failures > 0 ? backoff : base);
    this.timer?.unref?.();
    const next = this.config.nextChangeAt ? Date.parse(this.config.nextChangeAt) - this.now() : NaN;
    if (Number.isFinite(next) && next > 0 && next < 24 * 3600 * 1000) {
      // A feature/announcement window opens or closes: re-check a moment after.
      this.changeTimer = setTimeout(() => this.refresh({ reason: 'scheduled_change', force: true }), next + 2000);
      this.changeTimer?.unref?.();
    }
  }

  _buildQuery() {
    const ctx = this.getContext() || {};
    const params = new URLSearchParams();
    params.set('platform', getPlatform());
    params.set('appVersion', APP_VERSION);
    params.set('deviceId', getDeviceId());
    if (ctx.uid) params.set('uid', String(ctx.uid));
    if (ctx.farmId) params.set('farmId', String(ctx.farmId));
    if (ctx.locale) params.set('locale', String(ctx.locale));
    return params.toString();
  }

  /**
   * Check the server for a newer configuration. Concurrent calls share
   * one request, and calls within 30 s of the last one are skipped unless
   * forced (a push or the app's own start-up).
   */
  refresh({ reason = 'manual', force = false } = {}) {
    if (this.inFlight) return this.inFlight;
    if (!force && this.now() - this.lastFetchAt < MIN_FETCH_GAP_MS) return Promise.resolve({ skipped: true });
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      this.status.state = 'offline';
      this._schedule();
      return Promise.resolve({ offline: true });
    }
    this.inFlight = this._fetchAndApply(reason).finally(() => {
      this.inFlight = null;
      this._schedule();
    });
    return this.inFlight;
  }

  async _fetchAndApply(reason) {
    const fetchFn = this.fetchImpl || (typeof fetch === 'function' ? fetch : null);
    if (!fetchFn || !this.backendUrl) return { skipped: true };
    this.lastFetchAt = this.now();
    this.status.state = 'checking';
    let res;
    try {
      const headers = { Accept: 'application/json', ...(await this.getAuthHeaders().catch(() => ({}))) };
      delete headers['Content-Type'];
      if (this.etag && this.config.version > 0) headers['If-None-Match'] = this.etag;
      const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
      const t = controller ? setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS) : null;
      try {
        res = await fetchFn(`${this.backendUrl}/api/app-config?${this._buildQuery()}`, { headers, signal: controller?.signal });
      } finally {
        if (t) clearTimeout(t);
      }
    } catch (err) {
      return this._fail('fetch_failed', `network: ${err?.name === 'AbortError' ? 'timeout' : (err?.message || 'error')}`);
    }

    this.status.lastCheckedAt = new Date(this.now()).toISOString();
    if (res.status === 304) {
      this.failures = 0;
      this.status.state = 'up_to_date';
      this.status.lastError = null;
      this._maybeFlushUsage();
      return { changed: false };
    }
    if (!res.ok) return this._fail('fetch_failed', `http ${res.status}`);

    let body;
    try {
      body = await res.json();
    } catch {
      return this._fail('rejected', 'response is not JSON');
    }
    const payload = body?.config;
    const result = sanitizeResolvedConfig(payload, { allowHttpHosts: this._allowHttpHosts() });
    if (!result.ok) return this._fail('rejected', result.error, payload?.version);
    const integrity = await verifyChecksum(payload).catch(() => null);
    if (integrity === false) return this._fail('rejected', 'checksum mismatch', payload.version);

    const next = result.config;
    const current = this.config;
    // Never let an older configuration overwrite a newer one. A change of
    // channel (a tester moved back to the public track) is the exception.
    if (current.version > 0 && next.version < current.version && next.channel === current.channel) {
      return this._fail('rejected', `outdated version ${next.version} < ${current.version}`, next.version);
    }

    this.failures = 0;
    this.status.lastError = null;
    const etag = typeof res.headers?.get === 'function' ? res.headers.get('etag') : null;
    const changed = next.checksum !== current.checksum || next.version !== current.version;
    this.etag = etag || null;
    this._saveCache(payload, this.etag);
    if (!changed) {
      this.status.state = 'up_to_date';
      this._maybeFlushUsage();
      return { changed: false };
    }
    this.config = next;
    this.status.state = 'applied';
    this.status.source = 'server';
    this.status.lastAppliedAt = new Date(this.now()).toISOString();
    this._emit(current, next, reason);
    this._queueReport({ status: 'applied', configVersion: next.version, channel: next.channel });
    this._flushReports();
    return { changed: true, version: next.version };
  }

  _fail(status, error, configVersion = null) {
    this.failures += 1;
    this.status.state = status === 'rejected' ? 'rejected' : 'error';
    this.status.lastError = error;
    // Only report a failure once per streak so a dead network does not
    // turn into a stream of reports when it comes back.
    if (this.failures === 1 || status === 'rejected') {
      this._queueReport({ status, error: String(error).slice(0, 200), configVersion: configVersion ?? this.config.version, channel: this.config.channel });
    }
    if (status === 'rejected') this._flushReports();
    return { changed: false, error };
  }

  _emit(previous, next, reason) {
    for (const fn of this.listeners) {
      try {
        fn(next, { previous, reason });
      } catch (err) {
        console.warn('[RemoteConfig] Listener failed:', err?.message || err);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Reporting
  // -------------------------------------------------------------------------

  _queueReport(report) {
    const queue = (readJson(REPORT_QUEUE_KEY) || []).slice(-9);
    queue.push({ ...report, at: new Date(this.now()).toISOString() });
    writeJson(REPORT_QUEUE_KEY, queue);
  }

  _maybeFlushUsage() {
    if (Object.keys(this.usage).length && this.now() - this.lastUsageFlush > USAGE_FLUSH_MS) {
      this._queueReport({ status: 'unchanged', configVersion: this.config.version, channel: this.config.channel });
      this._flushReports();
    }
  }

  async _flushReports() {
    const fetchFn = this.fetchImpl || (typeof fetch === 'function' ? fetch : null);
    const queue = readJson(REPORT_QUEUE_KEY) || [];
    if (!fetchFn || !this.backendUrl || !queue.length) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    const latest = queue[queue.length - 1];
    const ctx = this.getContext() || {};
    const info = getDeviceInfo();
    const body = {
      ...latest,
      deviceId: getDeviceId(),
      platform: getPlatform(),
      appVersion: APP_VERSION,
      uid: ctx.uid || undefined,
      farmId: ctx.farmId || undefined,
      osVersion: info.osVersion,
      deviceModel: info.deviceModel,
      enabledFeatures: Object.entries(this.config.features).filter(([, v]) => v).map(([k]) => k),
      featureUsage: this.usage
    };
    try {
      const headers = { 'Content-Type': 'application/json', ...(await this.getAuthHeaders().catch(() => ({}))) };
      const res = await fetchFn(`${this.backendUrl}/api/app-config/report`, { method: 'POST', headers, body: JSON.stringify(body) });
      if (res && (res.ok || res.status === 400)) {
        writeJson(REPORT_QUEUE_KEY, []);
        this.usage = {};
        writeJson(USAGE_KEY, {});
        this.lastUsageFlush = this.now();
      }
    } catch {
      // Stays queued; flushed after the next successful fetch or when online.
    }
  }
}
