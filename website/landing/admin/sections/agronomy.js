/**
 * Section 6: Spectroscopy & AI Synergy
 */
import { createBulkTable } from '../bulkActions.js';
import { apiRequest, downloadCsv, triggerJsonDownload } from '../api.js';
import {
  el, clear, fmtInt, fmtNum, fmtDate, fmtRelativeAge,
  statusBadge, buildTabGroup, createSortableTable, createActionMenu,
  openFormModal, closeDialog, openDrawer, showToast, errorBox, renderPaginationBar, createPager, skeletonPanel, skeletonLines
} from '../dom.js';
import { renderSpectrumVisualizer } from '../charts.js';
import { state, refreshFarmsCache } from '../state.js';

export async function renderAgronomySection(container) {
  clear(container);
  await refreshFarmsCache();

  const tabs = buildTabGroup({
    label: 'Spectroscopy and AI synergy views',
    activeId: state.subTabs.agronomy || 'spectral',
    tabs: [
      { id: 'spectral', label: 'Leaf Scan Explorer' },
      { id: 'soil', label: 'Soil Telemetry' },
      { id: 'calibration', label: 'Calibration & Drift Audit' },
      { id: 'recommendations', label: 'AI Recommendations' }
    ],
    onChange: (id) => {
      state.subTabs.agronomy = id;
      loadActiveTab(id);
    }
  });
  container.appendChild(tabs.root);

  async function loadActiveTab(id) {
    const panel = tabs.getPanel(id);
    if (!panel) return;
    if (id === 'spectral') await renderSpectralTab(panel);
    if (id === 'soil') await renderSoilTab(panel);
    if (id === 'calibration') await renderCalibrationTab(panel);
    if (id === 'recommendations') await renderRecommendationsTab(panel);
  }

  await loadActiveTab(state.subTabs.agronomy || 'spectral');
}

/* --------------------------------------------------------------------------
   Sub-tab 1: Leaf Scan Explorer
   -------------------------------------------------------------------------- */
