/**
 * Section 4: Hardware Fleet & Provisioning
 */
import { createBulkTable } from '../bulkActions.js';
import { apiRequest } from '../api.js';
import {
  el, clear, fmtInt, fmtNum, fmtDate, fmtRelativeAge, fmtDurationSec,
  statusBadge, buildTabGroup, createActionMenu,
  openFormModal, closeDialog, openDrawer, showToast, errorBox, renderPaginationBar, createPager, skeletonPanel
} from '../dom.js';
import { kv } from '../dom.js';
import { renderDeviceTelemetryChart } from '../charts.js';
import { createIcon } from '../icons.js';
import { state, refreshFarmsCache } from '../state.js';

export async function renderFleetSection(container) {
  clear(container);
  await refreshFarmsCache();

  const tabs = buildTabGroup({
    label: 'Hardware fleet views',
    activeId: state.subTabs.fleet || 'twins',
    tabs: [
      { id: 'matrix', label: '4-Line Fleet Matrix' },
      { id: 'twins', label: 'ESP32 Provisioning & Twins' },
      { id: 'gateways', label: 'LoRa Gateways & Nodes' },
      { id: 'peripherals', label: 'Spectrometers & Probes' }
    ],
    onChange: (id) => {
      state.subTabs.fleet = id;
      loadActiveTab(id);
    }
  });
  container.appendChild(tabs.root);

  async function loadActiveTab(id) {
    const panel = tabs.getPanel(id);
    if (!panel) return;
    if (id === 'matrix') await renderMatrixTab(panel, () => tabs.selectTab('twins'));
    if (id === 'twins') await renderTwinsTab(panel);
    if (id === 'gateways') await renderGatewaysTab(panel);
    if (id === 'peripherals') await renderPeripheralsTab(panel);
  }

  await loadActiveTab(state.subTabs.fleet || 'twins');
}

async function renderMatrixTab(panel, onOpenTwins) {
  clear(panel);
  panel.appendChild(el('div', { className: 'grid-2' },
    skeletonPanel({ lines: 4, label: 'Loading hardware matrix' }),
    skeletonPanel({ lines: 4 }),
    skeletonPanel({ lines: 4 }),
    skeletonPanel({ lines: 4 })
  ));
  try {
    const [devRes, periphRes, calRes] = await Promise.all([
      apiRequest('/api/admin/devices', { query: { farmId: state.scopeFarmId, limit: 1 } }),
      apiRequest('/api/admin/peripherals', { query: { farmId: state.scopeFarmId, limit: 1 } }),
      apiRequest('/api/admin/calibration-health', { query: { farmId: state.scopeFarmId } })
    ]);

    clear(panel);
    const sum = devRes.summary || {};
    const periphSummary = periphRes.summary || {};
    const calDevices = calRes.devices || [];

    // Counts come from the server-side summary so this card only needs a
    // 1-row peripherals request instead of the full registry.
    const spectroCount = Number(periphSummary.spectroscopes) || calDevices.length;
    const soilCount = Number(periphSummary.soilProbes) || 0;
    const weatherCount = Number(periphSummary.weatherStations) || 0;
    const staleCount = calDevices.filter(d => {
      const st = String(d.status || '').toLowerCase();
      return st.includes('stale') || st.includes('drift') || st.includes('due');
    }).length;

    const grid = el('div', { className: 'grid-2' },
      matrixCard(
        'Line 1 · ESP32 LoRa32 Valve Controllers',
        statusBadge(sum.online > 0 ? 'Online' : sum.total > 0 ? 'Offline / standby' : '0 registered', sum.online > 0 ? 'ok' : sum.total > 0 ? 'warn' : 'neutral'),
        'Self-registering bi-stable +12V/-12V solenoid bridge devices.',
        [
          ['Total devices', fmtInt(sum.total)],
          ['Online', fmtInt(sum.online)],
          ['Offline', fmtInt(sum.offline)],
          ['Unassigned', fmtInt(sum.unassigned)],
          ['Assigned', fmtInt(sum.assigned)],
          ['Blocked', fmtInt(sum.blocked)]
        ],
        el('button', { type: 'button', className: 'btn btn-outline btn-sm', onClick: onOpenTwins }, 'Manage ESP32 twins')
      ),
      matrixCard(
        'Line 2 · AS7265x Leaf Spectroscopes',
        statusBadge(spectroCount > 0 ? 'Active line' : '0 paired', spectroCount > 0 ? 'ok' : 'neutral'),
        '18-channel VIS-NIR optical clip units syncing via BLE NUS / USB-C.',
        [
          ['Known units', fmtInt(spectroCount)],
          ['Calibration records', fmtInt(calDevices.length)],
          ['Stale calibration', fmtInt(staleCount)]
        ]
      ),
      matrixCard(
        'Line 3 · LABART 8-in-1 Soil Probes',
        statusBadge(soilCount > 0 ? 'Active line' : '0 units', soilCount > 0 ? 'ok' : 'neutral'),
        'Modbus RS-485 multi-depth VWC, temperature, EC, pH, and NPK probes.',
        [['Registered probes', fmtInt(soilCount)]]
      ),
      matrixCard(
        'Line 4 · Canopy Microclimate Stations',
        statusBadge(weatherCount > 0 ? 'Active line' : '0 units', weatherCount > 0 ? 'ok' : 'neutral'),
        'Aspirated canopy ambient temperature, RH, and VPD sensor nodes.',
        [['Registered stations', fmtInt(weatherCount)]]
      )
    );
    panel.appendChild(grid);
  } catch (err) {
    clear(panel);
    panel.appendChild(errorBox(`Failed to load hardware matrix: ${err.message}`, () => renderMatrixTab(panel, onOpenTwins)));
  }
}

