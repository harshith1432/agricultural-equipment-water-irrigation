/**
 * Section 3: Farms, Plots & Crop Catalog
 */
import { createBulkTable } from '../bulkActions.js';
import { apiRequest } from '../api.js';
import {
  el, clear, fmtInt, fmtNum, fmtLiters, fmtRelativeAge,
  statusBadge, buildTabGroup, createActionMenu,
  openFormModal, closeDialog, showToast, errorBox, createPager
} from '../dom.js';
import { state, refreshFarmsCache, refreshCropsCache } from '../state.js';

export async function renderFarmsSection(container, { onFarmsChanged } = {}) {
  clear(container);
  await Promise.all([refreshFarmsCache(), refreshCropsCache(state.scopeFarmId)]);

  const tabs = buildTabGroup({
    label: 'Farms and agronomy catalog',
    activeId: state.subTabs.farms || 'directory',
    tabs: [
      { id: 'directory', label: 'Farms Directory' },
      { id: 'plots', label: 'All Plots & Zones' },
      { id: 'crops', label: 'Crop Catalog' }
    ],
    onChange: (id) => {
      state.subTabs.farms = id;
      loadActiveTab(id);
    }
  });
  container.appendChild(tabs.root);

  async function loadActiveTab(tabId) {
    const panel = tabs.getPanel(tabId);
    if (!panel) return;
    if (tabId === 'directory') await renderFarmsDirectory(panel, loadActiveTab, onFarmsChanged);
    if (tabId === 'plots') await renderPlotsDirectory(panel);
    if (tabId === 'crops') await renderCropsDirectory(panel);
  }

  await loadActiveTab(state.subTabs.farms || 'directory');
}

/* --------------------------------------------------------------------------
   Sub-tab 1: Farms Directory
   -------------------------------------------------------------------------- */