async function renderSpectralTab(panel) {
  clear(panel);
  const searchIn = el('input', { type: 'search', placeholder: 'Search scan ID, crop, or plant', 'aria-label': 'Search spectral scans' });
  const farmFilter = el('select', { 'aria-label': 'Filter scans by farm' },
    el('option', { value: '' }, 'All farms'),
    state.farms.map(f => el('option', { value: f.id, selected: state.scopeFarmId === f.id }, `${f.name} (${f.id})`))
  );
  const urgencyFilter = el('select', { 'aria-label': 'Filter scans by urgency' },
    el('option', { value: '' }, 'All urgency levels'),
    el('option', { value: 'CRITICAL' }, 'CRITICAL'),
    el('option', { value: 'MODERATE_STRESS' }, 'MODERATE_STRESS'),
    el('option', { value: 'ADEQUATE' }, 'ADEQUATE'),
    el('option', { value: 'SATURATED' }, 'SATURATED')
  );
  const sourceFilter = el('select', { 'aria-label': 'Filter scans by source' },
    el('option', { value: '' }, 'All sources'),
    el('option', { value: 'BLUETOOTH_BLE' }, 'BLUETOOTH_BLE'),
    el('option', { value: 'USB_TYPE_C' }, 'USB_TYPE_C'),
    el('option', { value: 'WIFI_CLOUD' }, 'WIFI_CLOUD'),
    el('option', { value: 'SIMULATED' }, 'SIMULATED')
  );

  const tableMount = el('div');
  const footerMount = el('div', { className: 'table-footer' });

  let loaded = [];
  let page = 0;
  let pageSize = 10;

  panel.appendChild(el('div', { className: 'panel' },
    el('div', { className: 'panel-head' },
      el('div', null,
        el('h2', { className: 'panel-title' }, 'AS7265x VIS-NIR Leaf Scan Explorer'),
        el('p', { className: 'panel-note' }, 'Select Spectrum on any scan to examine its 76-band optical reflectance curve (350–1100 nm).')
      ),
      el('div', { className: 'panel-actions' },
        el('button', {
          type: 'button',
          className: 'btn btn-outline btn-sm',
          onClick: () => downloadCsv('/api/admin/scans/spectral', {
            farmId: farmFilter.value,
            urgency: urgencyFilter.value,
            source: sourceFilter.value,
            search: searchIn.value.trim(),
            limit: 1000
          }, 'agrispectra_spectral_scans')
        }, 'Export CSV'),
        el('button', {
          type: 'button',
          className: 'btn btn-outline btn-sm',
          onClick: () => triggerJsonDownload(loaded, 'agrispectra_spectral_scans')
        }, 'Export JSON')
      )
    ),
    el('div', { className: 'filter-bar' },
      el('search', null, searchIn),
      farmFilter,
      urgencyFilter,
      sourceFilter
    ),
    tableMount,
    footerMount
  ));

  const tableObj = createBulkTable({
    bulk: {
      resource: 'spectral_scans',
      noun: ['scan', 'scans'],
      keyOf: (s) => ({ id: s.scanId || s.id, farmId: s.farmId || undefined }),
      onDone: () => reload(false)
    },
    caption: 'Leaf spectroscopy scans from Firestore',
    columns: [
      { label: 'Scan ID', type: 'text' },
      { label: 'Farm / plot', type: 'text' },
      { label: 'Crop', type: 'text' },
      { label: 'Vitality', type: 'number', numeric: true },
      { label: 'NDVI / NDRE / LWI', type: 'number', numeric: true },
      { label: 'Urgency', type: 'text' },
      { label: 'Source', type: 'text' },
      { label: 'Scanned', type: 'date' },
      { label: 'Inspect', sortable: false }
    ],
    emptyTitle: '0 spectral scans recorded yet',
    emptyDesc: 'Handheld AS7265x scans synced from the mobile app appear here automatically.'
  });
  tableMount.appendChild(tableObj.region);

  async function reload(reset = true) {
    if (reset) {
      page = 0;
    }
    try {
      const res = await apiRequest('/api/admin/scans/spectral', {
        query: {
          farmId: farmFilter.value,
          urgency: urgencyFilter.value,
          source: sourceFilter.value,
          search: searchIn.value.trim(),
          limit: pageSize,
          offset: page * pageSize
        }
      });
      if (tableObj.region.parentElement !== tableMount) {
        tableMount.replaceChildren(tableObj.region);
      }
      const items = res.scans || [];
      loaded = items;

      tableObj.setRows(items.map((s) => {
        const sid = s.scanId || s.id;
        const vit = s.vitalityScore ?? s.chemometrics?.vitalityScore;
        const ndvi = s.ndvi ?? s.chemometrics?.ndvi;
        const ndre = s.ndre ?? s.chemometrics?.ndre;
        const lwi = s.lwi ?? s.chemometrics?.leafWaterIndex;
        const urg = s.urgency || s.chemometrics?.irrigationUrgency || null;
        const ts = s.scannedAt || s.timestamp || s.syncedAt;
        return el('tr', null,
          el('th', { scope: 'row', className: 'mono' }, sid),
          el('td', { className: 'mono' }, `${s.farmId || '—'} / ${s.plotId || '—'}`),
          el('td', null, s.crop || s.plantName || '—'),
          el('td', { className: 'num mono', dataset: { value: String(vit ?? -1) } }, vit != null ? `${fmtNum(vit, 0)}/100` : '—'),
          el('td', { className: 'num mono', dataset: { value: String(ndvi ?? -1) } },
            `${ndvi != null ? fmtNum(ndvi, 3) : '—'} / ${ndre != null ? fmtNum(ndre, 3) : '—'} / ${lwi != null ? fmtNum(lwi, 2) : '—'}`
          ),
          el('td', null, urg ? statusBadge(urg, urg === 'CRITICAL' ? 'critical' : urg === 'MODERATE_STRESS' ? 'warn' : 'ok') : el('span', { className: 'mono-meta' }, '—')),
          el('td', { className: 'mono' }, s.source || '—'),
          el('td', { className: 'mono', dataset: { value: String(ts ? new Date(ts).getTime() : 0) } }, fmtDate(ts)),
          el('td', null,
            el('button', {
              type: 'button',
              className: 'btn btn-outline btn-xs',
              onClick: () => openScanInspector(sid, s.farmId)
            }, 'Spectrum')
          )
        );
      }), items);

      const total = res.total ?? items.length;
      renderPaginationBar(footerMount, {
        page,
        pageSize,
        itemCount: items.length,
        total,
        hasMore: Boolean(res.hasMore),
        itemLabel: 'scans',
        onPageChange: (nextPage) => {
          page = nextPage;
          reload(false);
        },
        onPageSizeChange: (nextSize) => {
          pageSize = nextSize;
          page = 0;
          reload(false);
        }
      });
    } catch (err) {
      clear(footerMount);
      clear(tableMount);
      tableMount.appendChild(errorBox(`Failed to load spectral scans: ${err.message}`, () => reload(false)));
    }
  }

  let debounce = null;
  searchIn.addEventListener('input', () => {
    clearTimeout(debounce);
    debounce = setTimeout(() => reload(true), 280);
  });
  farmFilter.addEventListener('change', () => reload(true));
  urgencyFilter.addEventListener('change', () => reload(true));
  sourceFilter.addEventListener('change', () => reload(true));

  await reload(true);
}

