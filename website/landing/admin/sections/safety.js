/**
 * Section 7: Hydraulic Safety (killswitch + safety incidents)
 */
import { apiRequest } from '../api.js';
import {
  el, clear, fmtInt, fmtRelativeAge,
  statusBadge, createSortableTable,
  openFormModal, closeDialog, showToast, errorBox, attachInfiniteScroll
} from '../dom.js';
import { state, getFarmLabel } from '../state.js';

// The "Immutable Audit Trail" sub-tab that used to live here has moved to
// its own full Audit Logs section (sections/auditlogs.js) with KPI stat
// tiles, risk/status filters, an active-session registry, and a detail
// drawer - this section now covers killswitch + safety incidents only.
export async function renderSafetySection(container, { onOpenKillswitchModal } = {}) {
  clear(container);
  await renderKillswitchAndIncidents(container, onOpenKillswitchModal);
}

async function renderKillswitchAndIncidents(panel, onOpenKillswitchModal) {
  clear(panel);

  const scopeText = state.scopeFarmId ? getFarmLabel(state.scopeFarmId) : 'All farms (global blast radius)';
  const blastNote = el('p', { className: 'panel-note' }, `Target scope: ${scopeText} · Currently open valves: ${fmtInt(state.openValvesCount)}`);
  const blastCountEl = el('div', { className: 'mono-meta' }, `Blast radius: ${fmtInt(state.openValvesCount)} open valves`);

  const killswitchPanel = el('div', { className: 'panel' },
    el('div', { className: 'killswitch-console' },
      el('div', null,
        el('h2', { className: 'panel-title' }, 'Hydraulic emergency killswitch'),
        el('p', { className: 'panel-note', style: 'margin-top:6px;' }, 'Latches all bi-stable solenoid gates CLOSED with a -12V reverse pulse, pauses automated schedules, and creates a P1 safety incident + immutable audit log.'),
        blastNote
      ),
      el('div', { className: 'killswitch-trigger-box' },
        el('div', { style: 'font-weight:500;' }, '2-step typed authorization required'),
        blastCountEl,
        el('button', {
          type: 'button',
          className: 'btn btn-danger',
          onClick: () => onOpenKillswitchModal?.(() => renderKillswitchAndIncidents(panel, onOpenKillswitchModal))
        }, 'Trigger emergency killswitch')
      )
    )
  );
  panel.appendChild(killswitchPanel);

  apiRequest('/api/admin/fleet', { query: { farmId: state.scopeFarmId } })
    .then((fleet) => {
      const openValves = fleet.openValves ?? (fleet.plots || []).filter(p => p.valve?.state === 'OPEN').length;
      state.openValvesCount = Number(openValves) || 0;
      const totalZones = fleet.total ?? (fleet.plots || []).length;
      if (blastNote.isConnected) {
        blastNote.textContent = `Target scope: ${scopeText} · Currently open valves: ${fmtInt(state.openValvesCount)} across ${fmtInt(totalZones)} zones`;
      }
      if (blastCountEl.isConnected) {
        blastCountEl.textContent = `Blast radius: ${fmtInt(state.openValvesCount)} open valves`;
      }
    })
    .catch(() => {});

  // Safety Incidents Queue
  const statusFilter = el('select', { 'aria-label': 'Filter incidents by status' },
    el('option', { value: '' }, 'All statuses'),
    el('option', { value: 'open' }, 'Open'),
    el('option', { value: 'acknowledged' }, 'Acknowledged'),
    el('option', { value: 'resolved' }, 'Resolved')
  );
  const sevFilter = el('select', { 'aria-label': 'Filter incidents by severity' },
    el('option', { value: '' }, 'All severities'),
    el('option', { value: 'CRITICAL' }, 'CRITICAL'),
    el('option', { value: 'HIGH' }, 'HIGH'),
    el('option', { value: 'P1' }, 'P1'),
    el('option', { value: 'P2' }, 'P2'),
    el('option', { value: 'WARN' }, 'WARN')
  );
  const tableMount = el('div');
  const footerMount = el('div', { className: 'table-footer' });

  panel.appendChild(el('div', { className: 'panel' },
    el('div', { className: 'panel-head' },
      el('div', null,
        el('h2', { className: 'panel-title' }, 'Safety incidents queue'),
        el('p', { className: 'panel-note' }, 'Overpressure surges, ACK timeouts, stale open valves, and manual killswitches')
      ),
      el('div', { className: 'panel-actions' },
        statusFilter,
        sevFilter,
        el('button', { type: 'button', className: 'btn btn-outline btn-sm', onClick: () => loadIncidents(true) }, 'Refresh')
      )
    ),
    tableMount,
    footerMount
  ));

  const tableObj = createSortableTable({
    caption: 'Hydraulic and telemetry safety incidents',
    columns: [
      { label: 'Severity', type: 'text' },
      { label: 'Type', type: 'text' },
      { label: 'Farm / plot / device', type: 'text' },
      { label: 'Message', type: 'text' },
      { label: 'Status', type: 'text' },
      { label: 'Created', type: 'date' },
      { label: 'Response', sortable: false }
    ],
    emptyTitle: '0 safety incidents matched',
    emptyDesc: 'Hydraulic pressure surges, unacknowledged commands, and emergency stops will surface here.'
  });
  tableMount.appendChild(tableObj.region);

  let loadedIncidents = [];
  let incidentOffset = 0;
  const incidentLimit = 20;
  let disconnectIncidentScroll = () => {};

  async function loadIncidents(reset = true) {
    if (reset) {
      incidentOffset = 0;
      loadedIncidents = [];
    }
    try {
      const res = await apiRequest('/api/admin/safety-incidents', {
        query: {
          status: statusFilter.value,
          severity: sevFilter.value,
          farmId: state.scopeFarmId,
          limit: incidentLimit,
          offset: incidentOffset
        },
        forceRefresh: reset
      });
      if (tableObj.region.parentElement !== tableMount) {
        tableMount.replaceChildren(tableObj.region);
      }
      const page = res.incidents || [];
      loadedIncidents = reset ? page : loadedIncidents.concat(page);
      const list = loadedIncidents;
      tableObj.setRows(list.map((inc) => {
        const st = String(inc.status || 'open').toLowerCase();
        const sev = String(inc.severity || 'WARN').toUpperCase();
        return el('tr', null,
          el('td', null, statusBadge(inc.severity || 'WARN', ['CRITICAL', 'P1', 'HIGH'].includes(sev) ? 'critical' : 'warn')),
          el('td', { className: 'mono' }, inc.type || 'INCIDENT'),
          el('td', { className: 'mono' }, [inc.farmId, inc.plotId, inc.deviceId].filter(Boolean).join(' / ') || 'Global'),
          el('td', null,
            el('div', null, inc.message || '—'),
            inc.resolutionNote ? el('div', { className: 'mono-meta' }, `Resolution: ${inc.resolutionNote}`) : null
          ),
          el('td', null, statusBadge(inc.status || 'open')),
          el('td', { className: 'mono', dataset: { value: String(inc.createdAt ? new Date(inc.createdAt).getTime() : 0) } }, fmtRelativeAge(inc.createdAt)),
          el('td', null,
            el('div', { className: 'cell-actions' },
              st === 'open'
                ? el('button', { type: 'button', className: 'btn btn-outline btn-xs', onClick: () => openIncidentActionModal(inc, 'acknowledge', loadIncidents) }, 'Acknowledge')
                : null,
              st !== 'resolved'
                ? el('button', { type: 'button', className: 'btn btn-primary btn-xs', onClick: () => openIncidentActionModal(inc, 'resolve', loadIncidents) }, 'Resolve')
                : el('span', { className: 'mono-meta' }, inc.resolvedBy || 'Resolved')
            )
          )
        );
      }));

      disconnectIncidentScroll();
      clear(footerMount);
      const total = res.total ?? loadedIncidents.length;
      footerMount.appendChild(el('span', { className: 'mono-meta' }, `Showing ${loadedIncidents.length} of ${fmtInt(total)}`));
      if (res.hasMore || loadedIncidents.length < total) {
        const loadMoreBtn = el('button', {
          type: 'button',
          className: 'btn btn-outline btn-sm',
          onClick: () => {
            incidentOffset += incidentLimit;
            loadIncidents(false);
          }
        }, `Load ${incidentLimit} more`);
        footerMount.appendChild(loadMoreBtn);
        disconnectIncidentScroll = attachInfiniteScroll(loadMoreBtn, () => loadMoreBtn.click());
      }
    } catch (err) {
      clear(tableMount);
      tableMount.appendChild(errorBox(`Failed to load safety incidents: ${err.message}`, () => loadIncidents(true)));
    }
  }

  statusFilter.addEventListener('change', () => loadIncidents(true));
  sevFilter.addEventListener('change', () => loadIncidents(true));
  await loadIncidents(true);
}