async function renderFarmsDirectory(panel, switchTab, onFarmsChanged) {
  clear(panel);
  const searchIn = el('input', { type: 'search', placeholder: 'Search farm name or region', 'aria-label': 'Search farms' });
  const tableMount = el('div');
  const footerMount = el('div', { className: 'table-footer', style: 'justify-content:space-between;' });

  const wrap = el('div', { className: 'panel' },
    el('div', { className: 'filter-bar' },
      el('search', null, searchIn),
      el('button', {
        type: 'button',
        className: 'btn btn-primary btn-sm',
        onClick: () => openFarmModal(null, async () => {
          await refreshFarmsCache();
          onFarmsChanged?.();
          renderFarmsDirectory(panel, switchTab, onFarmsChanged);
        })
      }, '+ Create farm')
    ),
    tableMount,
    footerMount
  );
  panel.appendChild(wrap);

  const tableObj = createBulkTable({
    bulk: {
      resource: 'farms',
      noun: ['farm', 'farms'],
      keyOf: (f) => ({ id: f.id }),
      labelOf: (f) => `${f.name || f.id} (${f.id})`,
      editFields: [{ key: 'status', label: 'Status', options: [['active', 'active'], ['suspended', 'suspended'], ['archived', 'archived']] }],
      deleteNote: 'Farms with assigned ESP32 devices are skipped; unassign their devices first.',
      onDone: () => { onFarmsChanged?.(); return loadFarms(lastQuery, false); }
    },
    caption: 'Provisioned farm tenants',
    columns: [
      { label: 'Farm', type: 'text' },
      { label: 'Location / region', type: 'text' },
      { label: 'Plots', type: 'number', numeric: true },
      { label: 'Devices / open', type: 'number', numeric: true },
      { label: 'Delivered', type: 'number', numeric: true },
      { label: 'Tier & status', type: 'text' },
      { label: 'Actions', sortable: false }
    ],
    emptyTitle: '0 farms provisioned yet',
    emptyDesc: 'Create a farm chamber to provision plots, assign ESP32 hardware, and manage subscriptions.'
  });
  tableMount.appendChild(tableObj.region);

  let page = 0;
  let pageSize = 10;
  let lastQuery = '';

  async function loadFarms(q = '', resetPage = true) {
    if (resetPage) { page = 0; lastQuery = q; }
    try {
      const res = await apiRequest('/api/admin/farms', {
        query: { search: q, limit: pageSize, offset: page * pageSize }
      });
      if (tableObj.region.parentElement !== tableMount) {
        tableMount.replaceChildren(tableObj.region);
      }
      const farms = res.farms || [];
      const total = res.total ?? farms.length;
      const totalPages = Math.max(1, Math.ceil(total / pageSize));

      tableObj.setRows(farms.map((f) => el('tr', null,
        el('th', { scope: 'row' },
          el('div', null, f.name || f.id),
          el('div', { className: 'mono-meta' }, `${f.id} · ${f.ownerEmail || '—'}`)
        ),
        el('td', null,
          el('div', null, f.location || '—'),
          el('div', { className: 'mono-meta' }, `${f.region || '—'} · ${f.totalHectares != null ? `${fmtNum(f.totalHectares, 2)} ha` : '—'}`)
        ),
        el('td', { className: 'num', dataset: { value: String(f.plotCount || 0) } }, fmtInt(f.plotCount)),
        el('td', { className: 'num', dataset: { value: String(f.deviceCount || 0) } }, `${fmtInt(f.deviceCount)} / ${fmtInt(f.openValveCount)} open`),
        el('td', { className: 'num', dataset: { value: String(f.totalLitersDelivered || 0) } }, fmtLiters(f.totalLitersDelivered)),
        el('td', null,
          el('div', null, statusBadge(f.status || 'active')),
          el('div', { className: 'mono-meta' }, f.subscriptionTier || 'standard')
        ),
        el('td', null,
          el('div', { className: 'cell-actions' },
            createActionMenu([
              {
                label: 'Edit',
                onClick: () => openFarmModal(f, async () => {
                  await refreshFarmsCache();
                  onFarmsChanged?.();
                  loadFarms(searchIn.value.trim(), false);
                })
              },
              {
                label: 'Delete',
                danger: true,
                onClick: () => confirmDeleteFarm(f, async () => {
                  await refreshFarmsCache();
                  onFarmsChanged?.();
                  loadFarms(searchIn.value.trim(), false);
                })
              }
            ])
          )
        )
      )), farms);

      clear(footerMount);
      const pageSizeSelect = el('select', { 'aria-label': 'Farms per page', style: 'width:auto;min-inline-size:64px;' },
        [10, 25, 50].map(n => el('option', { value: String(n), selected: n === pageSize }, String(n)))
      );
      pageSizeSelect.addEventListener('change', () => {
        pageSize = Number(pageSizeSelect.value) || 10;
        page = 0;
        loadFarms(lastQuery, false);
      });

      const start = total === 0 ? 0 : page * pageSize + 1;
      const end = Math.min(page * pageSize + farms.length, total);
      footerMount.appendChild(el('div', { style: 'display:flex;align-items:center;gap:var(--space-2);flex-wrap:wrap;' },
        el('span', { className: 'mono-meta' }, `Showing ${start} to ${end} of ${fmtInt(total)} farms`),
        el('span', { className: 'mono-meta', style: 'margin-inline-start:12px;' }, 'Show:'),
        pageSizeSelect,
        el('span', { className: 'mono-meta' }, 'per page')
      ));
      footerMount.appendChild(el('div', { className: 'cell-actions' },
        el('button', {
          type: 'button', className: 'btn btn-outline btn-sm', disabled: page === 0,
          onClick: () => { page -= 1; loadFarms(lastQuery, false); }
        }, 'Prev'),
        el('span', { className: 'mono-meta' }, `Page ${page + 1} of ${totalPages}`),
        el('button', {
          type: 'button', className: 'btn btn-outline btn-sm', disabled: page >= totalPages - 1,
          onClick: () => { page += 1; loadFarms(lastQuery, false); }
        }, 'Next')
      ));
    } catch (err) {
      clear(tableMount);
      clear(footerMount);
      tableMount.appendChild(errorBox(`Failed to load farms: ${err.message}`, () => loadFarms(q, false)));
    }
  }

  let debounce = null;
  searchIn.addEventListener('input', (e) => {
    clearTimeout(debounce);
    debounce = setTimeout(() => loadFarms(e.target.value.trim(), true), 280);
  });

  await loadFarms();
}