export async function openScanInspector(scanId, farmId = '') {
  const bodyMount = el('div', { className: 'stack-form', role: 'status', 'aria-label': 'Loading spectral telemetry' }, skeletonPanel({ chart: true }), skeletonLines(4));
  openDrawer({
    eyebrow: 'AS7265x Spectral Detail',
    title: scanId,
    bodyNode: bodyMount
  });

  try {
    const res = await apiRequest(`/api/admin/scans/spectral/${encodeURIComponent(scanId)}`, {
      query: { farmId: farmId || state.scopeFarmId }
    });
    const scan = res.scan || {};
    clear(bodyMount);

    const chartMount = el('div');
    renderSpectrumVisualizer(chartMount, {
      reflectance76: scan.reflectance76 || [],
      raw18Ch: scan.raw18Ch || []
    });

    const cal = scan.calibrationRef || {};
    const pr = scan.pathogenRisk;
    const prObj = pr && typeof pr === 'object' ? pr : {};
    const prLabel = !pr
      ? '—'
      : (typeof pr === 'string'
        ? pr
        : (prObj.pathogen || prObj.disease || (prObj.detected === true ? 'Detected' : prObj.detected === false ? 'None detected' : '—')));
    const env = scan.envSnapshot || {};
    const calTs = cal.calibratedAt || cal.calibrationTimestamp;
    const tempC = env.temperatureCelsius ?? env.temperatureC ?? env.tempC;
    const rhPct = env.relativeHumidityPercent ?? env.humidityPercent ?? env.humidity;

    bodyMount.appendChild(el('div', { className: 'kv-grid' },
      kv('Farm / plot', `${scan.farmId || '—'} / ${scan.plotId || '—'}`, true),
      kv('Crop', scan.crop || '—'),
      kv('Vitality score', scan.vitalityScore != null ? `${fmtNum(scan.vitalityScore, 0)} / 100` : '—', true),
      kv('Urgency', scan.urgency || '—'),
      kv('NDVI / NDRE', `${fmtNum(scan.ndvi, 3)} / ${fmtNum(scan.ndre, 3)}`, true),
      kv('WBI / LWI', `${fmtNum(scan.wbi, 3)} / ${fmtNum(scan.lwi, 3)}`, true),
      kv('CIre / PRI', `${fmtNum(scan.cire, 3)} / ${fmtNum(scan.pri, 3)}`, true),
      kv('Urea prescription', scan.ureaKgPerHa != null ? `${fmtNum(scan.ureaKgPerHa, 1)} kg/ha` : '—', true),
      kv('Device / firmware', `${scan.deviceSerial || '—'} · ${scan.firmwareVersion || '—'}`, true),
      kv('Scanned at', fmtDate(scan.scannedAt), true)
    ));

    bodyMount.appendChild(el('div', { className: 'panel', style: 'margin-bottom:0;' },
      el('h2', { className: 'panel-title', style: 'margin-bottom:10px;' }, 'VIS-NIR reflectance spectrum (350–1100 nm)'),
      chartMount
    ));

    bodyMount.appendChild(el('div', { className: 'kv-grid', style: 'margin-bottom:0;' },
      kv('Pathogen risk', prLabel),
      kv('Pathogen confidence', prObj.confidence != null ? `${fmtNum(prObj.confidence, 0)}%` : '—', true),
      kv('PTFE calibration ref', calTs ? fmtDate(calTs) : '—', true),
      kv('Drift / dark current', `${cal.driftScore != null ? fmtNum(cal.driftScore, 4) : '—'} / ${cal.darkCurrent ?? '—'}`, true),
      kv('Ambient temp / RH', `${tempC != null ? `${fmtNum(tempC, 1)} °C` : '—'} · ${rhPct != null ? `${fmtNum(rhPct, 1)}%` : '—'}`, true),
      kv('Source link', scan.source || '—', true)
    ));
  } catch (err) {
    clear(bodyMount);
    bodyMount.appendChild(errorBox(`Failed to load scan details: ${err.message}`, () => openScanInspector(scanId, farmId)));
  }
}

