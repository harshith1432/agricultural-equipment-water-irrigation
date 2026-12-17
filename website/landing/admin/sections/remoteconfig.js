/**
 * Section: Remote App Management
 *
 * Control the installed mobile app without a new release: features,
 * layouts, navigation, text, themes, content, targeting, versioned
 * publishing with rollback, and delivery analytics.
 *
 * Modules: Publish & versions · Features · Dynamic UI · Theme · Content ·
 *          Audiences · Behaviour & updates · Analytics
 */
import {
  el, clear, statusBadge, fmtDate, fmtInt, fmtRelativeAge, showToast,
  openFormModal, closeDialog, buildTabGroup, emptyBox, errorBox, skeletonPanel
} from '../dom.js';
import { renderHorizontalBars } from '../charts.js';
import {
  rc, loadCatalog, loadState, onStateChange, rcGet, rcPost, field, textInput, selectInput,
  dateTimeInput
} from './remoteconfig-common.js';
import {
  renderFeatureCenter, renderUiEditor, renderThemeEditor, renderContentEditor,
  renderAudienceEditor, renderBehaviourEditor, renderPhonePreview
} from './remoteconfig-editors.js';

const VERSION_TONES = {
  published: 'ok',
  testing: 'warn',
  scheduled: 'warn',
  superseded: 'neutral',
  rolled_back: 'critical',
  cancelled: 'neutral'
};

let activeTab = 'publish';

export async function renderRemoteConfigSection(container) {
  clear(container);
  container.appendChild(skeletonPanel({ lines: 6, label: 'Loading remote app configuration' }));
  try {
    await loadCatalog();
    await loadState();
  } catch (err) {
    clear(container);
    container.appendChild(errorBox(`Could not load the remote configuration: ${err.message}`, () => renderRemoteConfigSection(container)));
    return;
  }
  clear(container);

  const statusBar = el('div', { className: 'rc-statusbar', role: 'status', 'aria-live': 'polite' });
  container.appendChild(statusBar);
  const drawStatus = () => drawStatusBar(statusBar, () => tabs.selectTab('publish', true));
  drawStatus();
  const off = onStateChange(() => {
    if (!statusBar.isConnected) { off(); return; }
    drawStatus();
  });

  const renderers = {
    publish: (panel) => renderPublishing(panel),
    features: (panel) => renderFeatureCenter(panel),
    ui: (panel) => renderUiEditor(panel, { onPreview: () => openPreviewModal() }),
    theme: (panel) => renderThemeEditor(panel),
    content: (panel) => renderContentEditor(panel),
    audiences: (panel) => renderAudienceEditor(panel),
    behaviour: (panel) => renderBehaviourEditor(panel),
    analytics: (panel) => renderAnalytics(panel)
  };

  const tabs = buildTabGroup({
    label: 'Remote app management modules',
    activeId: activeTab,
    tabs: [
      { id: 'publish', label: 'Publish & versions' },
      { id: 'features', label: 'Features' },
      { id: 'ui', label: 'Dynamic UI' },
      { id: 'theme', label: 'Theme' },
      { id: 'content', label: 'Content' },
      { id: 'audiences', label: 'Targeting' },
      { id: 'behaviour', label: 'Behaviour & updates' },
      { id: 'analytics', label: 'Analytics' }
    ],
    onChange: (id, panel) => {
      activeTab = id;
      if (panel) renderers[id]?.(panel);
    }
  });
  container.appendChild(tabs.root);
  renderers[activeTab]?.(tabs.getPanel(activeTab));
}