function openFarmModal(farm, onDone) {
  const isEdit = Boolean(farm);
  const errBox = el('div', { className: 'inline-alert', role: 'alert', hidden: true });
  const nameIn = el('input', { type: 'text', id: 'farmNameIn', required: true, value: farm?.name || '' });
  const locIn = el('input', { type: 'text', id: 'farmLocIn', required: true, value: farm?.location || '', placeholder: '36.7783 N, 119.4179 W' });
  const regionIn = el('input', { type: 'text', id: 'farmRegIn', value: farm?.region || '', placeholder: 'San Joaquin Valley' });
  const haIn = el('input', { type: 'number', step: '0.01', min: '0', id: 'farmHaIn', value: farm?.totalHectares ?? '' });
  const tzIn = el('input', { type: 'text', id: 'farmTzIn', value: farm?.timezone || 'UTC' });
  const ownerIn = el('input', { type: 'email', id: 'farmOwnerIn', value: farm?.ownerEmail || '' });
  const statusIn = el('select', { id: 'farmStatusIn' },
    ['active', 'suspended', 'archived'].map(s => el('option', { value: s, selected: (farm?.status || 'active') === s }, s))
  );

  const saveBtn = el('button', { type: 'submit', className: 'btn btn-primary' }, isEdit ? 'Save farm' : 'Create farm');

  const form = el('form', { className: 'stack-form' },
    el('div', { className: 'form-grid-2' },
      el('div', { className: 'field' }, el('label', { for: 'farmNameIn' }, 'Farm name'), nameIn),
      el('div', { className: 'field' }, el('label', { for: 'farmLocIn' }, 'Coordinates / address'), locIn)
    ),
    el('div', { className: 'form-grid-2' },
      el('div', { className: 'field' }, el('label', { for: 'farmRegIn' }, 'Region'), regionIn),
      el('div', { className: 'field' }, el('label', { for: 'farmHaIn' }, 'Total hectares'), haIn)
    ),
    el('div', { className: 'form-grid-2' },
      el('div', { className: 'field' }, el('label', { for: 'farmTzIn' }, 'Timezone'), tzIn),
      el('div', { className: 'field' }, el('label', { for: 'farmOwnerIn' }, 'Owner email'), ownerIn)
    ),
    el('div', { className: 'field' }, el('label', { for: 'farmStatusIn' }, 'Status'), statusIn),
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
    const cleanLoc = locIn.value.trim();
    if (!cleanName || !cleanLoc) {
      errBox.textContent = 'Farm name and coordinates/address are required.';
      errBox.hidden = false;
      return;
    }
    saveBtn.disabled = true;
    try {
      const payload = {
        name: cleanName,
        location: cleanLoc,
        region: regionIn.value.trim() || undefined,
        totalHectares: haIn.value !== '' ? Number(haIn.value) : undefined,
        timezone: tzIn.value.trim() || undefined,
        ownerEmail: ownerIn.value.trim() || undefined,
        status: statusIn.value
      };
      if (isEdit) {
        await apiRequest(`/api/admin/farms/${encodeURIComponent(farm.id)}`, { method: 'PATCH', body: payload });
      } else {
        await apiRequest('/api/admin/farms', { method: 'POST', body: payload });
      }
      closeDialog('formModalDialog');
      showToast(isEdit ? `Updated farm ${payload.name}` : `Created farm ${payload.name}`, 'ok');
      onDone();
    } catch (err) {
      errBox.textContent = err.message;
      errBox.hidden = false;
    } finally {
      saveBtn.disabled = false;
    }
  });

  openFormModal({ title: isEdit ? `Edit farm · ${farm.id}` : 'Create farm tenant', bodyNode: form, large: true });
}

function confirmDeleteFarm(farm, onDone) {
  const errBox = el('div', { className: 'inline-alert', role: 'alert', hidden: true });
  const delBtn = el('button', {
    type: 'button',
    className: 'btn btn-danger',
    onClick: async () => {
      delBtn.disabled = true;
      try {
        await apiRequest(`/api/admin/farms/${encodeURIComponent(farm.id)}`, { method: 'DELETE' });
        closeDialog('formModalDialog');
        showToast(`Deleted farm ${farm.id}`, 'warn');
        onDone();
      } catch (err) {
        errBox.textContent = err.message;
        errBox.hidden = false;
      } finally {
        delBtn.disabled = false;
      }
    }
  }, 'Delete farm');

  const node = el('div', { className: 'stack-form' },
    el('p', null, `Delete farm "${farm.name}" (${farm.id})? Ensure active valves are closed and devices unassigned beforehand.`),
    errBox,
    el('div', { className: 'modal-footer' },
      el('button', { type: 'button', className: 'btn btn-outline', autofocus: true, onClick: () => closeDialog('formModalDialog') }, 'Cancel'),
      delBtn
    )
  );
  openFormModal({ title: 'Delete farm tenant', bodyNode: node });
}

/* --------------------------------------------------------------------------
   Sub-tab 2: All Plots & Zones
   -------------------------------------------------------------------------- */