/* --------------------------------------------------------------------------
   Sub-tab 2: Soil Telemetry
   -------------------------------------------------------------------------- */
async function renderSoilTab(panel) {
  clear(panel);
  const tableMount = el('div');
  const footerMount = el('div', { className: 'table-footer' });

  panel.appendChild(el('div', { className: 'panel' },
    el('div', { className: 'panel-head' },
      el('div', null,
        el('h2', { className: 'panel-title' }, 'LABART 8-in-1 Soil Telemetry Scans'),
        el('p', { className: 'panel-note' }, 'Volumetric water content, EC salinity, pH, and NPK sensor snapshots')
      ),
      el('button', { type: 'button', className: 'btn btn-outline btn-sm', onClick: () => reload(true) }, 'Refresh')
    ),
    tableMount,
    footerMount
  ));

  const tableObj = createBulkTable({
    bulk: {
      resource: 'soil_scans',
      noun: ['soil scan', 'soil scans'],
      keyOf: (s) => ({ id: s.id }),
      onDone: () => reload(false)
    },
    caption: 'Soil probe measurements',
    columns: [
      { label: 'Scan ID', type: 'text' },
      { label: 'Farm / plot', type: 'text' },
      { label: 'Moisture VWC', type: 'number', numeric: true },
      { label: 'Temp / pH', type: 'number', numeric: true },
      { label: 'EC (µS/cm)', type: 'number', numeric: true },
      { label: 'N / P / K (mg/kg)', type: 'text' },
      { label: 'Source', type: 'text' },
      { label: 'Timestamp', type: 'date' }
    ],
    emptyTitle: '0 soil scans recorded yet',
    emptyDesc: 'Modbus 8-in-1 soil scans appear here after USB-C, BLE, or Wi-Fi ingestion.'
  });
  tableMount.appendChild(tableObj.region);

  let page = 0;
  let pageSize = 10;

  async function reload(reset = true) {
    if (reset) {
      page = 0;
    }
    try {
      const res = await apiRequest('/api/admin/scans/soil', {
        query: { farmId: state.scopeFarmId, limit: pageSize, offset: page * pageSize }
      });
      if (tableObj.region.parentElement !== tableMount) {
        tableMount.replaceChildren(tableObj.region);
      }
      const items = res.scans || [];

      tableObj.setRows(items.map((s) => el('tr', null,
        el('th', { scope: 'row', className: 'mono' }, s.id),
        el('td', { className: 'mono' }, `${s.farmId || '—'} / ${s.plotId || '—'}`),
        el('td', { className: 'num mono', dataset: { value: String(s.moistureVwc || 0) } }, s.moistureVwc != null ? `${fmtNum(s.moistureVwc, 1)}%` : '—'),
        el('td', { className: 'num mono', dataset: { value: String(s.soilTempC || 0) } }, `${s.soilTempC != null ? `${fmtNum(s.soilTempC, 1)} °C` : '—'} · pH ${s.ph != null ? fmtNum(s.ph, 1) : '—'}`),
        el('td', { className: 'num mono', dataset: { value: String(s.ecUsCm || 0) } }, fmtInt(s.ecUsCm)),
        el('td', { className: 'mono' }, `${fmtInt(s.nitrogen)} / ${fmtInt(s.phosphorus)} / ${fmtInt(s.potassium)}`),
        el('td', { className: 'mono' }, s.source || '—'),
        el('td', { className: 'mono', dataset: { value: String(s.timestamp ? new Date(s.timestamp).getTime() : 0) } }, fmtDate(s.timestamp))
      )), items);

      const total = res.total ?? items.length;
      renderPaginationBar(footerMount, {
        page,
        pageSize,
        itemCount: items.length,
        total,
        hasMore: Boolean(res.hasMore),
        itemLabel: 'soil scans',
        onPageChange: (nextPage) => {
          page = nextPage;
          reload(false);
        },
        onPageSizeChange: (nextSize) => {
          pageSize = nextSize;
          page = 0;
          reload(false);
        }
      });
    } catch (err) {
      clear(footerMount);
      clear(tableMount);
      tableMount.appendChild(errorBox(`Failed to load soil scans: ${err.message}`, () => reload(false)));
    }
  }

  await reload(true);
}