function matrixCard(title, badge, desc, pairs, footerBtn = null) {
  return el('div', { className: 'panel' },
    el('div', { className: 'panel-head' },
      el('div', null,
        el('h2', { className: 'panel-title' }, title),
        el('p', { className: 'panel-note' }, desc)
      ),
      badge
    ),
    el('div', { className: 'kv-grid', style: 'margin-bottom:0;' },
      pairs.map(([k, v]) => el('div', { className: 'kv-item' },
        el('span', { className: 'kv-label' }, k),
        el('span', { className: 'kv-val mono' }, v)
      ))
    ),
    footerBtn ? el('div', { style: 'margin-top:16px;' }, footerBtn) : null
  );
}

/* --------------------------------------------------------------------------
   Sub-tab 2: ESP32 Provisioning & Twins
   -------------------------------------------------------------------------- */
async function renderTwinsTab(panel) {
  clear(panel);
  const summaryStrip = el('div', { className: 'stat-summary-row' });
  const statusSelect = el('select', { 'aria-label': 'Filter devices by status' },
    el('option', { value: '' }, 'All statuses'),
    el('option', { value: 'online' }, 'Online'),
    el('option', { value: 'offline' }, 'Offline'),
    el('option', { value: 'unassigned' }, 'Unassigned'),
    el('option', { value: 'assigned' }, 'Assigned'),
    el('option', { value: 'blocked' }, 'Blocked')
  );
  const farmSelect = el('select', { 'aria-label': 'Filter devices by farm' },
    el('option', { value: '' }, 'All farms'),
    state.farms.map(f => el('option', { value: f.id, selected: state.scopeFarmId === f.id }, `${f.name} (${f.id})`))
  );
  const searchIn = el('input', { type: 'search', placeholder: 'Search device ID or MAC', 'aria-label': 'Search ESP32 devices' });
  const tableMount = el('div');
  const footerMount = el('div', { className: 'table-footer' });

  const wrap = el('div', { className: 'panel' },
    summaryStrip,
    el('div', { className: 'filter-bar' },
      el('search', null, searchIn),
      statusSelect,
      farmSelect,
      el('button', { type: 'button', className: 'btn btn-outline btn-sm', onClick: () => reload(true) }, 'Refresh fleet')
    ),
    tableMount,
    footerMount
  );
  panel.appendChild(wrap);

  const tableObj = createBulkTable({
    bulk: {
      resource: 'devices',
      noun: ['device', 'devices'],
      keyOf: (d) => ({ id: d.deviceId || d.id }),
      editFields: [{ key: 'access', label: 'Access', options: [['blocked', 'Block'], ['unblocked', 'Unblock']] }],
      deleteVerb: 'Decommission',
      deletedVerb: 'Decommissioned',
      deleteNote: 'Decommissioning revokes each device key and unbinds it from its farm and plot.',
      onDone: () => reload(false)
    },
    caption: 'ESP32 valve controller digital twins',
    columns: [
      { label: 'Device ID', type: 'text' },
      { label: 'Status', type: 'text' },
      { label: 'Assignment', type: 'text' },
      { label: 'Desired / reported', type: 'text' },
      { label: 'RSSI / mV / Bar', type: 'number', numeric: true },
      { label: 'Last seen', type: 'date' },
      { label: 'Firmware', type: 'text' },
      { label: 'Actions', sortable: false }
    ],
    emptyTitle: '0 ESP32 devices registered yet',
    emptyDesc: 'Devices appear automatically here after calling POST /api/devices/register with an enrollment key.'
  });
  tableMount.appendChild(tableObj.region);

  let page = 0;
  let pageSize = 10;

  async function reload(reset = true) {
    if (reset) {
      page = 0;
    }
    try {
      const res = await apiRequest('/api/admin/devices', {
        query: {
          status: statusSelect.value,
          farmId: farmSelect.value,
          search: searchIn.value.trim(),
          limit: pageSize,
          offset: page * pageSize
        }
      });
      if (tableObj.region.parentElement !== tableMount) {
        tableMount.replaceChildren(tableObj.region);
      }
      const items = res.devices || [];

      const s = res.summary || {};
      clear(summaryStrip);
      [
        ['Total', s.total],
        ['Online', s.online],
        ['Offline', s.offline],
        ['Unassigned', s.unassigned],
        ['Assigned', s.assigned],
        ['Blocked', s.blocked]
      ].forEach(([lbl, val]) => {
        summaryStrip.appendChild(el('span', { className: 'stat-summary-item' }, `${lbl}: `, el('strong', null, fmtInt(val))));
      });

      tableObj.setRows(items.map((d) => {
        const statusText = String(d.status || '').toUpperCase() === 'DECOMMISSIONED'
          ? 'decommissioned'
          : (d.blocked ? 'blocked' : (d.connectivity || d.status || 'unassigned'));
        const assignText = (d.assignedFarmId && d.assignedPlotId)
          ? `${d.assignedFarmId} / ${d.assignedPlotId}${d.gateId ? ` (${d.gateId})` : ''}`
          : 'Unassigned';
        const twinDesired = d.desiredState || '—';
        const twinHw = d.hardwareState || '—';
        const rssiNum = Number(d.rssiDbm ?? -999);
        const lastMs = d.lastSeenAt ? new Date(d.lastSeenAt).getTime() : 0;

        return el('tr', null,
          el('th', { scope: 'row' },
            el('div', { className: 'mono' }, d.deviceId),
            d.macAddress ? el('div', { className: 'mono-meta' }, d.macAddress) : null
          ),
          el('td', null,
            statusBadge(statusText),
            d.blocked && d.blockReason ? el('div', { className: 'mono-meta' }, d.blockReason) : null
          ),
          el('td', { className: 'mono' }, assignText),
          el('td', { className: 'mono' },
            el('div', null, `${twinDesired} / ${twinHw}`),
            twinDesired !== '—' && twinHw !== '—' && twinDesired !== twinHw
              ? el('div', { className: 'mono-meta', style: 'color:var(--warn);' }, 'Mismatch')
              : null
          ),
          el('td', { className: 'num mono', dataset: { value: String(rssiNum) } },
            `${d.rssiDbm != null ? `${d.rssiDbm} dBm` : '—'} · ${d.batteryMv != null ? `${d.batteryMv} mV` : '—'} · ${d.pressureBar != null ? `${fmtNum(d.pressureBar, 2)} bar` : '—'}`
          ),
          el('td', { className: 'mono', dataset: { value: String(lastMs) } }, fmtRelativeAge(d.lastSeenAt)),
          el('td', { className: 'mono' },
            el('div', null, d.firmwareVersion || '—'),
            d.otaStatus ? el('div', { className: 'mono-meta' }, `OTA: ${d.otaStatus} (${d.otaTargetVersion || ''})`) : null
          ),
          el('td', null,
            el('div', { className: 'cell-actions' },
              createActionMenu([
                { label: 'Telemetry', onClick: () => openDeviceInspector(d) },
                { label: d.assignedFarmId ? 'Reassign' : 'Assign', onClick: () => openAssignDeviceModal(d, () => reload(false)) },
                d.assignedFarmId
                  ? { label: 'Unassign', onClick: () => openUnassignModal(d, () => reload(false)) }
                  : null,
                { label: d.blocked ? 'Unblock' : 'Block', danger: !d.blocked, onClick: () => openBlockDeviceModal(d, () => reload(false)) },
                { label: 'Rotate key', onClick: () => handleRotateKey(d) },
                { label: 'Decommission', danger: true, onClick: () => openDecommissionModal(d, () => reload(false)) }
              ])
            )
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
        itemLabel: 'devices',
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
      tableMount.appendChild(errorBox(`Failed to load ESP32 devices: ${err.message}`, () => reload(false)));
    }
  }

  let debounce = null;
  searchIn.addEventListener('input', () => {
    clearTimeout(debounce);
    debounce = setTimeout(() => reload(true), 280);
  });
  statusSelect.addEventListener('change', () => reload(true));
  farmSelect.addEventListener('change', () => reload(true));

  await reload(true);
}

/* --------------------------------------------------------------------------
   Sub-tab 3: LoRa Gateways & Nodes
   -------------------------------------------------------------------------- */
async function renderGatewaysTab(panel) {
  clear(panel);
  
  const summaryStrip = el('div', { className: 'stat-summary-row' });
  const tableMount = el('div');
  const footerMount = el('div', { className: 'table-footer' });

  const wrap = el('div', { className: 'panel' },
    summaryStrip,
    el('div', { className: 'filter-bar' },
      el('button', { type: 'button', className: 'btn btn-outline btn-sm', onClick: () => loadGateways() }, 'Refresh Gateways')
    ),
    tableMount,
    footerMount
  );
  panel.appendChild(wrap);

  const tableObj = createBulkTable({
    bulk: {
      resource: 'devices',
      noun: ['gateway', 'gateways'],
      keyOf: (gw) => ({ id: gw.deviceId || gw.id }),
      editFields: [{ key: 'access', label: 'Access', options: [['blocked', 'Block'], ['unblocked', 'Unblock']] }],
      deleteVerb: 'Decommission',
      deletedVerb: 'Decommissioned',
      deleteNote: 'Decommissioning revokes each gateway key and unbinds it from its farm and plot.',
      onDone: () => loadGateways()
    },
    caption: 'LoRa Gateways & Assigned Nodes',
    columns: [
      { label: 'Gateway ID', type: 'text' },
      { label: 'Type', type: 'text' },
      { label: 'Status', type: 'text' },
      { label: 'Assigned Nodes', type: 'number', numeric: true },
      { label: 'Farm / Plot', type: 'text' },
      { label: 'Last Seen', type: 'date' },
      { label: 'Actions', sortable: false }
    ],
    emptyTitle: '0 LoRa Gateways registered',
    emptyDesc: 'Register ESP32 devices with deviceType: "GATEWAY" to appear here.'
  });
  tableMount.appendChild(tableObj.region);

  async function loadGateways() {
    try {
      const res = await apiRequest('/api/admin/gateways');
      if (tableObj.region.parentElement !== tableMount) {
        tableMount.replaceChildren(tableObj.region);
      }
      const gateways = res.data || [];
      
      const totalNodes = gateways.reduce((sum, gw) => sum + (gw.nodes?.length || 0), 0);
      const onlineGws = gateways.filter(gw => String(gw.connectivity || '').toUpperCase() === 'ONLINE').length;
      
      clear(summaryStrip);
      [
        ['Gateways', gateways.length],
        ['Online', onlineGws],
        ['Offline', gateways.length - onlineGws],
        ['Total Nodes', totalNodes]
      ].forEach(([lbl, val]) => {
        summaryStrip.appendChild(el('span', { className: 'stat-summary-item' }, `${lbl}: `, el('strong', null, fmtInt(val))));
      });

      tableObj.setRows(gateways.map((gw) => {
        const nodes = gw.nodes || [];
        const nodeCount = nodes.length;
        const onlineNodes = nodes.filter(n => String(n.connectivity || '').toUpperCase() === 'ONLINE').length;
        
        return el('tr', null,
          el('th', { scope: 'row' },
            el('div', { className: 'mono' }, gw.deviceId),
            gw.macAddress ? el('div', { className: 'mono-meta' }, gw.macAddress) : null
          ),
          el('td', { className: 'mono' }, gw.deviceType || 'GATEWAY'),
          el('td', null, statusBadge(gw.connectivity || gw.status || 'unassigned')),
          el('td', { className: 'num', dataset: { value: String(nodeCount) } },
            el('div', null, 
              el('strong', null, String(nodeCount)),
              el('span', { className: 'mono-meta' }, ` (${onlineNodes} online)`)
            )
          ),
          el('td', { className: 'mono' }, 
            gw.farmId ? `${gw.farmId} / ${gw.plotId || '—'}` : 'Unassigned'
          ),
          el('td', { className: 'mono', dataset: { value: String(gw.lastSeenAt ? new Date(gw.lastSeenAt).getTime() : 0) } }, fmtRelativeAge(gw.lastSeenAt)),
          el('td', null,
            el('div', { className: 'cell-actions' },
              createActionMenu([
                { label: 'View Nodes', onClick: () => openGatewayNodesDrawer(gw, loadGateways) },
                { label: 'Assign Node', onClick: () => openAssignNodeModal(gw, loadGateways) },
                { label: 'Rotate Key', onClick: () => handleRotateKey(gw) },
                { label: 'Decommission', danger: true, onClick: () => openDecommissionModal(gw, loadGateways) }
              ])
            )
          )
        );
      }), gateways);
      
      clear(footerMount);
      footerMount.appendChild(el('span', { className: 'mono-meta' }, `Showing ${gateways.length} gateway(s)`));
    } catch (err) {
      clear(footerMount);
      clear(tableMount);
      tableMount.appendChild(errorBox(`Failed to load gateways: ${err.message}`, loadGateways));
    }
  }

  await loadGateways();
}

async function openGatewayNodesDrawer(gateway, onChanged = null) {
  const nodes = gateway.nodes || [];
  
  const tableObj = createBulkTable({
    bulk: {
      resource: 'gateway_nodes',
      noun: ['node', 'nodes'],
      keyOf: (node) => ({ id: node.deviceId || node.id, gatewayId: gateway.deviceId }),
      deleteVerb: 'Unassign',
      deletedVerb: 'Unassigned',
      deleteNote: 'Nodes are removed from this gateway, not deleted.',
      onDone: () => { closeDialog('inspectorDrawer'); onChanged?.(); }
    },
    caption: `Nodes assigned to gateway ${gateway.deviceId}`,
    columns: [
      { label: 'Node ID', type: 'text' },
      { label: 'Valve ID', type: 'text' },
      { label: 'Status', type: 'text' },
      { label: 'Farm / Plot', type: 'text' },
      { label: 'Battery / RSSI', type: 'text' },
      { label: 'Last Seen', type: 'date' },
      { label: 'Actions', sortable: false }
    ],
    emptyTitle: 'No nodes assigned to this gateway',
    emptyDesc: 'Use "Assign Node" from the gateway row to add LoRa nodes.'
  });

  const bodyNode = el('div', { className: 'stack-form' },
    el('div', { className: 'kv-grid' },
      kv('Gateway ID', gateway.deviceId, true),
      kv('Gateway Status', gateway.connectivity || gateway.status),
      kv('Farm / Plot', gateway.farmId ? `${gateway.farmId} / ${gateway.plotId || '—'}` : 'Unassigned'),
      kv('Total Nodes', String(nodes.length)),
      kv('Online Nodes', String(nodes.filter(n => String(n.connectivity || '').toUpperCase() === 'ONLINE').length))
    ),
    tableObj.region
  );

  openDrawer({
    eyebrow: 'LoRa Gateway Nodes',
    title: gateway.deviceId,
    bodyNode
  });

  tableObj.setRows(nodes.map((node) => {
    const battery = node.batteryMv ? `${node.batteryMv} mV` : '—';
    const rssi = node.rssiDbm ? `${node.rssiDbm} dBm` : '—';
    
    return el('tr', null,
      el('th', { scope: 'row' },
        el('div', { className: 'mono' }, node.deviceId),
        node.macAddress ? el('div', { className: 'mono-meta' }, node.macAddress) : null
      ),
      el('td', { className: 'mono' }, node.valveId || '—'),
      el('td', null, statusBadge(node.connectivity || node.status || 'unassigned')),
      el('td', { className: 'mono' }, node.farmId ? `${node.farmId} / ${node.plotId || '—'}` : 'Unassigned'),
      el('td', { className: 'mono' }, `${battery} / ${rssi}`),
      el('td', { className: 'mono', dataset: { value: String(node.lastSeenAt ? new Date(node.lastSeenAt).getTime() : 0) } }, fmtRelativeAge(node.lastSeenAt)),
      el('td', null,
        el('div', { className: 'cell-actions' },
          createActionMenu([
            { label: 'Unassign', danger: true, onClick: () => unassignNode(gateway.deviceId, node.deviceId, () => { closeDialog('inspectorDrawer'); onChanged?.(); }) }
          ])
        )
      )
    );
  }), nodes);
}

async function openAssignNodeModal(gateway, onDone) {
  // Fetch available unassigned NODE-type devices
  try {
    const res = await apiRequest('/api/admin/devices', { query: { status: 'unassigned', limit: 100 } });
    const allDevices = res.devices || [];
    const availableNodes = allDevices.filter(d => d.deviceType === 'NODE' && !d.gatewayId);
    
    const errBox = el('div', { className: 'inline-alert', role: 'alert', hidden: true });
    
    const nodeIn = el('select', { id: 'assignNodeSelect', required: true },
      el('option', { value: '' }, 'Select a node device…'),
      ...availableNodes.map(n => el('option', { value: n.deviceId }, `${n.deviceId} (${n.macAddress || 'no MAC'})`))
    );
    
    if (availableNodes.length === 0) {
      nodeIn.disabled = true;
      nodeIn.replaceChildren(el('option', { value: '' }, 'No unassigned NODE devices available. Register devices with deviceType: NODE first.'));
    }
    
    const btn = el('button', { type: 'submit', className: 'btn btn-primary', disabled: availableNodes.length === 0 }, 'Assign node to gateway');
    
    const form = el('form', { className: 'stack-form' },
      el('p', null, `Assign a LoRa node to gateway ${gateway.deviceId}. The node must be registered with deviceType: NODE and not already assigned.`),
      el('div', { className: 'field' }, el('label', { for: 'assignNodeSelect' }, 'Node Device'), nodeIn),
      errBox,
      el('div', { className: 'modal-footer' },
        el('button', { type: 'button', className: 'btn btn-outline', onClick: () => closeDialog('formModalDialog') }, 'Cancel'),
        btn
      )
    );
    
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      errBox.hidden = true;
      if (!nodeIn.value) {
        errBox.textContent = 'Select a node device.';
        errBox.hidden = false;
        return;
      }
      btn.disabled = true;
      try {
        await apiRequest(`/api/admin/devices/${encodeURIComponent(gateway.deviceId)}/nodes/assign`, {
          method: 'POST',
          body: { nodeId: nodeIn.value }
        });
        closeDialog('formModalDialog');
        showToast(`Node ${nodeIn.value} assigned to gateway ${gateway.deviceId}`, 'ok');
        onDone();
      } catch (err) {
        errBox.textContent = err.message;
        errBox.hidden = false;
      } finally {
        btn.disabled = false;
      }
    });
    
    openFormModal({ title: `Assign Node to Gateway ${gateway.deviceId}`, bodyNode: form });
  } catch (err) {
    showToast(`Failed to load available nodes: ${err.message}`, 'critical');
  }
}

async function unassignNode(gatewayId, nodeId, onDone) {
  try {
    await apiRequest(`/api/admin/devices/${encodeURIComponent(gatewayId)}/nodes/unassign`, {
      method: 'POST',
      body: { nodeId }
    });
    showToast(`Node ${nodeId} unassigned from gateway ${gatewayId}`, 'warn');
    onDone();
  } catch (err) {
    showToast(`Unassign failed: ${err.message}`, 'critical');
  }
}

export async function openDeviceInspector(device) {
  const chartMount = el('div', { role: 'status', 'aria-label': 'Loading device telemetry' }, skeletonPanel({ chart: true }));
  const twinJson = el('pre', { className: 'json-pre' }, JSON.stringify(device, null, 2));

  const bodyNode = el('div', { className: 'stack-form' },
    el('div', { className: 'kv-grid' },
      kv('Device ID', device.deviceId, true),
      kv('MAC address', device.macAddress || '—', true),
      kv('Status', device.blocked ? 'BLOCKED' : (device.connectivity || device.status || '—')),
      kv('Assignment', device.assignedFarmId ? `${device.assignedFarmId} / ${device.assignedPlotId}` : 'Unassigned', true),
      kv('Desired / hardware', `${device.desiredState || '—'} / ${device.hardwareState || '—'}`, true),
      kv('Uptime', fmtDurationSec(device.uptimeSeconds), true),
      kv('Last seen', fmtDate(device.lastSeenAt), true),
      kv('Last ACK', fmtDate(device.lastAckAt), true)
    ),
    el('div', { className: 'panel', style: 'margin-bottom:0;' },
      el('h2', { className: 'panel-title', style: 'margin-bottom:10px;' }, 'RSSI & battery telemetry history'),
      chartMount
    ),
    el('div', { className: 'panel', style: 'margin-bottom:0;' },
      el('h2', { className: 'panel-title', style: 'margin-bottom:10px;' }, 'Digital twin JSON snapshot'),
      twinJson
    )
  );

  openDrawer({
    eyebrow: 'ESP32 Twin Inspector',
    title: device.deviceId,
    bodyNode
  });

  try {
    const res = await apiRequest(`/api/admin/devices/${encodeURIComponent(device.deviceId)}/telemetry`, { query: { limit: 50 } });
    renderDeviceTelemetryChart(chartMount, res.telemetry || []);
  } catch (err) {
    clear(chartMount);
    chartMount.appendChild(el('p', { className: 'mono-meta' }, `Telemetry unavailable: ${err.message}`));
  }
}

async function openAssignDeviceModal(device, onDone) {
  await refreshFarmsCache();
  const errBox = el('div', { className: 'inline-alert', role: 'alert', hidden: true });
  if (state.farms.length === 0) {
    openFormModal({
      title: `Assign ${device.deviceId}`,
      bodyNode: el('div', { className: 'stack-form' },
        el('p', null, 'No farm tenants exist yet. Create a farm and plot in Farms & Plots before assigning hardware.'),
        el('div', { className: 'modal-footer' },
          el('button', { type: 'button', className: 'btn btn-outline', onClick: () => closeDialog('formModalDialog') }, 'Close')
        )
      )
    });
    return;
  }

  // state.farms is only ever the first 50 (the global cache caps its own
  // query at 50) - fine for the scope selector, but not enough to reliably
  // find one specific farm once there are more tenants than that. This
  // search box queries the backend directly instead of relying on that cache.
  // Admins know the farmer's name/email/phone, not the farm's internal id, so
  // the option label leads with the owner's identity.
  const farmOptionLabel = (f) => {
    const who = f.ownerName || f.ownerEmail || f.ownerPhone || 'Unassigned owner';
    const contact = f.ownerName && f.ownerEmail ? ` (${f.ownerEmail})` : '';
    return `${who}${contact} — ${f.name}`;
  };
  const farmSearchIn = el('input', {
    type: 'search',
    id: 'assignFarmSearch',
    placeholder: 'Search by farmer name, email, or phone…',
    autocomplete: 'off'
  });
  const farmIn = el('select', { id: 'assignFarmSelect', required: true },
    state.farms.map(f => el('option', { value: f.id, selected: (device.assignedFarmId || state.scopeFarmId || state.farms[0]?.id) === f.id }, farmOptionLabel(f)))
  );
  const plotIn = el('select', { id: 'assignPlotSelect', required: true });
  const saveBtn = el('button', { type: 'submit', className: 'btn btn-primary' }, 'Assign device');

  let farmSearchTimer = null;
  farmSearchIn.addEventListener('input', () => {
    clearTimeout(farmSearchTimer);
    const term = farmSearchIn.value.trim();
    farmSearchTimer = setTimeout(async () => {
      let matches;
      if (!term) {
        matches = state.farms;
      } else {
        try {
          const res = await apiRequest('/api/admin/farms', { query: { search: term, limit: 25 } });
          matches = res.farms || [];
        } catch {
          matches = [];
        }
      }
      clear(farmIn);
      if (matches.length === 0) {
        farmIn.appendChild(el('option', { value: '' }, 'No matching farms'));
        clear(plotIn);
        return;
      }
      const prevValue = farmIn.value;
      for (const f of matches) {
        farmIn.appendChild(el('option', { value: f.id, selected: f.id === prevValue }, farmOptionLabel(f)));
      }
      if (!matches.some(f => f.id === prevValue)) {
        await populatePlots(farmIn.value);
      }
    }, 250);
  });

  async function populatePlots(farmId) {
    clear(plotIn);
    plotIn.appendChild(el('option', { value: '' }, 'Loading plots…'));
    try {
      const res = await apiRequest(`/api/admin/farms/${encodeURIComponent(farmId)}/plots`);
      const plots = res.plots || [];
      clear(plotIn);
      if (plots.length === 0) {
        plotIn.appendChild(el('option', { value: '' }, 'This farmer has not created any valves yet'));
      } else {
        for (const p of plots) {
          plotIn.appendChild(el('option', {
            value: p.id,
            selected: device.assignedPlotId === p.id
          }, `${p.name || p.id} (${p.id} · ${p.valve?.id || 'Gate'})`));
        }
      }
    } catch (err) {
      clear(plotIn);
      plotIn.appendChild(el('option', { value: '' }, `Error loading plots: ${err.message}`));
    }
  }

  farmIn.addEventListener('change', () => populatePlots(farmIn.value));

  // Exactly two things to decide here: which farm, and which of that
  // farmer's own valves. The search box is just how you narrow the farm
  // dropdown down (not a separate decision), and gate ID always comes from
  // the selected valve itself, so neither gets its own field anymore.
  const form = el('form', { className: 'stack-form' },
    el('p', { className: 'mono-meta' }, `Binding hardware ${device.deviceId} without reflashing firmware.`),
    el('div', { className: 'field' },
      el('label', { for: 'assignFarmSearch' }, 'Farm'),
      farmSearchIn,
      farmIn
    ),
    el('div', { className: 'field' }, el('label', { for: 'assignPlotSelect' }, 'Valve'), plotIn),
    errBox,
    el('div', { className: 'modal-footer' },
      el('button', { type: 'button', className: 'btn btn-outline', onClick: () => closeDialog('formModalDialog') }, 'Cancel'),
      saveBtn
    )
  );

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errBox.hidden = true;
    if (!farmIn.value || !plotIn.value) {
      errBox.textContent = 'Select both a farm and a valve.';
      errBox.hidden = false;
      return;
    }
    saveBtn.disabled = true;
    try {
      await apiRequest(`/api/admin/devices/${encodeURIComponent(device.deviceId)}/assign`, {
        method: 'POST',
        body: {
          farmId: farmIn.value,
          plotId: plotIn.value
        }
      });
      closeDialog('formModalDialog');
      showToast(`Assigned ${device.deviceId} to ${farmIn.value}/${plotIn.value}`, 'ok');
      onDone();
    } catch (err) {
      errBox.textContent = err.message;
      errBox.hidden = false;
    } finally {
      saveBtn.disabled = false;
    }
  });

  openFormModal({ title: `Assign device · ${device.deviceId}`, bodyNode: form });
  await populatePlots(farmIn.value);
}

function openUnassignModal(device, onDone) {
  const errBox = el('div', { className: 'inline-alert', role: 'alert', hidden: true });
  const reasonIn = el('input', { type: 'text', id: 'unassignReasonIn', placeholder: 'Moved to another parcel or bench testing' });
  const btn = el('button', { type: 'submit', className: 'btn btn-primary' }, 'Unassign device');

  const form = el('form', { className: 'stack-form' },
    el('p', null, `Unassign ${device.deviceId} from ${device.assignedFarmId}/${device.assignedPlotId}? The bridge will force its valve CLOSED until reassigned.`),
    el('div', { className: 'field' }, el('label', { for: 'unassignReasonIn' }, 'Reason (optional)'), reasonIn),
    errBox,
    el('div', { className: 'modal-footer' },
      el('button', { type: 'button', className: 'btn btn-outline', autofocus: true, onClick: () => closeDialog('formModalDialog') }, 'Cancel'),
      btn
    )
  );

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errBox.hidden = true;
    btn.disabled = true;
    try {
      await apiRequest(`/api/admin/devices/${encodeURIComponent(device.deviceId)}/unassign`, {
        method: 'POST',
        body: { reason: reasonIn.value.trim() || undefined }
      });
      closeDialog('formModalDialog');
      showToast(`Unassigned ${device.deviceId}`, 'warn');
      onDone();
    } catch (err) {
      errBox.textContent = err.message;
      errBox.hidden = false;
    } finally {
      btn.disabled = false;
    }
  });
  openFormModal({ title: `Unassign ${device.deviceId}`, bodyNode: form });
}

