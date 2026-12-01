/**
 * Section: Audit Logs
 *
 * Platform-wide Activity Stream (every privileged action, with field-level
 * before/after diffs and a SHA-256 tamper-evidence check recomputed on
 * every read) plus the Active Session Registry (real revocable admin web
 * sessions from adminSessionStore - not a mock list).
 */
import { apiRequest, downloadCsv, triggerJsonDownload } from '../api.js';
import {
  el, clear, fmtInt, fmtDate, fmtFullDate, fmtDurationSec,
  statusBadge, buildTabGroup, createSortableTable,
  openFormModal, closeDialog, showToast, errorBox,
  attachInfiniteScroll, openDrawer
} from '../dom.js';
import { createIcon } from '../icons.js';
import { state, getFarmLabel } from '../state.js';

const CATEGORY_OPTIONS = [
  'AUTH', 'SYSTEM', 'KILLSWITCH', 'SAFETY_INCIDENT', 'VALVE_CONTROL',
  'USER_PROVISION', 'DEVICE_FLEET', 'FIRMWARE_OTA', 'SCHEDULE',
  'FARM_MANAGEMENT', 'PLOT_MANAGEMENT', 'CROP_CATALOG', 'COMMERCIAL',
  'SUPPORT', 'SECURITY', 'AI_SYNERGY', 'SETTINGS'
];

const DATE_RANGE_OPTIONS = [
  ['', 'All Time'],
  ['24h', 'Last 24 hours'],
  ['7d', 'Last 7 days'],
  ['30d', 'Last 30 days'],
  ['90d', 'Last 90 days']
];

function riskTone(risk) {
  const r = String(risk || '').toLowerCase();
  if (r === 'high') return 'critical';
  if (r === 'medium') return 'warn';
  return 'ok';
}

function auditStatusTone(statusVal) {
  const s = String(statusVal || '').toUpperCase();
  if (s === 'FAILED') return 'critical';
  if (s === 'ALERT') return 'warn';
  return 'ok';
}

function sinceFromRange(range) {
  const days = { '24h': 1, '7d': 7, '30d': 30, '90d': 90 }[range];
  if (!days) return null;
  return new Date(Date.now() - days * 86400000).toISOString();
}

function labeledField(label, control, grow = false) {
  return el('div', { className: 'field', style: grow ? 'flex:1 1 240px;max-inline-size:340px;' : undefined },
    el('label', null, label),
    control
  );
}