async function renderPlotsDirectory(panel) {
  clear(panel);
  const farmFilter = el('select', { 'aria-label': 'Filter plots by farm' },
    el('option', { value: '' }, 'All farms'),
    state.farms.map(f => el('option', { value: f.id, selected: state.scopeFarmId === f.id }, `${f.name} (${f.id})`))
  );
  const valveFilter = el('select', { 'aria-label': 'Filter plots by valve state' },
    el('option', { value: '' }, 'All valve states'),
    el('option', { value: 'OPEN' }, 'OPEN'),
    el('option', { value: 'CLOSED' }, 'CLOSED'),
    el('option', { value: 'FAULT' }, 'FAULT')
  );
  const searchIn = el('input', { type: 'search', placeholder: 'Search plot or crop', 'aria-label': 'Search plots' });
  const tableMount = el('div');
  const plotsPager = createPager({ itemLabel: 'plots', onChange: () => loadPlots(false) });

  const wrap = el('div', { className: 'panel' },
    el('div', { className: 'filter-bar' },
      el('search', null, searchIn),
      farmFilter,
      valveFilter,
      el('button', {
        type: 'button',
        className: 'btn btn-primary btn-sm',
        onClick: () => openPlotModal(null, () => loadPlots())
      }, '+ Create plot')
    ),
    tableMount,
    plotsPager.footer
  );
  panel.appendChild(wrap);

  const tableObj = createBulkTable({
    bulk: {
      resource: 'plots',
      noun: ['plot', 'plots'],
      keyOf: (p) => ({ id: p.id, farmId: p.farmId }),
      labelOf: (p) => `${p.name || p.id} (${p.farmId} / ${p.id})`,
      editFields: [
        { key: 'crop', label: 'Crop', text: true },
        { key: 'stage', label: 'Growth stage', text: true }
      ],
      deleteNote: 'ESP32 devices bound to these plots are unassigned.',
      onDone: () => loadPlots(false)
    },
    caption: 'Irrigation plots and agronomic zones',
    columns: [
      { label: 'Plot / zone', type: 'text' },
      { label: 'Farm', type: 'text' },
      { label: 'Crop & stage', type: 'text' },
      { label: 'Target VWC', type: 'text' },
      { label: 'Valve & flow', type: 'text' },
      { label: 'Delivered', type: 'number', numeric: true },
      { label: 'Actions', sortable: false }
    ],
    emptyTitle: 'No plots found',
    emptyDesc: 'Create a plot inside a farm tenant to configure crop targets and bind an ESP32 valve.'
  });
  tableMount.appendChild(tableObj.region);

  async function loadPlots(resetPage = true) {
    if (resetPage) plotsPager.reset();
    try {
      const res = await apiRequest('/api/admin/fleet', {
        query: {
          farmId: farmFilter.value,
          valveState: valveFilter.value,
          search: searchIn.value.trim(),
          ...plotsPager.query()
        }
      });
      if (tableObj.region.parentElement !== tableMount) {
        tableMount.replaceChildren(tableObj.region);
      }
      const plots = res.plots || [];
      tableObj.setRows(plots.map((p) => {
        const vState = p.valve?.state || 'CLOSED';
        return el('tr', null,
          el('th', { scope: 'row' },
            el('div', null, p.name || p.id),
            el('div', { className: 'mono-meta' }, `${p.id} · #${p.plotNumber ?? '—'} · ${p.soilType || '—'}`)
          ),
          el('td', { className: 'mono' }, p.farmName || p.farmId || '—'),
          el('td', null,
            el('div', null, p.crop || '—'),
            el('div', { className: 'mono-meta' }, p.stage || '—')
          ),
          el('td', { className: 'mono' }, `${fmtNum(p.targetVwcMin, 0)}–${fmtNum(p.targetVwcMax, 0)}%`),
          el('td', null,
            statusBadge(`${p.valve?.id || 'Gate'} · ${vState}`, vState === 'OPEN' ? 'ok' : vState === 'FAULT' ? 'critical' : 'neutral'),
            el('div', { className: 'mono-meta' }, `${p.valve?.flowRate != null ? `${fmtNum(p.valve.flowRate, 0)} L/h` : '—'}`)
          ),
          el('td', { className: 'num', dataset: { value: String(p.totalLitersDelivered || 0) } }, fmtLiters(p.totalLitersDelivered)),
          el('td', null,
            el('div', { className: 'cell-actions' },
              createActionMenu([
                { label: 'Edit', onClick: () => openPlotModal(p, () => loadPlots(false)) },
                { label: 'Delete', danger: true, onClick: () => confirmDeletePlot(p, () => loadPlots(false)) }
              ])
            )
          )
        );
      }), plots);
      plotsPager.render(res, plots.length);
    } catch (err) {
      plotsPager.clear();
      clear(tableMount);
      tableMount.appendChild(errorBox(`Failed to load plots: ${err.message}`, () => loadPlots(false)));
    }
  }

  let debounce = null;
  searchIn.addEventListener('input', () => {
    clearTimeout(debounce);
    debounce = setTimeout(() => loadPlots(true), 280);
  });
  farmFilter.addEventListener('change', () => loadPlots(true));
  valveFilter.addEventListener('change', () => loadPlots(true));

  await loadPlots();
}

