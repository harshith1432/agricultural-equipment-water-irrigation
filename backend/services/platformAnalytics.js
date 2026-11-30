/**
 * Platform Analytics Service
 * Real, Firestore-backed aggregation for the public website's admin dashboard:
 * registered users, farmer breakdown, scan volume/reports, app event activity,
 * and APK download counter. Unlike enterpriseStore (in-memory, reset on every
 * backend restart/redeploy), every number here is read fresh from Cloud
 * Firestore so it survives deploys and reflects real app usage.
 */

import { firestoreClient } from './firestoreClient.js';

const FARMER_ROLES = new Set(['farm owner', 'farm_owner', 'farmer']);
const KNOWN_EVENT_TYPES = ['LOGIN', 'SIGNUP', 'LOGOUT', 'SCAN', 'VALVE_ACTUATION', 'ERROR'];

function toIso(val) {
  if (!val) return null;
  if (typeof val === 'string') return val;
  if (typeof val.toDate === 'function') return val.toDate().toISOString();
  if (typeof val._seconds === 'number') {
    return new Date((val._seconds * 1000) + Math.floor((val._nanoseconds || 0) / 1e6)).toISOString();
  }
  if (val instanceof Date) return val.toISOString();
  return null;
}

function toMillis(val) {
  if (!val) return 0;
  if (typeof val.toMillis === 'function') return val.toMillis();
  if (typeof val._seconds === 'number') {
    return (val._seconds * 1000) + Math.floor((val._nanoseconds || 0) / 1e6);
  }
  const t = new Date(val).getTime();
  return Number.isNaN(t) ? 0 : t;
}

class PlatformAnalytics {
  async getUserStats() {
    const users = (await firestoreClient.getCollection('users')) || [];
    const roleBreakdown = {};
    let totalFarmers = 0;

    for (const u of users) {
      const role = u.role || 'Unknown';
      roleBreakdown[role] = (roleBreakdown[role] || 0) + 1;
      if (FARMER_ROLES.has(String(role).trim().toLowerCase())) totalFarmers++;
    }

    return {
      totalRegisteredUsers: users.length,
      totalFarmers,
      roleBreakdown
    };
  }

  /**
   * Uses count() aggregation + cursor-paginated page queries across
   * `spectral_scans` and collectionGroup `leafScans` (deduplicated by scanId/id)
   * without downloading entire collections.
   */
  async getScanStats({ limit = 20, cursor = null } = {}) {
    const KNOWN_SOURCES = ['BLUETOOTH_BLE', 'USB_TYPE_C', 'WIFI_CLOUD', 'SIMULATED'];

    const [totalSpectral, totalLeaf, page, leafPage, ...sourceCounts] = await Promise.all([
      firestoreClient.countCollection('spectral_scans'),
      firestoreClient.countCollectionGroup('leafScans'),
      firestoreClient.queryPage('spectral_scans', {
        orderByField: 'syncedAt',
        direction: 'desc',
        limit,
        startAfterValue: cursor
      }),
      cursor
        ? Promise.resolve([])
        : firestoreClient.queryCollectionGroup('leafScans', {
            orderByField: 'scannedAt',
            direction: 'desc',
            limit
          }),
      ...KNOWN_SOURCES.map(src => firestoreClient.countCollection('spectral_scans', [['source', '==', src]]))
    ]);

    // Deduplicate spectral_scans and legacy leafScans on the fetched slice
    const dedupMap = new Map();
    for (const s of (page.docs || [])) {
      const key = s.scanId || s.id;
      if (key) dedupMap.set(key, s);
    }

    let extraLeafOnlyCount = 0;
    const missingFromPage = [];
    for (const leaf of (leafPage || [])) {
      const key = leaf.scanId || leaf.id;
      if (!key || dedupMap.has(key)) continue;
      missingFromPage.push(leaf);
    }

    if (missingFromPage.length > 0 && totalSpectral === 0) {
      extraLeafOnlyCount = totalLeaf;
      for (const leaf of missingFromPage) {
        const key = leaf.scanId || leaf.id;
        dedupMap.set(key, {
          ...leaf,
          scanId: key,
          source: leaf.source || 'UNKNOWN',
          timestamp: toIso(leaf.scannedAt || leaf.timestamp),
          chemometrics: leaf.chemometrics || {
            vitalityScore: leaf.vitalityScore ?? null,
            leafWaterIndex: leaf.leafWaterIndex ?? null
          }
        });
      }
    } else if (missingFromPage.length > 0) {
      // Single batched existence check via Admin SDK getAll when available
      let existingIds = new Set();
      if (firestoreClient.adminDb) {
        try {
          const refs = missingFromPage.map(l => firestoreClient.adminDb.collection('spectral_scans').doc(l.scanId || l.id));
          const snaps = await firestoreClient.adminDb.getAll(...refs);
          snaps.forEach(snap => {
            if (snap.exists) existingIds.add(snap.id);
          });
        } catch {
          // Non-fatal fallback
        }
      }
      for (const leaf of missingFromPage) {
        const key = leaf.scanId || leaf.id;
        if (!existingIds.has(key)) {
          extraLeafOnlyCount++;
          dedupMap.set(key, {
            ...leaf,
            scanId: key,
            source: leaf.source || 'UNKNOWN',
            timestamp: toIso(leaf.scannedAt || leaf.timestamp),
            chemometrics: leaf.chemometrics || {
              vitalityScore: leaf.vitalityScore ?? null,
              leafWaterIndex: leaf.leafWaterIndex ?? null
            }
          });
        }
      }
    }

    const mergedScans = Array.from(dedupMap.values())
      .sort((a, b) => toMillis(b.syncedAt || b.timestamp || b.scannedAt) - toMillis(a.syncedAt || a.timestamp || a.scannedAt))
      .slice(0, limit);

    const totalScans = totalSpectral + (totalSpectral === 0 ? 0 : extraLeafOnlyCount);

    const bySource = {};
    KNOWN_SOURCES.forEach((src, i) => {
      if (sourceCounts[i] > 0) bySource[src] = sourceCounts[i];
    });
    const knownTotal = sourceCounts.reduce((a, b) => a + b, 0);
    if (knownTotal < totalScans) {
      bySource.UNKNOWN = totalScans - knownTotal;
    }

    return {
      totalScans,
      bySource,
      scans: mergedScans,
      nextCursor: page.nextCursor,
      hasMore: page.hasMore
    };
  }