/* --------------------------------------------------------------------------
   Sub-tab 3: Calibration & Drift Audit
   -------------------------------------------------------------------------- */
async function renderCalibrationTab(panel) {
  clear(panel);
  const tableMount = el('div');
  panel.appendChild(el('div', { className: 'panel' },
    el('div', { className: 'panel-head' },
      el('div', null,
        el('h2', { className: 'panel-title' }, 'Optical Calibration & Drift Audit'),
        el('p', { className: 'panel-note' }, 'Monitors 99% PTFE white-reference age and detector saturation across AS7265x spectrometers.')
      ),
      el('button', { type: 'button', className: 'btn btn-outline btn-sm', onClick: loadCal }, 'Refresh audit')
    ),
    tableMount
  ));

  const tableObj = createSortableTable({
    caption: 'Spectrometer calibration health audit',
    columns: [
      { label: 'Device serial', type: 'text' },
      { label: 'Model & firmware', type: 'text' },
      { label: 'Total scans', type: 'number', numeric: true },
      { label: 'Last calibrated', type: 'date' },
      { label: 'Age (days)', type: 'number', numeric: true },
      { label: 'Saturated scans', type: 'number', numeric: true },
      { label: 'Calibration status', type: 'text' }
    ],
    emptyTitle: 'No calibration audit records yet',
    emptyDesc: 'Calibration drift metrics are aggregated as optical leaf scans include calibrationRef metadata.'
  });
  tableMount.appendChild(tableObj.region);

  async function loadCal() {
    try {
      const res = await apiRequest('/api/admin/calibration-health', {
        query: { farmId: state.scopeFarmId }
      });
      if (tableObj.region.parentElement !== tableMount) {
        tableMount.replaceChildren(tableObj.region);
      }
      const devs = res.devices || [];
      tableObj.setRows(devs.map((d) => el('tr', null,
        el('th', { scope: 'row', className: 'mono' }, d.deviceSerial || '—'),
        el('td', null, `${d.model || 'AS7265x'} · ${d.firmwareVersion || '—'}`),
        el('td', { className: 'num mono', dataset: { value: String(d.totalScans || 0) } }, fmtInt(d.totalScans)),
        el('td', { className: 'mono', dataset: { value: String(d.lastCalibratedAt ? new Date(d.lastCalibratedAt).getTime() : 0) } }, fmtDate(d.lastCalibratedAt)),
        el('td', { className: 'num mono', dataset: { value: String(d.ageDays ?? -1) } }, d.ageDays != null ? fmtNum(d.ageDays, 1) : '—'),
        el('td', { className: 'num mono', dataset: { value: String(d.saturatedCount || 0) } }, fmtInt(d.saturatedCount)),
        el('td', null, statusBadge(d.status || 'unknown'))
      )), devs);
    } catch (err) {
      clear(tableMount);
      tableMount.appendChild(errorBox(`Failed to load calibration health: ${err.message}`, loadCal));
    }
  }

  await loadCal();
}

