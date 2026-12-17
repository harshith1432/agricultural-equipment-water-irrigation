/**
 * Remote App Configuration - Persistence
 *
 * Firestore layout (all server-side only; firestore.rules denies clients):
 *   platformConfig/remoteAppConfig      draft + pointers (active/testing version)
 *   remote_config_versions/v{N}         immutable published snapshots
 *   remote_config_assets/{assetId}      uploaded images (base64, <= 200 KB)
 *   remote_config_clients/{deviceId}    last config each install applied
 *   remote_config_metrics/{YYYY-MM-DD}  daily delivery + usage counters
 *
 * Config bodies are stored as a JSON string (configJson) so Firestore's
 * nested-map limits never truncate them and checksums stay byte-exact.
 * MemoryRemoteConfigStore has the same API for tests and offline dev.
 */
import { firestoreClient } from '../firestoreClient.js';

export const STATE_DOC = 'platformConfig/remoteAppConfig';
export const VERSIONS_COLLECTION = 'remote_config_versions';
export const ASSETS_COLLECTION = 'remote_config_assets';
export const CLIENTS_COLLECTION = 'remote_config_clients';
export const METRICS_COLLECTION = 'remote_config_metrics';

function safeParse(json, fallback = null) {
  if (typeof json !== 'string') return fallback;
  try {
    return JSON.parse(json);
  } catch {
    return fallback;
  }
}

function encodeState(state) {
  return {
    draftJson: JSON.stringify(state.draft),
    draftRevision: state.draftRevision,
    draftUpdatedAt: state.draftUpdatedAt || null,
    draftUpdatedBy: state.draftUpdatedBy || null,
    activeVersion: state.activeVersion ?? null,
    testingVersion: state.testingVersion ?? null,
    latestVersion: state.latestVersion || 0,
    updatedAt: new Date().toISOString()
  };
}

function decodeState(doc) {
  if (!doc) return null;
  const draft = safeParse(doc.draftJson);
  if (!draft) return null;
  return {
    draft,
    draftRevision: Number(doc.draftRevision) || 1,
    draftUpdatedAt: doc.draftUpdatedAt || null,
    draftUpdatedBy: doc.draftUpdatedBy || null,
    activeVersion: doc.activeVersion ?? null,
    testingVersion: doc.testingVersion ?? null,
    latestVersion: Number(doc.latestVersion) || 0
  };
}

function encodeVersion(v) {
  const { config, ...rest } = v;
  return { ...rest, configJson: JSON.stringify(config) };
}

function decodeVersion(doc) {
  if (!doc) return null;
  const config = safeParse(doc.configJson);
  if (!config) return null;
  const { configJson, id, ...rest } = doc;
  return { ...rest, version: Number(doc.version), config };
}

export class FirestoreRemoteConfigStore {
  constructor(client = firestoreClient) {
    this.client = client;
  }

  async loadState() {
    return decodeState(await this.client.getDoc(STATE_DOC).catch(() => null));
  }

  async saveState(state) {
    return this.client.setDocument(STATE_DOC, encodeState(state), { merge: true }).catch(() => false);
  }

  async loadVersions() {
    const docs = await this.client.getCollection(VERSIONS_COLLECTION).catch(() => null);
    return (docs || []).map(decodeVersion).filter(Boolean);
  }

  async saveVersion(version) {
    return this.client.setDocument(`${VERSIONS_COLLECTION}/v${version.version}`, encodeVersion(version), { merge: false }).catch(() => false);
  }

  async saveAsset(asset) {
    return this.client.setDocument(`${ASSETS_COLLECTION}/${asset.id}`, asset, { merge: false }).catch(() => false);
  }

  async getAsset(id) {
    return this.client.getDoc(`${ASSETS_COLLECTION}/${id}`).catch(() => null);
  }

  async listAssets() {
    const docs = await this.client.getCollection(ASSETS_COLLECTION).catch(() => null);
    return (docs || []).map(({ dataBase64, ...meta }) => meta);
  }

  async upsertClient(deviceId, data) {
    return this.client.setDocument(`${CLIENTS_COLLECTION}/${deviceId}`, data, { merge: true }).catch(() => false);
  }

  async listClients(sinceIso) {
    const docs = await this.client.queryPage(CLIENTS_COLLECTION, {
      orderByField: 'lastSeen',
      direction: 'desc',
      limit: 5000,
      whereClauses: sinceIso ? [['lastSeen', '>=', sinceIso]] : []
    }).catch(() => null);
    return Array.isArray(docs) ? docs : (docs?.docs || docs?.items || []);
  }

  async saveMetrics(day, counters) {
    return this.client.setDocument(`${METRICS_COLLECTION}/${day}`, { day, countersJson: JSON.stringify(counters), updatedAt: new Date().toISOString() }, { merge: true }).catch(() => false);
  }

  async loadMetrics(days) {
    const out = {};
    await Promise.all(days.map(async (day) => {
      const doc = await this.client.getDoc(`${METRICS_COLLECTION}/${day}`).catch(() => null);
      const counters = safeParse(doc?.countersJson);
      if (counters) out[day] = counters;
    }));
    return out;
  }
}

export class MemoryRemoteConfigStore {
  constructor() {
    this.state = null;
    this.versions = new Map();
    this.assets = new Map();
    this.clients = new Map();
    this.metrics = new Map();
  }

  async loadState() {
    return this.state ? decodeState(encodeState(this.state)) : null;
  }

  async saveState(state) {
    this.state = JSON.parse(JSON.stringify(state));
    return true;
  }

  async loadVersions() {
    return [...this.versions.values()].map(v => decodeVersion(encodeVersion(v)));
  }

  async saveVersion(version) {
    this.versions.set(version.version, JSON.parse(JSON.stringify(version)));
    return true;
  }

  async saveAsset(asset) {
    this.assets.set(asset.id, { ...asset });
    return true;
  }

  async getAsset(id) {
    return this.assets.get(id) || null;
  }

  async listAssets() {
    return [...this.assets.values()].map(({ dataBase64, ...meta }) => meta);
  }

  async upsertClient(deviceId, data) {
    this.clients.set(deviceId, { ...(this.clients.get(deviceId) || {}), ...data, id: deviceId });
    return true;
  }

  async listClients(sinceIso) {
    return [...this.clients.values()].filter(c => !sinceIso || String(c.lastSeen) >= sinceIso);
  }

  async saveMetrics(day, counters) {
    this.metrics.set(day, JSON.parse(JSON.stringify(counters)));
    return true;
  }

  async loadMetrics(days) {
    const out = {};
    for (const day of days) {
      if (this.metrics.has(day)) out[day] = JSON.parse(JSON.stringify(this.metrics.get(day)));
    }
    return out;
  }
}