function drawStatusBar(bar, goPublish) {
  const s = rc.state;
  clear(bar);
  const live = s.activeVersion;
  const validation = s.validation || { errors: [], warnings: [] };
  const unsaved = [...rc.dirty];
  bar.appendChild(el('div', { className: 'rc-status-item' },
    el('span', { className: 'kpi-label' }, 'Live'),
    el('strong', null, live ? `v${live.version}` : 'Built-in defaults'),
    live ? el('span', { className: 'mono-meta' }, `${fmtRelativeAge(live.publishedAt)} by ${live.createdBy}`) : null
  ));
  if (s.testingVersion) {
    bar.appendChild(el('div', { className: 'rc-status-item' }, el('span', { className: 'kpi-label' }, 'Testers'), el('strong', null, `v${s.testingVersion.version}`)));
  }
  if (s.scheduled?.length) {
    bar.appendChild(el('div', { className: 'rc-status-item' }, el('span', { className: 'kpi-label' }, 'Scheduled'), el('strong', null, `v${s.scheduled[0].version}`), el('span', { className: 'mono-meta' }, fmtDate(s.scheduled[0].publishAt))));
  }
  bar.appendChild(el('div', { className: 'rc-status-item' },
    el('span', { className: 'kpi-label' }, 'Draft'),
    el('strong', null, s.pendingChangeCount ? `${s.pendingChangeCount} change(s) not live` : 'Same as live'),
    s.pendingSections?.length ? el('span', { className: 'mono-meta' }, s.pendingSections.join(', ')) : null
  ));
  bar.appendChild(el('div', { className: 'rc-status-item' },
    el('span', { className: 'kpi-label' }, 'Validation'),
    validation.errors.length ? statusBadge(`${validation.errors.length} error(s)`, 'critical') : statusBadge('valid', 'ok')
  ));
  if (unsaved.length) {
    bar.appendChild(el('div', { className: 'rc-status-item' }, el('span', { className: 'kpi-label' }, 'Unsaved'), statusBadge(unsaved.join(', '), 'warn')));
  }
  bar.appendChild(el('div', { className: 'rc-status-actions' },
    el('button', { type: 'button', className: 'btn btn-outline btn-sm', onClick: () => openPreviewModal() }, 'Preview'),
    el('button', { type: 'button', className: 'btn btn-primary btn-sm', onClick: goPublish }, 'Review & publish')
  ));
}

// ===========================================================================
// F. Publishing workflow + Version & Configuration Management
// ===========================================================================