/* --------------------------------------------------------------------------
   Sub-tab 4: AI Recommendations Governance
   -------------------------------------------------------------------------- */
async function renderRecommendationsTab(panel) {
  clear(panel);
  const statusSelect = el('select', { 'aria-label': 'Filter recommendations by status' },
    el('option', { value: '' }, 'All statuses'),
    el('option', { value: 'PENDING' }, 'PENDING'),
    el('option', { value: 'APPROVED' }, 'APPROVED'),
    el('option', { value: 'EXECUTED' }, 'EXECUTED'),
    el('option', { value: 'DISMISSED' }, 'DISMISSED')
  );
  const tableMount = el('div');
  const recsPager = createPager({ itemLabel: 'recommendations', onChange: () => loadRecs() });

  panel.appendChild(el('div', { className: 'panel' },
    el('div', { className: 'filter-bar' },
      statusSelect,
      el('button', { type: 'button', className: 'btn btn-outline btn-sm', onClick: () => loadRecs() }, 'Refresh directives')
    ),
    tableMount,
    recsPager.footer
  ));

  const tableObj = createBulkTable({
    bulk: {
      resource: 'recommendations',
      noun: ['recommendation', 'recommendations'],
      keyOf: (r) => ({ id: r.id, farmId: r.farmId }),
      editFields: [{ key: 'status', label: 'Decision', options: [['APPROVED', 'Approve (no valve run)'], ['DISMISSED', 'Dismiss']] }],
      onDone: () => loadRecs()
    },
    caption: 'Closed-loop AI irrigation and fertigation recommendations',
    columns: [
      { label: 'Farm / plot', type: 'text' },
      { label: 'Crop', type: 'text' },
      { label: 'Urgency & status', type: 'text' },
      { label: 'Trigger rationale', type: 'text' },
      { label: 'Proposal', type: 'text' },
      { label: 'Created', type: 'date' },
      { label: 'Governance', sortable: false }
    ],
    emptyTitle: 'No AI recommendations pending',
    emptyDesc: 'Closed-loop diagnostics appear here when spectroscopy, soil probes, or weather thresholds trigger.'
  });
  tableMount.appendChild(tableObj.region);

  async function loadRecs() {
    try {
      const res = await apiRequest('/api/admin/recommendations', {
        query: { farmId: state.scopeFarmId, status: statusSelect.value, ...recsPager.query() }
      });
      if (tableObj.region.parentElement !== tableMount) {
        tableMount.replaceChildren(tableObj.region);
      }
      const list = res.recommendations || [];
      tableObj.setRows(list.map((r) => {
        const isPending = String(r.status || 'PENDING').toUpperCase() === 'PENDING';
        return el('tr', null,
          el('th', { scope: 'row', className: 'mono' }, `${r.farmId || '—'} / ${r.plotId || '—'}`),
          el('td', null, r.crop || '—'),
          el('td', null,
            statusBadge(r.status || 'PENDING'),
            r.urgency ? el('div', { className: 'mono-meta' }, r.urgency) : null
          ),
          el('td', null, el('span', { className: 'cell-truncate', title: r.triggerReason || '' }, r.triggerReason || '—')),
          el('td', { className: 'mono' },
            `${r.proposedDurationMin != null ? `${fmtInt(r.proposedDurationMin)} min` : '—'} · ${r.estimatedLiters != null ? `${fmtInt(r.estimatedLiters)} L` : '—'}${r.nitrogenKgHa ? ` · ${fmtNum(r.nitrogenKgHa, 1)} kg/ha N` : ''}`
          ),
          el('td', { className: 'mono', dataset: { value: String(r.createdAt ? new Date(r.createdAt).getTime() : 0) } }, fmtRelativeAge(r.createdAt)),
          el('td', null,
            isPending
              ? el('div', { className: 'cell-actions' },
                  createActionMenu([
                    { label: 'Approve & execute', onClick: () => openResolveRecModal(r, 'approve', loadRecs) },
                    { label: 'Dismiss', onClick: () => openResolveRecModal(r, 'dismiss', loadRecs) }
                  ])
                )
              : el('span', { className: 'mono-meta' }, r.resolutionNote || fmtRelativeAge(r.resolvedAt))
          )
        );
      }), list);
      recsPager.render(res, list.length);
    } catch (err) {
      recsPager.clear();
      clear(tableMount);
      tableMount.appendChild(errorBox(`Failed to load AI recommendations: ${err.message}`, () => loadRecs()));
    }
  }

  statusSelect.addEventListener('change', () => { recsPager.reset(); loadRecs(); });
  await loadRecs();
}

