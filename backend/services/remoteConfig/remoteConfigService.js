/**
 * Remote App Configuration - Service
 *
 * Owns the draft, the immutable version history and the publishing
 * workflow (draft -> testing -> scheduled -> published -> rolled back),
 * serves resolved per-client configs, stores uploaded images and keeps
 * delivery/adoption analytics. Every mutation is validated and audited.
 *
 * Versions only ever go up. A rollback or restore publishes the old
 * content as a NEW version number, so an installed app can always refuse
 * a payload whose version is lower than the one it already applied.
 */
import crypto from 'crypto';
import {
  buildDefaultConfig,
  validateConfig,
  resolveForClient,
  diffConfigs,
  checksum,
  clone,
  normalizeContext,
  audienceMatches,
  compareVersions,
  CONFIG_SECTIONS
} from './schema.js';
import {
  FEATURE_CATALOG,
  TAB_CATALOG,
  HOME_TILE_CATALOG,
  HOME_COMPONENT_TYPES,
  PAGE_BLOCK_TYPES,
  MENU_ITEM_CATALOG,
  THEME_IDS,
  BUTTON_STYLES,
  CARD_STYLES,
  FONT_FAMILIES,
  ICON_NAMES,
  SETTINGS_CATALOG,
  INTERNAL_AUDIENCE_ID,
  KNOWN_ROLES,
  KNOWN_PLATFORMS,
  REQUIRES_APP_RELEASE,
  REMOTE_CONFIG_CLIENT_SINCE,
  MAX_VISIBLE_TABS,
  SCHEMA_VERSION
} from './catalog.js';
import { FirestoreRemoteConfigStore } from './store.js';

export const VERSION_STATUS = {
  TESTING: 'testing',
  SCHEDULED: 'scheduled',
  PUBLISHED: 'published',
  SUPERSEDED: 'superseded',
  ROLLED_BACK: 'rolled_back',
  CANCELLED: 'cancelled'
};

/**
 * Who may do what. Admin web sessions resolve to superadmin today; the
 * table is here so a narrower "admin" role can edit and test but never
 * publish app-wide.
 */
export const REMOTE_CONFIG_PERMISSIONS = {
  superadmin: ['view', 'edit', 'test', 'publish', 'rollback', 'upload'],
  admin: ['view', 'edit', 'test', 'upload'],
  agronomist: [],
  farm_owner: [],
  field_operator: []
};

export function hasRemoteConfigPermission(role, permission) {
  const perms = REMOTE_CONFIG_PERMISSIONS[String(role || '').toLowerCase()] || [];
  return perms.includes(permission);
}