async function renderPublishing(mount) {
  // Redraw when the draft/live state changes elsewhere (another module
  // saved, or a refresh finished) so the panel never publishes against a
  // stale revision or shows an out-of-date diff.
  if (mount._rcOff) mount._rcOff();
  const off = onStateChange(() => {
    if (!mount.isConnected || mount.hidden) { off(); mount._rcOff = null; return; }
    renderPublishing(mount);
  });
  mount._rcOff = off;
  clear(mount);
  const s = rc.state;
  const validation = s.validation || { errors: [], warnings: [] };
  const changesMount = el('div');
  const historyMount = el('div');
  const compareMount = el('div');

  // --- Publish panel ---
  let note = '';
  let publishAt = null;
  const noteIn = textInput('', (v) => { note = v; }, { placeholder: 'What changed and why (shown in history and the audit log)', maxLength: 300 });
  const canPublish = rc.perms.canPublish;
  const canTest = rc.perms.canTest;
  const blocked = validation.errors.length > 0;

  const publishBtn = el('button', { type: 'button', className: 'btn btn-primary', disabled: blocked || !canPublish || (s.activeVersion && !s.pendingChangeCount), title: (!s.activeVersion || s.pendingChangeCount) ? null : 'Nothing to publish: the draft matches the live configuration' }, 'Publish to everyone now');
  const testBtn = el('button', { type: 'button', className: 'btn btn-outline', disabled: blocked || !canTest }, 'Publish to internal testers');
  const scheduleBtn = el('button', { type: 'button', className: 'btn btn-outline', disabled: blocked || !canPublish }, 'Schedule');
  const discardBtn = el('button', { type: 'button', className: 'btn btn-danger-outline btn-sm', disabled: !rc.perms.canEdit || !s.pendingChangeCount }, 'Discard draft (reset to live)');
  const rollbackBtn = el('button', { type: 'button', className: 'btn btn-danger-outline', disabled: !rc.perms.canRollback || !s.activeVersion }, 'Roll back live version');

  const doPublish = async (mode, btn) => {
    if (rc.dirty.size) {
      showToast(`Save or discard your edits in: ${[...rc.dirty].join(', ')}`, 'warn');
      return;
    }
    if (mode === 'scheduled' && !publishAt) {
      showToast('Pick a publish time first', 'warn');
      return;
    }
    btn.disabled = true;
    try {
      const { version } = await rcPost('/publish', { mode, note, publishAt, baseRevision: rc.state.draftRevision });
      const msg = mode === 'testing'
        ? `v${version.version} is live for internal testers`
        : mode === 'scheduled'
          ? `v${version.version} scheduled for ${fmtDate(version.publishAt)}`
          : `v${version.version} published - apps pick it up on their next check (instantly if connected)`;
      showToast(msg, 'ok');
      await loadState({ resetWork: true });
      renderPublishing(mount);
    } catch (err) {
      showToast(err.message, 'critical');
      btn.disabled = false;
      await loadState();
    }
  };
  publishBtn.addEventListener('click', () => doPublish('now', publishBtn));
  testBtn.addEventListener('click', () => doPublish('testing', testBtn));
  scheduleBtn.addEventListener('click', () => doPublish('scheduled', scheduleBtn));
  discardBtn.addEventListener('click', async () => {
    if (!window.confirm('Discard every unpublished change and reset the draft to the live configuration?')) return;
    try {
      await rcPost('/draft/discard', { baseRevision: rc.state.draftRevision });
      await loadState({ resetWork: true });
      showToast('Draft reset to the live configuration', 'ok');
      renderPublishing(mount);
    } catch (err) {
      showToast(err.message, 'critical');
    }
  });
  rollbackBtn.addEventListener('click', async () => {
    const reason = window.prompt(`Roll back v${s.activeVersion?.version} to the previous live configuration now? Reason:`);
    if (reason === null) return;
    rollbackBtn.disabled = true;
    try {
      const { version } = await rcPost('/rollback', { reason });
      showToast(`Rolled back - v${version.version} is live`, 'ok');
      await loadState();
      renderPublishing(mount);
    } catch (err) {
      showToast(err.message, 'critical');
      rollbackBtn.disabled = false;
    }
  });

  mount.appendChild(el('div', { className: 'panel' },
    el('div', { className: 'panel-head' },
      el('div', null,
        el('h2', { className: 'panel-title' }, 'Publishing workflow'),
        el('p', { className: 'panel-note' }, '1 Edit the draft in any module · 2 Preview · 3 Validate · 4 Publish (testers, scheduled or everyone) · 5 New version is created · 6 Apps fetch it (connected apps get a push) · 7 Supported changes apply live · 8 Watch Analytics · 9 Roll back if needed.')
      ),
      el('div', { className: 'panel-actions' }, rollbackBtn)
    ),
    blocked
      ? el('div', { className: 'inline-alert', role: 'alert' },
        el('strong', null, `Publishing is blocked by ${validation.errors.length} validation error(s):`),
        el('ul', { className: 'rc-issue-list' }, validation.errors.slice(0, 20).map(e => el('li', null, `${e.path}: ${e.message}`))))
      : el('div', { className: 'rc-ok-callout' }, s.pendingChangeCount ? `Draft is valid: ${s.pendingChangeCount} change(s) ready to publish.` : 'Draft is valid and identical to the live configuration.'),
    validation.warnings.length
      ? el('div', { className: 'warn-callout', style: 'margin-top:8px' }, el('ul', { className: 'rc-issue-list' }, validation.warnings.slice(0, 10).map(w => el('li', null, `${w.path}: ${w.message}`))))
      : null,
    !canPublish ? el('p', { className: 'field-hint' }, 'Only super admins can publish app-wide changes. You can save drafts and publish to internal testers.') : null,
    el('div', { className: 'stack-form', style: 'margin-top:12px' },
      field('Change note', noteIn),
      el('div', { className: 'form-grid-2' },
        field('Schedule for (optional)', dateTimeInput(null, (v) => { publishAt = v; })),
        el('div', { className: 'field' }, el('label', null, ' '), el('div', { className: 'cell-actions' }, scheduleBtn))
      ),
      el('div', { className: 'cell-actions' },
        el('button', { type: 'button', className: 'btn btn-outline', onClick: () => openPreviewModal() }, 'Preview as a user'),
        testBtn,
        publishBtn
      ),
      el('div', null, discardBtn)
    )
  ));

  // --- Pending changes (draft vs live) ---
  mount.appendChild(el('div', { className: 'panel' },
    el('div', { className: 'panel-head' }, el('div', null,
      el('h2', { className: 'panel-title' }, 'Changes in the draft'),
      el('p', { className: 'panel-note' }, 'Compared with the live configuration.')
    )),
    changesMount
  ));
  drawDiff(changesMount, 'live', 'draft');

  // --- History ---
  mount.appendChild(el('div', { className: 'panel' },
    el('div', { className: 'panel-head' }, el('div', null,
      el('h2', { className: 'panel-title' }, 'Configuration versions'),
      el('p', { className: 'panel-note' }, 'Every publish creates an immutable, checksummed version. Rollbacks and restores publish a new version number so devices never go backwards. All actions are in Audit Logs (category REMOTE_CONFIG).')
    )),
    historyMount
  ));
  drawHistory(historyMount, () => renderPublishing(mount));

  // --- Compare ---
  mount.appendChild(el('div', { className: 'panel' },
    el('div', { className: 'panel-head' }, el('div', null, el('h2', { className: 'panel-title' }, 'Compare configurations'))),
    compareMount
  ));
  drawCompare(compareMount);
}