function openResolveRecModal(rec, action, onDone) {
  const errBox = el('div', { className: 'inline-alert', role: 'alert', hidden: true });
  const noteIn = el('input', { type: 'text', id: 'recResolveNote', placeholder: action === 'approve' ? 'Approved by superadmin' : 'Deferred pending manual check' });
  const execCb = el('input', { type: 'checkbox', checked: action === 'approve' });
  const submitBtn = el('button', {
    type: 'submit',
    className: action === 'approve' ? 'btn btn-primary' : 'btn btn-outline'
  }, action === 'approve' ? 'Approve recommendation' : 'Dismiss recommendation');

  const form = el('form', { className: 'stack-form' },
    el('p', null, `${rec.farmId}/${rec.plotId} (${rec.crop || '—'}): ${rec.triggerReason || ''}`),
    action === 'approve'
      ? el('label', { className: 'checkbox-row' }, execCb, el('span', null, `Execute valve actuation (${rec.proposedDurationMin || 20} min) immediately`))
      : null,
    el('div', { className: 'field' }, el('label', { for: 'recResolveNote' }, 'Resolution note'), noteIn),
    errBox,
    el('div', { className: 'modal-footer' },
      el('button', { type: 'button', className: 'btn btn-outline', onClick: () => closeDialog('formModalDialog') }, 'Cancel'),
      submitBtn
    )
  );

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errBox.hidden = true;
    submitBtn.disabled = true;
    try {
      await apiRequest(`/api/admin/recommendations/${encodeURIComponent(rec.id)}/resolve`, {
        method: 'POST',
        body: {
          farmId: rec.farmId,
          action,
          note: noteIn.value.trim() || undefined,
          executeValve: action === 'approve' ? execCb.checked : false
        }
      });
      closeDialog('formModalDialog');
      showToast(`Recommendation ${rec.id} ${action === 'approve' ? 'approved' : 'dismissed'}`, 'ok');
      onDone();
    } catch (err) {
      errBox.textContent = err.message;
      errBox.hidden = false;
    } finally {
      submitBtn.disabled = false;
    }
  });

  openFormModal({ title: action === 'approve' ? 'Approve AI directive' : 'Dismiss AI directive', bodyNode: form });
}

function kv(label, val, mono = false) {
  return el('div', { className: 'kv-item' },
    el('span', { className: 'kv-label' }, label),
    el('span', { className: mono ? 'kv-val mono' : 'kv-val' }, String(val ?? '—'))
  );
}