function openPlotModal(plot, onDone) {
  const isEdit = Boolean(plot);
  const errBox = el('div', { className: 'inline-alert', role: 'alert', hidden: true });
  if (!isEdit && state.farms.length === 0) {
    openFormModal({
      title: 'Create plot',
      bodyNode: el('div', { className: 'stack-form' },
        el('p', null, 'Create at least one farm in the Farms Directory before adding plots.'),
        el('div', { className: 'modal-footer' },
          el('button', { type: 'button', className: 'btn btn-outline', onClick: () => closeDialog('formModalDialog') }, 'Close')
        )
      )
    });
    return;
  }

  const farmIn = el('select', { id: 'plotFarmIn', disabled: isEdit },
    state.farms.map(f => el('option', { value: f.id, selected: (plot?.farmId || state.scopeFarmId || state.farms[0]?.id) === f.id }, `${f.name} (${f.id})`))
  );
  const nameIn = el('input', { type: 'text', id: 'plotNameIn', required: true, value: plot?.name || '' });
  const cropListId = 'plotCropSuggestions';
  const cropDatalist = el('datalist', { id: cropListId }, state.crops.map(c => el('option', { value: c.name })));
  const cropIn = el('input', { type: 'text', id: 'plotCropIn', list: cropListId, required: true, value: plot?.crop || '' });
  const stageIn = el('input', { type: 'text', id: 'plotStageIn', value: plot?.stage || '', placeholder: 'Vegetative, flowering, fruiting' });
  const numIn = el('input', { type: 'number', min: '1', max: '99', id: 'plotNumIn', value: plot?.plotNumber ?? '' });
  const areaIn = el('input', { type: 'number', step: '0.01', min: '0', id: 'plotAreaIn', value: plot?.areaHa ?? '' });
  const soilIn = el('input', { type: 'text', id: 'plotSoilIn', value: plot?.soilType || '', placeholder: 'Loam, clay loam, sandy' });
  const vwcMinIn = el('input', { type: 'number', step: '0.5', min: '0', max: '100', id: 'plotVwcMinIn', value: plot?.targetVwcMin ?? '' });
  const vwcMaxIn = el('input', { type: 'number', step: '0.5', min: '0', max: '100', id: 'plotVwcMaxIn', value: plot?.targetVwcMax ?? '' });
  const valveIdIn = el('input', { type: 'text', id: 'plotValveIdIn', value: plot?.valve?.id || '', placeholder: 'e.g. G1' });
  const flowRateIn = el('input', { type: 'number', step: '1', min: '0', id: 'plotFlowIn', value: plot?.valve?.flowRate ?? '' });

  const saveBtn = el('button', { type: 'submit', className: 'btn btn-primary' }, isEdit ? 'Save plot' : 'Create plot');

  const form = el('form', { className: 'stack-form' },
    cropDatalist,
    el('div', { className: 'form-grid-2' },
      el('div', { className: 'field' }, el('label', { for: 'plotFarmIn' }, 'Farm tenant'), farmIn),
      el('div', { className: 'field' }, el('label', { for: 'plotNameIn' }, 'Zone / plot name'), nameIn)
    ),
    el('div', { className: 'form-grid-2' },
      el('div', { className: 'field' }, el('label', { for: 'plotCropIn' }, 'Crop'), cropIn),
      el('div', { className: 'field' }, el('label', { for: 'plotStageIn' }, 'Growth stage'), stageIn)
    ),
    el('div', { className: 'form-grid-2' },
      el('div', { className: 'field' }, el('label', { for: 'plotNumIn' }, 'Plot number'), numIn),
      el('div', { className: 'field' }, el('label', { for: 'plotAreaIn' }, 'Area (ha)'), areaIn)
    ),
    el('div', { className: 'form-grid-2' },
      el('div', { className: 'field' }, el('label', { for: 'plotSoilIn' }, 'Soil texture'), soilIn),
      el('div', { className: 'field' }, el('label', { for: 'plotValveIdIn' }, 'Solenoid gate ID'), valveIdIn)
    ),
    el('div', { className: 'form-grid-2' },
      el('div', { className: 'field' }, el('label', { for: 'plotVwcMinIn' }, 'Target VWC min (%)'), vwcMinIn),
      el('div', { className: 'field' }, el('label', { for: 'plotVwcMaxIn' }, 'Target VWC max (%)'), vwcMaxIn)
    ),
    el('div', { className: 'field' }, el('label', { for: 'plotFlowIn' }, 'Nominal flow rate (L/h)'), flowRateIn),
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
    const cleanCrop = cropIn.value.trim();
    if (!cleanName || !cleanCrop) {
      errBox.textContent = 'Plot name and crop are required.';
      errBox.hidden = false;
      return;
    }
    const minV = vwcMinIn.value !== '' ? Number(vwcMinIn.value) : undefined;
    const maxV = vwcMaxIn.value !== '' ? Number(vwcMaxIn.value) : undefined;
    if (minV !== undefined && maxV !== undefined && minV > maxV) {
      errBox.textContent = 'Target VWC min cannot exceed Target VWC max.';
      errBox.hidden = false;
      return;
    }
    saveBtn.disabled = true;
    try {
      const targetFarmId = plot?.farmId || farmIn.value;
      const body = {
        name: cleanName,
        crop: cleanCrop,
        stage: stageIn.value.trim() || undefined,
        plotNumber: numIn.value !== '' ? Number(numIn.value) : undefined,
        areaHa: areaIn.value !== '' ? Number(areaIn.value) : undefined,
        soilType: soilIn.value.trim() || undefined,
        targetVwcMin: minV,
        targetVwcMax: maxV,
        valve: (valveIdIn.value.trim() || flowRateIn.value !== '')
          ? {
              id: valveIdIn.value.trim() || undefined,
              flowRate: flowRateIn.value !== '' ? Number(flowRateIn.value) : undefined
            }
          : undefined
      };
      if (isEdit) {
        await apiRequest(`/api/admin/farms/${encodeURIComponent(targetFarmId)}/plots/${encodeURIComponent(plot.id)}`, { method: 'PATCH', body });
      } else {
        await apiRequest(`/api/admin/farms/${encodeURIComponent(targetFarmId)}/plots`, { method: 'POST', body });
      }
      closeDialog('formModalDialog');
      showToast(isEdit ? `Updated plot ${body.name}` : `Created plot ${body.name}`, 'ok');
      onDone();
    } catch (err) {
      errBox.textContent = err.message;
      errBox.hidden = false;
    } finally {
      saveBtn.disabled = false;
    }
  });

  openFormModal({ title: isEdit ? `Edit plot · ${plot.id}` : 'Create agricultural plot', bodyNode: form, large: true });
}

