/**
 * Section 5: Irrigation & Water Ledger
 */
import { createBulkTable } from '../bulkActions.js';
import { apiRequest, downloadCsv, triggerJsonDownload } from '../api.js';
import {
  el, clear, fmtInt, fmtNum, fmtLiters, fmtDate, fmtRelativeAge,
  statusBadge, buildTabGroup, createActionMenu,
  openFormModal, closeDialog, showToast, errorBox, emptyBox, renderPaginationBar, createPager, skeletonCards
} from '../dom.js';
import { renderHorizontalBars, renderOverviewTimeSeries } from '../charts.js';
import { state, refreshFarmsCache } from '../state.js';

export async function renderIrrigationSection(container) {
  clear(container);
  await refreshFarmsCache();

  const tabs = buildTabGroup({
    label: 'Irrigation and water ledger',
    activeId: state.subTabs.irrigation || 'zones',
    tabs: [
      { id: 'zones', label: 'Live Zone Control' },
      { id: 'schedules', label: 'Automated Schedules' },
      { id: 'ledger', label: 'Water Accounting Ledger' }
    ],
    onChange: (id) => {
      state.subTabs.irrigation = id;
      loadActiveTab(id);
    }
  });
  container.appendChild(tabs.root);

  async function loadActiveTab(id) {
    const panel = tabs.getPanel(id);
    if (!panel) return;
    if (id === 'zones') await renderZonesTab(panel);
    if (id === 'schedules') await renderSchedulesTab(panel);
    if (id === 'ledger') await renderLedgerTab(panel);
  }

  await loadActiveTab(state.subTabs.irrigation || 'zones');
}

/* --------------------------------------------------------------------------
   Sub-tab 1: Live Zone Control
   -------------------------------------------------------------------------- */
async function renderZonesTab(panel) {
  clear(panel);
  const farmFilter = el('select', { 'aria-label': 'Filter zones by farm' },
    el('option', { value: '' }, 'All farms'),
    state.farms.map(f => el('option', { value: f.id, selected: state.scopeFarmId === f.id }, `${f.name} (${f.id})`))
  );
  const stateFilter = el('select', { 'aria-label': 'Filter zones by valve state' },
    el('option', { value: '' }, 'All states'),
    el('option', { value: 'OPEN' }, 'OPEN'),
    el('option', { value: 'CLOSED' }, 'CLOSED'),
    el('option', { value: 'FAULT' }, 'FAULT')
  );
  const searchIn = el('input', { type: 'search', placeholder: 'Search zone or crop', 'aria-label': 'Search zones' });
  const gridMount = el('div');
  const zonesPager = createPager({ itemLabel: 'zones', onChange: () => loadZones() });
  const reloadZonesFromFirstPage = () => { zonesPager.reset(); return loadZones(); };

  panel.appendChild(el('div', { className: 'panel' },
    el('div', { className: 'filter-bar' },
      el('search', null, searchIn),
      farmFilter,
      stateFilter,
      el('button', { type: 'button', className: 'btn btn-outline btn-sm', onClick: () => loadZones() }, 'Refresh zones')
    ),
    gridMount,
    zonesPager.footer
  ));

  async function loadZones() {
    clear(gridMount);
    gridMount.appendChild(skeletonCards(6, 'zone-grid'));
    try {
      const res = await apiRequest('/api/admin/fleet', {
        query: {
          farmId: farmFilter.value,
          valveState: stateFilter.value,
          search: searchIn.value.trim(),
          ...zonesPager.query()
        }
      });
      const plots = res.plots || [];
      clear(gridMount);
      zonesPager.render(res, plots.length);
      if (!plots.length) {
        if (zonesPager.page === 0) {
          gridMount.appendChild(emptyBox('No irrigation zones configured', 'Create plots under Farms & Plots to control solenoid valves.'));
        }
        return;
      }

      const grid = el('div', { className: 'zone-grid' });
      for (const p of plots) {
        const v = p.valve || {};
        const desired = v.desiredState || v.state || 'CLOSED';
        const hw = v.hardwareState || '—';
        const soil = p.latestSoil || {};
        const timerLeft = v.timerEnd ? formatCountdown(v.timerEnd) : null;

        grid.appendChild(el('div', { className: 'zone-card' },
          el('div', { className: 'zone-card-head' },
            el('div', null,
              el('div', { className: 'zone-card-title' }, p.name || p.id),
              el('div', { className: 'mono-meta' }, `${p.farmId} · ${p.crop || '—'} (${p.stage || '—'})`)
            ),
            statusBadge(`${v.id || 'Gate'} · ${v.state || 'CLOSED'}`, v.state === 'OPEN' ? 'ok' : v.state === 'FAULT' ? 'critical' : 'neutral')
          ),
          el('div', { className: 'zone-metrics-grid' },
            metricCell('Desired / hardware', `${desired} / ${hw}`),
            metricCell('Soil VWC / target', `${soil.moistureVwc != null ? `${fmtNum(soil.moistureVwc, 1)}%` : '—'} / ${fmtNum(p.targetVwcMin, 0)}–${fmtNum(p.targetVwcMax, 0)}%`),
            metricCell('Delivered / flow', `${fmtLiters(p.totalLitersDelivered)} · ${v.flowRate != null ? `${fmtNum(v.flowRate, 0)} L/h` : '—'}`),
            metricCell('Link / battery', `${v.deviceOnline ? 'Online' : 'Offline'} · ${v.batteryMv != null ? `${v.batteryMv} mV` : '—'}`)
          ),
          timerLeft
            ? el('div', { className: 'mono-meta', style: 'color:var(--ok);' }, `Timer active: ${timerLeft}`)
            : null,
          el('div', { className: 'cell-actions', style: 'justify-content:space-between;' },
            el('span', { className: 'mono-meta' }, `Ack ${fmtRelativeAge(v.lastDeviceAckAt)}`),
            el('button', {
              type: 'button',
              className: v.state === 'OPEN' ? 'btn btn-danger-outline btn-xs' : 'btn btn-primary btn-xs',
              onClick: () => openActuateValveModal(p, loadZones)
            }, 'Actuate valve')
          )
        ));
      }
      gridMount.appendChild(grid);
    } catch (err) {
      clear(gridMount);
      zonesPager.clear();
      gridMount.appendChild(errorBox(`Failed to load zones: ${err.message}`, () => loadZones()));
    }
  }

  let debounce = null;
  searchIn.addEventListener('input', () => {
    clearTimeout(debounce);
    debounce = setTimeout(reloadZonesFromFirstPage, 280);
  });
  farmFilter.addEventListener('change', reloadZonesFromFirstPage);
  stateFilter.addEventListener('change', reloadZonesFromFirstPage);

  await loadZones();
}

