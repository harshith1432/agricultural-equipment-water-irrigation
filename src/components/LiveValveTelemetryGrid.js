/**
 * Live Valve Telemetry Grid
 *
 * Six-zone grid showing each irrigation zone's valve state, controller
 * connectivity and latest readings (flow, line pressure, soil moisture,
 * battery, signal). Starts from the plot documents and then updates in place
 * from the backend WebSocket bridge (/ws/client) through
 * liveValveTelemetryStore, without re-rendering the rest of the screen.
 */

import { t } from '../utils/i18n.js';
import { liveValveTelemetryStore, STREAM_STATUS } from '../services/liveValveTelemetryStore.js';

export const ZONE_COUNT = 6;
export const OVERPRESSURE_BAR = 3.2; // matches backend DEFAULT_SETTINGS.overpressureMaxBar
const LOW_BATTERY_V = 11.5;

function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function num(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function fmt(value, digits) {
  const n = num(value);
  return n === null ? '--' : n.toFixed(digits);
}

function formatClock(iso) {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function averageSoilMoisture(plot) {
  const sensors = Array.isArray(plot?.soilSensors) ? plot.soilSensors : [];
  const values = sensors.map(s => num(s?.vwc)).filter(v => v !== null);
  if (values.length === 0) return null;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

/**
 * Assign plots to zone slots 1..6 by plotNumber (falling back to list order),
 * so a zone keeps its slot even when other zones are not configured.
 */
export function assignPlotsToZones(plots = []) {
  const slots = new Array(ZONE_COUNT).fill(null);
  const list = Array.isArray(plots) ? plots.filter(Boolean) : [];
  const unplaced = [];
  for (const plot of list) {
    const n = Number(plot.plotNumber);
    if (Number.isInteger(n) && n >= 1 && n <= ZONE_COUNT && !slots[n - 1]) {
      slots[n - 1] = plot;
    } else {
      unplaced.push(plot);
    }
  }
  for (const plot of unplaced) {
    const free = slots.indexOf(null);
    if (free === -1) break;
    slots[free] = plot;
  }
  return slots;
}

/**
 * Merge a plot's stored valve data with the latest live event for that zone.
 */
export function resolveZoneView(plot, live = null) {
  const valve = plot?.valve || {};
  const liveTel = live?.telemetry || {};
  const pick = (liveKey, ...fallbacks) => {
    const v = num(liveTel[liveKey]);
    if (v !== null) return v;
    for (const f of fallbacks) {
      const n = num(f);
      if (n !== null) return n;
    }
    return null;
  };

  const state = String(live?.state || valve.state || 'CLOSED').toUpperCase();
  const executionStatus = String(live?.executionStatus || valve.executionStatus || '').toUpperCase() || null;
  const desiredState = String(live?.desiredState || valve.desiredState || '').toUpperCase() || null;

  let online = null;
  if (live && live.online !== undefined) online = Boolean(live.online);
  else if (valve.deviceOnline !== undefined) online = Boolean(valve.deviceOnline);
  else if (valve.connectionStatus) online = String(valve.connectionStatus).toUpperCase() === 'ONLINE';

  const view = {
    plotId: plot?.id || null,
    name: plot?.name || plot?.crop || null,
    crop: plot?.crop || null,
    valveId: valve.id || null,
    state,
    desiredState,
    executionStatus,
    error: live?.error || null,
    online,
    flowLph: pick('flowLph', valve.flowRateLph),
    pressureBar: pick('pressureBar', valve.pressureBar),
    soilMoisture: pick('soilMoisture', averageSoilMoisture(plot)),
    batteryV: pick('batteryV', valve.batteryV),
    rssi: pick('rssi', valve.rssi),
    updatedAt: live?.updatedAt || null,
    safetyLocked: Boolean(valve.safetyLocked)
  };

  view.overpressure = view.pressureBar !== null && view.pressureBar > OVERPRESSURE_BAR;
  view.lowBattery = view.batteryV !== null && view.batteryV < LOW_BATTERY_V;
  view.badge = zoneBadge(view);
  return view;
}

function zoneBadge(view) {
  if (view.executionStatus === 'PENDING') {
    return view.desiredState === 'OPEN'
      ? { key: 'opening', label: t('live_grid_opening', 'Opening'), tone: 'amber' }
      : { key: 'closing', label: t('live_grid_closing', 'Closing'), tone: 'amber' };
  }
  if (view.executionStatus === 'FAILED' || view.executionStatus === 'TIMEOUT') {
    return { key: 'fault', label: t('live_grid_fault', 'Fault'), tone: 'rose' };
  }
  if (view.safetyLocked) {
    return { key: 'locked', label: t('live_grid_locked', 'Safety lock'), tone: 'rose' };
  }
  if (view.state === 'OPEN') {
    return { key: 'open', label: t('live_grid_open', 'Open'), tone: 'emerald' };
  }
  return { key: 'closed', label: t('live_grid_closed', 'Closed'), tone: 'slate' };
}

const BADGE_CLASSES = {
  emerald: 'bg-emerald-100 text-emerald-800 border-emerald-300 dark:bg-emerald-900/40 dark:text-emerald-300 dark:border-emerald-700/60',
  slate: 'bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700',
  amber: 'bg-amber-100 text-amber-800 border-amber-300 dark:bg-amber-900/40 dark:text-amber-300 dark:border-amber-700/60',
  rose: 'bg-rose-100 text-rose-800 border-rose-300 dark:bg-rose-900/40 dark:text-rose-300 dark:border-rose-700/60'
};

function streamPill(status) {
  switch (status) {
    case STREAM_STATUS.LIVE:
      return { label: t('live_grid_stream_live', 'Live'), dot: 'bg-emerald-500 animate-pulse', text: 'text-emerald-700 dark:text-emerald-300' };
    case STREAM_STATUS.CONNECTING:
      return { label: t('live_grid_stream_connecting', 'Connecting'), dot: 'bg-amber-400', text: 'text-amber-700 dark:text-amber-300' };
    case STREAM_STATUS.RECONNECTING:
      return { label: t('live_grid_stream_reconnecting', 'Reconnecting'), dot: 'bg-amber-400 animate-pulse', text: 'text-amber-700 dark:text-amber-300' };
    case STREAM_STATUS.UNAVAILABLE:
      return { label: t('live_grid_stream_unavailable', 'Live feed unavailable'), dot: 'bg-slate-400', text: 'text-slate-500 dark:text-slate-400' };
    default:
      return { label: t('live_grid_stream_idle', 'Not connected'), dot: 'bg-slate-400', text: 'text-slate-500 dark:text-slate-400' };
  }
}

function reading(label, value, unit, alert = false, testId = '') {
  return `
    <div class="rounded-xl px-2 py-1.5 ${alert ? 'bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800/60' : 'bg-slate-50 dark:bg-slate-800/60 border border-slate-100 dark:border-slate-700/60'} min-w-0">
      <span class="block text-[9px] uppercase tracking-wide font-semibold text-slate-500 dark:text-slate-400 truncate">${label}</span>
      <span class="block text-xs font-mono font-bold ${alert ? 'text-rose-700 dark:text-rose-300' : 'text-slate-800 dark:text-slate-100'} truncate" data-reading="${testId}">${value}<span class="text-[9px] font-semibold text-slate-400 ml-0.5">${value === '--' ? '' : unit}</span></span>
    </div>
  `;
}

function renderZoneCell(zoneNumber, plot, live) {
  if (!plot) {
    return `
      <div class="live-zone-cell rounded-2xl border border-dashed border-slate-200 dark:border-slate-700 p-3 flex flex-col items-center justify-center text-center min-h-[150px]" data-zone="${zoneNumber}" data-zone-state="unassigned">
        <span class="text-xs font-bold text-slate-400">${t('live_grid_zone', 'Zone')} ${zoneNumber}</span>
        <span class="text-[10px] text-slate-400 mt-1">${t('live_grid_not_configured', 'No valve configured')}</span>
      </div>
    `;
  }

  const view = resolveZoneView(plot, live);
  const badgeCls = BADGE_CLASSES[view.badge.tone] || BADGE_CLASSES.slate;
  const onlineLabel = view.online === true
    ? t('live_grid_online', 'Online')
    : view.online === false ? t('live_grid_offline', 'Offline') : t('live_grid_unknown', 'No signal yet');
  const onlineDot = view.online === true ? 'bg-emerald-500' : view.online === false ? 'bg-rose-500' : 'bg-slate-300 dark:bg-slate-600';
  const updated = formatClock(view.updatedAt);
  const borderCls = view.overpressure || view.badge.key === 'fault'
    ? 'border-rose-300 dark:border-rose-700'
    : view.state === 'OPEN' ? 'border-emerald-300 dark:border-emerald-700' : 'border-slate-200 dark:border-slate-700';

  return `
    <div class="live-zone-cell rounded-2xl border ${borderCls} bg-white dark:bg-slate-900 p-3 flex flex-col gap-2 min-w-0" data-zone="${zoneNumber}" data-plot-id="${escapeHtml(view.plotId)}" data-zone-state="${view.badge.key}">
      <div class="flex items-start justify-between gap-2">
        <div class="min-w-0">
          <span class="block text-[10px] font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">${t('live_grid_zone', 'Zone')} ${zoneNumber}${view.valveId ? ` · ${escapeHtml(view.valveId)}` : ''}</span>
          <span class="block text-xs font-bold text-slate-900 dark:text-white truncate">${escapeHtml(view.name || '')}</span>
        </div>
        <span class="shrink-0 px-2 py-0.5 rounded-full border text-[10px] font-bold ${badgeCls}" data-valve-badge>${escapeHtml(view.badge.label)}</span>
      </div>
      <div class="flex items-center gap-1.5 text-[10px] text-slate-500 dark:text-slate-400">
        <span class="w-1.5 h-1.5 rounded-full ${onlineDot}"></span>
        <span data-online>${onlineLabel}</span>
      </div>
      <div class="grid grid-cols-2 gap-1">
        ${reading(t('live_grid_flow', 'Flow'), fmt(view.flowLph, 0), 'L/h', false, 'flow')}
        ${reading(t('live_grid_pressure', 'Pressure'), fmt(view.pressureBar, 2), 'bar', view.overpressure, 'pressure')}
        ${reading(t('live_grid_moisture', 'Soil'), fmt(view.soilMoisture, 1), '%', false, 'moisture')}
        ${reading(t('live_grid_battery', 'Battery'), fmt(view.batteryV, 1), 'V', view.lowBattery, 'battery')}
      </div>
      <div class="flex items-center justify-between gap-2 text-[10px] text-slate-500 dark:text-slate-400 font-mono">
        <span data-reading="rssi">${view.rssi === null ? '--' : `${fmt(view.rssi, 0)} dBm`}</span>
        <span data-reading="updated">${updated ? escapeHtml(updated) : t('live_grid_no_update', 'No live update')}</span>
      </div>
      ${view.overpressure ? `<p class="text-[10px] font-semibold text-rose-600 dark:text-rose-300">${t('live_grid_overpressure', 'Line pressure above')} ${OVERPRESSURE_BAR} bar</p>` : ''}
      ${view.error && view.badge.key === 'fault' ? `<p class="text-[10px] text-rose-600 dark:text-rose-300 truncate">${escapeHtml(view.error)}</p>` : ''}
    </div>
  `;
}

export function createLiveValveTelemetryGrid({ plots = [], store = liveValveTelemetryStore } = {}) {
  const container = document.createElement('section');
  container.className = 'live-valve-telemetry-grid bg-white dark:bg-slate-900 rounded-3xl p-4 shadow-sm border border-emerald-900/10 dark:border-slate-800';
  container.setAttribute('data-testid', 'live-valve-telemetry-grid');

  let slots = assignPlotsToZones(plots);

  function headerHtml() {
    const pill = streamPill(store.getStreamStatus());
    const openCount = slots.filter(p => p && resolveZoneView(p, store.getZone(p.id)).state === 'OPEN').length;
    return `
      <div class="flex items-center justify-between gap-2 mb-3" data-grid-header>
        <div class="min-w-0">
          <h3 class="text-sm font-bold text-slate-900 dark:text-white">${t('live_grid_title', 'Live valve telemetry')}</h3>
          <p class="text-[11px] text-slate-500 dark:text-slate-400">${openCount} ${t('live_grid_of', 'of')} ${slots.filter(Boolean).length} ${t('live_grid_valves_open', 'valves open')}</p>
        </div>
        <span class="shrink-0 flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-[10px] font-bold ${pill.text}" data-stream-status="${escapeHtml(store.getStreamStatus())}">
          <span class="w-1.5 h-1.5 rounded-full ${pill.dot}"></span>
          ${escapeHtml(pill.label)}
        </span>
      </div>
    `;
  }

  function render() {
    container.innerHTML = `
      <div data-grid-header-slot>${headerHtml()}</div>
      <div class="grid grid-cols-2 sm:grid-cols-3 gap-2" data-zone-grid>
        ${slots.map((plot, i) => renderZoneCell(i + 1, plot, plot ? store.getZone(plot.id) : null)).join('')}
      </div>
    `;
  }

  function renderHeader() {
    const slot = container.querySelector('[data-grid-header-slot]');
    if (slot) slot.innerHTML = headerHtml();
  }

  function renderZone(plotId) {
    const idx = slots.findIndex(p => p && p.id === plotId);
    if (idx === -1) return;
    const grid = container.querySelector('[data-zone-grid]');
    const cell = grid?.querySelector(`[data-zone="${idx + 1}"]`);
    if (!grid || !cell) {
      render();
      return;
    }
    const tmp = document.createElement('div');
    tmp.innerHTML = renderZoneCell(idx + 1, slots[idx], store.getZone(plotId));
    const next = tmp.firstElementChild || tmp.children?.[0];
    if (next && typeof cell.replaceWith === 'function') {
      cell.replaceWith(next);
    } else {
      render();
      return;
    }
    renderHeader();
  }

  const unsubscribe = store.subscribe((change) => {
    if (!change) return;
    if (change.type === 'zone') renderZone(change.plotId);
    else if (change.type === 'status') renderHeader();
    else render();
  });

  container.updatePlots = function (nextPlots = []) {
    slots = assignPlotsToZones(nextPlots);
    render();
  };

  container.destroy = function () {
    unsubscribe();
  };

  render();
  return container;
}