async function drawDiff(mount, from, to) {
  clear(mount);
  mount.appendChild(el('p', { className: 'panel-note' }, 'Loading…'));
  try {
    const res = await rcGet('/compare', { from, to });
    clear(mount);
    if (!res.changeCount) {
      mount.appendChild(emptyBox('No differences', `${from} and ${to} are identical.`));
      return;
    }
    const fmt = (v) => (v === null || v === undefined ? '—' : typeof v === 'object' ? JSON.stringify(v) : String(v));
    mount.appendChild(el('div', { className: 'table-region', tabindex: '0', role: 'region', 'aria-label': `Differences ${from} to ${to}` },
      el('table', { className: 'data-table' },
        el('caption', { className: 'visually-hidden' }, `Differences between ${from} and ${to}`),
        el('thead', null, el('tr', null, ['Setting', 'Change', String(from), String(to)].map(h => el('th', { scope: 'col' }, h)))),
        el('tbody', null, res.changes.slice(0, 300).map(c => el('tr', null,
          el('td', { className: 'mono' }, c.path),
          el('td', null, statusBadge(c.kind, c.kind === 'removed' ? 'critical' : c.kind === 'added' ? 'ok' : 'warn')),
          el('td', { className: 'diff-cell-old', title: fmt(c.before) }, el('span', { className: 'cell-truncate' }, fmt(c.before))),
          el('td', { className: 'diff-cell-new', title: fmt(c.after) }, el('span', { className: 'cell-truncate' }, fmt(c.after)))
        )))
      )
    ));
    if (res.changeCount > 300) mount.appendChild(el('p', { className: 'field-hint' }, `Showing 300 of ${res.changeCount} differences.`));
  } catch (err) {
    clear(mount);
    mount.appendChild(errorBox(err.message));
  }
}