function metricCell(label, val) {
  return el('div', { className: 'zone-metric' },
    el('span', null, label),
    el('span', null, val)
  );
}

function openActuateValveModal(plot, onDone) {
  const v = plot.valve || {};
  const soil = plot.latestSoil || {};
  const errBox = el('div', { className: 'inline-alert', role: 'alert', hidden: true });
  const isCurrentlyOpen = v.state === 'OPEN';

  const actionIn = el('select', { id: 'actuateActionIn' },
    el('option', { value: 'OPEN', selected: !isCurrentlyOpen }, 'OPEN (+12V latch pulse)'),
    el('option', { value: 'CLOSE', selected: isCurrentlyOpen }, 'CLOSE (-12V reverse pulse)')
  );
  const durationIn = el('input', { type: 'number', min: '1', max: '240', id: 'actuateDurationIn', value: '20' });
  const reasonIn = el('input', { type: 'text', id: 'actuateReasonIn', placeholder: 'Scheduled soil replenishment or field inspection' });
  const overrideCb = el('input', { type: 'checkbox', id: 'actuateOverrideCb' });

  const warnings = [];
  if (v.deviceOnline === false) warnings.push('Linked ESP32 controller is currently offline on WebSocket (/ws/device) — commands are rejected until it reconnects.');
  if (soil.moistureVwc != null && plot.targetVwcMax != null && Number(soil.moistureVwc) > Number(plot.targetVwcMax)) {
    warnings.push(`Measured soil VWC (${fmtNum(soil.moistureVwc, 1)}%) exceeds target max (${fmtNum(plot.targetVwcMax, 0)}%).`);
  }

  const warnBox = warnings.length
    ? el('div', { className: 'warn-callout' }, el('div', null, warnings.join(' ')))
    : null;

  const submitBtn = el('button', { type: 'submit', className: 'btn btn-primary' }, 'Dispatch valve command');

  const form = el('form', { className: 'stack-form' },
    el('p', { className: 'mono-meta' }, `${plot.farmId} / ${plot.id} · Gate ${v.id || '—'} (currently ${v.state || 'CLOSED'})`),
    warnBox,
    el('div', { className: 'form-grid-2' },
      el('div', { className: 'field' }, el('label', { for: 'actuateActionIn' }, 'Action'), actionIn),
      el('div', { className: 'field' }, el('label', { for: 'actuateDurationIn' }, 'Duration (1–240 min)'), durationIn)
    ),
    el('div', { className: 'field' }, el('label', { for: 'actuateReasonIn' }, 'Operational reason'), reasonIn),
    el('label', { className: 'checkbox-row' }, overrideCb, el('span', null, 'Override hydraulic safety interlock (if active incident exists)')),
    errBox,
    el('div', { className: 'modal-footer' },
      el('button', { type: 'button', className: 'btn btn-outline', onClick: () => closeDialog('formModalDialog') }, 'Cancel'),
      submitBtn
    )
  );

  actionIn.addEventListener('change', () => {
    durationIn.disabled = actionIn.value === 'CLOSE';
  });
  durationIn.disabled = actionIn.value === 'CLOSE';

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errBox.hidden = true;
    submitBtn.disabled = true;
    try {
      const res = await apiRequest(`/api/admin/farms/${encodeURIComponent(plot.farmId)}/plots/${encodeURIComponent(plot.id)}/valve`, {
        method: 'POST',
        body: {
          action: actionIn.value,
          durationMinutes: actionIn.value === 'OPEN' ? Number(durationIn.value) || 20 : undefined,
          reason: reasonIn.value.trim() || undefined,
          overrideInterlock: overrideCb.checked
        }
      });
      closeDialog('formModalDialog');
      showToast(res.interlockWarning || `Valve ${v.id || plot.id} set to ${actionIn.value}`, res.interlockWarning ? 'warn' : 'ok');
      onDone();
    } catch (err) {
      errBox.textContent = err.message;
      errBox.hidden = false;
    } finally {
      submitBtn.disabled = false;
    }
  });

  openFormModal({ title: `Actuate valve · ${plot.name || plot.id}`, bodyNode: form });
}