function formatDiffVal(v) {
  if (v === null || v === undefined || v === '') return '—';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

export async function renderAuditLogsSection(container) {
  clear(container);

  // ---------------------------------------------------------------------
  // Filter bar (shared across both sub-tabs)
  // ---------------------------------------------------------------------
  const orgFilter = el('select', { 'aria-label': 'Filter by organization' },
    el('option', { value: '' }, 'All Organizations'),
    (state.farms || []).map(f => el('option', { value: f.id }, f.name || f.id))
  );
  const catFilter = el('select', { 'aria-label': 'Filter by event category' },
    el('option', { value: '' }, 'All Categories'),
    CATEGORY_OPTIONS.map(c => el('option', { value: c }, c))
  );
  const searchIn = el('input', { type: 'search', placeholder: 'Search actor, ID, IP, details…', 'aria-label': 'Search event logs' });
  const dateRangeFilter = el('select', { 'aria-label': 'Filter by date range' },
    DATE_RANGE_OPTIONS.map(([v, l]) => el('option', { value: v }, l))
  );
  const statusFilter = el('select', { 'aria-label': 'Filter by status' },
    el('option', { value: '' }, 'All Status'),
    ['SUCCESS', 'FAILED', 'ALERT'].map(s => el('option', { value: s }, s))
  );
  const riskFilter = el('select', { 'aria-label': 'Filter by risk level' },
    el('option', { value: '' }, 'All Risks'),
    ['Low', 'Medium', 'High'].map(r => el('option', { value: r }, r))
  );

  function resetFilters() {
    orgFilter.value = '';
    catFilter.value = '';
    searchIn.value = '';
    dateRangeFilter.value = '';
    statusFilter.value = '';
    riskFilter.value = '';
    triggerActivityReload(true);
  }

  container.appendChild(el('div', { className: 'panel' },
    el('div', { className: 'filter-bar', style: 'align-items:flex-end;' },
      labeledField('Organization Filter', orgFilter),
      labeledField('Event Category', catFilter),
      labeledField('Search Event Logs', searchIn, true),
      labeledField('Date Range', dateRangeFilter),
      labeledField('Status', statusFilter),
      labeledField('Risk Level', riskFilter)
    ),
    el('div', { style: 'margin-top:var(--space-4);' },
      el('button', { type: 'button', className: 'btn btn-outline btn-sm', onClick: resetFilters },
        createIcon('refresh-cw', 14), el('span', { style: 'margin-inline-start:6px;' }, 'Reset'))
    )
  ));

  // ---------------------------------------------------------------------
  // Stat cards
  // ---------------------------------------------------------------------
  const statCardsMount = el('div');
  container.appendChild(statCardsMount);

  function renderStatCards(stats = {}) {
    clear(statCardsMount);
    const cards = [
      { label: 'Total Audit Events', value: fmtInt(stats.totalEvents), icon: 'activity', accent: 'var(--accent-ink)' },
      { label: 'Data Modifications', value: fmtInt(stats.dataModifications), icon: 'database', accent: '#7c4fd6' },
      {
        label: 'Active User Sessions', value: fmtInt(stats.activeSessions), icon: 'users', accent: 'var(--ok)',
        onClick: () => tabs.selectTab('sessions', true)
      },
      {
        label: 'Security Alerts & Warnings', value: fmtInt(stats.securityAlerts), icon: 'alert-triangle', accent: 'var(--warn)',
        onClick: () => { riskFilter.value = 'Medium'; statusFilter.value = ''; tabs.selectTab('activity', true); }
      },
      {
        label: 'Critical Incidents', value: fmtInt(stats.criticalIncidents), icon: 'shield-alert', accent: 'var(--critical)',
        onClick: () => { riskFilter.value = 'High'; statusFilter.value = ''; tabs.selectTab('activity', true); }
      }
    ];
    statCardsMount.appendChild(el('div', { className: 'stat-cards' },
      cards.map(c => el('button', {
        type: 'button',
        className: 'stat-card',
        style: `--card-accent:${c.accent};`,
        onClick: c.onClick || undefined,
        title: c.onClick ? `View ${c.label.toLowerCase()}` : c.label
      },
        el('span', { className: 'stat-card-icon' }, createIcon(c.icon, 16)),
        el('span', { className: 'stat-card-value' }, c.value),
        el('span', { className: 'stat-card-label' }, c.label)
      ))
    ));
  }

  async function loadStats() {
    try {
      const res = await apiRequest('/api/admin/audit-logs', { query: { limit: 1, includeStats: 'true' }, forceRefresh: true });
      renderStatCards(res.stats || {});
    } catch (_) {
      clear(statCardsMount);
    }
  }

  // ---------------------------------------------------------------------
  // Sub-tabs
  // ---------------------------------------------------------------------
  const tabs = buildTabGroup({
    label: 'Audit logs',
    activeId: state.subTabs.auditlogs || 'activity',
    tabs: [
      { id: 'activity', label: 'Activity Stream' },
      { id: 'sessions', label: 'Active Session Registry' }
    ],
    onChange: (id) => {
      state.subTabs.auditlogs = id;
      loadActiveTab(id);
    }
  });
  container.appendChild(tabs.root);

  let triggerActivityReload = () => {};

  async function loadActiveTab(id) {
    const panel = tabs.getPanel(id);
    if (!panel) return;
    if (id === 'activity') await renderActivityStream(panel);
    if (id === 'sessions') await renderSessionRegistry(panel);
  }

  // Filter inputs live outside both tab panels, so their change listeners
  // are wired once here rather than re-attached (and stacking) every time
  // a tab re-renders.
  let debounceTimer = null;
  for (const input of [orgFilter, catFilter, dateRangeFilter, statusFilter, riskFilter]) {
    input.addEventListener('change', () => triggerActivityReload(true));
  }
  searchIn.addEventListener('input', () => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => triggerActivityReload(true), 280);
  });

  // Stats run in the background rather than blocking the main table - the
  // 4 aggregate counts + session list are strictly slower than a single
  // bounded log page, and the Activity Stream is the primary content here.
  loadStats();
  await loadActiveTab(state.subTabs.auditlogs || 'activity');

  // =========================================================================
  // Sub-tab 1: Activity Stream
  // =========================================================================
  async function renderActivityStream(panel) {
    clear(panel);

    let loaded = [];
    let offset = 0;
    const limit = 20;
    let disconnectScroll = () => {};

    const countPill = el('span', { className: 'badge-quiet' }, '… events');
    const tableMount = el('div');
    const footerMount = el('div', { className: 'table-footer' });

    panel.appendChild(el('div', { className: 'panel' },
      el('div', { className: 'panel-head' },
        el('div', null,
          el('h2', { className: 'panel-title' }, 'Compliance Activity Stream ', countPill),
          el('p', { className: 'panel-note' }, `Standard retention: 7 years. Logs older than 7 years are eligible for purge.`)
        ),
        el('div', { className: 'panel-actions' },
          el('button', {
            type: 'button', className: 'btn btn-outline btn-sm',
            onClick: () => downloadCsv('/api/admin/audit-logs', {
              category: catFilter.value, farmId: orgFilter.value, search: searchIn.value.trim(),
              status: statusFilter.value, riskLevel: riskFilter.value, since: sinceFromRange(dateRangeFilter.value),
              limit: 1000
            }, 'agrispectra_audit_logs')
          }, 'Export CSV'),
          el('button', {
            type: 'button', className: 'btn btn-outline btn-sm',
            onClick: () => triggerJsonDownload(loaded, 'agrispectra_audit_logs')
          }, 'Export JSON'),
          el('button', {
            type: 'button', className: 'btn btn-danger btn-sm',
            onClick: () => openPurgeModal(() => { reload(true); loadStats(); })
          }, createIcon('trash-2', 14), el('span', { style: 'margin-inline-start:6px;' }, 'Purge Audit Logs'))
        )
      ),
      tableMount,
      footerMount
    ));

    const tableObj = createSortableTable({
      caption: 'Platform audit logs',
      columns: [
        { label: 'Timestamp', type: 'date' },
        { label: 'Operator', type: 'text' },
        { label: 'Role', type: 'text' },
        { label: 'Action Category', type: 'text' },
        { label: 'IP Address', type: 'text' },
        { label: 'Location', type: 'text' },
        { label: 'Device / OS', type: 'text' },
        { label: 'Risk', type: 'text' },
        { label: 'Status', type: 'text' },
        { label: 'Trace', sortable: false }
      ],
      emptyTitle: '0 audit logs matched',
      emptyDesc: 'Administrative actions, logins, and privileged mutations appear here as they happen.'
    });
    tableMount.appendChild(tableObj.region);

    async function reload(reset = true) {
      if (reset) {
        offset = 0;
        loaded = [];
      }
      try {
        const res = await apiRequest('/api/admin/audit-logs', {
          query: {
            category: catFilter.value,
            farmId: orgFilter.value,
            search: searchIn.value.trim(),
            status: statusFilter.value,
            riskLevel: riskFilter.value,
            since: sinceFromRange(dateRangeFilter.value),
            limit,
            offset
          },
          forceRefresh: reset
        });
        if (tableObj.region.parentElement !== tableMount) {
          tableMount.replaceChildren(tableObj.region);
        }
        const items = res.logs || [];
        loaded = reset ? items : loaded.concat(items);
        const total = res.total ?? loaded.length;
        countPill.textContent = `${fmtInt(total)} events`;

        tableObj.setRows(loaded.map(l => el('tr', null,
          el('td', { className: 'mono', dataset: { value: String(l.timestamp ? new Date(l.timestamp).getTime() : 0) } }, fmtDate(l.timestamp)),
          el('td', { className: 'mono' },
            el('div', null, l.actor || l.actorUid || '—'),
            l.farmId ? el('div', { className: 'mono-meta' }, getFarmLabel(l.farmId)) : null
          ),
          el('td', null, l.actorRole || '—'),
          el('td', null,
            el('div', null, l.action || '—'),
            el('div', { className: 'mono-meta' }, l.category || '')
          ),
          el('td', { className: 'mono' }, l.ipAddress || '—'),
          el('td', null, l.location || '—'),
          el('td', null, l.deviceLabel || l.device || '—'),
          el('td', null, statusBadge(l.riskLevel || 'Low', riskTone(l.riskLevel))),
          el('td', null, statusBadge(l.status || 'SUCCESS', auditStatusTone(l.status))),
          el('td', null,
            el('button', { type: 'button', className: 'icon-btn', 'aria-label': `View trace for ${l.action || 'event'}`, onClick: () => openAuditDetailDrawer(l) },
              createIcon('eye', 16))
          )
        )));

        disconnectScroll();
        clear(footerMount);
        footerMount.appendChild(el('span', { className: 'mono-meta' }, `Showing ${loaded.length} of ${fmtInt(total)}`));
        if (loaded.length < total) {
          const loadMoreBtn = el('button', {
            type: 'button', className: 'btn btn-outline btn-sm',
            onClick: () => { offset += limit; reload(false); }
          }, `Load ${limit} more`);
          footerMount.appendChild(loadMoreBtn);
          disconnectScroll = attachInfiniteScroll(loadMoreBtn, () => loadMoreBtn.click());
        }
      } catch (err) {
        clear(footerMount);
        clear(tableMount);
        tableMount.appendChild(errorBox(`Failed to load audit logs: ${err.message}`, () => reload(true)));
      }
    }

    triggerActivityReload = reload;
    await reload(true);
  }

  // =========================================================================
  // Sub-tab 2: Active Session Registry
  // =========================================================================
  async function renderSessionRegistry(panel) {
    clear(panel);

    let sessions = [];
    let page = 0;
    let pageSize = 10;

    const tableMount = el('div');
    const footerMount = el('div', { className: 'table-footer', style: 'justify-content:space-between;' });

    panel.appendChild(el('div', { className: 'panel' },
      el('div', { className: 'panel-head' },
        el('h2', { className: 'panel-title' }, 'Active User Sessions Registry'),
        el('button', { type: 'button', className: 'btn btn-outline btn-sm', onClick: () => load() }, 'Refresh')
      ),
      tableMount,
      footerMount
    ));

    const tableObj = createSortableTable({
      caption: 'Active admin web sessions',
      columns: [
        { label: 'Session ID', type: 'text' },
        { label: 'Username', type: 'text' },
        { label: 'Email', type: 'text' },
        { label: 'Login Time', type: 'date' },
        { label: 'Duration', sortable: false },
        { label: 'IP Address', type: 'text' },
        { label: 'Geo-Location', type: 'text' },
        { label: 'OS / Browser', type: 'text' },
        { label: 'Status', type: 'text' },
        { label: 'Action', sortable: false }
      ],
      emptyTitle: '0 active sessions',
      emptyDesc: 'Admin console logins appear here for as long as their session token remains valid.'
    });
    tableMount.appendChild(tableObj.region);

    function renderPage() {
      const total = sessions.length;
      const start = page * pageSize;
      const pageItems = sessions.slice(start, start + pageSize);

      tableObj.setRows(pageItems.map(s => {
        const isEmail = String(s.username || '').includes('@');
        const durationSec = s.createdAt ? Math.max(0, Math.floor((Date.now() - new Date(s.createdAt).getTime()) / 1000)) : null;
        return el('tr', null,
          el('td', { className: 'mono' }, s.sessionId),
          el('td', null, s.username || '—'),
          el('td', { className: 'mono' }, isEmail ? s.username : '—'),
          el('td', { className: 'mono', dataset: { value: String(s.createdAt ? new Date(s.createdAt).getTime() : 0) } }, fmtDate(s.createdAt)),
          el('td', null, fmtDurationSec(durationSec)),
          el('td', { className: 'mono' }, s.ipAddress || '—'),
          el('td', null, s.location || '—'),
          el('td', null, s.deviceLabel || s.device || '—'),
          el('td', null, statusBadge('ACTIVE', 'ok')),
          el('td', null,
            el('button', {
              type: 'button', className: 'btn btn-outline btn-xs',
              onClick: () => openTerminateModal(s, () => load())
            }, 'Terminate')
          )
        );
      }));

      clear(footerMount);
      const pageSizeSelect = el('select', { 'aria-label': 'Sessions per page', style: 'width:auto;min-inline-size:64px;' },
        [10, 25, 50].map(n => el('option', { value: String(n), selected: n === pageSize }, String(n)))
      );
      pageSizeSelect.addEventListener('change', () => {
        pageSize = Number(pageSizeSelect.value) || 10;
        page = 0;
        renderPage();
      });

      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      footerMount.appendChild(el('div', { style: 'display:flex;align-items:center;gap:var(--space-2);flex-wrap:wrap;' },
        el('span', { className: 'mono-meta' },
          total === 0 ? 'Showing 0 of 0 sessions' : `Showing ${start + 1} to ${Math.min(start + pageSize, total)} of ${fmtInt(total)} sessions`
        ),
        el('span', { className: 'mono-meta', style: 'margin-inline-start:12px;' }, 'Show:'),
        pageSizeSelect,
        el('span', { className: 'mono-meta' }, 'per page')
      ));
      footerMount.appendChild(el('div', { className: 'cell-actions' },
        el('button', {
          type: 'button', className: 'btn btn-outline btn-sm', disabled: page === 0,
          onClick: () => { page -= 1; renderPage(); }
        }, 'Prev'),
        el('span', { className: 'mono-meta' }, `Page ${totalPages === 0 ? 0 : page + 1} of ${totalPages}`),
        el('button', {
          type: 'button', className: 'btn btn-outline btn-sm', disabled: page >= totalPages - 1,
          onClick: () => { page += 1; renderPage(); }
        }, 'Next')
      ));
    }

    async function load() {
      try {
        const res = await apiRequest('/api/admin/sessions', { forceRefresh: true });
        if (tableObj.region.parentElement !== tableMount) {
          tableMount.replaceChildren(tableObj.region);
        }
        sessions = res.sessions || [];
        page = 0;
        renderPage();
      } catch (err) {
        clear(tableMount);
        tableMount.appendChild(errorBox(`Failed to load active sessions: ${err.message}`, () => load()));
      }
    }

    await load();
  }

  // =========================================================================
  // Modals & detail drawer
  // =========================================================================
  function openPurgeModal(onDone) {
    const errBox = el('div', { className: 'inline-alert', role: 'alert', hidden: true });
    const daysInput = el('input', { id: 'purgeDays', type: 'number', min: '1', value: '2555' });
    const btn = el('button', { type: 'submit', className: 'btn btn-danger' }, 'Purge logs');

    const form = el('form', { className: 'stack-form' },
      el('p', null, 'Permanently deletes audit log entries older than the retention window below. This cannot be undone.'),
      el('div', { className: 'field' },
        el('label', { for: 'purgeDays' }, 'Retention window (days)'),
        daysInput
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
      btn.disabled = true;
      try {
        const res = await apiRequest('/api/admin/audit-logs/purge', {
          method: 'POST',
          body: { olderThanDays: Number(daysInput.value) || 2555 }
        });
        closeDialog('formModalDialog');
        showToast(`Purged ${fmtInt(res.purged)} audit log(s) older than ${res.retentionDays} days`, 'ok');
        onDone?.();
      } catch (err) {
        errBox.textContent = err.message;
        errBox.hidden = false;
      } finally {
        btn.disabled = false;
      }
    });

    openFormModal({ title: 'Purge audit logs', bodyNode: form });
  }

  function openTerminateModal(session, onDone) {
    const errBox = el('div', { className: 'inline-alert', role: 'alert', hidden: true });
    const btn = el('button', { type: 'submit', className: 'btn btn-danger' }, 'Terminate session');

    const form = el('form', { className: 'stack-form' },
      el('p', null, `Immediately revoke session ${session.sessionId} (${session.username || 'unknown user'})? They will be signed out and must log in again.`),
      errBox,
      el('div', { className: 'modal-footer' },
        el('button', { type: 'button', className: 'btn btn-outline', onClick: () => closeDialog('formModalDialog') }, 'Cancel'),
        btn
      )
    );

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      errBox.hidden = true;
      btn.disabled = true;
      try {
        await apiRequest(`/api/admin/sessions/${encodeURIComponent(session.sessionId)}/terminate`, { method: 'POST' });
        closeDialog('formModalDialog');
        showToast(`Session ${session.sessionId} terminated`, 'ok');
        onDone?.();
        loadStats();
      } catch (err) {
        errBox.textContent = err.message;
        errBox.hidden = false;
      } finally {
        btn.disabled = false;
      }
    });

    openFormModal({ title: 'Terminate session', bodyNode: form });
  }

  function buildDiffSection(log) {
    const hasDiff = (log.oldState !== null && log.oldState !== undefined) || (log.newState !== null && log.newState !== undefined);
    if (!hasDiff) return null;

    const oldObj = (log.oldState && typeof log.oldState === 'object' && !Array.isArray(log.oldState)) ? log.oldState : null;
    const newObj = (log.newState && typeof log.newState === 'object' && !Array.isArray(log.newState)) ? log.newState : null;

    if (oldObj || newObj) {
      const keys = [...new Set([...Object.keys(oldObj || {}), ...Object.keys(newObj || {})])];
      const changedKeys = keys.filter(k => JSON.stringify(oldObj?.[k] ?? null) !== JSON.stringify(newObj?.[k] ?? null));
      if (changedKeys.length > 0) {
        return el('div', { style: 'margin-bottom:var(--space-4);' },
          el('div', { className: 'kv-label', style: 'margin-bottom:var(--space-2);' }, 'STATE MODIFICATIONS (PAST VS CURRENT)'),
          el('div', { className: 'diff-table-wrap' },
            el('table', null,
              el('thead', null, el('tr', null, el('th', null, 'Field'), el('th', null, 'Past Data (Old)'), el('th', null, 'Current Data (New)'))),
              el('tbody', null, changedKeys.map(k => el('tr', null,
                el('td', null, k),
                el('td', { className: 'diff-cell-old' }, formatDiffVal(oldObj?.[k])),
                el('td', { className: 'diff-cell-new' }, formatDiffVal(newObj?.[k]))
              )))
            )
          )
        );
      }
    }

    return el('div', { style: 'margin-bottom:var(--space-4);' },
      el('div', { className: 'kv-label', style: 'margin-bottom:var(--space-2);' }, 'STATE MODIFICATIONS (PAST VS CURRENT)'),
      el('div', { className: 'diff-box' },
        el('div', null, el('div', { className: 'mono-meta', style: 'margin-bottom:4px;' }, 'Past (old)'), el('pre', { className: 'json-pre' }, JSON.stringify(log.oldState ?? null, null, 2))),
        el('div', null, el('div', { className: 'mono-meta', style: 'margin-bottom:4px;' }, 'Current (new)'), el('pre', { className: 'json-pre' }, JSON.stringify(log.newState ?? null, null, 2)))
      )
    );
  }

  async function openAuditDetailDrawer(log) {
    const integrityNote = log.integrityVerified === true
      ? 'SHA-256 Verified'
      : log.integrityVerified === false
        ? 'SHA-256 MISMATCH — record may have been altered'
        : 'Integrity hash unavailable (recorded before verification was added)';

    const chronologyMount = el('div', null, el('p', { className: 'mono-meta' }, 'Loading…'));

    const body = el('div', null,
      el('div', { style: 'display:flex;align-items:center;gap:8px;margin-bottom:8px;' },
        statusBadge(log.riskLevel || 'Low', riskTone(log.riskLevel))
      ),
      el('h3', { style: 'margin:0 0 4px;font-size:1.0625rem;font-weight:500;' }, log.action || 'OPERATION'),
      el('p', { className: 'mono-meta', style: 'margin-bottom:var(--space-4);' }, `Audit ID: ${log.id || '—'} · ${integrityNote}`),
      el('div', { className: 'kv-grid' },
        kv('Operator', log.actor || '—'),
        kv('Role', log.actorRole || '—'),
        kv('IP Address', log.ipAddress || '—'),
        kv('Location', log.location || '—'),
        kv('Device / OS', log.deviceLabel || log.device || '—'),
        kv('Category', log.category || '—'),
        kv('Status', log.status || '—'),
        kv('Timestamp', fmtFullDate(log.timestamp)),
        log.farmId ? kv('Farm', getFarmLabel(log.farmId)) : null,
        log.targetId ? kv(String(log.targetId).startsWith('SESS-') ? 'Session ID' : 'Target', log.targetId) : null
      ),
      log.reason ? el('p', { className: 'panel-note', style: 'margin-bottom:var(--space-4);' }, log.reason) : null,
      buildDiffSection(log),
      el('div', { className: 'kv-label', style: 'margin-bottom:var(--space-2);' }, 'SESSION CHRONOLOGY'),
      chronologyMount,
      el('div', { style: 'margin-top:var(--space-5);' },
        el('button', {
          type: 'button', className: 'btn btn-outline btn-block',
          onClick: async () => {
            try {
              await navigator.clipboard.writeText(log.id || '');
              showToast('Log ID copied', 'ok');
            } catch (_) {
              showToast('Could not copy to clipboard', 'warn');
            }
          }
        }, createIcon('copy', 14), el('span', { style: 'margin-inline-start:6px;' }, 'Copy Log ID'))
      )
    );

    openDrawer({ eyebrow: log.severity || 'INFO', title: log.category || 'Audit Event', bodyNode: body });

    // Chronology + related flags load after the drawer opens so the modal
    // itself appears instantly rather than waiting on a second network call.
    try {
      const res = await apiRequest('/api/admin/audit-logs', {
        query: { actor: log.actor || log.actorUid || '', limit: 25 }
      });
      const siblings = (res.logs || [])
        .filter(l => l.id !== log.id)
        .filter(l => Math.abs(new Date(l.timestamp).getTime() - new Date(log.timestamp).getTime()) < 60 * 60 * 1000)
        .sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

      clear(chronologyMount);
      if (siblings.length === 0) {
        chronologyMount.appendChild(el('p', { className: 'panel-note' }, 'No other activity from this operator within the hour of this event.'));
      } else {
        chronologyMount.appendChild(el('div', { className: 'timeline' },
          siblings.map(s => el('div', { className: 'timeline-item' },
            el('span', { className: 'timeline-dot' }),
            el('span', { className: 'timeline-time' }, fmtDate(s.timestamp)),
            statusBadge(s.action || s.category, auditStatusTone(s.status))
          ))
        ));
      }

      const flagged = siblings.filter(l => String(l.severity || '').toUpperCase() !== 'INFO');
      chronologyMount.appendChild(el('div', { className: 'kv-label', style: 'margin:var(--space-4) 0 var(--space-2);' }, 'RELATED ACTIVITY FLAGS'));
      chronologyMount.appendChild(
        flagged.length === 0
          ? el('p', { className: 'panel-note' }, 'No related access flags in this session slot.')
          : el('div', { className: 'timeline' }, flagged.map(l => el('div', { className: 'timeline-item' },
              el('span', { className: 'timeline-dot' }),
              statusBadge(l.severity, l.severity === 'CRITICAL' ? 'critical' : 'warn'),
              el('span', { className: 'mono-meta' }, l.action || l.category)
            )))
      );
    } catch (_) {
      clear(chronologyMount);
      chronologyMount.appendChild(el('p', { className: 'panel-note' }, 'Could not load related activity.'));
    }
  }
}

function kv(label, value) {
  return el('div', { className: 'kv-item' },
    el('span', { className: 'kv-label' }, label),
    el('span', { className: 'kv-val' }, value)
  );
}
