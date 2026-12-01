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
 */

import crypto from 'crypto';
import { firestoreClient } from './firestoreClient.js';

const SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const SESSION_COLLECTION = 'adminSessions';

class AdminSessionStore {
  constructor() {
    this.sessions = new Map(); // token -> { username, createdAt, expiresAt }
  }

  async create(username) {
    const token = crypto.randomBytes(32).toString('hex');
    const now = Date.now();
    const record = {
      username: String(username || ''),
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + SESSION_TTL_MS).toISOString()
    };
    this.sessions.set(token, record);
    // Best-effort mirror - an in-memory-only session is still safe (just
    // won't survive a server restart), so a failed write here must not
    // block login.
    firestoreClient.setDocument(`${SESSION_COLLECTION}/${token}`, record, { merge: false }).catch(() => {});
    return { token, expiresAt: record.expiresAt };
  }

  async verify(token) {
    if (!token) return null;
    let record = this.sessions.get(token);
    if (!record) {
      record = await firestoreClient.getDoc(`${SESSION_COLLECTION}/${token}`).catch(() => null);
      if (record) this.sessions.set(token, record);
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
    this.sessions.delete(token);
    firestoreClient.deleteDocument(`${SESSION_COLLECTION}/${token}`).catch(() => {});
  }
}

export const adminSessionStore = new AdminSessionStore();
