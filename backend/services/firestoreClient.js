/**
 * Firestore Client Service (AgriSpectra Enterprise Backend)
 * Connects to Google Cloud Firestore (water-irrigation-system-8aeeb) via:
 * 1. Firebase Admin SDK (with FIREBASE_SERVICE_ACCOUNT or GOOGLE_APPLICATION_CREDENTIALS)
 * 2. Google Cloud ADC Bearer Token
 * 3. Graceful fallback to local resilient store
 */

import { execSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';

// Load env before FirestoreClient singleton instantiates (guards ESM import hoisting)
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '../.env') });
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

let adminApp = null;
let adminFirestore = null;

function normalizeDatabaseId(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed || trimmed === '(default)') return '(default)';
  if (/^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$|^[a-z0-9]$/.test(trimmed)) {
    return trimmed;
  }
  throw new Error(`[FirestoreClient] Invalid Firestore databaseId: "${trimmed}"`);
}

export const ALLOWED_ROOT_COLLECTIONS = new Set([
  'farms',
  'users',
  'irrigation_logs',
  'telemetry_logs',
  'soil_scans',
  'spectral_scans',
  'crops',
  'plots',
  'devices',
  'commands',
  'appEvents',
  'audit_logs',
  'downloadEvents',
  'platformStats',
  'platformConfig',
  'irrigation_schedules',
  'safety_incidents',
  'subscription_plans',
  'subscriptions',
  'support_tickets',
  'firmware_releases',
  'ota_jobs',
  'peripherals',
  'environment_readings',
  'adminSessions',
  'remote_config_versions',
  'remote_config_assets',
  'remote_config_clients',
  'remote_config_metrics'
]);

function toMillis(v) {
  if (v === null || v === undefined) return 0;
  if (typeof v.toMillis === 'function') return v.toMillis();
  if (typeof v._seconds === 'number') {
    return (v._seconds * 1000) + Math.floor((v._nanoseconds || 0) / 1e6);
  }
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  const t = new Date(v).getTime();
  return Number.isNaN(t) ? 0 : t;
}

function normalizeComparable(v) {
  if (v && (typeof v.toMillis === 'function' || typeof v._seconds === 'number')) {
    return toMillis(v);
  }
  return v;
}

function matchesWhereClauses(doc, whereClauses = []) {
  if (!Array.isArray(whereClauses) || whereClauses.length === 0) return true;
  for (const [field, op, expected] of whereClauses) {
    const parts = String(field).split('.');
    let actual = doc;
    for (const part of parts) {
      actual = actual && typeof actual === 'object' ? actual[part] : undefined;
    }
    const lhs = normalizeComparable(actual);
    const rhs = normalizeComparable(expected);
    switch (op) {
      case '==':
        if (lhs !== rhs) return false;
        break;
      case '!=':
        if (lhs === rhs) return false;
        break;
      case '<':
        if (!(lhs < rhs)) return false;
        break;
      case '<=':
        if (!(lhs <= rhs)) return false;
        break;
      case '>':
        if (!(lhs > rhs)) return false;
        break;
      case '>=':
        if (!(lhs >= rhs)) return false;
        break;
      case 'in':
        if (!Array.isArray(expected) || !expected.includes(actual)) return false;
        break;
      case 'not-in':
        if (Array.isArray(expected) && expected.includes(actual)) return false;
        break;
      case 'array-contains':
        if (!Array.isArray(actual) || !actual.includes(expected)) return false;
        break;
      case 'array-contains-any':
        if (!Array.isArray(actual) || !Array.isArray(expected) || !expected.some(v => actual.includes(v))) return false;
        break;
      default:
        break;
    }
  }
  return true;
}

function sortAndSliceDocs(docs, { whereClauses = [], orderByField = null, direction = 'desc', limit = 100, offset = 0, startAfterValue = null, startAfterDocId = null } = {}) {
  let filtered = whereClauses.length > 0 ? docs.filter(d => matchesWhereClauses(d, whereClauses)) : [...docs];
  if (orderByField) {
    filtered.sort((a, b) => {
      const av = a[orderByField];
      const bv = b[orderByField];
      const am = toMillis(av);
      const bm = toMillis(bv);
      if (am !== 0 || bm !== 0) {
        return direction === 'desc' ? bm - am : am - bm;
      }
      return direction === 'desc'
        ? String(bv ?? '').localeCompare(String(av ?? ''))
        : String(av ?? '').localeCompare(String(bv ?? ''));
    });
  } else {
    filtered.sort((a, b) =>
      direction === 'desc'
        ? String(b.id ?? '').localeCompare(String(a.id ?? ''))
        : String(a.id ?? '').localeCompare(String(b.id ?? ''))
    );
  }
  let startIdx = Math.max(Number(offset) || 0, 0);
  if (startAfterDocId) {
    const idx = filtered.findIndex(d => String(d.id) === String(startAfterDocId));
    if (idx >= 0) startIdx = idx + 1;
  } else if (orderByField && startAfterValue !== null && startAfterValue !== undefined && startAfterValue !== '') {
    const idx = filtered.findIndex(d => String(d[orderByField]) === String(startAfterValue));
    if (idx >= 0) startIdx = idx + 1;
  }
  const parsedLimit = limit ? Math.max(Number(limit), 1) : filtered.length;
  return filtered.slice(startIdx, startIdx + parsedLimit);
}

