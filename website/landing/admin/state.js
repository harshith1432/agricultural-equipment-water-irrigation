/**
 * Shared client state & reference caches (farms, crops, blast radius).
 */
import { apiRequest } from './api.js';

export const state = {
  user: null,
  activeSection: 'overview',
  subTabs: {
    farms: 'directory',
    fleet: 'matrix',
    irrigation: 'zones',
    agronomy: 'spectral',
    safety: 'killswitch',
    auditlogs: 'activity',
    commercial: 'plans',
    system: 'ota'
  },
  scopeFarmId: '',
  timeWindow: '24h',
  farms: [],
  crops: [],
  openValvesCount: 0,
  liveFeed: [],
  streamStatus: 'connecting'
};

const refreshListeners = new Set();

export function onGlobalRefresh(fn) {
  refreshListeners.add(fn);
  return () => refreshListeners.delete(fn);
}

export function triggerSectionRefresh(sectionId = state.activeSection) {
  for (const fn of refreshListeners) fn(sectionId);
}

export async function refreshFarmsCache(forceRefresh = false) {
  if (!forceRefresh && state.farms.length > 0) {
    return state.farms;
  }
  try {
    // summaryOnly=true pulls only lightweight farm metadata for dropdowns
    // without touching plots, devices, subscriptions, or irrigation logs.
    const res = await apiRequest('/api/admin/farms', {
      query: { limit: 100, summaryOnly: 'true' },
      forceRefresh
    });
    state.farms = res.farms || [];
  } catch (_) {
    // Non-fatal; individual views surface explicit error state
  }
  return state.farms;
}

export async function refreshCropsCache(farmId = '') {
  try {
    const res = await apiRequest('/api/admin/crops', { query: { farmId } });
    state.crops = res.crops || [];
  } catch (_) {
    // Non-fatal
  }
  return state.crops;
}

export function getFarmLabel(farmId) {
  if (!farmId) return 'All farms (global)';
  const found = state.farms.find(f => f.id === farmId);
  return found ? `${found.name} (${found.id})` : farmId;
}

export function pushLiveEvent(type, payload) {
  state.liveFeed.unshift({
    id: `${Date.now()}-${state.liveFeed.length}`,
    type,
    payload,
    receivedAt: new Date().toISOString()
  });
  if (state.liveFeed.length > 40) state.liveFeed.pop();
}