function openBlockDeviceModal(device, onDone) {
  const willBlock = !device.blocked;
  const errBox = el('div', { className: 'inline-alert', role: 'alert', hidden: true });
  const reasonIn = el('input', {
    type: 'text',
    id: 'blockReasonIn',
    required: willBlock,
    placeholder: willBlock ? 'Solenoid fault, tampering, or field maintenance' : 'Cleared for field operation'
  });
  const btn = el('button', {
    type: 'submit',
    className: willBlock ? 'btn btn-danger' : 'btn btn-primary'
  }, willBlock ? 'Block device' : 'Unblock device');

  const form = el('form', { className: 'stack-form' },
    el('p', null, willBlock
      ? `Block ${device.deviceId}? It will be commanded CLOSED and rejected from reporting hardware state.`
      : `Restore ${device.deviceId} so it can receive commands and report state?`),
    el('div', { className: 'field' }, el('label', { for: 'blockReasonIn' }, willBlock ? 'Block reason' : 'Unblock note'), reasonIn),
    errBox,
    el('div', { className: 'modal-footer' },
      el('button', { type: 'button', className: 'btn btn-outline', autofocus: true, onClick: () => closeDialog('formModalDialog') }, 'Cancel'),
      btn
    )
  );

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errBox.hidden = true;
    const cleanReason = reasonIn.value.trim();
    if (willBlock && !cleanReason) {
      errBox.textContent = 'Provide a block reason for the audit log.';
      errBox.hidden = false;
      reasonIn.focus();
      return;
    }
    btn.disabled = true;
    try {
      await apiRequest(`/api/admin/devices/${encodeURIComponent(device.deviceId)}/${willBlock ? 'block' : 'unblock'}`, {
        method: 'POST',
        body: { reason: cleanReason || undefined }
      });
      closeDialog('formModalDialog');
      showToast(willBlock ? `Blocked ${device.deviceId}` : `Unblocked ${device.deviceId}`, willBlock ? 'warn' : 'ok');
      onDone();
    } catch (err) {
      errBox.textContent = err.message;
      errBox.hidden = false;
    } finally {
      btn.disabled = false;
    }
  });
  openFormModal({ title: `${willBlock ? 'Block' : 'Unblock'} ${device.deviceId}`, bodyNode: form });
}

