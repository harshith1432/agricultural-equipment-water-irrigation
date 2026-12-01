/**
 * Admin Web Session Store (OWASP A02/A07 fix)
 *
 * Previously, POST /admin/login handed back the single static
 * ENTERPRISE_API_SECRET as "the token" for every login - every admin
 * session shared one eternal credential, "Sign out" never revoked
 * anything server-side, and the returned expiresAt was never actually
 * checked. This issues a random per-login session token instead, kept
 * in memory for fast lookups and mirrored to Firestore so a session
 * survives a server restart within its TTL. The pre-existing
 * ENTERPRISE_API_SECRET / X-Enterprise-Secret header path is untouched -
 * that remains the long-lived machine-to-machine credential used by the
 * ESP32 fleet and the mobile app's background sync, which can't perform
 * an interactive login.
 *
 * Also backs the Audit Logs "Active Session Registry" view: each session
 * gets a public, display-safe `sessionId` distinct from the secret
 * bearer `token` - the registry/terminate UI never needs to see (or be
 * able to replay) the real credential.
 */

import crypto from 'crypto';
import { firestoreClient } from './firestoreClient.js';
import { resolveLocations, formatLocation } from './geoIpService.js';

const SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const SESSION_COLLECTION = 'adminSessions';

// Tiny, dependency-free UA parse (duplicated from adminConsoleService's
// identical helper rather than imported, to avoid a circular import between
// the two services - this one's only used for the session registry's
// device/OS column).
function parseUserAgent(ua) {
  if (!ua) return { device: null, label: null };
  const isTablet = /iPad|Tablet/i.test(ua);
  const isMobile = !isTablet && /Mobile|Android|iPhone/i.test(ua);
  const device = isTablet ? 'Tablet' : (isMobile ? 'Mobile' : 'Desktop');

  let os = 'Unknown OS';
  if (/Windows/i.test(ua)) os = 'Windows';
  else if (/Mac OS X/i.test(ua)) os = 'macOS';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/iPhone|iPad|iOS/i.test(ua)) os = 'iOS';
  else if (/Linux/i.test(ua)) os = 'Linux';

  let browser = 'Unknown';
  if (/Edg\//i.test(ua)) browser = 'Edge';
  else if (/Chrome\//i.test(ua) && !/Chromium/i.test(ua)) browser = 'Chrome';
  else if (/Firefox\//i.test(ua)) browser = 'Firefox';
  else if (/Safari\//i.test(ua) && !/Chrome/i.test(ua)) browser = 'Safari';

  return { device, label: `${os} · ${browser}` };
}

class AdminSessionStore {
  constructor() {
    this.sessions = new Map(); // token -> record
    this.sessionIdToToken = new Map(); // public sessionId -> secret token
  }

  async create(username, { ipAddress = null, userAgent = null } = {}) {
    const token = crypto.randomBytes(32).toString('hex');
    const sessionId = `SESS-${Date.now()}-${crypto.randomInt(1000, 9999)}`;
    const now = Date.now();
    const record = {
      sessionId,
      username: String(username || ''),
      ipAddress: ipAddress || null,
      userAgent: userAgent || null,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + SESSION_TTL_MS).toISOString()
    };
    this.sessions.set(token, record);
    this.sessionIdToToken.set(sessionId, token);
    // Best-effort mirror - an in-memory-only session is still safe (just
    // won't survive a server restart), so a failed write here must not
    // block login.
    firestoreClient.setDocument(`${SESSION_COLLECTION}/${token}`, record, { merge: false }).catch(() => {});
    return { token, sessionId, expiresAt: record.expiresAt };
  }

  async verify(token) {
    if (!token) return null;
    let record = this.sessions.get(token);
    if (!record) {
      record = await firestoreClient.getDoc(`${SESSION_COLLECTION}/${token}`).catch(() => null);
      if (record) {
        this.sessions.set(token, record);
        if (record.sessionId) this.sessionIdToToken.set(record.sessionId, token);
      }
    }
    if (!record) return null;
    if (new Date(record.expiresAt).getTime() <= Date.now()) {
      this.revoke(token);
      return null;
    }
    return record;
  }

  revoke(token) {
    if (!token) return;
    const record = this.sessions.get(token);
    if (record?.sessionId) this.sessionIdToToken.delete(record.sessionId);
    this.sessions.delete(token);
    firestoreClient.deleteDocument(`${SESSION_COLLECTION}/${token}`).catch(() => {});
  }

  /**
   * Merges Firestore (durable across restarts, visible to other instances)
   * with this process's in-memory map. Firestore reads degrade to an empty
   * array rather than throwing when the query itself fails (quota limits, a
   * missing composite index on a brand-new inequality filter) - relying on
   * Firestore alone would then make a session this process just created
   * disappear from the registry. Dedup by sessionId, in-memory wins (freshest).
   */
  async listActive() {
    const nowIso = new Date().toISOString();
    let docs = [];
    try {
      const page = await firestoreClient.queryPage(SESSION_COLLECTION, {
        orderByField: 'createdAt',
        direction: 'desc',
        limit: 200,
        whereClauses: [['expiresAt', '>', nowIso]]
      });
      docs = page?.docs || [];
    } catch (_) {
      docs = [];
    }

    const merged = new Map();
    for (const d of docs) {
      if (d.sessionId) merged.set(d.sessionId, d);
    }
    for (const [token, record] of this.sessions.entries()) {
      if (record.sessionId) merged.set(record.sessionId, { ...record, id: token });
    }
    docs = [...merged.values()];

    // Keep the in-memory reverse index warm for revokeBySessionId() even for
    // sessions this process didn't itself create (e.g. another instance).
    for (const d of docs) {
      if (d.sessionId && d.id && !this.sessionIdToToken.has(d.sessionId)) {
        this.sessionIdToToken.set(d.sessionId, d.id);
      }
    }

    const active = docs.filter(d => new Date(d.expiresAt).getTime() > Date.now());
    const ipLocations = await resolveLocations(active.map(d => d.ipAddress));

    return active
      .map(d => {
        const ua = parseUserAgent(d.userAgent);
        return {
          sessionId: d.sessionId || d.id,
          username: d.username || null,
          ipAddress: d.ipAddress || null,
          location: d.ipAddress ? formatLocation(ipLocations.get(d.ipAddress)) : null,
          device: ua.device,
          deviceLabel: ua.label,
          createdAt: d.createdAt || null,
          expiresAt: d.expiresAt || null
        };
      })
      .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  }

  async revokeBySessionId(sessionId) {
    if (!sessionId) return false;
    let token = this.sessionIdToToken.get(sessionId);
    if (!token) {
      // Cold-start path: this process never saw the session created, so the
      // reverse index is empty - fall back to a direct Firestore lookup.
      try {
        const page = await firestoreClient.queryPage(SESSION_COLLECTION, {
          orderByField: 'createdAt',
          direction: 'desc',
          limit: 1,
          whereClauses: [['sessionId', '==', sessionId]]
        });
        token = page?.docs?.[0]?.id || null;
      } catch (_) {
        token = null;
      }
    }
    if (!token) return false;
    this.revoke(token);
    return true;
  }
}

export const adminSessionStore = new AdminSessionStore();