function confirmDeletePlot(plot, onDone) {
  const errBox = el('div', { className: 'inline-alert', role: 'alert', hidden: true });
  const btn = el('button', {
    type: 'button',
    className: 'btn btn-danger',
    onClick: async () => {
      btn.disabled = true;
      try {
        await apiRequest(`/api/admin/farms/${encodeURIComponent(plot.farmId)}/plots/${encodeURIComponent(plot.id)}`, { method: 'DELETE' });
        closeDialog('formModalDialog');
        showToast(`Deleted plot ${plot.id}`, 'warn');
        onDone();
      } catch (err) {
        errBox.textContent = err.message;
        errBox.hidden = false;
      } finally {
        btn.disabled = false;
      }
    }
  }, 'Delete plot');

  openFormModal({
    title: 'Delete plot',
    bodyNode: el('div', { className: 'stack-form' },
      el('p', null, `Delete plot "${plot.name}" (${plot.farmId}/${plot.id})?`),
      errBox,
      el('div', { className: 'modal-footer' },
        el('button', { type: 'button', className: 'btn btn-outline', autofocus: true, onClick: () => closeDialog('formModalDialog') }, 'Cancel'),
        btn
      )
    )
  });
}

/* --------------------------------------------------------------------------
   Sub-tab 3: Crop Catalog
   -------------------------------------------------------------------------- */