async function handleRotateKey(device) {
  try {
    const res = await apiRequest(`/api/admin/devices/${encodeURIComponent(device.deviceId)}/rotate-key`, {
      method: 'POST',
      body: { reason: 'Routine credential rotation from Super Admin Console' }
    });
    const tokenInput = el('input', { type: 'text', id: 'rotatedTokenInput', readonly: true, className: 'mono', value: res.newAuthToken || '' });
    const copyBtn = el('button', {
      type: 'button',
      className: 'btn btn-primary',
      onClick: async () => {
        try {
          if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(res.newAuthToken || '');
            showToast('New device auth token copied to clipboard', 'ok');
          } else {
            tokenInput.focus();
            tokenInput.select();
            showToast('Select and copy the token from the field above', 'warn');
          }
        } catch (_) {
          tokenInput.focus();
          tokenInput.select();
          showToast('Clipboard blocked — copy the token from the field above', 'warn');
        }
      }
    }, createIcon('copy', 15), 'Copy token');

    openFormModal({
      title: `Rotated auth key · ${device.deviceId}`,
      bodyNode: el('div', { className: 'stack-form' },
        el('div', { className: 'warn-callout' }, 'This token is displayed once. Provision it onto the ESP32 before closing this dialog.'),
        el('div', { className: 'field' }, el('label', { for: 'rotatedTokenInput' }, 'New X-Device-Api-Key'), tokenInput),
        el('div', { className: 'mono-meta' }, `Rotated at ${fmtDate(res.rotatedAt)}`),
        el('div', { className: 'modal-footer' },
          copyBtn,
          el('button', { type: 'button', className: 'btn btn-outline', onClick: () => closeDialog('formModalDialog') }, 'Done')
        )
      )
    });
  } catch (err) {
    showToast(`Key rotation failed: ${err.message}`, 'critical');
  }
}