/* --------------------------------------------------------------------------
   Sub-tab 2: Automated Schedules
   -------------------------------------------------------------------------- */
async function renderSchedulesTab(panel) {
  clear(panel);
  const farmFilter = el('select', { 'aria-label': 'Filter schedules by farm' },
    el('option', { value: '' }, 'All farms'),
    state.farms.map(f => el('option', { value: f.id, selected: state.scopeFarmId === f.id }, `${f.name} (${f.id})`))
  );
  const enabledFilter = el('select', { 'aria-label': 'Filter schedules by enabled status' },
    el('option', { value: '' }, 'All schedules'),
    el('option', { value: 'true' }, 'Enabled'),
    el('option', { value: 'false' }, 'Disabled')
  );
  const tableMount = el('div');
  const schedulesPager = createPager({ itemLabel: 'schedules', onChange: () => loadSchedules() });

  panel.appendChild(el('div', { className: 'panel' },
    el('div', { className: 'filter-bar' },
      farmFilter,
      enabledFilter,
      el('button', { type: 'button', className: 'btn btn-primary btn-sm', onClick: () => openScheduleModal(null, loadSchedules) }, '+ Create schedule')
    ),
    tableMount,
    schedulesPager.footer
  ));

  const tableObj = createBulkTable({
    bulk: {
      resource: 'schedules',
      noun: ['schedule', 'schedules'],
      keyOf: (s) => ({ id: s.id }),
      labelOf: (s) => `${s.name || s.id} (${s.id})`,
      editFields: [{ key: 'enabled', label: 'Status', options: [[true, 'Enabled'], [false, 'Disabled']] }],
      onDone: () => loadSchedules()
    },
    caption: 'Automated irrigation schedules',
    columns: [
      { label: 'Schedule name', type: 'text' },
      { label: 'Farm / plot', type: 'text' },
      { label: 'Days', type: 'text' },
      { label: 'Start & duration', type: 'text' },
      { label: 'VWC threshold', type: 'number', numeric: true },
      { label: 'Status', type: 'text' },
      { label: 'Actions', sortable: false }
    ],
    emptyTitle: 'No automated schedules configured',
    emptyDesc: 'Create a recurring irrigation schedule bound to a farm and plot.'
  });
  tableMount.appendChild(tableObj.region);

  async function loadSchedules() {
    try {
      const res = await apiRequest('/api/admin/schedules', {
        query: { farmId: farmFilter.value, enabled: enabledFilter.value, ...schedulesPager.query() }
      });
      if (tableObj.region.parentElement !== tableMount) {
        tableMount.replaceChildren(tableObj.region);
      }
      const list = res.schedules || [];
      tableObj.setRows(list.map((s) => el('tr', null,
        el('th', { scope: 'row' }, s.name || s.id),
        el('td', { className: 'mono' }, `${s.farmId || '—'} / ${s.plotId || '—'}`),
        el('td', { className: 'mono' }, (s.daysOfWeek || []).join(', ') || 'Daily'),
        el('td', { className: 'mono' }, `${s.startTime || '—'} · ${fmtInt(s.durationMinutes)} min`),
        el('td', { className: 'num', dataset: { value: String(s.moistureThresholdVwc || 0) } }, s.moistureThresholdVwc != null ? `< ${fmtNum(s.moistureThresholdVwc, 0)}%` : '—'),
        el('td', null, statusBadge(s.enabled ? 'Enabled' : 'Disabled', s.enabled ? 'ok' : 'neutral')),
        el('td', null,
          el('div', { className: 'cell-actions' },
            createActionMenu([
              {
                label: s.enabled ? 'Disable' : 'Enable',
                onClick: async () => {
                  try {
                    await apiRequest(`/api/admin/schedules/${encodeURIComponent(s.id)}`, {
                      method: 'PATCH',
                      body: { enabled: !s.enabled }
                    });
                    showToast(`Schedule ${s.name || s.id} ${!s.enabled ? 'enabled' : 'disabled'}`, 'ok');
                    loadSchedules();
                  } catch (err) {
                    showToast(`Schedule update failed: ${err.message}`, 'critical');
                  }
                }
              },
              { label: 'Edit', onClick: () => openScheduleModal(s, loadSchedules) },
              { label: 'Delete', danger: true, onClick: () => confirmDeleteSchedule(s, loadSchedules) }
            ])
          )
        )
      )), list);
      schedulesPager.render(res, list.length);
    } catch (err) {
      schedulesPager.clear();
      clear(tableMount);
      tableMount.appendChild(errorBox(`Failed to load schedules: ${err.message}`, loadSchedules));
    }
  }

  farmFilter.addEventListener('change', () => { schedulesPager.reset(); loadSchedules(); });
  enabledFilter.addEventListener('change', () => { schedulesPager.reset(); loadSchedules(); });
  await loadSchedules();
}