function openIncidentActionModal(inc, mode, onDone) {
  const errBox = el('div', { className: 'inline-alert', role: 'alert', hidden: true });
  const isResolve = mode === 'resolve';
  const noteIn = el('textarea', {
    id: 'incActionNote',
    required: isResolve,
    placeholder: isResolve ? 'Describe root cause and physical field verification' : 'Optional acknowledgment note'
  });
  const btn = el('button', { type: 'submit', className: 'btn btn-primary' }, isResolve ? 'Resolve incident' : 'Acknowledge incident');

  const form = el('form', { className: 'stack-form' },
    el('p', null, `${inc.type || 'Incident'} (${inc.severity || 'WARN'}): ${inc.message || ''}`),
    el('div', { className: 'field' },
      el('label', { for: 'incActionNote' }, isResolve ? 'Resolution note' : 'Acknowledgment note'),
      noteIn
    ),
    errBox,
    el('div', { className: 'modal-footer' },
      el('button', { type: 'button', className: 'btn btn-outline', onClick: () => closeDialog('formModalDialog') }, 'Cancel'),
      btn
    )
  );

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    errBox.hidden = true;
    const cleanNote = noteIn.value.trim();
    if (isResolve && !cleanNote) {
      errBox.textContent = 'Provide a resolution note describing verification.';
      errBox.hidden = false;
      noteIn.focus();
      return;
    }
    btn.disabled = true;
    try {
      const path = `/api/admin/safety-incidents/${encodeURIComponent(inc.id)}/${isResolve ? 'resolve' : 'acknowledge'}`;
      const body = isResolve
        ? { resolutionNote: cleanNote }
        : { note: cleanNote || undefined };
      await apiRequest(path, { method: 'POST', body });
      closeDialog('formModalDialog');
      showToast(isResolve ? `Incident ${inc.id} resolved` : `Incident ${inc.id} acknowledged`, 'ok');
      onDone();
    } catch (err) {
      errBox.textContent = err.message;
      errBox.hidden = false;
    } finally {
      btn.disabled = false;
    }
  });

  openFormModal({ title: isResolve ? 'Resolve safety incident' : 'Acknowledge safety incident', bodyNode: form });
}