async function drawHistory(mount, onChanged) {
  clear(mount);
  let versions;
  try {
    versions = (await rcGet('/versions', { limit: 100 })).versions;
  } catch (err) {
    mount.appendChild(errorBox(err.message));
    return;
  }
  if (!versions.length) {
    mount.appendChild(emptyBox('Nothing published yet', 'The app is running on its built-in configuration (v0).'));
    return;
  }
  const act = async (fn, okMsg) => {
    try {
      await fn();
      showToast(okMsg, 'ok');
      await loadState();
      onChanged();
    } catch (err) {
      showToast(err.message, 'critical');
    }
  };
  const rows = versions.map(v => {
    const actions = [];
    const prev = versions.find(x => x.version < v.version);
    actions.push(el('button', { type: 'button', className: 'btn btn-ghost btn-xs', onClick: () => openDiffModal(prev ? prev.version : 0, v.version) }, 'Changes'));
    if ((v.status === 'testing' || v.status === 'scheduled') && rc.perms.canPublish) {
      actions.push(el('button', { type: 'button', className: 'btn btn-outline btn-xs', onClick: () => act(() => rcPost(`/versions/${v.version}/promote`, {}), `v${v.version} promoted to everyone`) }, 'Publish to everyone'));
    }
    if (v.status === 'scheduled' && rc.perms.canPublish) {
      actions.push(el('button', { type: 'button', className: 'btn btn-danger-outline btn-xs', onClick: () => act(() => rcPost(`/versions/${v.version}/cancel`, {}), `Scheduled v${v.version} cancelled`) }, 'Cancel'));
    }
    if (rc.perms.canEdit && v.integrityOk) {
      actions.push(el('button', { type: 'button', className: 'btn btn-ghost btn-xs', onClick: () => act(async () => { await rcPost(`/versions/${v.version}/restore`, { publish: false }); await loadState({ resetWork: true }); }, `v${v.version} copied into the draft`) }, 'Restore to draft'));
    }
    if (rc.perms.canPublish && v.integrityOk && v.version !== rc.state.activeVersion?.version) {
      actions.push(el('button', { type: 'button', className: 'btn btn-outline btn-xs', onClick: () => {
        if (!window.confirm(`Publish the content of v${v.version} to everyone now (as a new version)?`)) return;
        act(() => rcPost(`/versions/${v.version}/restore`, { publish: true }), `v${v.version} restored and published`);
      } }, 'Restore & publish'));
    }
    return el('tr', null,
      el('td', { 'data-value': v.version }, el('strong', null, `v${v.version}`), v.version === rc.state.activeVersion?.version ? el('span', { className: 'badge-quiet', style: 'margin-inline-start:6px' }, 'live') : null),
      el('td', null, statusBadge(v.status.replace('_', ' '), VERSION_TONES[v.status]), v.integrityOk ? null : statusBadge('integrity failed', 'critical')),
      el('td', null, v.source + (v.basedOn !== null && v.basedOn !== undefined ? ` (from v${v.basedOn})` : '')),
      el('td', null, (v.changedSections || []).join(', ') || '—', v.changeCount !== null ? el('div', { className: 'mono-meta' }, `${v.changeCount} change(s)`) : null),
      el('td', { title: v.note }, el('span', { className: 'cell-truncate' }, v.note || '—')),
      el('td', null, v.createdBy || '—'),
      el('td', { 'data-value': Date.parse(v.publishedAt || v.publishAt || v.createdAt) }, v.status === 'scheduled' ? `goes live ${fmtDate(v.publishAt)}` : fmtDate(v.publishedAt || v.createdAt)),
      el('td', null, el('div', { className: 'cell-actions' }, actions))
    );
  });
  mount.appendChild(el('div', { className: 'table-region', tabindex: '0', role: 'region', 'aria-label': 'Configuration versions' },
    el('table', { className: 'data-table' },
      el('caption', { className: 'visually-hidden' }, 'Configuration versions'),
      el('thead', null, el('tr', null, ['Version', 'Status', 'Source', 'Sections', 'Note', 'By', 'When', 'Actions'].map(h => el('th', { scope: 'col' }, h)))),
      el('tbody', null, rows)
    )
  ));
}

