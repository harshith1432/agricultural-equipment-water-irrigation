/**
 * Section 1: Command Overview
 */
import { apiRequest } from '../api.js';
import {
  el, clear, fmtInt, fmtLiters, fmtDate, fmtRelativeAge,
  statusBadge, emptyBox, errorBox, skeletonKpiStrip, skeletonPanel, skeletonCards
} from '../dom.js';
import { renderOverviewTimeSeries } from '../charts.js';
import { state } from '../state.js';

export async function renderOverviewSection(container, { onNavigate } = {}) {
  clear(container);
  container.append(
    skeletonKpiStrip(6),
    el('div', { className: 'grid-asymmetric' },
      skeletonPanel({ chart: true, label: 'Loading water and scan charts' }),
      el('div', { className: 'panel', 'aria-hidden': 'true' }, skeletonCards(4))
    ),
    el('div', { className: 'grid-2' },
      skeletonPanel({ lines: 5, label: 'Loading live stream' }),
      skeletonPanel({ lines: 5, label: 'Loading app events' })
    )
  );

  try {
    const res = await apiRequest('/api/admin/overview', {
      query: { farmId: state.scopeFarmId, window: state.timeWindow }
    });
    const kpis = res.kpis || {};
    state.openValvesCount = Number(kpis.openValves) || 0;

    clear(container);

    // 1. 6-metric KPI instrument strip
    const kpiStrip = el('div', { className: 'kpi-strip' },
      kpiCell('Farms & zones', `${fmtInt(kpis.totalFarms)} / ${fmtInt(kpis.totalPlots)}`, 'Managed agricultural parcels'),
      kpiCell('Users & 24h active', fmtInt(kpis.totalUsers), `${fmtInt(kpis.activeUsers24h)} active 24h · ${fmtInt(kpis.totalFarmers)} owners`),
      kpiCell('Connected valves', `${fmtInt(kpis.openValves)} open`, `${fmtInt(kpis.closedValves)} closed · ${fmtInt(kpis.onlineDevices)} online ESP32`),
      kpiCell(`Water (${state.timeWindow})`, fmtLiters(kpis.litersInWindow), `Recent total ${fmtLiters(kpis.totalLitersDelivered)}`),
      kpiCell('Spectral & soil scans', fmtInt(kpis.totalSpectralScans), `${fmtInt(kpis.scansInWindow)} in window · ${fmtInt(kpis.totalSoilScans)} soil`),
      kpiCell(
        'Incidents & tickets',
        fmtInt((Number(kpis.openIncidents) || 0) + (Number(kpis.openTickets) || 0)),
        `${fmtInt(kpis.criticalIncidents)} critical · ${fmtInt(kpis.openTickets)} open tickets`
      )
    );
    container.appendChild(kpiStrip);

    // 2. Asymmetric 2:1 Grid (Primary Chart + 4-Line Fleet Health Matrix)
    const chartMount = el('div');
    const chartPanel = el('div', { className: 'panel' },
      el('div', { className: 'panel-head' },
        el('div', null,
          el('h2', { className: 'panel-title' }, 'Water delivery & spectral scan cadence'),
          el('p', { className: 'panel-note' }, `${res.cached ? 'Cached' : 'Synced'} · ${fmtDate(res.cachedAt || res.generatedAt)} · Click Refresh to sync latest`)
        ),
        el('div', { className: 'panel-actions' },
          el('span', { className: 'badge-quiet' }, `Window: ${res.window || state.timeWindow}`)
        )
      ),
      chartMount
    );

    renderOverviewTimeSeries(chartMount, res.charts || {});

    const hw = res.hardwareSummary || {};
    const esp = hw.esp32Valves || {};
    const spec = hw.spectroscopes || {};
    const soil = hw.soilProbes || {};
    const wx = hw.weatherStations || {};

    const matrixPanel = el('div', { className: 'panel' },
      el('div', { className: 'panel-head' },
        el('div', null,
          el('h2', { className: 'panel-title' }, 'Hardware fleet matrix'),
          el('p', { className: 'panel-note' }, 'Four-line device availability')
        ),
        el('button', {
          type: 'button',
          className: 'btn btn-outline btn-xs',
          onClick: () => onNavigate?.('fleet')
        }, 'Open fleet')
      ),
      el('div', { className: 'fleet-matrix' },
        fleetLineCard('ESP32 LoRa32 Valve Controllers',
          esp.online > 0 ? statusBadge('Online', 'ok') : statusBadge(esp.total > 0 ? 'Standby' : 'None registered', esp.total > 0 ? 'warn' : 'neutral'),
          [
            `Total ${fmtInt(esp.total)}`,
            `Online ${fmtInt(esp.online)}`,
            `Unassigned ${fmtInt(esp.unassigned)}`,
            `Blocked ${fmtInt(esp.blocked)}`
          ]
        ),
        fleetLineCard('AS7265x Leaf Spectroscopes',
          spec.staleCalibration > 0 ? statusBadge('Calibration due', 'warn') : statusBadge(spec.total > 0 ? 'Calibrated' : 'No units', spec.total > 0 ? 'ok' : 'neutral'),
          [
            `Units ${fmtInt(spec.total)}`,
            `Stale cal ${fmtInt(spec.staleCalibration)}`,
            `APK installs ${fmtInt(kpis.totalDownloads)}`
          ]
        ),
        fleetLineCard('LABART 8-in-1 Soil Probes',
          statusBadge(soil.total > 0 ? 'Reporting' : 'No probes', soil.total > 0 ? 'ok' : 'neutral'),
          [`Units ${fmtInt(soil.total)}`, `Soil scans ${fmtInt(kpis.totalSoilScans)}`]
        ),
        fleetLineCard('Canopy Microclimate Stations',
          statusBadge(wx.total > 0 ? 'Active' : 'No stations', wx.total > 0 ? 'ok' : 'neutral'),
          [`Stations ${fmtInt(wx.total)}`, `App events ${fmtInt(kpis.appEventsCount)}`]
        )
      )
    );

    container.appendChild(el('div', { className: 'grid-asymmetric' }, chartPanel, matrixPanel));

    // 3. Secondary 2-col Grid: Live Activity & Incidents + Recent App Events
    const feedItems = [];
    for (const evt of state.liveFeed.slice(0, 12)) {
      feedItems.push({
        title: `SSE · ${evt.type}`,
        detail: summarizeSsePayload(evt.type, evt.payload),
        ts: evt.receivedAt,
        tone: evt.type === 'safety_incident' ? 'critical' : evt.type === 'valve_ack' ? 'ok' : 'neutral'
      });
    }
    for (const inc of (res.recentIncidents || [])) {
      feedItems.push({
        title: `${inc.severity || 'WARN'} · ${inc.type || 'Safety incident'}`,
        detail: inc.message || `${inc.farmId || ''} ${inc.plotId || ''}`,
        ts: inc.createdAt,
        tone: ['critical', 'p1', 'high'].includes(String(inc.severity || '').toLowerCase()) ? 'critical' : 'warn'
      });
    }

    const feedPanel = el('div', { className: 'panel' },
      el('div', { className: 'panel-head' },
        el('div', null,
          el('h2', { className: 'panel-title' }, 'Live stream & safety incidents'),
          el('p', { className: 'panel-note' }, 'Real-time SSE dispatches and recent safety events')
        ),
        el('button', {
          type: 'button',
          className: 'btn btn-outline btn-xs',
          onClick: () => onNavigate?.('safety')
        }, 'Safety console')
      ),
      feedItems.length
        ? el('div', { className: 'feed-list' },
            feedItems.slice(0, 15).map(item =>
              el('div', { className: 'feed-item' },
                el('div', { className: 'feed-item-body' },
                  el('div', { className: 'feed-item-title' }, statusBadge(item.title, item.tone)),
                  el('div', { className: 'panel-note' }, item.detail)
                ),
                el('span', { className: 'mono-meta' }, fmtRelativeAge(item.ts))
              )
            )
          )
        : emptyBox('No live incidents in buffer', 'Valve acknowledgments, device registrations, and safety alerts stream here automatically.')
    );

    const events = res.recentAppEvents || [];
    const breakdownEntries = Object.entries(res.appEventsBreakdown || {});
    const eventsPanel = el('div', { className: 'panel' },
      el('div', { className: 'panel-head' },
        el('div', null,
          el('h2', { className: 'panel-title' }, 'Recent client app events'),
          el('p', { className: 'panel-note' }, 'Sign-ins, registrations, and sync checkpoints from Android & web')
        ),
        breakdownEntries.length
          ? el('div', { className: 'panel-actions' },
              breakdownEntries.slice(0, 4).map(([k, v]) =>
                el('span', { className: 'badge-quiet' }, `${k}: ${fmtInt(v)}`)
              )
            )
          : null
      ),
      events.length
        ? el('div', { className: 'feed-list' },
            events.map(ev =>
              el('div', { className: 'feed-item' },
                el('div', { className: 'feed-item-body' },
                  el('div', { className: 'feed-item-title mono' }, ev.eventType || 'event'),
                  el('div', { className: 'mono-meta' }, ev.email || ev.uid || 'Anonymous client')
                ),
                el('span', { className: 'mono-meta' }, fmtRelativeAge(ev.clientTimestamp || ev.createdAt || ev.timestamp))
              )
            )
          )
        : emptyBox('0 app events logged yet', 'Events appear automatically after mobile or web clients sign in or log telemetry.')
    );

    container.appendChild(el('div', { className: 'grid-2' }, feedPanel, eventsPanel));
  } catch (err) {
    clear(container);
    container.appendChild(errorBox(`Failed to load Command Overview: ${err.message}`, () => renderOverviewSection(container, { onNavigate })));
  }
}