// A Map (not an object literal) so a client-chosen content type such as
// "constructor" or "__proto__" can never resolve to an inherited function.
const ALLOWED_IMAGE_TYPES = new Map([
  ['image/png', (b) => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47],
  ['image/jpeg', (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff],
  ['image/webp', (b) => b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP'],
  ['image/gif', (b) => b.length > 6 && b.toString('ascii', 0, 3) === 'GIF']
]);
export const MAX_ASSET_BYTES = 200 * 1024;
const CLIENT_WRITE_THROTTLE_MS = 30 * 60 * 1000;
const METRICS_FLUSH_MS = 60 * 1000;

function httpError(status, message, extra = {}) {
  const err = new Error(message);
  err.status = status;
  Object.assign(err, extra);
  return err;
}

function dayKey(ms = Date.now()) {
  return new Date(ms).toISOString().slice(0, 10);
}

function actorLabel(actor) {
  if (!actor) return 'system';
  if (typeof actor === 'string') return actor;
  return actor.email || actor.name || actor.uid || 'admin';
}

function featureState(def, now = Date.now()) {
  if (!def) return 'off';
  if (!def.enabled) return 'off';
  const start = def.startAt ? Date.parse(def.startAt) : null;
  const end = def.endAt ? Date.parse(def.endAt) : null;
  if (end && now >= end) return 'expired';
  if (start && now < start) return 'scheduled';
  const targeted = def.audiences?.length || def.users?.length || def.roles?.length || def.platforms?.length;
  if (def.percentage < 100 || targeted) return 'partial';
  return 'on';
}

export class RemoteConfigService {
  constructor({ store = new FirestoreRemoteConfigStore(), audit = null, notify = null, now = () => Date.now() } = {}) {
    this.store = store;
    this.auditFn = audit;
    this.notifyFn = notify;
    this.now = now;
    this.state = null;
    this.versions = new Map();
    this.assets = new Map();
    this.clients = new Map();
    this.clientWrites = new Map();
    this.metrics = new Map();
    this.metricsDirty = new Set();
    this.recentFailures = [];
    this.loadPromise = null;
    this.timers = [];
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  async ensureLoaded() {
    if (this.state) return;
    if (!this.loadPromise) {
      this.loadPromise = this._load().catch((err) => {
        this.loadPromise = null;
        throw err;
      });
    }
    await this.loadPromise;
  }

  async _load() {
    const [state, versions] = await Promise.all([
      this.store.loadState().catch(() => null),
      this.store.loadVersions().catch(() => [])
    ]);
    for (const v of versions) {
      // Integrity: a stored snapshot whose content no longer matches the
      // checksum written at publish time is never served.
      v.integrityOk = checksum(v.config) === v.checksum;
      if (!v.integrityOk) console.warn(`[RemoteConfig] Version ${v.version} failed its integrity check and will not be served.`);
      this.versions.set(v.version, v);
    }
    if (state) {
      const checked = validateConfig(state.draft);
      this.state = { ...state, draft: checked.config };
    } else {
      this.state = {
        draft: buildDefaultConfig(),
        draftRevision: 1,
        draftUpdatedAt: null,
        draftUpdatedBy: null,
        activeVersion: null,
        testingVersion: null,
        latestVersion: 0
      };
    }
    const maxStored = Math.max(0, ...this.versions.keys());
    this.state.latestVersion = Math.max(this.state.latestVersion || 0, maxStored);
  }

  startBackgroundJobs() {
    if (this.timers.length) return;
    const tick = setInterval(() => {
      this.processScheduled().catch((err) => console.warn(`[RemoteConfig] Scheduled publish check failed: ${err.message}`));
    }, 30 * 1000);
    const flush = setInterval(() => {
      this.flushMetrics().catch(() => {});
    }, METRICS_FLUSH_MS);
    tick.unref?.();
    flush.unref?.();
    this.timers.push(tick, flush);
  }

  stopBackgroundJobs() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  async _audit(action, actor, { targetId = null, oldState = null, newState = null, reason = null, severity = 'INFO' } = {}) {
    if (typeof this.auditFn !== 'function') return;
    try {
      await this.auditFn({
        category: 'REMOTE_CONFIG',
        severity,
        action,
        actor,
        targetId,
        oldState,
        newState,
        reason
      });
    } catch (err) {
      console.warn(`[RemoteConfig] Audit write failed: ${err.message}`);
    }
  }

  _notify(event, payload) {
    if (typeof this.notifyFn !== 'function') return;
    try {
      this.notifyFn(event, payload);
    } catch {}
  }

  async _persistState() {
    await this.store.saveState(this.state);
  }

  // -------------------------------------------------------------------------
  // Catalog & overview
  // -------------------------------------------------------------------------

  getCatalog() {
    return {
      schemaVersion: SCHEMA_VERSION,
      clientSince: REMOTE_CONFIG_CLIENT_SINCE,
      features: FEATURE_CATALOG,
      tabs: TAB_CATALOG,
      maxVisibleTabs: MAX_VISIBLE_TABS,
      homeTiles: HOME_TILE_CATALOG,
      homeComponents: HOME_COMPONENT_TYPES,
      pageBlocks: PAGE_BLOCK_TYPES,
      menuItems: MENU_ITEM_CATALOG,
      themes: THEME_IDS,
      buttonStyles: BUTTON_STYLES,
      cardStyles: CARD_STYLES,
      fontFamilies: FONT_FAMILIES,
      icons: ICON_NAMES,
      settings: SETTINGS_CATALOG,
      roles: KNOWN_ROLES,
      platforms: KNOWN_PLATFORMS,
      internalAudienceId: INTERNAL_AUDIENCE_ID,
      requiresAppRelease: REQUIRES_APP_RELEASE,
      sections: CONFIG_SECTIONS,
      permissions: REMOTE_CONFIG_PERMISSIONS
    };
  }

  _versionSummary(v) {
    if (!v) return null;
    return {
      version: v.version,
      status: v.status,
      note: v.note || '',
      source: v.source || 'publish',
      basedOn: v.basedOn ?? null,
      createdAt: v.createdAt,
      createdBy: v.createdBy,
      publishedAt: v.publishedAt || null,
      publishAt: v.publishAt || null,
      checksum: v.checksum,
      integrityOk: v.integrityOk !== false,
      changedSections: v.changedSections || [],
      changeCount: v.changeCount ?? null
    };
  }

  _activeConfig() {
    const v = this.state.activeVersion ? this.versions.get(this.state.activeVersion) : null;
    return v?.config || buildDefaultConfig();
  }

  async getState() {
    await this.ensureLoaded();
    const validation = validateConfig(this.state.draft);
    const active = this._activeConfig();
    const pendingChanges = diffConfigs(active, this.state.draft);
    return {
      draft: this.state.draft,
      draftRevision: this.state.draftRevision,
      draftUpdatedAt: this.state.draftUpdatedAt,
      draftUpdatedBy: this.state.draftUpdatedBy,
      activeVersion: this._versionSummary(this.versions.get(this.state.activeVersion)),
      testingVersion: this._versionSummary(this.versions.get(this.state.testingVersion)),
      scheduled: [...this.versions.values()]
        .filter(v => v.status === VERSION_STATUS.SCHEDULED)
        .sort((a, b) => Date.parse(a.publishAt) - Date.parse(b.publishAt))
        .map(v => this._versionSummary(v)),
      latestVersion: this.state.latestVersion,
      validation: { valid: validation.valid, errors: validation.errors, warnings: validation.warnings },
      pendingChangeCount: pendingChanges.length,
      pendingSections: [...new Set(pendingChanges.map(c => c.path.split('.')[0]))]
    };
  }

  // -------------------------------------------------------------------------
  // Draft editing (each section independently)
  // -------------------------------------------------------------------------

  _checkRevision(baseRevision) {
    if (baseRevision !== undefined && baseRevision !== null && Number(baseRevision) !== this.state.draftRevision) {
      throw httpError(409, 'The draft was changed by someone else. Reload to see the latest draft before saving.', {
        code: 'DRAFT_CONFLICT',
        currentRevision: this.state.draftRevision
      });
    }
  }

  async updateDraftSection(section, value, { actor, baseRevision } = {}) {
    await this.ensureLoaded();
    if (!CONFIG_SECTIONS.includes(section)) throw httpError(400, `Unknown section "${section}".`);
    this._checkRevision(baseRevision);
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw httpError(400, `Section "${section}" must be an object.`);
    const candidate = { ...clone(this.state.draft), [section]: value };
    // Drafts may be saved with errors (work in progress) as long as the
    // section has the right overall shape; publishing re-validates.
    const result = validateConfig(candidate);
    const before = this.state.draft[section];
    this.state.draft = result.valid ? result.config : candidate;
    this.state.draftRevision += 1;
    this.state.draftUpdatedAt = new Date(this.now()).toISOString();
    this.state.draftUpdatedBy = actorLabel(actor);
    await this._persistState();
    const changes = diffConfigs(before, this.state.draft[section], section);
    await this._audit('REMOTE_CONFIG_DRAFT_UPDATED', actor, {
      targetId: section,
      newState: { section, changeCount: changes.length, paths: changes.slice(0, 20).map(c => c.path) }
    });
    return { draftRevision: this.state.draftRevision, validation: { valid: result.valid, errors: result.errors, warnings: result.warnings } };
  }

  async replaceDraft(config, { actor, baseRevision, reason = 'replace' } = {}) {
    await this.ensureLoaded();
    this._checkRevision(baseRevision);
    const result = validateConfig(config);
    if (!result.valid) throw httpError(422, 'Configuration is not valid.', { validation: result });
    this.state.draft = result.config;
    this.state.draftRevision += 1;
    this.state.draftUpdatedAt = new Date(this.now()).toISOString();
    this.state.draftUpdatedBy = actorLabel(actor);
    await this._persistState();
    await this._audit('REMOTE_CONFIG_DRAFT_REPLACED', actor, { reason });
    return { draftRevision: this.state.draftRevision };
  }

  async discardDraft({ actor, baseRevision } = {}) {
    await this.ensureLoaded();
    this._checkRevision(baseRevision);
    this.state.draft = clone(this._activeConfig());
    this.state.draftRevision += 1;
    this.state.draftUpdatedAt = new Date(this.now()).toISOString();
    this.state.draftUpdatedBy = actorLabel(actor);
    await this._persistState();
    await this._audit('REMOTE_CONFIG_DRAFT_DISCARDED', actor, { targetId: `v${this.state.activeVersion || 0}` });
    return { draftRevision: this.state.draftRevision };
  }

  validateDraft() {
    return validateConfig(this.state.draft);
  }

  // -------------------------------------------------------------------------
  // Publishing workflow
  // -------------------------------------------------------------------------

  async _createVersion(config, { status, actor, note = '', source = 'publish', basedOn = null, publishAt = null }) {
    const previous = this._activeConfig();
    const changes = diffConfigs(previous, config);
    const version = this.state.latestVersion + 1;
    const nowIso = new Date(this.now()).toISOString();
    const record = {
      version,
      status,
      config: clone(config),
      checksum: checksum(config),
      integrityOk: true,
      note: String(note || '').slice(0, 300),
      source,
      basedOn,
      createdAt: nowIso,
      createdBy: actorLabel(actor),
      publishedAt: status === VERSION_STATUS.PUBLISHED || status === VERSION_STATUS.TESTING ? nowIso : null,
      publishAt,
      changeCount: changes.length,
      changedSections: [...new Set(changes.map(c => c.path.split('.')[0]))]
    };
    this.state.latestVersion = version;
    this.versions.set(version, record);
    await this.store.saveVersion(record);
    return record;
  }

  async _setStatus(record, status, extra = {}) {
    Object.assign(record, { status }, extra);
    await this.store.saveVersion(record);
  }

  async _makeActive(record, actor, auditAction, { reason = null } = {}) {
    const prev = this.state.activeVersion ? this.versions.get(this.state.activeVersion) : null;
    if (prev && prev.version !== record.version && prev.status === VERSION_STATUS.PUBLISHED) {
      await this._setStatus(prev, auditAction === 'REMOTE_CONFIG_ROLLED_BACK' ? VERSION_STATUS.ROLLED_BACK : VERSION_STATUS.SUPERSEDED);
    }
    if (record.status !== VERSION_STATUS.PUBLISHED) {
      await this._setStatus(record, VERSION_STATUS.PUBLISHED, { publishedAt: new Date(this.now()).toISOString() });
    }
    this.state.activeVersion = record.version;
    if (this.state.testingVersion && this.state.testingVersion <= record.version) {
      const testing = this.versions.get(this.state.testingVersion);
      if (testing && testing.status === VERSION_STATUS.TESTING && testing.version !== record.version) {
        await this._setStatus(testing, VERSION_STATUS.SUPERSEDED);
      }
      this.state.testingVersion = null;
    }
    await this._persistState();
    await this._audit(auditAction, actor, {
      targetId: `v${record.version}`,
      oldState: prev ? { version: prev.version, checksum: prev.checksum } : null,
      newState: { version: record.version, checksum: record.checksum, source: record.source, changedSections: record.changedSections },
      reason,
      severity: auditAction === 'REMOTE_CONFIG_ROLLED_BACK' ? 'WARN' : 'INFO'
    });
    this._notify('app_config_published', { version: record.version, channel: 'published' });
    return record;
  }

  /**
   * Publish the current draft.
   * mode: 'now' (everyone), 'testing' (internal testers only) or
   * 'scheduled' (goes live automatically at publishAt).
   */
  async publishDraft({ actor, mode = 'now', publishAt = null, note = '', baseRevision } = {}) {
    await this.ensureLoaded();
    this._checkRevision(baseRevision);
    const result = validateConfig(this.state.draft);
    if (!result.valid) throw httpError(422, 'Fix the validation errors before publishing.', { validation: result });
    const config = result.config;

    if (mode === 'testing') {
      const record = await this._createVersion(config, { status: VERSION_STATUS.TESTING, actor, note, source: 'publish' });
      const prevTesting = this.state.testingVersion ? this.versions.get(this.state.testingVersion) : null;
      if (prevTesting && prevTesting.status === VERSION_STATUS.TESTING) await this._setStatus(prevTesting, VERSION_STATUS.SUPERSEDED);
      this.state.testingVersion = record.version;
      await this._persistState();
      await this._audit('REMOTE_CONFIG_PUBLISHED_TO_TESTERS', actor, { targetId: `v${record.version}`, newState: { checksum: record.checksum, changedSections: record.changedSections }, reason: note || null });
      this._notify('app_config_published', { version: record.version, channel: 'testing' });
      return this._versionSummary(record);
    }

    if (mode === 'scheduled') {
      const at = Date.parse(publishAt);
      if (!publishAt || Number.isNaN(at)) throw httpError(400, 'Choose a valid publish time.');
      if (at <= this.now()) throw httpError(400, 'The publish time must be in the future.');
      const record = await this._createVersion(config, { status: VERSION_STATUS.SCHEDULED, actor, note, source: 'publish', publishAt: new Date(at).toISOString() });
      await this._persistState();
      await this._audit('REMOTE_CONFIG_SCHEDULED', actor, { targetId: `v${record.version}`, newState: { publishAt: record.publishAt, changedSections: record.changedSections }, reason: note || null });
      return this._versionSummary(record);
    }

    if (mode !== 'now') throw httpError(400, 'mode must be now, testing or scheduled.');
    // The very first publish may pin the built-in defaults as v1; after that
    // an identical re-publish would only add noise to the history.
    if (this.state.activeVersion && diffConfigs(this._activeConfig(), config).length === 0) {
      throw httpError(409, 'The draft is identical to the live configuration; there is nothing to publish.', { code: 'NO_CHANGES' });
    }
    const record = await this._createVersion(config, { status: VERSION_STATUS.PUBLISHED, actor, note, source: 'publish' });
    await this._makeActive(record, actor, 'REMOTE_CONFIG_PUBLISHED', { reason: note || null });
    return this._versionSummary(record);
  }

  /** Promote the testing version (or any testing/scheduled version) to everyone. */
  async promoteVersion(versionNumber, { actor, note = '' } = {}) {
    await this.ensureLoaded();
    const record = this.versions.get(Number(versionNumber));
    if (!record) throw httpError(404, `Version ${versionNumber} not found.`);
    if (![VERSION_STATUS.TESTING, VERSION_STATUS.SCHEDULED].includes(record.status)) {
      throw httpError(409, `Version ${record.version} is ${record.status}; only testing or scheduled versions can be promoted.`);
    }
    if (record.integrityOk === false) throw httpError(409, `Version ${record.version} failed its integrity check.`);
    // Keep version numbers monotonic for installed apps: a version older
    // than what is live is re-published under a new number.
    if (this.state.activeVersion && record.version < this.state.activeVersion) {
      await this._setStatus(record, VERSION_STATUS.SUPERSEDED);
      const fresh = await this._createVersion(record.config, { status: VERSION_STATUS.PUBLISHED, actor, note: note || record.note, source: 'promote', basedOn: record.version });
      await this._makeActive(fresh, actor, 'REMOTE_CONFIG_PUBLISHED', { reason: note || `Promoted v${record.version}` });
      return this._versionSummary(fresh);
    }
    await this._makeActive(record, actor, 'REMOTE_CONFIG_PUBLISHED', { reason: note || `Promoted v${record.version}` });
    return this._versionSummary(record);
  }

  async cancelScheduled(versionNumber, { actor } = {}) {
    await this.ensureLoaded();
    const record = this.versions.get(Number(versionNumber));
    if (!record || record.status !== VERSION_STATUS.SCHEDULED) throw httpError(404, 'No scheduled version with that number.');
    await this._setStatus(record, VERSION_STATUS.CANCELLED);
    await this._audit('REMOTE_CONFIG_SCHEDULE_CANCELLED', actor, { targetId: `v${record.version}` });
    return this._versionSummary(record);
  }

  async processScheduled() {
    await this.ensureLoaded();
    const due = [...this.versions.values()]
      .filter(v => v.status === VERSION_STATUS.SCHEDULED && Date.parse(v.publishAt) <= this.now())
      .sort((a, b) => Date.parse(a.publishAt) - Date.parse(b.publishAt));
    for (const record of due) {
      await this.promoteVersion(record.version, { actor: 'scheduler', note: `Scheduled publish (v${record.version})` });
    }
    return due.length;
  }

  /** Instantly roll back to the version that was live before the current one. */
  async rollback({ actor, reason = '' } = {}) {
    await this.ensureLoaded();
    const current = this.state.activeVersion;
    if (!current) throw httpError(409, 'Nothing has been published yet.');
    const previous = [...this.versions.values()]
      .filter(v => v.version < current && v.publishedAt && v.integrityOk !== false && v.status !== VERSION_STATUS.TESTING && v.status !== VERSION_STATUS.CANCELLED)
      .sort((a, b) => b.version - a.version)[0];
    const target = previous?.config || buildDefaultConfig();
    const record = await this._createVersion(target, {
      status: VERSION_STATUS.PUBLISHED,
      actor,
      note: reason || `Rollback of v${current}`,
      source: 'rollback',
      basedOn: previous ? previous.version : 0
    });
    await this._makeActive(record, actor, 'REMOTE_CONFIG_ROLLED_BACK', { reason: reason || `Rolled back v${current}` });
    return this._versionSummary(record);
  }

  /** Restore an old version, either into the draft or straight to everyone. */
  async restoreVersion(versionNumber, { actor, publish = false, note = '' } = {}) {
    await this.ensureLoaded();
    const record = this.versions.get(Number(versionNumber));
    if (!record) throw httpError(404, `Version ${versionNumber} not found.`);
    if (record.integrityOk === false) throw httpError(409, `Version ${record.version} failed its integrity check and cannot be restored.`);
    const checked = validateConfig(record.config);
    if (!checked.valid) throw httpError(422, 'That version no longer passes validation.', { validation: checked });
    if (!publish) {
      this.state.draft = checked.config;
      this.state.draftRevision += 1;
      this.state.draftUpdatedAt = new Date(this.now()).toISOString();
      this.state.draftUpdatedBy = actorLabel(actor);
      await this._persistState();
      await this._audit('REMOTE_CONFIG_RESTORED_TO_DRAFT', actor, { targetId: `v${record.version}` });
      return { draftRevision: this.state.draftRevision };
    }
    const fresh = await this._createVersion(checked.config, { status: VERSION_STATUS.PUBLISHED, actor, note: note || `Restore of v${record.version}`, source: 'restore', basedOn: record.version });
    await this._makeActive(fresh, actor, 'REMOTE_CONFIG_PUBLISHED', { reason: note || `Restored v${record.version}` });
    return this._versionSummary(fresh);
  }

  /**
   * Roll back ONE feature to its previous published definition, publish
   * immediately, and mirror it into the draft. Other live settings and
   * unpublished draft edits are left alone.
   */
  async rollbackFeature(key, { actor, reason = '' } = {}) {
    await this.ensureLoaded();
    const activeConfig = this._activeConfig();
    const currentDef = activeConfig.features?.[key];
    if (!currentDef) throw httpError(404, `Feature "${key}" is not in the live configuration.`);
    const history = this.getFeatureHistory(key, { includeDefs: true });
    const previous = history.find(h => h.version < (this.state.activeVersion || 0) && JSON.stringify(h.definition) !== JSON.stringify(currentDef));
    const targetDef = previous ? previous.definition : buildDefaultConfig().features[key];
    if (!targetDef) throw httpError(409, `Feature "${key}" has no earlier definition to roll back to.`);
    const next = clone(activeConfig);
    next.features[key] = clone(targetDef);
    const checked = validateConfig(next);
    if (!checked.valid) throw httpError(422, 'Rolling back this feature would make the configuration invalid.', { validation: checked });
    const record = await this._createVersion(checked.config, {
      status: VERSION_STATUS.PUBLISHED,
      actor,
      note: reason || `Rollback of feature ${key}`,
      source: 'feature_rollback',
      basedOn: previous ? previous.version : 0
    });
    await this._makeActive(record, actor, 'REMOTE_CONFIG_ROLLED_BACK', { reason: reason || `Feature ${key} rolled back` });
    this.state.draft.features[key] = clone(targetDef);
    this.state.draftRevision += 1;
    await this._persistState();
    return this._versionSummary(record);
  }

  // -------------------------------------------------------------------------
  // History & comparison
  // -------------------------------------------------------------------------

  async listVersions({ limit = 50 } = {}) {
    await this.ensureLoaded();
    return [...this.versions.values()]
      .sort((a, b) => b.version - a.version)
      .slice(0, Math.min(Math.max(Number(limit) || 50, 1), 200))
      .map(v => this._versionSummary(v));
  }

  async getVersion(versionNumber) {
    await this.ensureLoaded();
    const record = this.versions.get(Number(versionNumber));
    if (!record) throw httpError(404, `Version ${versionNumber} not found.`);
    return { ...this._versionSummary(record), config: record.config };
  }

  _configFor(ref) {
    if (ref === 'draft') return this.state.draft;
    if (ref === 'live' || ref === 'active') return this._activeConfig();
    if (ref === '0' || ref === 0 || ref === 'default') return buildDefaultConfig();
    const record = this.versions.get(Number(ref));
    if (!record) throw httpError(404, `Version ${ref} not found.`);
    return record.config;
  }

  async compare(from = 'live', to = 'draft') {
    await this.ensureLoaded();
    const changes = diffConfigs(this._configFor(from), this._configFor(to));
    return { from: String(from), to: String(to), changeCount: changes.length, changes: changes.slice(0, 1000) };
  }

  /** Versions in which a feature's definition changed, newest first. */
  getFeatureHistory(key, { includeDefs = false } = {}) {
    const ordered = [...this.versions.values()]
      .filter(v => v.publishedAt && v.status !== VERSION_STATUS.TESTING)
      .sort((a, b) => a.version - b.version);
    const out = [];
    let last = JSON.stringify(buildDefaultConfig().features[key] || null);
    for (const v of ordered) {
      const def = v.config.features?.[key] || null;
      const s = JSON.stringify(def);
      if (s !== last) {
        out.push({
          version: v.version,
          publishedAt: v.publishedAt,
          by: v.createdBy,
          source: v.source,
          state: featureState(def, this.now()),
          enabled: Boolean(def?.enabled),
          percentage: def?.percentage ?? null,
          ...(includeDefs ? { definition: def } : {})
        });
        last = s;
      }
    }
    return out.reverse();
  }

  async listFeatures() {
    await this.ensureLoaded();
    const live = this._activeConfig();
    const keys = new Set([...Object.keys(FEATURE_CATALOG), ...Object.keys(this.state.draft.features || {})]);
    return [...keys].map((key) => {
      const entry = FEATURE_CATALOG[key] || null;
      const draftDef = this.state.draft.features?.[key] || null;
      const liveDef = live.features?.[key] || null;
      const history = this.getFeatureHistory(key);
      return {
        key,
        name: entry?.name || draftDef?.name || key,
        description: entry?.description || draftDef?.description || '',
        custom: !entry,
        safetyCritical: Boolean(entry?.safetyCritical),
        introducedIn: entry?.introducedIn || null,
        surfaces: entry?.surfaces || [],
        draft: draftDef,
        live: liveDef,
        liveState: featureState(liveDef, this.now()),
        draftState: featureState(draftDef, this.now()),
        pendingChange: JSON.stringify(draftDef) !== JSON.stringify(liveDef),
        lastModifiedAt: history[0]?.publishedAt || null,
        lastModifiedBy: history[0]?.by || null,
        canRollback: history.length > 0
      };
    });
  }

  // -------------------------------------------------------------------------
  // Delivery to installed apps
  // -------------------------------------------------------------------------

  _versionForContext(ctx) {
    const testing = this.state.testingVersion ? this.versions.get(this.state.testingVersion) : null;
    if (testing && testing.integrityOk !== false) {
      const internal = testing.config.audiences?.[INTERNAL_AUDIENCE_ID];
      if (audienceMatches(internal, ctx)) return { record: testing, channel: 'testing' };
    }
    let active = this.state.activeVersion ? this.versions.get(this.state.activeVersion) : null;
    if (active && active.integrityOk === false) {
      // Fall back to the newest published snapshot that is still intact.
      active = [...this.versions.values()]
        .filter(v => v.publishedAt && v.integrityOk !== false && v.status !== VERSION_STATUS.TESTING && v.version < active.version)
        .sort((a, b) => b.version - a.version)[0] || null;
    }
    return { record: active, channel: 'published' };
  }

  async resolveClientConfig(rawCtx, { assetBaseUrl = '' } = {}) {
    await this.ensureLoaded();
    const ctx = normalizeContext(rawCtx);
    const { record, channel } = this._versionForContext(ctx);
    const config = record?.config || buildDefaultConfig();
    const payload = resolveForClient(config, ctx, {
      version: record?.version || 0,
      channel,
      publishedAt: record?.publishedAt || null,
      now: this.now(),
      assetBaseUrl
    });
    // Let apps re-check right when a scheduled version goes live.
    const nextScheduled = [...this.versions.values()]
      .filter(v => v.status === VERSION_STATUS.SCHEDULED && Date.parse(v.publishAt) > this.now())
      .map(v => Date.parse(v.publishAt))
      .sort((a, b) => a - b)[0];
    if (nextScheduled && (!payload.nextChangeAt || nextScheduled < Date.parse(payload.nextChangeAt))) {
      payload.nextChangeAt = new Date(nextScheduled).toISOString();
      payload.checksum = checksum({ ...payload, checksum: undefined });
    }
    return payload;
  }

  /** Admin preview: resolve the draft (or any version) for a simulated user. */
  async preview(rawCtx, { source = 'draft', assetBaseUrl = '' } = {}) {
    await this.ensureLoaded();
    const config = this._configFor(source);
    const validation = validateConfig(config);
    const resolved = resolveForClient(validation.config, rawCtx, {
      version: source === 'draft' ? this.state.latestVersion + 1 : Number(source) || this.state.activeVersion || 0,
      channel: source === 'draft' ? 'preview' : 'published',
      now: this.now(),
      assetBaseUrl,
      includeReasons: true
    });
    return { ...resolved, validation: { valid: validation.valid, errors: validation.errors, warnings: validation.warnings } };
  }

  // -------------------------------------------------------------------------
  // Assets (uploaded images)
  // -------------------------------------------------------------------------

  async uploadAsset({ name = 'image', contentType, dataBase64 }, { actor } = {}) {
    const matchesType = typeof contentType === 'string' ? ALLOWED_IMAGE_TYPES.get(contentType) : undefined;
    if (typeof matchesType !== 'function') throw httpError(415, 'Only PNG, JPEG, WebP or GIF images are allowed.');
    if (typeof dataBase64 !== 'string' || !/^[A-Za-z0-9+/=\s]+$/.test(dataBase64)) throw httpError(400, 'Image data must be base64.');
    const bytes = Buffer.from(dataBase64, 'base64');
    if (!bytes.length) throw httpError(400, 'Image is empty.');
    if (bytes.length > MAX_ASSET_BYTES) throw httpError(413, `Images must be at most ${MAX_ASSET_BYTES / 1024} KB.`);
    if (!matchesType(bytes)) throw httpError(415, 'The file content does not match its image type.');
    const id = `img_${crypto.randomBytes(8).toString('hex')}`;
    const asset = {
      id,
      name: String(name).replace(/[^\w. -]/g, '').slice(0, 80) || 'image',
      contentType,
      size: bytes.length,
      sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      dataBase64: bytes.toString('base64'),
      createdAt: new Date(this.now()).toISOString(),
      createdBy: actorLabel(actor)
    };
    this.assets.set(id, asset);
    await this.store.saveAsset(asset);
    await this._audit('REMOTE_CONFIG_ASSET_UPLOADED', actor, { targetId: id, newState: { name: asset.name, size: asset.size, contentType } });
    const { dataBase64: _omit, ...meta } = asset;
    return { ...meta, ref: `asset:${id}` };
  }

  async getAsset(id) {
    if (!/^img_[a-f0-9]{16}$/.test(String(id))) return null;
    if (this.assets.has(id)) return this.assets.get(id);
    const asset = await this.store.getAsset(id);
    if (asset) this.assets.set(id, asset);
    return asset;
  }

  async listAssets() {
    const stored = await this.store.listAssets().catch(() => []);
    const byId = new Map(stored.map(a => [a.id, a]));
    for (const a of this.assets.values()) {
      const { dataBase64, ...meta } = a;
      byId.set(a.id, meta);
    }
    return [...byId.values()].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  }

  // -------------------------------------------------------------------------
  // Analytics & monitoring
  // -------------------------------------------------------------------------

  _bump(field, amount = 1, day = dayKey(this.now())) {
    if (!this.metrics.has(day)) this.metrics.set(day, {});
    const counters = this.metrics.get(day);
    counters[field] = (counters[field] || 0) + amount;
    this.metricsDirty.add(day);
  }

  recordFetch(outcome) {
    this._bump('fetches');
    if (outcome === 'not_modified') this._bump('notModified');
    if (outcome === 'error') this._bump('fetchErrors');
  }

  async recordClientReport(rawCtx, report = {}) {
    await this.ensureLoaded();
    const ctx = normalizeContext(rawCtx);
    const deviceId = ctx.deviceId;
    if (!deviceId || !/^[A-Za-z0-9_-]{8,128}$/.test(deviceId)) throw httpError(400, 'A valid deviceId is required.');
    const status = ['applied', 'rejected', 'fetch_failed', 'unchanged'].includes(report.status) ? report.status : 'unchanged';
    if (status === 'applied') this._bump('applied');
    if (status === 'rejected') this._bump('rejected');
    if (status === 'fetch_failed') this._bump('clientFetchFailures');
    const error = typeof report.error === 'string' ? report.error.replace(/[<>"`]/g, '').slice(0, 200) : '';
    if (status === 'rejected' || status === 'fetch_failed') {
      this.recentFailures.unshift({
        at: new Date(this.now()).toISOString(),
        deviceId: deviceId.slice(0, 12),
        status,
        error,
        appVersion: ctx.appVersion,
        platform: ctx.platform,
        configVersion: Number(report.configVersion) || null
      });
      this.recentFailures = this.recentFailures.slice(0, 50);
    }
    const usage = report.featureUsage && typeof report.featureUsage === 'object' ? report.featureUsage : {};
    for (const [key, count] of Object.entries(usage).slice(0, 50)) {
      const n = Math.min(Math.max(parseInt(count, 10) || 0, 0), 10000);
      if (n > 0 && /^[a-z][a-z0-9_]{1,63}$/.test(key)) this._bump(`usage.${key}`, n);
    }

    const enabledFeatures = Array.isArray(report.enabledFeatures)
      ? report.enabledFeatures.filter(k => typeof k === 'string' && /^[a-z][a-z0-9_]{1,63}$/.test(k)).slice(0, 100)
      : [];
    const record = {
      deviceId,
      uid: ctx.uid || null,
      platform: ctx.platform || 'unknown',
      appVersion: ctx.appVersion || 'unknown',
      configVersion: Number(report.configVersion) || 0,
      configChannel: report.channel === 'testing' ? 'testing' : 'published',
      lastStatus: status,
      lastError: error || null,
      enabledFeatures,
      osVersion: typeof report.osVersion === 'string' ? report.osVersion.replace(/[<>"`]/g, '').slice(0, 40) : null,
      deviceModel: typeof report.deviceModel === 'string' ? report.deviceModel.replace(/[<>"`]/g, '').slice(0, 60) : null,
      lastSeen: new Date(this.now()).toISOString()
    };
    const prev = this.clients.get(deviceId);
    this.clients.set(deviceId, record);
    // Throttle Firestore writes: only when something changed or every 30 min.
    const lastWrite = this.clientWrites.get(deviceId) || 0;
    const changed = !prev || prev.configVersion !== record.configVersion || prev.appVersion !== record.appVersion || prev.lastStatus !== record.lastStatus;
    if (changed || this.now() - lastWrite > CLIENT_WRITE_THROTTLE_MS) {
      this.clientWrites.set(deviceId, this.now());
      await this.store.upsertClient(deviceId, record);
    }
    return { ok: true };
  }

  async flushMetrics() {
    const days = [...this.metricsDirty];
    this.metricsDirty.clear();
    for (const day of days) {
      await this.store.saveMetrics(day, this.metrics.get(day) || {});
    }
  }

  async getAnalytics({ days = 14 } = {}) {
    await this.ensureLoaded();
    await this.flushMetrics().catch(() => {});
    const now = this.now();
    const span = Math.min(Math.max(Number(days) || 14, 1), 60);
    const dayList = Array.from({ length: span }, (_, i) => dayKey(now - (span - 1 - i) * 86400000));
    const stored = await this.store.loadMetrics(dayList).catch(() => ({}));
    const series = dayList.map(day => {
      const counters = { ...(stored[day] || {}) };
      // In-memory counters for today are newer than what was flushed.
      const mem = this.metrics.get(day);
      if (mem) for (const [k, v] of Object.entries(mem)) counters[k] = Math.max(counters[k] || 0, v);
      return { day, ...counters };
    });

    const since30 = new Date(now - 30 * 86400000).toISOString();
    const storedClients = await this.store.listClients(since30).catch(() => []);
    const clientMap = new Map(storedClients.map(c => [c.deviceId || c.id, c]));
    for (const [id, c] of this.clients) clientMap.set(id, c);
    const clients = [...clientMap.values()].filter(c => String(c.lastSeen) >= since30);

    const within = (ms) => clients.filter(c => Date.parse(c.lastSeen) >= now - ms);
    const active7 = within(7 * 86400000);
    const tally = (list, field) => list.reduce((acc, c) => {
      const k = String(c[field] ?? 'unknown');
      acc[k] = (acc[k] || 0) + 1;
      return acc;
    }, {});

    const activeVersion = this.state.activeVersion || 0;
    const live = this._activeConfig();
    const featureAdoption = {};
    for (const key of Object.keys(live.features || {})) {
      const enabledOn = active7.filter(c => Array.isArray(c.enabledFeatures) && c.enabledFeatures.includes(key)).length;
      featureAdoption[key] = { devices: enabledOn, percent: active7.length ? Math.round((enabledOn / active7.length) * 1000) / 10 : 0 };
    }
    const featureUsage = {};
    for (const row of series) {
      for (const [k, v] of Object.entries(row)) {
        if (k.startsWith('usage.')) featureUsage[k.slice(6)] = (featureUsage[k.slice(6)] || 0) + v;
      }
    }

    const totals = series.reduce((acc, row) => {
      for (const k of ['fetches', 'notModified', 'fetchErrors', 'applied', 'rejected', 'clientFetchFailures']) acc[k] += row[k] || 0;
      return acc;
    }, { fetches: 0, notModified: 0, fetchErrors: 0, applied: 0, rejected: 0, clientFetchFailures: 0 });
    const attempts = totals.applied + totals.rejected;
    const minSupported = live.app?.minSupportedVersion || '';
    const compatibility = {
      belowMinSupported: minSupported ? active7.filter(c => c.appVersion !== 'unknown' && compareVersions(c.appVersion, minSupported) < 0).length : 0,
      features: {}
    };
    for (const [key, entry] of Object.entries(FEATURE_CATALOG)) {
      const minV = live.features?.[key]?.minAppVersion && compareVersions(live.features[key].minAppVersion, entry.introducedIn) > 0
        ? live.features[key].minAppVersion
        : entry.introducedIn;
      compatibility.features[key] = {
        minVersion: minV,
        unsupportedDevices: active7.filter(c => c.appVersion !== 'unknown' && compareVersions(c.appVersion, minV) < 0).length
      };
    }

    return {
      generatedAt: new Date(now).toISOString(),
      activeVersion,
      activeUsers: {
        day: new Set(within(86400000).map(c => c.uid || c.deviceId)).size,
        week: new Set(active7.map(c => c.uid || c.deviceId)).size,
        month: new Set(clients.map(c => c.uid || c.deviceId)).size
      },
      devices: { week: active7.length, month: clients.length },
      onLatestConfig: active7.filter(c => c.configVersion === activeVersion).length,
      configVersionDistribution: tally(active7, 'configVersion'),
      appVersionDistribution: tally(active7, 'appVersion'),
      platformDistribution: tally(active7, 'platform'),
      deviceModels: Object.fromEntries(Object.entries(tally(active7, 'deviceModel')).sort((a, b) => b[1] - a[1]).slice(0, 15)),
      featureAdoption,
      featureUsage,
      delivery: {
        ...totals,
        successRate: attempts ? Math.round((totals.applied / attempts) * 1000) / 10 : null,
        cacheHitRate: totals.fetches ? Math.round((totals.notModified / totals.fetches) * 1000) / 10 : null
      },
      series,
      recentFailures: this.recentFailures.slice(0, 20),
      compatibility
    };
  }
}

async function defaultAudit(entry) {
  const { adminConsoleService } = await import('../adminConsoleService.js');
  return adminConsoleService.writeAuditLog(entry);
}

async function defaultNotify(event, payload) {
  const { deviceWsManager } = await import('../deviceWsManager.js');
  deviceWsManager.broadcastClientEvent(event, payload);
}

export const remoteConfigService = new RemoteConfigService({
  audit: defaultAudit,
  notify: (event, payload) => { defaultNotify(event, payload).catch(() => {}); }
});