function openDiffModal(from, to) {
  const body = el('div');
  openFormModal({ title: `Changes v${from} → v${to}`, bodyNode: body, large: true });
  drawDiff(body, String(from), String(to));
}

async function drawCompare(mount) {
  clear(mount);
  let versions = [];
  try {
    versions = (await rcGet('/versions', { limit: 100 })).versions;
  } catch {}
  const opts = [['draft', 'Draft'], ['live', 'Live'], ['0', 'v0 (built-in)'], ...versions.map(v => [String(v.version), `v${v.version} (${v.status})`])];
  let from = 'live';
  let to = 'draft';
  const out = el('div');
  const run = () => drawDiff(out, from, to);
  mount.appendChild(el('div', { className: 'filter-bar' },
    field('From', selectInput(opts, from, (v) => { from = v; })),
    field('To', selectInput(opts, to, (v) => { to = v; })),
    el('button', { type: 'button', className: 'btn btn-outline btn-sm', onClick: run }, 'Compare')
  ));
  mount.appendChild(out);
}

// ===========================================================================
// Preview as a user
// ===========================================================================

function openPreviewModal() {
  const ctx = { uid: '', email: '', role: 'farm_owner', platform: 'android', appVersion: '1.2.0', farmId: '' };
  let source = 'draft';
  const out = el('div', { className: 'rc-preview-out' });
  const run = async () => {
    clear(out);
    out.appendChild(el('p', { className: 'panel-note' }, 'Resolving…'));
    try {
      const res = await rcPost('/preview', { context: ctx, source });
      clear(out);
      const reasons = res.reasons || {};
      const featureRows = Object.entries(reasons).map(([k, r]) => el('tr', null,
        el('td', { className: 'mono' }, k),
        el('td', null, statusBadge(r.enabled ? 'on' : 'off', r.enabled ? 'ok' : 'neutral')),
        el('td', null, r.reason.replace(/_/g, ' '), r.minVersion ? ` (needs ${r.minVersion})` : '')
      ));
      out.appendChild(el('div', { className: 'grid-asymmetric' },
        el('div', null,
          el('h3', { className: 'rc-subhead' }, `Layout: ${res.payload.layoutId} · channel ${res.payload.channel}`),
          renderPhonePreview(res.payload)
        ),
        el('div', null,
          el('h3', { className: 'rc-subhead' }, 'Features for this user'),
          el('div', { className: 'table-region', tabindex: '0', role: 'region', 'aria-label': 'Feature evaluation' },
            el('table', { className: 'data-table' },
              el('thead', null, el('tr', null, ['Feature', 'Result', 'Why'].map(h => el('th', { scope: 'col' }, h)))),
              el('tbody', null, featureRows)
            )
          ),
          res.validation && !res.validation.valid
            ? el('div', { className: 'inline-alert', style: 'margin-top:8px' }, `${res.validation.errors.length} validation error(s) - fix before publishing.`)
            : null
        )
      ));
    } catch (err) {
      clear(out);
      out.appendChild(errorBox(err.message));
    }
  };
  const form = el('form', { className: 'stack-form' },
    el('p', { className: 'panel-note' }, 'See exactly what one user would receive: targeting, rollout bucket, layout, schedules and version gates are evaluated by the server.'),
    el('div', { className: 'form-grid-2' },
      field('Configuration', selectInput([['draft', 'Draft (unpublished)'], ['live', 'Live']], source, (v) => { source = v; })),
      field('User id or email', textInput('', (v) => { ctx.uid = v.includes('@') ? '' : v.trim(); ctx.email = v.includes('@') ? v.trim() : ''; }, { placeholder: 'uid or email' }))
    ),
    el('div', { className: 'form-grid-2' },
      field('Role', selectInput(rc.catalog.roles, ctx.role, (v) => { ctx.role = v; })),
      field('Platform', selectInput(rc.catalog.platforms, ctx.platform, (v) => { ctx.platform = v; }))
    ),
    el('div', { className: 'form-grid-2' },
      field('App version', textInput(ctx.appVersion, (v) => { ctx.appVersion = v.trim(); })),
      field('Farm id', textInput('', (v) => { ctx.farmId = v.trim(); }))
    ),
    el('div', { className: 'cell-actions' },
      el('button', { type: 'submit', className: 'btn btn-primary' }, 'Preview'),
      el('button', { type: 'button', className: 'btn btn-outline', onClick: () => closeDialog('formModalDialog') }, 'Close')
    ),
    out
  );
  form.addEventListener('submit', (e) => { e.preventDefault(); run(); });
  openFormModal({ title: 'Preview as a user', bodyNode: form, large: true });
  run();
}