async function loadFirebaseAdmin() {
  if (!adminApp) {
    try {
      adminApp = await import('firebase-admin/app');
      adminFirestore = await import('firebase-admin/firestore');
    } catch {
      // Optional in test or serverless environments without cloud credentials
    }
  }
  return { adminApp, adminFirestore };
}

export class FirestoreClient {
  constructor() {
    this.projectId = (process.env.FIREBASE_PROJECT_ID || process.env.VITE_FIREBASE_PROJECT_ID || "water-irrigation-system-8aeeb").trim();
    this.databaseId = normalizeDatabaseId(process.env.FIREBASE_DATABASE_ID || process.env.VITE_FIREBASE_DATABASE_ID);
    this.apiKey = (process.env.FIREBASE_API_KEY || process.env.VITE_FIREBASE_API_KEY || "").trim();
    this.baseUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(this.projectId)}/databases/${encodeURIComponent(this.databaseId)}/documents`;
    this.cachedToken = null;
    this.tokenExpiry = 0;
    this.isConnected = false;
    this.adminDb = null;
    this.authProvider = "Web API Fallback";

    this.readyPromise = this.initAdminSdk();
  }

  async ensureReady() {
    if (this.readyPromise) {
      await this.readyPromise;
    }
    return this.isConnected;
  }

  connectWithApp(appModule, firestoreModule, options, providerLabel) {
    const app = appModule.initializeApp(options);
    this.adminDb = firestoreModule.getFirestore(app, this.databaseId);
    this.isConnected = true;
    this.authProvider = providerLabel;
    return app;
  }

  /**
   * Automatically initialize Firebase Admin SDK if service account credentials are provided
   */
  async initAdminSdk() {
    try {
      const { adminApp: appModule, adminFirestore: firestoreModule } = await loadFirebaseAdmin();
      if (!appModule || !firestoreModule) return;

      const apps = appModule.getApps();
      if (apps.length > 0) {
        this.adminDb = firestoreModule.getFirestore(apps[0], this.databaseId);
        this.isConnected = true;
        this.authProvider = "Firebase Admin SDK";
        return;
      }

      // 1. Check for FIREBASE_SERVICE_ACCOUNT environment variable (JSON string or base64)
      if (process.env.FIREBASE_SERVICE_ACCOUNT) {
        let credStr = process.env.FIREBASE_SERVICE_ACCOUNT.trim();
        let serviceAccount = null;
        if (credStr.startsWith('{')) {
          serviceAccount = JSON.parse(credStr);
        } else {
          const decoded = Buffer.from(credStr, 'base64').toString('utf-8');
          serviceAccount = JSON.parse(decoded);
        }
        // The credential's own project_id is unambiguous and tamper-free -
        // trust it over a separately-configured FIREBASE_PROJECT_ID env var,
        // which is easy to forget to update in lockstep when switching
        // Firebase projects (previously this.projectId's hardcoded fallback
        // would silently win, leaving the app talking to the OLD project
        // while authenticated with the NEW project's credentials).
        if (serviceAccount.project_id && serviceAccount.project_id !== this.projectId) {
          console.warn(`[FirestoreClient] FIREBASE_SERVICE_ACCOUNT belongs to project '${serviceAccount.project_id}', overriding configured FIREBASE_PROJECT_ID '${this.projectId}'.`);
        }
        this.projectId = serviceAccount.project_id || this.projectId;
        this.baseUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(this.projectId)}/databases/${encodeURIComponent(this.databaseId)}/documents`;
        this.connectWithApp(
          appModule,
          firestoreModule,
          {
            credential: appModule.cert(serviceAccount),
            projectId: this.projectId
          },
          "Firebase Admin SDK (Service Account)"
        );
        console.log(`[FirestoreClient] Initialized Firebase Admin SDK for ${this.projectId}/${this.databaseId}`);
        return;
      }

      // 2. Check for discrete environment variables
      if (process.env.FIREBASE_CLIENT_EMAIL && process.env.FIREBASE_PRIVATE_KEY) {
        this.connectWithApp(
          appModule,
          firestoreModule,
          {
            credential: appModule.cert({
              projectId: this.projectId,
              clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
              privateKey: process.env.FIREBASE_PRIVATE_KEY.replace(/\\n/g, '\n')
            }),
            projectId: this.projectId
          },
          "Firebase Admin SDK (Credentials)"
        );
        return;
      }

      // 3. Check for GOOGLE_APPLICATION_CREDENTIALS or local service-account JSON files on disk
      const envCredPath = process.env.GOOGLE_APPLICATION_CREDENTIALS?.trim();
      const envCredResolved = envCredPath ? [
        path.resolve(process.cwd(), envCredPath),
        path.resolve(__dirname, '..', envCredPath)
      ] : [];
      const possiblePaths = [
        ...envCredResolved,
        path.resolve(process.cwd(), `service-account-${this.projectId}.json`),
        path.resolve(process.cwd(), `backend/service-account-${this.projectId}.json`),
        path.resolve(process.cwd(), `credentials/service-account-${this.projectId}.json`),
        path.resolve(__dirname, `../service-account-${this.projectId}.json`),
        path.resolve(__dirname, `../../service-account-${this.projectId}.json`),
        path.resolve(process.cwd(), 'service-account.json'),
        path.resolve(process.cwd(), 'backend/service-account.json'),
        path.resolve(__dirname, '../service-account.json'),
        path.resolve(__dirname, '../../service-account.json'),
        path.resolve(process.cwd(), 'water-irrigation-system-8aeeb-firebase-adminsdk-fbsvc-0b4678c042.json'),
        path.resolve(process.cwd(), 'backend/water-irrigation-system-8aeeb-firebase-adminsdk-fbsvc-0b4678c042.json'),
        path.resolve(process.cwd(), 'credentials/water-irrigation-system-8aeeb-firebase-adminsdk-fbsvc-0b4678c042.json')
      ];

      for (const p of possiblePaths) {
        if (fs.existsSync(p)) {
          try {
            const raw = fs.readFileSync(p, 'utf8');
            const sa = JSON.parse(raw);
            // Trust the credential file's own project_id (see the matching
            // comment in the FIREBASE_SERVICE_ACCOUNT branch above) rather
            // than skipping a legitimate credential just because a separate
            // FIREBASE_PROJECT_ID env var wasn't updated to match it.
            if (sa.project_id && sa.project_id !== this.projectId) {
              console.warn(`[FirestoreClient] ${path.basename(p)} belongs to project '${sa.project_id}', overriding configured FIREBASE_PROJECT_ID '${this.projectId}'.`);
            }
            this.projectId = sa.project_id || this.projectId;
            this.baseUrl = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(this.projectId)}/databases/${encodeURIComponent(this.databaseId)}/documents`;
            this.connectWithApp(
              appModule,
              firestoreModule,
              {
                credential: appModule.cert(sa),
                projectId: this.projectId
              },
              `Firebase Admin SDK (${path.basename(p)})`
            );
            console.log(`[FirestoreClient] Initialized Firebase Admin SDK (${this.projectId}/${this.databaseId}) from ${p}`);
            return;
          } catch (e) {
            console.warn(`[FirestoreClient] Failed to load local service account from ${p}:`, e.message);
          }
        }
      }

      // 4. Fallback to Application Default Credentials
      if (envCredPath) {
        this.connectWithApp(
          appModule,
          firestoreModule,
          {
            credential: appModule.applicationDefault(),
            projectId: this.projectId
          },
          "Firebase Admin SDK (Application Default)"
        );
        console.log(`[FirestoreClient] Initialized Firebase Admin SDK (${this.projectId}/${this.databaseId}) via Application Default`);
        return;
      }
    } catch (err) {
      // Non-fatal: running without service account credentials, will fallback
    }
  }

  /**
   * Acquire or refresh Google Cloud Bearer Token
   */
  getAccessToken() {
    if (this.adminDb) {
      return "firebase-admin-sdk-active";
    }

    const now = Date.now();
    if (this.cachedToken && now < this.tokenExpiry) {
      return this.cachedToken;
    }

    try {
      const token = execSync('gcloud auth print-access-token', {
        encoding: 'utf-8',
        timeout: 5000,
        stdio: ['pipe', 'pipe', 'ignore']
      }).trim();
      if (token && token.startsWith('ya29.')) {
        this.cachedToken = token;
        this.tokenExpiry = now + 45 * 60 * 1000; // cache for 45 mins
        this.isConnected = true;
        this.authProvider = "Google Cloud ADC Bearer";
        return token;
      }
    } catch {
      // Non-fatal: running without local gcloud CLI or offline
    }
    return null;
  }

  /**
   * Validate and construct a safe Firestore REST API URL
   * Defends against Server-Side Request Forgery (SSRF - CWE-918) and ReDoS (CWE-1333)
   */
  buildSafeFirestoreUrl(relativePath, queryParams = {}) {
    if (!relativePath || typeof relativePath !== 'string') return null;
    const segments = relativePath.split('/').filter(Boolean);
    if (segments.length === 0 || !ALLOWED_ROOT_COLLECTIONS.has(segments[0])) {
      return null;
    }

    // Deterministic loop validation replacing regex to eliminate catastrophic backtracking (ReDoS)
    for (const segment of segments) {
      if (typeof segment !== 'string' || segment.length === 0 || segment.length > 128) {
        return null;
      }
      for (let i = 0; i < segment.length; i++) {
        const code = segment.charCodeAt(i);
        const isAlphaNum = (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
        // Allow alphanumeric, '_', '-', '.', ':'
        if (!isAlphaNum && code !== 95 && code !== 45 && code !== 46 && code !== 58) {
          return null;
        }
      }
    }

    const cleanPath = segments.map(s => encodeURIComponent(s)).join('/');
    const FIRESTORE_ORIGIN = 'https://firestore.googleapis.com';
    const basePath = `/v1/projects/${encodeURIComponent(this.projectId)}/databases/${encodeURIComponent(this.databaseId)}/documents/${cleanPath}`;
    const safeUrl = new URL(basePath, FIRESTORE_ORIGIN);
    if (safeUrl.origin !== FIRESTORE_ORIGIN) {
      return null;
    }
    return safeUrl.href;
  }

  /**
   * Fetch documents from a collection in Firestore
   */
  async getCollection(collectionPath) {
    await this.ensureReady();
    if (this.adminDb) {
      try {
        const snap = await this.adminDb.collection(collectionPath).get();
        this.isConnected = true;
        return snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
      } catch (err) {
        console.warn(`[FirestoreClient] Admin SDK query error: ${err.message}`);
      }
    }

    const token = this.getAccessToken();
    const url = this.buildSafeFirestoreUrl(collectionPath);
    if (!url) return null;
    const headers = { 'Content-Type': 'application/json' };
    if (token && token.startsWith('ya29.')) {
      headers['Authorization'] = `Bearer ${token}`;
    }

    try {
      const response = await fetch(url, { headers });
      if (!response.ok) {
        throw new Error(`Firestore REST error: ${response.status} ${response.statusText}`);
      }
      const data = await response.json();
      this.isConnected = true;
      return (data.documents || []).map(doc => this.fromFirestoreDocument(doc));
    } catch (err) {
      // Return null to signal fallback to local resilient store
      return null;
    }
  }

  /**
   * Exact server-side document count using Firestore's native count()
   * aggregation query. Unlike getCollection(), this never transfers document
   * data - cost and latency stay flat (O(1) from the client's perspective)
   * regardless of how large the collection grows. Use this for dashboard KPI
   * numbers instead of `(await getCollection(path)).length`.
   */
  async countCollection(collectionPath, whereClauses = []) {
    await this.ensureReady();
    if (this.adminDb) {
      try {
        let ref = this.adminDb.collection(collectionPath);
        for (const [field, op, value] of whereClauses) {
          ref = ref.where(field, op, value);
        }
        const snap = await ref.count().get();
        return snap.data().count;
      } catch (err) {
        console.warn(`[FirestoreClient] countCollection error: ${err.message}`);
      }
    }
    // REST/offline fallback has no count() aggregation support - degrade to
    // a full fetch rather than fail outright (acceptable since this path
    // only runs when the Admin SDK itself is unavailable).
    const docs = await this.getCollection(collectionPath);
    if (!docs) return 0;
    return whereClauses.length > 0 ? docs.filter(d => matchesWhereClauses(d, whereClauses)).length : docs.length;
  }

  /**
   * Exact server-side SUM of a numeric field using Firestore's native sum()
   * aggregation query - same O(1)-from-the-client cost profile as
   * countCollection(). Use this for "lifetime total" KPIs (e.g. liters
   * delivered) instead of downloading every document just to add up one
   * field; a bounded/recent query would otherwise silently under-report a
   * value that's labeled "lifetime".
   */
  async sumCollection(collectionPath, field, whereClauses = []) {
    await this.ensureReady();
    if (this.adminDb) {
      try {
        const AggregateField = adminFirestore?.AggregateField || (await import('firebase-admin/firestore')).AggregateField;
        let ref = this.adminDb.collection(collectionPath);
        for (const [f, op, value] of whereClauses) {
          ref = ref.where(f, op, value);
        }
        const snap = await ref.aggregate({ total: AggregateField.sum(field) }).get();
        return Number(snap.data().total) || 0;
      } catch (err) {
        console.warn(`[FirestoreClient] sumCollection error: ${err.message}`);
      }
    }
    // REST/offline fallback has no sum() aggregation support - degrade to a
    // full fetch rather than fail outright (same tradeoff as countCollection).
    const docs = await this.getCollection(collectionPath);
    if (!docs) return 0;
    const filtered = whereClauses.length > 0 ? docs.filter(d => matchesWhereClauses(d, whereClauses)) : docs;
    return filtered.reduce((sum, d) => sum + (Number(d[field]) || 0), 0);
  }

  /**
   * Cursor & page-bounded query: fetches strictly up to `limit` documents from
   * Firestore (default 10), optionally starting after `startAfterDocId` or
   * `startAfterValue`, or skipping `offset` documents. Never downloads the full
   * collection on the happy path so Firebase reads stay bounded to page size.
   */
  async queryPage(collectionPath, {
    orderByField = 'createdAt',
    direction = 'desc',
    limit = 10,
    offset = 0,
    startAfterValue = null,
    startAfterDocId = null,
    whereClauses = []
  } = {}) {
    await this.ensureReady();
    const parsedLimit = Math.max(Number(limit) || 10, 1);
    const parsedOffset = Math.max(Number(offset) || 0, 0);

    if (this.adminDb) {
      try {
        const FieldPath = adminFirestore?.FieldPath || (await import('firebase-admin/firestore')).FieldPath;
        let ref = this.adminDb.collection(collectionPath);
        for (const [field, op, value] of whereClauses) {
          ref = ref.where(field, op, value);
        }
        if (orderByField) {
          ref = ref.orderBy(orderByField, direction);
        } else if (FieldPath?.documentId) {
          ref = ref.orderBy(FieldPath.documentId(), direction);
        }

        let appliedCursor = false;
        if (startAfterDocId) {
          try {
            const cursorSnap = await this.adminDb.doc(`${collectionPath}/${startAfterDocId}`).get();
            if (cursorSnap.exists) {
              ref = ref.startAfter(cursorSnap);
              appliedCursor = true;
            }
          } catch {
            // Fall back to offset if cursor lookup fails
          }
        }
        if (!appliedCursor && orderByField && startAfterValue !== null && startAfterValue !== undefined && startAfterValue !== '') {
          ref = ref.startAfter(startAfterValue);
          appliedCursor = true;
        }
        if (!appliedCursor && parsedOffset > 0 && typeof ref.offset === 'function') {
          ref = ref.offset(parsedOffset);
        }

        ref = ref.limit(parsedLimit);
        const snap = await ref.get();
        const docs = snap.docs.map(d => ({ id: d.id, ...d.data() }));
        const lastDoc = snap.docs[snap.docs.length - 1];
        const lastDocId = lastDoc ? lastDoc.id : null;
        const nextCursor = lastDoc
          ? (orderByField ? (lastDoc.get(orderByField) ?? lastDocId) : lastDocId)
          : null;
        return { docs, nextCursor, lastDocId, hasMore: docs.length === parsedLimit };
      } catch (err) {
        if (err.code !== 9 && !String(err.message).includes('FAILED_PRECONDITION')) {
          console.warn(`[FirestoreClient] queryPage error: ${err.message}`);
        }
        // If composite index is missing for whereClauses + orderByField, retry with whereClauses only and sort in memory
        if (whereClauses.length > 0) {
          try {
            let ref = this.adminDb.collection(collectionPath);
            for (const [field, op, value] of whereClauses) {
              ref = ref.where(field, op, value);
            }
            const snap = await ref.get();
            const allFiltered = snap.docs.map(d => ({ id: d.id, ...d.data() }));
            const page = sortAndSliceDocs(allFiltered, { orderByField, direction, limit: parsedLimit, offset: parsedOffset, startAfterValue, startAfterDocId });
            const last = page[page.length - 1];
            const lastDocId = last ? last.id : null;
            const nextCursor = last ? (orderByField ? (last[orderByField] ?? lastDocId) : lastDocId) : null;
            return { docs: page, nextCursor, lastDocId, hasMore: page.length === parsedLimit };
          } catch {
            // Fall through to full fetch fallback
          }
        }
      }
    }
    // REST/offline fallback: full fetch + in-memory filter/sort/slice.
    const all = (await this.getCollection(collectionPath)) || [];
    const page = sortAndSliceDocs(all, { whereClauses, orderByField, direction, limit: parsedLimit, offset: parsedOffset, startAfterValue, startAfterDocId });
    const last = page[page.length - 1];
    const lastDocId = last ? last.id : null;
    const nextCursor = last ? (orderByField ? (last[orderByField] ?? lastDocId) : lastDocId) : null;
    return { docs: page, nextCursor, lastDocId, hasMore: page.length === parsedLimit };
  }

  /**
   * Query across all subcollections sharing a collectionId via Firestore collectionGroup().
   */
  async queryCollectionGroup(collectionId, {
    whereClauses = [],
    orderByField = null,
    direction = 'desc',
    limit = 100,
    offset = 0,
    startAfterValue = null
  } = {}) {
    await this.ensureReady();
    if (!collectionId || typeof collectionId !== 'string' || collectionId.includes('/')) {
      return [];
    }
    const parsedOffset = Math.max(Number(offset) || 0, 0);

    if (this.adminDb) {
      const mapSnapDocs = (snap) => snap.docs.map(doc => {
        const pathParts = doc.ref.path.split('/');
        const parentFarmId = pathParts[0] === 'farms' && pathParts.length >= 4 ? pathParts[1] : undefined;
        const data = doc.data();
        return {
          id: doc.id,
          ...(parentFarmId && !data.farmId ? { farmId: parentFarmId } : {}),
          ...(data.docPath ? {} : { docPath: doc.ref.path }),
          ...data
        };
      });

      try {
        let ref = this.adminDb.collectionGroup(collectionId);
        for (const [field, op, value] of whereClauses) {
          ref = ref.where(field, op, value);
        }
        if (orderByField) {
          ref = ref.orderBy(orderByField, direction);
        }
        if (orderByField && startAfterValue !== null && startAfterValue !== undefined && startAfterValue !== '') {
          ref = ref.startAfter(startAfterValue);
        } else if (parsedOffset > 0 && typeof ref.offset === 'function') {
          ref = ref.offset(parsedOffset);
        }
        if (limit) {
          ref = ref.limit(Number(limit));
        }
        const snap = await ref.get();
        this.isConnected = true;
        return mapSnapDocs(snap);
      } catch (err) {
        if (err.code !== 9 && !String(err.message).includes('FAILED_PRECONDITION')) {
          console.warn(`[FirestoreClient] queryCollectionGroup(${collectionId}) error: ${err.message}`);
        }
        // Defensive fallback if collectionGroup index override is not yet deployed on GCP
        try {
          const snap = await this.adminDb.collectionGroup(collectionId).get();
          const all = mapSnapDocs(snap);
          return sortAndSliceDocs(all, { whereClauses, orderByField, direction, limit, offset: parsedOffset, startAfterValue });
        } catch (fallbackErr) {
          console.warn(`[FirestoreClient] queryCollectionGroup(${collectionId}) fallback error: ${fallbackErr.message}`);
        }
      }
    }

    // REST fallback across known farms subcollections if ADC token is available
    const token = this.getAccessToken();
    if (token && token.startsWith('ya29.')) {
      try {
        const farms = (await this.getCollection('farms')) || [];
        const collected = [];
        for (const farm of farms) {
          const subDocs = (await this.getCollection(`farms/${farm.id}/${collectionId}`)) || [];
          for (const d of subDocs) {
            collected.push({
              ...d,
              farmId: d.farmId || farm.id,
              docPath: d.docPath || `farms/${farm.id}/${collectionId}/${d.id}`
            });
          }
        }
        return sortAndSliceDocs(collected, { whereClauses, orderByField, direction, limit, offset: parsedOffset, startAfterValue });
      } catch {
        return [];
      }
    }
    return [];
  }

  /**
   * Server-side aggregation count across a collectionGroup().
   */
  async countCollectionGroup(collectionId, whereClauses = []) {
    await this.ensureReady();
    if (!collectionId || typeof collectionId !== 'string' || collectionId.includes('/')) {
      return 0;
    }

    if (this.adminDb) {
      try {
        let ref = this.adminDb.collectionGroup(collectionId);
        for (const [field, op, value] of whereClauses) {
          ref = ref.where(field, op, value);
        }
        const snap = await ref.count().get();
        return snap.data().count;
      } catch (err) {
        console.warn(`[FirestoreClient] countCollectionGroup(${collectionId}) error: ${err.message}`);
      }
    }

    const docs = await this.queryCollectionGroup(collectionId, { whereClauses, limit: 5000 });
    return (docs || []).length;
  }

  /**
   * Lightweight latency probe against Firestore (reads platformStats/downloads).
   */
  async pingLatencyMs() {
    const start = Date.now();
    await this.ensureReady();
    let ok = false;

    try {
      if (this.adminDb) {
        await this.adminDb.doc('platformStats/downloads').get();
        this.isConnected = true;
        ok = true;
      } else {
        const token = this.getAccessToken();
        const url = this.buildSafeFirestoreUrl('platformStats/downloads');
        if (token && token.startsWith('ya29.') && url) {
          const res = await fetch(url, {
            headers: { Authorization: `Bearer ${token}` }
          });
          ok = res.ok || res.status === 404;
          if (ok) this.isConnected = true;
        }
      }
    } catch (err) {
      console.warn(`[FirestoreClient] pingLatencyMs error: ${err.message}`);
      ok = false;
    }

    const latencyMs = Date.now() - start;
    const mode = this.adminDb
      ? 'LIVE_CLOUD_FIRESTORE'
      : (this.isConnected ? 'GOOGLE_CLOUD_ADC_REST' : 'OFFLINE_FALLBACK');

    return {
      ok,
      latencyMs,
      mode,
      projectId: this.projectId,
      databaseId: this.databaseId,
      authProvider: this.authProvider
    };
  }

  /**
   * Delete a document from Firestore
   */
  async deleteDocument(docPath) {
    await this.ensureReady();
    if (!docPath || typeof docPath !== 'string') return false;

    if (this.adminDb) {
      try {
        await this.adminDb.doc(docPath).delete();
        this.isConnected = true;
        return true;
      } catch (err) {
        console.warn(`[FirestoreClient] Admin SDK deleteDocument error: ${err.message}`);
      }
    }

    const token = this.getAccessToken();
    if (!token || !token.startsWith('ya29.')) return false;

    const url = this.buildSafeFirestoreUrl(docPath);
    if (!url || typeof url !== 'string' || !url.startsWith('https://firestore.googleapis.com/')) return false;

    try {
      const response = await fetch(url, {
        method: 'DELETE',
        headers: {
          'Authorization': `Bearer ${token}`
        }
      });
      return response.ok || response.status === 404;
    } catch {
      return false;
    }
  }

  /**
   * Check if a collection or subcollection exists and list root collections
   */
  async listCollections() {
    await this.ensureReady();
    if (this.adminDb) {
      try {
        const collections = await this.adminDb.listCollections();
        return collections.map(c => c.id);
      } catch (err) {
        console.warn(`[FirestoreClient] Admin SDK listCollections error: ${err.message}`);
      }
    }
    return ['farms', 'users'];
  }

  /**
   * Check if a document exists
   */
  async docExists(docPath) {
    await this.ensureReady();
    if (this.adminDb) {
      try {
        const snap = await this.adminDb.doc(docPath).get();
        return snap.exists;
      } catch (err) {
        console.warn(`[FirestoreClient] Admin SDK docExists error: ${err.message}`);
      }
    }
    const token = this.getAccessToken();
    if (!token) return false;
    const url = this.buildSafeFirestoreUrl(docPath);
    if (!url || typeof url !== 'string' || !url.startsWith('https://firestore.googleapis.com/')) return false;
    try {
      const res = await fetch(url, {
        headers: { 'Authorization': `Bearer ${token}` }
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  /**
   * Get a single document from Firestore
   */
  async getDoc(docPath) {
    await this.ensureReady();
    if (this.adminDb) {
      try {
        const snap = await this.adminDb.doc(docPath).get();
        if (snap.exists) {
          return { id: snap.id, ...snap.data() };
        }
        return null;
      } catch (err) {
        console.warn(`[FirestoreClient] Admin SDK getDoc error: ${err.message}`);
      }
    }
    const token = this.getAccessToken();
    if (!token) return null;
    const url = this.buildSafeFirestoreUrl(docPath);
    if (!url) return null;
    try {
      const res = await fetch(url, {
        headers: { 'Authorization': `Bearer ${token}` }
      });
      if (!res.ok) return null;
      const data = await res.json();
      return this.fromFirestoreDocument(data);
    } catch {
      return null;
    }
  }

  /**
   * Update or write document in Firestore with configurable merge
   */
  async setDocument(docPath, fields, options = { merge: true }) {
    await this.ensureReady();
    if (this.adminDb) {
      try {
        await this.adminDb.doc(docPath).set(fields, options);
        this.isConnected = true;
        return true;
      } catch (err) {
        console.warn(`[FirestoreClient] Admin SDK setDocument error: ${err.message}`);
      }
    }
    return this.updateDocument(docPath, fields);
  }

  /**
   * Atomically increment a numeric field on a document, creating the
   * document (starting from the increment amount) if it does not exist yet.
   */
  async incrementCounter(docPath, field, amount = 1) {
    await this.ensureReady();
    if (this.adminDb && adminFirestore) {
      try {
        await this.adminDb.doc(docPath).set({
          [field]: adminFirestore.FieldValue.increment(amount),
          updatedAt: new Date().toISOString()
        }, { merge: true });
        this.isConnected = true;
        return true;
      } catch (err) {
        console.warn(`[FirestoreClient] Admin SDK incrementCounter error: ${err.message}`);
      }
    }
    // REST fallback: non-atomic read-modify-write (acceptable for low-frequency counters)
    const current = await this.getDoc(docPath);
    const next = (current?.[field] || 0) + amount;
    return this.setDocument(docPath, { [field]: next, updatedAt: new Date().toISOString() }, { merge: true });
  }

  /**
   * Add a new document with auto-generated ID to a collection
   */
  async addDocument(collectionPath, data) {
    await this.ensureReady();
    if (this.adminDb) {
      try {
        const docRef = await this.adminDb.collection(collectionPath).add({
          ...data,
          createdAt: data.createdAt || new Date().toISOString()
        });
        this.isConnected = true;
        return { success: true, id: docRef.id };
      } catch (err) {
        console.warn(`[FirestoreClient] Admin SDK addDocument error: ${err.message}`);
      }
    }
    const secureHex = crypto.randomBytes(4).toString('hex');
    const docId = `doc_${Date.now()}_${secureHex}`;
    const ok = await this.setDocument(`${collectionPath}/${docId}`, data, { merge: true });
    return { success: ok, id: docId };
  }

  /**
   * Update or write document in Firestore
   */
  async updateDocument(docPath, fields) {
    await this.ensureReady();
    if (this.adminDb) {
      try {
        await this.adminDb.doc(docPath).set(fields, { merge: true });
        this.isConnected = true;
        return true;
      } catch (err) {
        console.warn(`[FirestoreClient] Admin SDK write error: ${err.message}`);
      }
    }

    const token = this.getAccessToken();
    if (!token || !token.startsWith('ya29.')) return false;

    const url = this.buildSafeFirestoreUrl(docPath);
    if (!url || typeof url !== 'string' || !url.startsWith('https://firestore.googleapis.com/')) return false;

    try {
      const firestoreFields = {};
      for (const [key, val] of Object.entries(fields)) {
        firestoreFields[key] = this.toFirestoreValue(val);
      }

      const response = await fetch(url, {
        method: 'PATCH',
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ fields: firestoreFields })
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  /**
   * Convert Firestore REST value format to plain JS value
   */
  fromFirestoreDocument(doc) {
    const result = { id: doc.name.split('/').pop() };
    if (doc.fields) {
      for (const [key, val] of Object.entries(doc.fields)) {
        result[key] = this.fromFirestoreValue(val);
      }
    }
    return result;
  }

  fromFirestoreValue(val) {
    if ('stringValue' in val) return val.stringValue;
    if ('booleanValue' in val) return val.booleanValue;
    if ('integerValue' in val) return parseInt(val.integerValue, 10);
    if ('doubleValue' in val) return parseFloat(val.doubleValue);
    if ('timestampValue' in val) return val.timestampValue;
    if ('nullValue' in val) return null;
    if ('mapValue' in val) {
      const map = {};
      for (const [k, v] of Object.entries(val.mapValue.fields || {})) {
        map[k] = this.fromFirestoreValue(v);
      }
      return map;
    }
    if ('arrayValue' in val) {
      return (val.arrayValue.values || []).map(v => this.fromFirestoreValue(v));
    }
    return null;
  }

  toFirestoreValue(val) {
    if (val === null || val === undefined) return { nullValue: null };
    if (typeof val === 'boolean') return { booleanValue: val };
    if (typeof val === 'number') {
      if (Number.isInteger(val)) return { integerValue: String(val) };
      return { doubleValue: val };
    }
    if (typeof val === 'string') return { stringValue: val };
    if (val instanceof Date) return { timestampValue: val.toISOString() };
    if (Array.isArray(val)) {
      return { arrayValue: { values: val.map(v => this.toFirestoreValue(v)) } };
    }
    if (typeof val === 'object') {
      const fields = {};
      for (const [k, v] of Object.entries(val)) {
        fields[k] = this.toFirestoreValue(v);
      }
      return { mapValue: { fields } };
    }
    return { stringValue: String(val) };
  }

  /**
   * Check if a spectral scan exists in Firestore under farms/{farmId}/spectralScans/{scanId}
   * Used for idempotency and duplicate prevention
   */
  async spectralScanExists(farmId, scanId) {
    await this.ensureReady();
    const docPath = `farms/${farmId}/spectralScans/${scanId}`;
    if (this.adminDb) {
      try {
        const docRef = this.adminDb.collection('farms').doc(farmId).collection('spectralScans').doc(scanId);
        const snap = await docRef.get();
        return snap.exists;
      } catch (err) {
        console.warn(`[FirestoreClient] Admin SDK spectralScanExists error: ${err.message}`);
      }
    }
    return this.docExists(docPath);
  }

  /**
   * Fetch a spectral scan from farms/{farmId}/spectralScans/{scanId}
   * Transparently resolves reference structure if payload was partitioned
   */
  async getSpectralScan(farmId, scanId) {
    await this.ensureReady();
    const docPath = `farms/${farmId}/spectralScans/${scanId}`;
    if (this.adminDb) {
      try {
        const docRef = this.adminDb.collection('farms').doc(farmId).collection('spectralScans').doc(scanId);
        const snap = await docRef.get();
        if (snap.exists) {
          const docData = { id: snap.id, ...snap.data() };
          // If large payload was offloaded to reference subdoc, fetch and reconstruct
          if (docData.isReferenced && docData.rawDataReference) {
            try {
              const refSnap = await this.adminDb.doc(docData.rawDataReference).get();
              if (refSnap.exists) {
                const refData = refSnap.data();
                docData.rawData = refData.rawData || docData.rawData;
                docData.rawReflectance = refData.rawReflectance || docData.rawReflectance;
              }
            } catch (refErr) {
              console.warn(`[FirestoreClient] Error resolving reference structure: ${refErr.message}`);
            }
          }
          return docData;
        }
        return null;
      } catch (err) {
        console.warn(`[FirestoreClient] Admin SDK getSpectralScan error: ${err.message}`);
      }
    }
    return this.getDoc(docPath);
  }

  /**
   * Securely writes spectral scan to farms/{farmId}/spectralScans/{scanId}
   * Defends against Firestore 1MB document limit by automatically preparing reference structure if needed.
   */
  async saveSpectralScanDoc(farmId, scanId, data, options = { merge: true }) {
    await this.ensureReady();
    const docPath = `farms/${farmId}/spectralScans/${scanId}`;
    let dataToSave = { ...data };

    // Payload size guard: Firestore limit is 1MB (1,048,576 bytes)
    try {
      const jsonStr = JSON.stringify(dataToSave);
      const byteLength = Buffer.byteLength(jsonStr, 'utf8');
      const CHUNK_THRESHOLD = 750 * 1024; // 750 KB safety limit

      if (byteLength > CHUNK_THRESHOLD) {
        console.warn(`[FirestoreClient] Spectral scan '${scanId}' size (${byteLength} bytes) approaches 1MB limit. Offloading raw data to reference subdocument.`);
        const refPath = `${docPath}/chunks/raw_payload`;
        const rawPayload = {
          scanId,
          rawData: dataToSave.rawData || null,
          rawReflectance: dataToSave.rawReflectance || null,
          storedAt: new Date().toISOString()
        };

        if (this.adminDb) {
          await this.adminDb.doc(refPath).set(rawPayload);
        } else {
          await this.setDocument(refPath, rawPayload);
        }

        dataToSave = {
          ...dataToSave,
          isReferenced: true,
          rawDataReference: refPath,
          rawDataSize: byteLength,
          rawDataSummary: {
            bandCount: Array.isArray(dataToSave.rawData?.intensities) ? dataToSave.rawData.intensities.length : (Array.isArray(dataToSave.rawReflectance) ? dataToSave.rawReflectance.length : 0),
            reference: refPath
          }
        };
        delete dataToSave.rawData;
        delete dataToSave.rawReflectance;
      }
    } catch (sizeErr) {
      console.warn(`[FirestoreClient] Size check error: ${sizeErr.message}`);
    }

    if (this.adminDb) {
      try {
        const docRef = this.adminDb.collection('farms').doc(farmId).collection('spectralScans').doc(scanId);
        await docRef.set(dataToSave, options);
        this.isConnected = true;
        return { success: true, docPath, cloudDocumentId: docPath };
      } catch (err) {
        console.warn(`[FirestoreClient] Admin SDK saveSpectralScanDoc error: ${err.message}`);
      }
    }

    const ok = await this.setDocument(docPath, dataToSave, options);
    return { success: ok, docPath, cloudDocumentId: docPath };
  }

  /**
   * Batch write multiple spectral scans using Firebase Admin SDK batch operations
   */
  async batchSaveSpectralScans(farmId, scansList, options = { merge: true }) {
    await this.ensureReady();
    if (!Array.isArray(scansList) || scansList.length === 0) {
      return [];
    }

    if (this.adminDb) {
      try {
        const CHUNK_SIZE = 400; // Firestore batch write limit is 500
        const results = [];
        for (let i = 0; i < scansList.length; i += CHUNK_SIZE) {
          const chunk = scansList.slice(i, i + CHUNK_SIZE);
          const batch = this.adminDb.batch();
          for (const item of chunk) {
            const scanId = item.scanId || item.id;
            const docRef = this.adminDb.collection('farms').doc(farmId).collection('spectralScans').doc(scanId);
            batch.set(docRef, item, options);
          }
          await batch.commit();
          for (const item of chunk) {
            const scanId = item.scanId || item.id;
            results.push({
              success: true,
              scanId,
              cloudDocumentId: `farms/${farmId}/spectralScans/${scanId}`,
              syncedAt: item.syncedAt || new Date().toISOString()
            });
          }
        }
        this.isConnected = true;
        return results;
      } catch (err) {
        console.warn(`[FirestoreClient] Admin SDK batch error: ${err.message}, falling back to sequential writes`);
      }
    }

    // Fallback sequential
    const fallbackResults = [];
    for (const item of scansList) {
      const scanId = item.scanId || item.id;
      const res = await this.saveSpectralScanDoc(farmId, scanId, item, options);
      fallbackResults.push({
        success: res.success,
        scanId,
        cloudDocumentId: `farms/${farmId}/spectralScans/${scanId}`,
        syncedAt: item.syncedAt || new Date().toISOString()
      });
    }
    return fallbackResults;
  }
}

export const firestoreClient = new FirestoreClient();