  /**
   * Uses server-side count() + cursor-paginated queryPage() rather than loading
   * the entire appEvents collection on every dashboard refresh.
   */
  async getAppEventStats({ limit = 100 } = {}) {
    const parsedLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const [totalEvents, page, ...typeCounts] = await Promise.all([
      firestoreClient.countCollection('appEvents'),
      firestoreClient.queryPage('appEvents', {
        orderByField: 'createdAt',
        direction: 'desc',
        limit: parsedLimit
      }),
      ...KNOWN_EVENT_TYPES.map(t => firestoreClient.countCollection('appEvents', [['eventType', '==', t]]))
    ]);

    const byType = {};
    let knownTotal = 0;
    KNOWN_EVENT_TYPES.forEach((type, i) => {
      if (typeCounts[i] > 0) {
        byType[type] = typeCounts[i];
        knownTotal += typeCounts[i];
      }
    });

    const recent = (page.docs || []).map(e => ({
      ...e,
      createdAt: toIso(e.createdAt),
      clientTimestamp: e.clientTimestamp || toIso(e.createdAt) || null
    }));

    if (knownTotal < totalEvents) {
      for (const e of recent) {
        const type = e.eventType || 'UNKNOWN';
        if (!KNOWN_EVENT_TYPES.includes(type)) {
          byType[type] = (byType[type] || 0) + 1;
        }
      }
    }

    return {
      totalEvents,
      byType,
      recent
    };
  }

  async getDownloadCount() {
    const doc = await firestoreClient.getDoc('platformStats/downloads');
    return doc?.count || 0;
  }

  async recordDownloadClick(meta = {}) {
    await firestoreClient.incrementCounter('platformStats/downloads', 'count', 1);
    await firestoreClient.addDocument('downloadEvents', {
      timestamp: new Date().toISOString(),
      platform: meta.platform || 'unknown',
      userAgent: meta.userAgent || null
    }).catch(() => {});
    return this.getDownloadCount();
  }

  /**
   * Single aggregate payload for the website's admin overview screen.
   */
  async getOverview() {
    const [userStats, scanStats, eventStats, totalDownloads] = await Promise.all([
      this.getUserStats(),
      this.getScanStats({ limit: 10 }),
      this.getAppEventStats({ limit: 10 }),
      this.getDownloadCount()
    ]);

    return {
      totalDownloads,
      totalRegisteredUsers: userStats.totalRegisteredUsers,
      totalFarmers: userStats.totalFarmers,
      roleBreakdown: userStats.roleBreakdown,
      totalScans: scanStats.totalScans,
      scansBySource: scanStats.bySource,
      recentScans: scanStats.scans,
      totalAppEvents: eventStats.totalEvents,
      appEventsByType: eventStats.byType,
      recentAppEvents: eventStats.recent
    };
  }
}

export const platformAnalytics = new PlatformAnalytics();