// ===========================================================================
// G. Analytics & Monitoring
// ===========================================================================

async function renderAnalytics(mount) {
  clear(mount);
  mount.appendChild(skeletonPanel({ lines: 5, label: 'Loading analytics' }));
  let a;
  try {
    a = (await rcGet('/analytics', { days: 14 })).analytics;
  } catch (err) {
    clear(mount);
    mount.appendChild(errorBox(err.message, () => renderAnalytics(mount)));
    return;
  }
  clear(mount);
  const kpi = (label, value, meta = '') => el('div', { className: 'kpi-cell' },
    el('span', { className: 'kpi-label' }, label),
    el('span', { className: 'kpi-value' }, value),
    meta ? el('span', { className: 'kpi-meta' }, meta) : null
  );
  const pct = (v) => (v === null || v === undefined ? '—' : `${v}%`);
  mount.appendChild(el('div', { className: 'kpi-strip' },
    kpi('Active users (24h)', fmtInt(a.activeUsers.day), `${fmtInt(a.activeUsers.week)} in 7 days · ${fmtInt(a.activeUsers.month)} in 30`),
    kpi('Devices on live config', `${fmtInt(a.onLatestConfig)} / ${fmtInt(a.devices.week)}`, `live is v${a.activeVersion}`),
    kpi('Update success rate', pct(a.delivery.successRate), `${fmtInt(a.delivery.applied)} applied · ${fmtInt(a.delivery.rejected)} rejected`),
    kpi('Config requests (14d)', fmtInt(a.delivery.fetches), `${pct(a.delivery.cacheHitRate)} served as "not modified"`),
    kpi('Failed requests', fmtInt(a.delivery.fetchErrors + a.delivery.clientFetchFailures), `${fmtInt(a.delivery.fetchErrors)} server · ${fmtInt(a.delivery.clientFetchFailures)} device`),
    kpi('Blocked by min version', fmtInt(a.compatibility.belowMinSupported), 'devices below minimum supported')
  ));

  const bars = (obj, fmtLabel = (k) => k) => Object.entries(obj || {}).sort((x, y) => y[1] - x[1]).map(([k, v]) => ({ label: fmtLabel(k), value: v }));
  const chartPanel = (title, note, items, emptyTitle) => {
    const m = el('div');
    renderHorizontalBars(m, items, { emptyTitle, emptyDesc: 'Data appears once apps with remote config (1.2.0+) report in.' });
    return el('div', { className: 'panel' }, el('div', { className: 'panel-head' }, el('div', null, el('h2', { className: 'panel-title' }, title), note ? el('p', { className: 'panel-note' }, note) : null)), m);
  };

  mount.appendChild(el('div', { className: 'grid-3' },
    chartPanel('Configuration versions in use', 'Devices seen in the last 7 days', bars(a.configVersionDistribution, k => `v${k}`), 'No devices yet'),
    chartPanel('App versions', 'Installed app builds', bars(a.appVersionDistribution), 'No devices yet'),
    chartPanel('Platforms', null, bars(a.platformDistribution), 'No devices yet')
  ));

  const featureNames = rc.catalog.features || {};
  const adoptionRows = Object.entries(a.featureAdoption).map(([k, v]) => el('tr', null,
    el('td', null, featureNames[k]?.name || k, el('div', { className: 'mono-meta' }, k)),
    el('td', { 'data-value': v.devices }, `${fmtInt(v.devices)} (${v.percent}%)`),
    el('td', { 'data-value': a.featureUsage[k] || 0 }, fmtInt(a.featureUsage[k] || 0)),
    el('td', null, a.compatibility.features[k]
      ? `${fmtInt(a.compatibility.features[k].unsupportedDevices)} below ${a.compatibility.features[k].minVersion}`
      : '—')
  ));
  mount.appendChild(el('div', { className: 'panel' },
    el('div', { className: 'panel-head' }, el('div', null,
      el('h2', { className: 'panel-title' }, 'Feature adoption & usage'),
      el('p', { className: 'panel-note' }, 'Adoption = devices (7 days) with the feature enabled. Usage = times opened/used in 14 days. Compatibility = devices whose app is too old for the feature.')
    )),
    el('div', { className: 'table-region', tabindex: '0', role: 'region', 'aria-label': 'Feature adoption' },
      el('table', { className: 'data-table' },
        el('thead', null, el('tr', null, ['Feature', 'Enabled on', 'Usage (14d)', 'Device compatibility'].map(h => el('th', { scope: 'col' }, h)))),
        el('tbody', null, adoptionRows)
      )
    )
  ));

  const series = a.series || [];
  mount.appendChild(el('div', { className: 'grid-2' },
    el('div', { className: 'panel' },
      el('div', { className: 'panel-head' }, el('h2', { className: 'panel-title' }, 'Delivery per day')),
      el('div', { className: 'table-region', tabindex: '0', role: 'region', 'aria-label': 'Delivery per day' },
        el('table', { className: 'data-table' },
          el('thead', null, el('tr', null, ['Day', 'Requests', 'Not modified', 'Applied', 'Rejected', 'Errors'].map(h => el('th', { scope: 'col' }, h)))),
          el('tbody', null, series.slice().reverse().map(r => el('tr', null,
            el('td', null, r.day),
            el('td', null, fmtInt(r.fetches || 0)),
            el('td', null, fmtInt(r.notModified || 0)),
            el('td', null, fmtInt(r.applied || 0)),
            el('td', null, fmtInt(r.rejected || 0)),
            el('td', null, fmtInt((r.fetchErrors || 0) + (r.clientFetchFailures || 0)))
          )))
        )
      )
    ),
    el('div', { className: 'panel' },
      el('div', { className: 'panel-head' }, el('div', null, el('h2', { className: 'panel-title' }, 'Recent failed configuration updates'), el('p', { className: 'panel-note' }, 'Since the backend last restarted.'))),
      a.recentFailures.length
        ? el('ul', { className: 'feed-list' }, a.recentFailures.map(f => el('li', { className: 'feed-item' },
          el('div', { className: 'feed-item-title' }, `${f.status.replace('_', ' ')}: ${f.error || 'unknown'}`),
          el('div', { className: 'feed-item-body mono-meta' }, `${fmtRelativeAge(f.at)} · ${f.platform || '?'} app ${f.appVersion || '?'} · device ${f.deviceId} · config v${f.configVersion ?? '?'}`)
        )))
        : emptyBox('No failures', 'Every device that reported applied its configuration.')
    )
  ));

  mount.appendChild(chartPanel('Device models', 'Most common devices (7 days)', bars(a.deviceModels, k => (k === 'null' ? 'Unknown' : k)), 'No device data'));
}