async function renderCropsDirectory(panel) {
  clear(panel);
  const searchIn = el('input', { type: 'search', placeholder: 'Search crop name', 'aria-label': 'Search crop catalog' });
  const tableMount = el('div');
  const cropsPager = createPager({ itemLabel: 'crops', onChange: () => loadCrops(false) });
  // After an add/edit/delete, refresh the crop list used by plot forms too.
  const afterCropChange = () => { refreshCropsCache(state.scopeFarmId); return loadCrops(false); };

  const wrap = el('div', { className: 'panel' },
    el('div', { className: 'filter-bar' },
      el('search', null, searchIn),
      el('button', {
        type: 'button',
        className: 'btn btn-primary btn-sm',
        onClick: () => openCropModal(null, afterCropChange)
      }, '+ Add crop profile')
    ),
    tableMount,
    cropsPager.footer
  );
  panel.appendChild(wrap);

  const tableObj = createBulkTable({
    bulk: {
      resource: 'crops',
      noun: ['crop profile', 'crop profiles'],
      keyOf: (c) => ({ id: c.id, farmId: c.farmId || undefined }),
      labelOf: (c) => `${c.name || c.id} (${c.id})`,
      editFields: [
        { key: 'category', label: 'Category', text: true },
        { key: 'notes', label: 'Notes', text: true }
      ],
      onDone: () => afterCropChange()
    },
    caption: 'Agronomic crop catalog profiles',
    columns: [
      { label: 'Crop', type: 'text' },
      { label: 'Scope', type: 'text' },
      { label: 'Optimal VWC', type: 'text' },
      { label: 'Optimal pH', type: 'text' },
      { label: 'Target N', type: 'number', numeric: true },
      { label: 'Notes', type: 'text' },
      { label: 'Actions', sortable: false }
    ],
    emptyTitle: 'No crop profiles configured',
    emptyDesc: 'Add agronomic VWC, pH, and nitrogen target profiles for plot assignment.'
  });
  tableMount.appendChild(tableObj.region);

  async function loadCrops(resetPage = true) {
    if (resetPage) cropsPager.reset();
    try {
      const res = await apiRequest('/api/admin/crops', {
        query: { farmId: state.scopeFarmId, search: searchIn.value.trim(), ...cropsPager.query() }
      });
      if (tableObj.region.parentElement !== tableMount) {
        tableMount.replaceChildren(tableObj.region);
      }
      const crops = res.crops || [];
      tableObj.setRows(crops.map((c) => el('tr', null,
        el('th', { scope: 'row' },
          el('div', null, c.name || c.id),
          c.scientificName ? el('div', { className: 'mono-meta' }, c.scientificName) : null
        ),
        el('td', { className: 'mono' }, c.farmId || 'Global'),
        el('td', { className: 'mono' }, `${fmtNum(c.optimalVwcMin, 0)}–${fmtNum(c.optimalVwcMax, 0)}%`),
        el('td', { className: 'mono' }, `${fmtNum(c.optimalPhMin, 1)}–${fmtNum(c.optimalPhMax, 1)}`),
        el('td', { className: 'num', dataset: { value: String(c.targetNitrogen || 0) } }, c.targetNitrogen != null ? `${fmtNum(c.targetNitrogen, 0)} mg/kg` : '—'),
        el('td', null, el('span', { className: 'cell-truncate', title: c.notes || '' }, c.notes || '—')),
        el('td', null,
          el('div', { className: 'cell-actions' },
            createActionMenu([
              { label: 'Edit', onClick: () => openCropModal(c, afterCropChange) },
              { label: 'Delete', danger: true, onClick: () => deleteCrop(c, afterCropChange) }
            ])
          )
        )
      )), crops);
      cropsPager.render(res, crops.length);
    } catch (err) {
      cropsPager.clear();
      clear(tableMount);
      tableMount.appendChild(errorBox(`Failed to load crops: ${err.message}`, () => loadCrops(false)));
    }
  }

  let debounce = null;
  searchIn.addEventListener('input', () => {
    clearTimeout(debounce);
    debounce = setTimeout(() => loadCrops(true), 280);
  });
  await loadCrops();
}