function openDecommissionModal(device, onDone) {
  const errBox = el('div', { className: 'inline-alert', role: 'alert', hidden: true });
  const delBtn = el('button', {
    type: 'button',
    className: 'btn btn-danger',
    onClick: async () => {
      delBtn.disabled = true;
      try {
        await apiRequest(`/api/admin/devices/${encodeURIComponent(device.deviceId)}`, { method: 'DELETE' });
        closeDialog('formModalDialog');
        showToast(`Decommissioned ${device.deviceId}`, 'warn');
        onDone();
      } catch (err) {
        errBox.textContent = err.message;
        errBox.hidden = false;
      } finally {
        delBtn.disabled = false;
      }
    }
  }, 'Decommission permanently');

  openFormModal({
    title: `Decommission ${device.deviceId}`,
    bodyNode: el('div', { className: 'stack-form' },
      el('p', null, `Permanently delete registration for ${device.deviceId}? The device will need to call /api/devices/register again to rejoin the fleet.`),
      errBox,
      el('div', { className: 'modal-footer' },
        el('button', { type: 'button', className: 'btn btn-outline', autofocus: true, onClick: () => closeDialog('formModalDialog') }, 'Cancel'),
        delBtn
      )
    )
  });
}

/* --------------------------------------------------------------------------
   Sub-tab 3: Spectrometers & Probes (Peripherals)
   -------------------------------------------------------------------------- */