function kpiCell(label, value, meta) {
  return el('div', { className: 'kpi-cell' },
    el('div', { className: 'kpi-label' }, label),
    el('div', { className: 'kpi-value' }, String(value ?? '0')),
    el('div', { className: 'kpi-meta' }, meta)
  );
}

function fleetLineCard(name, badge, metrics) {
  return el('div', { className: 'fleet-line-card' },
    el('div', { className: 'fleet-line-top' },
      el('span', { className: 'fleet-line-name' }, name),
      badge
    ),
    el('div', { className: 'fleet-line-metrics' },
      metrics.map(m => el('span', null, m))
    )
  );
}

function summarizeSsePayload(type, payload) {
  if (!payload || typeof payload !== 'object') return String(payload ?? '');
  if (type === 'valve_ack') return `${payload.farmId || ''}/${payload.plotId || ''} · desired ${payload.desiredState || '?'} / hw ${payload.hardwareState || payload.state || '?'}`;
  if (type === 'safety_incident') return payload.message || `${payload.type || 'Incident'} (${payload.severity || 'WARN'})`;
  if (type === 'device_event') return `${payload.deviceId || ''} · ${payload.action || payload.status || 'updated'}`;
  if (type === 'audit_event') return `${payload.action || ''} by ${payload.actor || 'system'}`;
  if (type === 'ticket_event') return `${payload.subject || payload.id || 'Ticket'} (${payload.status || ''})`;
  if (type === 'metrics_invalidate') return `${payload.scope || 'global'} · ${payload.reason || 'state updated'}`;
  return JSON.stringify(payload);
}