function openCropModal(crop, onDone) {
  const isEdit = Boolean(crop);
  const errBox = el('div', { className: 'inline-alert', role: 'alert', hidden: true });
  const nameIn = el('input', { type: 'text', id: 'cropNameIn', required: true, value: crop?.name || '' });
  const sciIn = el('input', { type: 'text', id: 'cropSciIn', value: crop?.scientificName || '' });
  const farmIn = el('select', { id: 'cropFarmIn' },
    el('option', { value: '' }, 'Global platform catalog'),
    state.farms.map(f => el('option', { value: f.id, selected: (crop?.farmId || state.scopeFarmId) === f.id }, `${f.name} (${f.id})`))
  );
  const vwcMin = el('input', { type: 'number', step: '0.5', min: '0', max: '100', id: 'cropVwcMin', required: true, value: crop?.optimalVwcMin ?? '' });
  const vwcMax = el('input', { type: 'number', step: '0.5', min: '0', max: '100', id: 'cropVwcMax', required: true, value: crop?.optimalVwcMax ?? '' });
  const phMin = el('input', { type: 'number', step: '0.1', min: '0', max: '14', id: 'cropPhMin', required: true, value: crop?.optimalPhMin ?? '' });
  const phMax = el('input', { type: 'number', step: '0.1', min: '0', max: '14', id: 'cropPhMax', required: true, value: crop?.optimalPhMax ?? '' });
  const targetN = el('input', { type: 'number', step: '1', min: '0', id: 'cropTargetN', value: crop?.targetNitrogen ?? '' });
  const notesIn = el('textarea', { id: 'cropNotes' }, crop?.notes || '');

  const saveBtn = el('button', { type: 'submit', className: 'btn btn-primary' }, isEdit ? 'Save crop' : 'Add crop');

  const form = el('form', { className: 'stack-form' },
    el('div', { className: 'form-grid-2' },
      el('div', { className: 'field' }, el('label', { for: 'cropNameIn' }, 'Crop name'), nameIn),
      el('div', { className: 'field' }, el('label', { for: 'cropSciIn' }, 'Scientific name'), sciIn)
    ),
    el('div', { className: 'form-grid-2' },
      el('div', { className: 'field' }, el('label', { for: 'cropFarmIn' }, 'Farm scope'), farmIn),
      el('div', { className: 'field' }, el('label', { for: 'cropTargetN' }, 'Target nitrogen (mg/kg)'), targetN)
    ),
    el('div', { className: 'form-grid-2' },
      el('div', { className: 'field' }, el('label', { for: 'cropVwcMin' }, 'Optimal VWC min (%)'), vwcMin),
      el('div', { className: 'field' }, el('label', { for: 'cropVwcMax' }, 'Optimal VWC max (%)'), vwcMax)
    ),
    el('div', { className: 'form-grid-2' },
      el('div', { className: 'field' }, el('label', { for: 'cropPhMin' }, 'Optimal pH min'), phMin),
      el('div', { className: 'field' }, el('label', { for: 'cropPhMax' }, 'Optimal pH max'), phMax)
    ),
    el('div', { className: 'field' }, el('label', { for: 'cropNotes' }, 'Agronomic notes'), notesIn),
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
    if (!cleanName) {
      errBox.textContent = 'Crop name is required.';
      errBox.hidden = false;
      return;
    }
    if (Number(vwcMin.value) > Number(vwcMax.value)) {
      errBox.textContent = 'Optimal VWC min cannot exceed Optimal VWC max.';
      errBox.hidden = false;
      return;
    }
    if (Number(phMin.value) > Number(phMax.value)) {
      errBox.textContent = 'Optimal pH min cannot exceed Optimal pH max.';
      errBox.hidden = false;
      return;
    }
    saveBtn.disabled = true;
    try {
      const body = {
        name: cleanName,
        scientificName: sciIn.value.trim() || undefined,
        farmId: farmIn.value || undefined,
        optimalVwcMin: Number(vwcMin.value),
        optimalVwcMax: Number(vwcMax.value),
        optimalPhMin: Number(phMin.value),
        optimalPhMax: Number(phMax.value),
        targetNitrogen: targetN.value !== '' ? Number(targetN.value) : undefined,
        notes: notesIn.value.trim() || undefined
      };
      if (isEdit) {
        await apiRequest(`/api/admin/crops/${encodeURIComponent(crop.id)}`, { method: 'PATCH', body });
      } else {
        await apiRequest('/api/admin/crops', { method: 'POST', body });
      }
      closeDialog('formModalDialog');
      showToast(isEdit ? `Updated crop ${body.name}` : `Added crop ${body.name}`, 'ok');
      onDone();
    } catch (err) {
      errBox.textContent = err.message;
      errBox.hidden = false;
    } finally {
      saveBtn.disabled = false;
    }
  });

  openFormModal({ title: isEdit ? `Edit crop · ${crop.name}` : 'Add agronomic crop profile', bodyNode: form, large: true });
}

function deleteCrop(crop, onDone) {
  const errBox = el('div', { className: 'inline-alert', role: 'alert', hidden: true });
  const btn = el('button', {
    type: 'button',
    className: 'btn btn-danger',
    onClick: async () => {
      errBox.hidden = true;
      btn.disabled = true;
      try {
        await apiRequest(`/api/admin/crops/${encodeURIComponent(crop.id)}`, {
          method: 'DELETE',
          query: crop.farmId ? { farmId: crop.farmId } : null
        });
        closeDialog('formModalDialog');
        showToast(`Removed crop profile ${crop.name}`, 'warn');
        onDone();
      } catch (err) {
        errBox.textContent = err.message;
        errBox.hidden = false;
      } finally {
        btn.disabled = false;
      }
    }
  }, 'Delete crop');

  openFormModal({
    title: 'Delete crop profile',
    bodyNode: el('div', { className: 'stack-form' },
      el('p', null, `Delete crop profile "${crop.name}" (${crop.farmId || 'Global'})?`),
      errBox,
      el('div', { className: 'modal-footer' },
        el('button', { type: 'button', className: 'btn btn-outline', autofocus: true, onClick: () => closeDialog('formModalDialog') }, 'Cancel'),
        btn
      )
    )
  });
}