function confirmDeleteSchedule(sched, onDone) {
  const errBox = el('div', { className: 'inline-alert', role: 'alert', hidden: true });
  const btn = el('button', {
    type: 'button',
    className: 'btn btn-danger',
    onClick: async () => {
      errBox.hidden = true;
      btn.disabled = true;
      try {
        await apiRequest(`/api/admin/schedules/${encodeURIComponent(sched.id)}`, { method: 'DELETE' });
        closeDialog('formModalDialog');
        showToast(`Deleted schedule ${sched.name || sched.id}`, 'warn');
        onDone();
      } catch (err) {
        errBox.textContent = err.message;
        errBox.hidden = false;
      } finally {
        btn.disabled = false;
      }
    }
  }, 'Delete schedule');

  openFormModal({
    title: 'Delete irrigation schedule',
    bodyNode: el('div', { className: 'stack-form' },
      el('p', null, `Delete schedule "${sched.name || sched.id}" (${sched.farmId}/${sched.plotId})?`),
      errBox,
      el('div', { className: 'modal-footer' },
        el('button', { type: 'button', className: 'btn btn-outline', autofocus: true, onClick: () => closeDialog('formModalDialog') }, 'Cancel'),
        btn
      )
    )
  });
}

async function openScheduleModal(sched, onDone) {
  const isEdit = Boolean(sched);
  const errBox = el('div', { className: 'inline-alert', role: 'alert', hidden: true });
  if (state.farms.length === 0) {
    openFormModal({
      title: 'Create schedule',
      bodyNode: el('div', { className: 'stack-form' },
        el('p', null, 'Create a farm and plot before creating irrigation schedules.'),
        el('div', { className: 'modal-footer' },
          el('button', { type: 'button', className: 'btn btn-outline', onClick: () => closeDialog('formModalDialog') }, 'Close')
        )
      )
    });
    return;
  }

  const farmIn = el('select', { id: 'schedFarmIn', disabled: isEdit },
    state.farms.map(f => el('option', { value: f.id, selected: (sched?.farmId || state.scopeFarmId || state.farms[0]?.id) === f.id }, `${f.name} (${f.id})`))
  );
  const plotIn = el('select', { id: 'schedPlotIn', disabled: isEdit });
  const nameIn = el('input', { type: 'text', id: 'schedNameIn', required: true, value: sched?.name || '' });
  const startIn = el('input', { type: 'time', id: 'schedStartIn', required: true, value: sched?.startTime || '05:30' });
  const durIn = el('input', { type: 'number', min: '1', max: '240', id: 'schedDurIn', required: true, value: sched?.durationMinutes ?? 20 });
  const vwcIn = el('input', { type: 'number', min: '0', max: '100', step: '0.5', id: 'schedVwcIn', value: sched?.moistureThresholdVwc ?? 24 });
  const enabledCb = el('input', { type: 'checkbox', checked: sched?.enabled !== false });

  const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const activeDays = new Set(sched?.daysOfWeek || ['Mon', 'Wed', 'Fri']);
  const dayInputs = days.map((d) => {
    const cb = el('input', { type: 'checkbox', value: d, checked: activeDays.has(d) });
    return { day: d, cb, pill: el('label', { className: 'day-pill' }, cb, el('span', null, d)) };
  });

  async function loadFarmPlots(fid) {
    clear(plotIn);
    try {
      const res = await apiRequest(`/api/admin/farms/${encodeURIComponent(fid)}/plots`);
      const plots = res.plots || [];
      for (const p of plots) {
        plotIn.appendChild(el('option', { value: p.id, selected: sched?.plotId === p.id }, `${p.name || p.id} (${p.id})`));
      }
      if (!plots.length) plotIn.appendChild(el('option', { value: '' }, 'No plots available'));
    } catch (_) {
      plotIn.appendChild(el('option', { value: '' }, 'Failed to load plots'));
    }
  }
  farmIn.addEventListener('change', () => loadFarmPlots(farmIn.value));

  const saveBtn = el('button', { type: 'submit', className: 'btn btn-primary' }, isEdit ? 'Save schedule' : 'Create schedule');

  const form = el('form', { className: 'stack-form' },
    el('div', { className: 'form-grid-2' },
      el('div', { className: 'field' }, el('label', { for: 'schedFarmIn' }, 'Farm'), farmIn),
      el('div', { className: 'field' }, el('label', { for: 'schedPlotIn' }, 'Plot'), plotIn)
    ),
    el('div', { className: 'field' }, el('label', { for: 'schedNameIn' }, 'Schedule name'), nameIn),
    el('fieldset', { className: 'field-group' },
      el('legend', null, 'Days of week'),
      el('div', { className: 'day-pills' }, dayInputs.map(d => d.pill))
    ),
    el('div', { className: 'form-grid-2' },
      el('div', { className: 'field' }, el('label', { for: 'schedStartIn' }, 'Start time'), startIn),
      el('div', { className: 'field' }, el('label', { for: 'schedDurIn' }, 'Duration (min)'), durIn)
    ),
    el('div', { className: 'field' }, el('label', { for: 'schedVwcIn' }, 'Moisture threshold (% VWC)'), vwcIn),
    el('label', { className: 'checkbox-row' }, enabledCb, el('span', null, 'Schedule enabled')),
    errBox,
    el('div', { className: 'modal-footer' },
      el('button', { type: 'button', className: 'btn btn-outline', onClick: () => closeDialog('formModalDialog') }, 'Cancel'),
      saveBtn
    )
  );

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errBox.hidden = true;
    const cleanName = nameIn.value.trim();
    if (!farmIn.value || !plotIn.value || !cleanName) {
      errBox.textContent = 'Select a farm and plot, and provide a schedule name.';
      errBox.hidden = false;
      return;
    }
    saveBtn.disabled = true;
    try {
      const body = {
        farmId: farmIn.value,
        plotId: plotIn.value,
        name: cleanName,
        daysOfWeek: dayInputs.filter(d => d.cb.checked).map(d => d.day),
        startTime: startIn.value,
        durationMinutes: Number(durIn.value) || 20,
        moistureThresholdVwc: vwcIn.value !== '' ? Number(vwcIn.value) : undefined,
        enabled: enabledCb.checked
      };
      if (isEdit) {
        await apiRequest(`/api/admin/schedules/${encodeURIComponent(sched.id)}`, { method: 'PATCH', body });
      } else {
        await apiRequest('/api/admin/schedules', { method: 'POST', body });
      }
      closeDialog('formModalDialog');
      showToast(isEdit ? `Updated schedule ${body.name}` : `Created schedule ${body.name}`, 'ok');
      onDone();
    } catch (err) {
      errBox.textContent = err.message;
      errBox.hidden = false;
    } finally {
      saveBtn.disabled = false;
    }
  });

  openFormModal({ title: isEdit ? `Edit schedule · ${sched.name}` : 'Create irrigation schedule', bodyNode: form, large: true });
  await loadFarmPlots(farmIn.value);
}