async function renderPeripheralsTab(panel) {
  clear(panel);
  const typeSelect = el('select', { 'aria-label': 'Filter peripherals by type' },
    el('option', { value: '' }, 'All peripheral types'),
    el('option', { value: 'spectro' }, 'AS7265x Spectroscope'),
    el('option', { value: 'soil' }, 'LABART 8-in-1 Soil Probe'),
    el('option', { value: 'weather' }, 'Microclimate Station')
  );
  const tableMount = el('div');
  const peripheralsPager = createPager({ itemLabel: 'peripherals', onChange: () => loadPeripherals() });

  panel.appendChild(el('div', { className: 'panel' },
    el('div', { className: 'filter-bar' }, typeSelect),
    tableMount,
    peripheralsPager.footer
  ));

  const tableObj = createBulkTable({
    bulk: {
      resource: 'peripherals',
      noun: ['peripheral', 'peripherals'],
      keyOf: (p) => ({ id: p.id || p.serial }),
      labelOf: (p) => p.serial || p.id,
      deleteNote: 'Only the peripheral record is removed; its scans stay. A unit reappears if it syncs again.',
      onDone: () => loadPeripherals()
    },
    caption: 'Connected optical spectrometers, soil probes, and weather stations',
    columns: [
      { label: 'Serial / ID', type: 'text' },
      { label: 'Type & model', type: 'text' },
      { label: 'Farm', type: 'text' },
      { label: 'Firmware', type: 'text' },
      { label: 'Calibration', type: 'text' },
      { label: 'Scans', type: 'number', numeric: true },
      { label: 'Last seen', type: 'date' }
    ],
    emptyTitle: 'No peripheral hardware records yet',
    emptyDesc: 'Handheld AS7265x units and field probes populate here automatically as scans sync.'
  });
  tableMount.appendChild(tableObj.region);

  async function loadPeripherals() {
    try {
      const selectedType = typeSelect.value;
      const res = await apiRequest('/api/admin/peripherals', {
        query: {
          type: selectedType,
          farmId: state.scopeFarmId,
          ...peripheralsPager.query()
        }
      });
      if (tableObj.region.parentElement !== tableMount) {
        tableMount.replaceChildren(tableObj.region);
      }
      const list = res.peripherals || [];
      tableObj.setRows(list.map((p) => el('tr', null,
        el('th', { scope: 'row', className: 'mono' }, p.serial || p.id),
        el('td', null,
          el('div', null, p.model || p.type),
          el('div', { className: 'mono-meta' }, p.type)
        ),
        el('td', { className: 'mono' }, p.farmId || '—'),
        el('td', { className: 'mono' }, p.firmwareVersion || '—'),
        el('td', null, statusBadge(p.calibrationStatus || 'unknown')),
        el('td', { className: 'num', dataset: { value: String(p.totalScans || 0) } }, fmtInt(p.totalScans)),
        el('td', { className: 'mono', dataset: { value: String(p.lastSeenAt ? new Date(p.lastSeenAt).getTime() : 0) } }, fmtRelativeAge(p.lastSeenAt))
      )), list);
      peripheralsPager.render(res, list.length);
    } catch (err) {
      peripheralsPager.clear();
      clear(tableMount);
      tableMount.appendChild(errorBox(`Failed to load peripherals: ${err.message}`, () => loadPeripherals()));
    }
  }

  typeSelect.addEventListener('change', () => { peripheralsPager.reset(); loadPeripherals(); });
  await loadPeripherals();
}