/* --------------------------------------------------------------------------
   Sub-tab 3: Water Accounting Ledger
   -------------------------------------------------------------------------- */
async function renderLedgerTab(panel) {
  clear(panel);
  const summaryMount = el('div', { className: 'grid-2' });
  const actionSelect = el('select', { 'aria-label': 'Filter irrigation logs by action' },
    el('option', { value: '' }, 'All actions'),
    el('option', { value: 'OPEN' }, 'OPEN'),
    el('option', { value: 'CLOSE' }, 'CLOSE'),
    el('option', { value: 'EMERGENCY_SHUTOFF' }, 'EMERGENCY_SHUTOFF')
  );
  const tableMount = el('div');
  const footerMount = el('div', { className: 'table-footer' });

  let loadedLogs = [];
  let page = 0;
  let pageSize = 10;

  panel.appendChild(summaryMount);
  panel.appendChild(el('div', { className: 'panel' },
    el('div', { className: 'panel-head' },
      el('div', null,
        el('h2', { className: 'panel-title' }, 'Append-only irrigation ledger'),
        el('p', { className: 'panel-note' }, 'Immutable water actuation and volume history')
      ),
      el('div', { className: 'panel-actions' },
        actionSelect,
        el('button', {
          type: 'button',
          className: 'btn btn-outline btn-sm',
          onClick: () => downloadCsv('/api/admin/irrigation-logs', { farmId: state.scopeFarmId, action: actionSelect.value, limit: 1000 }, 'agrispectra_irrigation_logs')
        }, 'Export CSV'),
        el('button', {
          type: 'button',
          className: 'btn btn-outline btn-sm',
          onClick: () => triggerJsonDownload(loadedLogs, 'agrispectra_irrigation_logs')
        }, 'Export JSON')
      )
    ),
    tableMount,
    footerMount
  ));

  const tableObj = createBulkTable({
    bulk: {
      resource: 'irrigation_logs',
      noun: ['ledger entry', 'ledger entries'],
      keyOf: (l) => ({ id: l.id, farmId: l.farmId || undefined }),
      deleteNote: 'Deleted entries no longer count toward water accounting totals.',
      onDone: () => loadLogs(false)
    },
    caption: 'Water delivery ledger entries',
    columns: [
      { label: 'Action', type: 'text' },
      { label: 'Farm / plot', type: 'text' },
      { label: 'Duration', type: 'number', numeric: true },
      { label: 'Delivered', type: 'number', numeric: true },
      { label: 'Actor & source', type: 'text' },
      { label: 'Timestamp', type: 'date' }
    ],
    emptyTitle: '0 irrigation ledger entries yet',
    emptyDesc: 'Actuating a valve logs immutable delivery volume and actor context here.'
  });
  tableMount.appendChild(tableObj.region);

  async function loadSummary() {
    clear(summaryMount);
    try {
      const acct = await apiRequest('/api/admin/water-accounting', {
        query: { farmId: state.scopeFarmId, window: state.timeWindow }
      });

      const dailyMount = el('div');
      renderOverviewTimeSeries(dailyMount, {
        waterSeries: (acct.byDay || []).map(d => ({ label: d.date, liters: d.liters })),
        scansSeries: [],
        eventsSeries: (acct.byDay || []).map(d => ({ label: d.date, count: d.sessions })),
        showScans: false,
        showEvents: true,
        waterLabel: 'Water delivered',
        eventsLabel: 'Irrigation sessions',
        eventsTooltipLabel: 'Sessions'
      });

      const byFarmMount = el('div');
      renderHorizontalBars(
        byFarmMount,
        (acct.byFarm || []).map(f => ({ label: `${f.farmName || f.farmId} (${fmtInt(f.sessions)} runs)`, value: f.liters })),
        { emptyTitle: 'No farm water totals', emptyDesc: 'Volume totals appear once irrigation sessions complete.', formatValue: fmtLiters }
      );

      summaryMount.appendChild(
        el('div', { className: 'panel' },
          el('div', { className: 'panel-head' },
            el('div', null,
              el('h2', { className: 'panel-title' }, 'Daily water volume'),
              el('p', { className: 'panel-note' }, `Total: ${fmtLiters(acct.totalLiters)} across ${fmtInt(acct.totalSessions)} sessions`)
            )
          ),
          dailyMount
        )
      );
      summaryMount.appendChild(
        el('div', { className: 'panel' },
          el('div', { className: 'panel-head' },
            el('div', null,
              el('h2', { className: 'panel-title' }, 'Consumption by farm'),
              el('p', { className: 'panel-note' }, 'Ranked hydraulic throughput across tenants')
            )
          ),
          byFarmMount
        )
      );
    } catch (err) {
      summaryMount.appendChild(errorBox(`Failed to load water accounting: ${err.message}`, loadSummary));
    }
  }

  async function loadLogs(reset = true) {
    if (reset) {
      page = 0;
    }
    try {
      const res = await apiRequest('/api/admin/irrigation-logs', {
        query: { farmId: state.scopeFarmId, action: actionSelect.value, limit: pageSize, offset: page * pageSize }
      });
      if (tableObj.region.parentElement !== tableMount) {
        tableMount.replaceChildren(tableObj.region);
      }
      const items = res.logs || [];
      loadedLogs = items;

      tableObj.setRows(items.map((l) => el('tr', null,
        el('td', null, statusBadge(l.action || 'OPEN', l.action === 'EMERGENCY_SHUTOFF' ? 'critical' : l.action === 'OPEN' ? 'ok' : 'neutral')),
        el('td', { className: 'mono' }, `${l.farmId || '—'} / ${l.plotId || '—'}`),
        el('td', { className: 'num', dataset: { value: String(l.durationMinutes || 0) } }, `${fmtNum(l.durationMinutes, 0)} min`),
        el('td', { className: 'num', dataset: { value: String(l.litersDelivered || 0) } }, fmtLiters(l.litersDelivered)),
        el('td', null,
          el('div', { className: 'mono' }, l.actor || '—'),
          el('div', { className: 'mono-meta' }, `${l.source || '—'}${l.reason ? ` · ${l.reason}` : ''}`)
        ),
        el('td', { className: 'mono', dataset: { value: String(l.timestamp ? new Date(l.timestamp).getTime() : 0) } }, fmtDate(l.timestamp))
      )), items);

      const total = res.total ?? items.length;
      renderPaginationBar(footerMount, {
        page,
        pageSize,
        itemCount: items.length,
        total,
        hasMore: Boolean(res.hasMore),
        itemLabel: 'logs',
        onPageChange: (nextPage) => {
          page = nextPage;
          loadLogs(false);
        },
        onPageSizeChange: (nextSize) => {
          pageSize = nextSize;
          page = 0;
          loadLogs(false);
        }
      });
    } catch (err) {
      clear(footerMount);
      clear(tableMount);
      tableMount.appendChild(errorBox(`Failed to load irrigation logs: ${err.message}`, () => loadLogs(false)));
    }
  }

  actionSelect.addEventListener('change', () => loadLogs(true));
  await Promise.all([loadSummary(), loadLogs(true)]);
}

function formatCountdown(iso) {
  const diff = new Date(iso).getTime() - Date.now();
  if (Number.isNaN(diff) || diff <= 0) return null;
  const totalSec = Math.floor(diff / 1000);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${m}m ${String(s).padStart(2, '0')}s remaining`;
}
