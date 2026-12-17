/**
 * Remote App Management - editor modules:
 *   Feature Control Center, Dynamic UI Editor, Theme & Appearance,
 *   Content Management, Audiences (user targeting), Behaviour & Updates,
 *   plus the phone preview used across modules.
 */
import { apiRequest } from '../api.js';
import {
  el, clear, statusBadge, fmtDate, fmtRelativeAge, showToast,
  openFormModal, closeDialog, openDrawer, emptyBox, errorBox
} from '../dom.js';
import {
  rc, clone, getWork, markDirty, sectionFooter, sectionIssues, field, textInput, textArea,
  selectInput, checkbox, checkboxGroup, parseList, dateTimeInput, reorderControls,
  audienceOptions, ctaEditor, imageRefInput, rcGet, rcPost, loadState, onStateChange
} from './remoteconfig-common.js';

const STATE_TONES = { on: 'ok', partial: 'warn', scheduled: 'warn', off: 'neutral', expired: 'critical' };

function panel(title, note, ...children) {
  return el('div', { className: 'panel' },
    el('div', { className: 'panel-head' },
      el('div', null,
        el('h2', { className: 'panel-title' }, title),
        note ? el('p', { className: 'panel-note' }, note) : null
      )
    ),
    ...children
  );
}

// ===========================================================================
// A. Feature Control Center
// ===========================================================================

export async function renderFeatureCenter(mount) {
  clear(mount);
  let features;
  try {
    features = (await rcGet('/features')).features;
  } catch (err) {
    mount.appendChild(errorBox(err.message, () => renderFeatureCenter(mount)));
    return;
  }
  const work = getWork('features');
  const tableMount = el('div', { className: 'table-region', tabindex: '0', role: 'region', 'aria-label': 'Application features' });
  const issues = el('div');

  const addBtn = el('button', { type: 'button', className: 'btn btn-outline btn-sm', disabled: !rc.perms.canEdit }, 'Add custom flag');
  addBtn.addEventListener('click', () => openCustomFlagModal(() => drawTable()));

  mount.appendChild(el('div', { className: 'panel' },
    el('div', { className: 'panel-head' },
      el('div', null,
        el('h2', { className: 'panel-title' }, 'Feature Control Center'),
        el('p', { className: 'panel-note' }, 'Every feature the installed app can switch remotely. Toggle, target and roll out in the draft, then publish. "Roll back" re-publishes the previous live setting of one feature immediately.')
      ),
      el('div', { className: 'panel-actions' }, addBtn)
    ),
    issues,
    tableMount,
    sectionFooter('features', { onAfterDiscard: () => drawTable() })
  ));

  const byKey = new Map(features.map(f => [f.key, f]));

  function targetingSummary(def) {
    if (!def) return '—';
    const parts = [];
    if (def.audiences?.length) parts.push(`${def.audiences.length} audience(s)`);
    if (def.users?.length) parts.push(`${def.users.length} user(s)`);
    if (def.roles?.length) parts.push(def.roles.join('/'));
    if (def.platforms?.length) parts.push(def.platforms.join('/'));
    if (def.minAppVersion) parts.push(`app ≥ ${def.minAppVersion}`);
    if (!parts.length) parts.push('Everyone');
    return parts.join(' · ');
  }

  function scheduleSummary(def) {
    if (!def?.startAt && !def?.endAt) return '—';
    return `${def.startAt ? `from ${fmtDate(def.startAt)}` : ''}${def.endAt ? ` until ${fmtDate(def.endAt)}` : ''}`.trim();
  }

  function drawTable() {
    clear(issues);
    const iss = sectionIssues('features');
    if (iss) issues.appendChild(iss);
    const keys = [...new Set([...byKey.keys(), ...Object.keys(work)])];
    const rows = keys.map((key) => {
      const meta = byKey.get(key) || { key, name: work[key]?.name || key, description: work[key]?.description || '', custom: true, liveState: 'off' };
      const def = work[key];
      if (!def) return null;
      const locked = meta.safetyCritical;
      const pending = JSON.stringify(def) !== JSON.stringify(meta.live || null);

      const toggle = el('input', { type: 'checkbox', className: 'rc-switch', checked: Boolean(def.enabled), disabled: locked || !rc.perms.canEdit, 'aria-label': `Enable ${meta.name}` });
      toggle.addEventListener('change', () => { def.enabled = toggle.checked; markDirty('features'); drawTable(); });

      const pct = el('input', { type: 'number', min: '0', max: '100', step: '1', value: String(def.percentage ?? 100), disabled: locked || !rc.perms.canEdit, style: 'width:76px', 'aria-label': `Rollout percentage for ${meta.name}` });
      pct.addEventListener('change', () => {
        def.percentage = Math.min(100, Math.max(0, parseInt(pct.value, 10) || 0));
        pct.value = String(def.percentage);
        markDirty('features');
      });

      const targetBtn = el('button', { type: 'button', className: 'btn btn-outline btn-xs', disabled: locked }, 'Targeting & schedule');
      targetBtn.addEventListener('click', () => openTargetingModal(meta, def, () => { markDirty('features'); drawTable(); }));
      const historyBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-xs' }, 'History');
      historyBtn.addEventListener('click', () => openFeatureHistory(meta));
      const rollbackBtn = el('button', { type: 'button', className: 'btn btn-danger-outline btn-xs', disabled: !meta.canRollback || !rc.perms.canRollback || locked }, 'Roll back');
      rollbackBtn.addEventListener('click', async () => {
        const reason = window.prompt(`Roll back "${meta.name}" to its previous live setting and publish now? Reason:`);
        if (reason === null) return;
        rollbackBtn.disabled = true;
        try {
          const res = await rcPost(`/features/${encodeURIComponent(key)}/rollback`, { reason });
          showToast(`${meta.name} rolled back - live as v${res.version.version}`, 'ok');
          await loadState({ resetWork: false });
          renderFeatureCenter(mount);
        } catch (err) {
          showToast(err.message, 'critical');
          rollbackBtn.disabled = false;
        }
      });

      return el('tr', null,
        el('td', null,
          el('div', { style: 'font-weight:600' }, meta.name, meta.custom ? el('span', { className: 'badge-quiet', style: 'margin-inline-start:6px' }, 'custom') : null, locked ? el('span', { className: 'badge-quiet', style: 'margin-inline-start:6px' }, 'safety lock') : null),
          el('div', { className: 'field-hint' }, meta.description),
          el('div', { className: 'mono-meta' }, key, meta.introducedIn ? ` · app ≥ ${meta.introducedIn}` : '')
        ),
        el('td', null, el('label', { className: 'checkbox-row' }, toggle, el('span', null, def.enabled ? 'On' : 'Off'))),
        el('td', null, statusBadge(meta.liveState || 'off', STATE_TONES[meta.liveState] || 'neutral'), pending ? el('div', { className: 'mono-meta', style: 'margin-top:4px' }, 'draft differs') : null),
        el('td', null, el('div', null, targetingSummary(def)), el('div', { style: 'margin-top:4px' }, targetBtn)),
        el('td', null, pct),
        el('td', null, scheduleSummary(def)),
        el('td', { 'data-value': meta.lastModifiedAt ? Date.parse(meta.lastModifiedAt) : '' }, meta.lastModifiedAt ? `${fmtRelativeAge(meta.lastModifiedAt)}` : 'never', meta.lastModifiedBy ? el('div', { className: 'mono-meta' }, meta.lastModifiedBy) : null),
        el('td', null, el('div', { className: 'cell-actions' }, historyBtn, rollbackBtn))
      );
    }).filter(Boolean);

    tableMount.replaceChildren(el('table', { className: 'data-table' },
      el('caption', { className: 'visually-hidden' }, 'Application features'),
      el('thead', null, el('tr', null, ['Feature', 'Draft', 'Live status', 'User targeting', 'Rollout %', 'Scheduled', 'Last modified', 'Actions'].map(h => el('th', { scope: 'col' }, h)))),
      el('tbody', null, rows)
    ));
  }

  drawTable();
}

function openTargetingModal(meta, def, onDone) {
  const draft = clone(def);
  const form = el('form', { className: 'stack-form' },
    el('p', { className: 'panel-note' }, 'Listed users, audiences and roles always get the feature (when it is on). Everyone else gets it with the rollout percentage: 100 = everyone, 0 = only the people listed here.'),
    field('Audiences', checkboxGroup(audienceOptions(), draft.audiences, (v) => { draft.audiences = v; })),
    field('Individual users', textArea((draft.users || []).join('\n'), (v) => { draft.users = parseList(v); }, { placeholder: 'One user id or email per line', rows: 3 }), 'Internal testers: add their uid or email here or to the internal_testers audience.'),
    field('Roles', checkboxGroup(rc.catalog.roles.map(r => [r, r]), draft.roles, (v) => { draft.roles = v; })),
    field('Platforms (none = all)', checkboxGroup(rc.catalog.platforms.map(p => [p, p]), draft.platforms, (v) => { draft.platforms = v; })),
    el('div', { className: 'form-grid-2' },
      field('Rollout percentage', textInput(String(draft.percentage ?? 100), (v) => { draft.percentage = Math.min(100, Math.max(0, parseInt(v, 10) || 0)); }, { type: 'number' })),
      field('Minimum app version', textInput(draft.minAppVersion || '', (v) => { draft.minAppVersion = v.trim(); }, { placeholder: meta.introducedIn || '1.2.0' }), meta.introducedIn ? `The app code for this feature ships in ${meta.introducedIn}; older apps never get it.` : null)
    ),
    el('div', { className: 'form-grid-2' },
      field('Activate at (optional)', dateTimeInput(draft.startAt, (v) => { draft.startAt = v; })),
      field('Deactivate at (optional)', dateTimeInput(draft.endAt, (v) => { draft.endAt = v; }))
    ),
    field('Internal note', textInput(draft.note || '', (v) => { draft.note = v; }, { maxLength: 300 })),
    el('div', { className: 'modal-footer' },
      el('button', { type: 'button', className: 'btn btn-outline', onClick: () => closeDialog('formModalDialog') }, 'Cancel'),
      el('button', { type: 'submit', className: 'btn btn-primary' }, 'Apply to draft')
    )
  );
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    Object.assign(def, draft);
    closeDialog('formModalDialog');
    onDone();
  });
  openFormModal({ title: `Targeting: ${meta.name}`, bodyNode: form, large: true });
}

function openCustomFlagModal(onDone) {
  const work = getWork('features');
  let key = '';
  let name = '';
  let description = '';
  const err = el('div', { className: 'inline-alert', hidden: true });
  const form = el('form', { className: 'stack-form' },
    el('div', { className: 'warn-callout' }, 'A custom flag only does something once an app release contains code that checks its key (remoteConfig.isFeatureEnabled("your_key")). Use it to prepare a feature that ships hidden in the next release.'),
    field('Key (snake_case)', textInput('', (v) => { key = v.trim(); }, { placeholder: 'new_crop_calendar', maxLength: 64 })),
    field('Name', textInput('', (v) => { name = v; }, { maxLength: 80 })),
    field('Description', textInput('', (v) => { description = v; }, { maxLength: 300 })),
    err,
    el('div', { className: 'modal-footer' },
      el('button', { type: 'button', className: 'btn btn-outline', onClick: () => closeDialog('formModalDialog') }, 'Cancel'),
      el('button', { type: 'submit', className: 'btn btn-primary' }, 'Add flag (off)')
    )
  );
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!/^[a-z][a-z0-9_]{1,63}$/.test(key) || work[key]) {
      err.textContent = work[key] ? 'That key already exists.' : 'Use lowercase letters, digits and underscores, starting with a letter.';
      err.hidden = false;
      return;
    }
    work[key] = { enabled: false, percentage: 0, audiences: [], users: [], roles: [], platforms: [], minAppVersion: '', startAt: null, endAt: null, note: '', name: name || key, description };
    markDirty('features');
    closeDialog('formModalDialog');
    onDone();
  });
  openFormModal({ title: 'Add a custom feature flag', bodyNode: form });
}

async function openFeatureHistory(meta) {
  const body = el('div', { className: 'stack-form' }, el('p', { className: 'panel-note' }, 'Loading…'));
  openDrawer({ eyebrow: 'Feature history', title: meta.name, bodyNode: body });
  try {
    const { history } = await rcGet(`/features/${encodeURIComponent(meta.key)}/history`);
    body.replaceChildren(history.length
      ? el('ol', { className: 'timeline' }, history.map(h => el('li', { className: 'timeline-item' },
        el('span', { className: 'timeline-dot', 'aria-hidden': 'true' }),
        el('div', null,
          el('div', { style: 'font-weight:600' }, `v${h.version} · ${h.enabled ? 'On' : 'Off'}${h.percentage !== null && h.percentage < 100 ? ` · ${h.percentage}%` : ''}`),
          el('div', { className: 'timeline-time' }, `${fmtDate(h.publishedAt)} by ${h.by || 'unknown'} (${h.source})`),
          statusBadge(h.state, STATE_TONES[h.state])
        )
      )))
      : emptyBox('No published changes yet', 'This feature still uses its built-in default.'));
  } catch (err) {
    body.replaceChildren(errorBox(err.message));
  }
}

// ===========================================================================
// B. Dynamic UI Editor (layouts, home, navigation, menu, labels, images)
// ===========================================================================

export function renderUiEditor(mount, { onPreview } = {}) {
  clear(mount);
  const ui = getWork('ui');
  let selected = 0;
  const issues = el('div');
  const layoutMount = el('div');
  const menuMount = el('div');
  const labelsMount = el('div');
  const imagesMount = el('div');

  mount.appendChild(el('div', { className: 'panel' },
    el('div', { className: 'panel-head' },
      el('div', null,
        el('h2', { className: 'panel-title' }, 'Dynamic UI Editor'),
        el('p', { className: 'panel-note' }, 'Home screen components, bottom navigation, menu entries and text. Each layout can target audiences; the layout without an audience is the default.')
      ),
      el('div', { className: 'panel-actions' },
        el('button', { type: 'button', className: 'btn btn-outline btn-sm', onClick: () => onPreview?.() }, 'Preview as a user')
      )
    ),
    issues,
    layoutMount
  ));
  mount.appendChild(panel('Menu entries', 'Header menu items. The emergency stop is safety critical and always shown.', menuMount));
  mount.appendChild(panel('Text & labels', 'Override any app text by its key (for example nav_home, home_ctrl_water, home_direct_controls). "default" applies to every language unless a language has its own value.', labelsMount));
  mount.appendChild(panel('Images', 'Upload PNG, JPEG, WebP or GIF (max 200 KB) and use the asset reference in banners, cards and pages.', imagesMount));
  mount.appendChild(sectionFooter('ui', { onAfterDiscard: () => renderUiEditor(mount, { onPreview }) }));

  const changed = () => { markDirty('ui'); draw(); };

  function draw() {
    clear(issues);
    const iss = sectionIssues('ui');
    if (iss) issues.appendChild(iss);
    drawLayouts();
    drawMenu();
    drawLabels();
  }

  function drawLayouts() {
    clear(layoutMount);
    if (selected >= ui.layouts.length) selected = 0;
    const picker = el('div', { className: 'segmented', role: 'tablist', 'aria-label': 'Layouts' },
      ui.layouts.map((l, i) => el('button', {
        type: 'button',
        className: 'seg-btn',
        'aria-pressed': String(i === selected),
        onClick: () => { selected = i; drawLayouts(); }
      }, `${l.name || l.id}${l.audiences.length ? ` (${l.audiences.length} aud.)` : ' (default)'}`))
    );
    const addLayout = el('button', { type: 'button', className: 'btn btn-outline btn-sm' }, 'Add layout for a group');
    addLayout.addEventListener('click', () => {
      const base = clone(ui.layouts.find(l => l.audiences.length === 0) || ui.layouts[0]);
      base.id = `layout_${Date.now().toString(36)}`;
      base.name = 'New group layout';
      base.audiences = [];
      ui.layouts.push(base);
      selected = ui.layouts.length - 1;
      changed();
    });
    layoutMount.appendChild(el('div', { className: 'filter-bar' }, picker, addLayout));

    const layout = ui.layouts[selected];
    const isDefault = layout.audiences.length === 0;
    layoutMount.appendChild(el('div', { className: 'form-grid-2' },
      field('Layout name', textInput(layout.name, (v) => { layout.name = v; markDirty('ui'); })),
      field('Layout id', textInput(layout.id, (v) => { layout.id = v.trim(); markDirty('ui'); }, { maxLength: 64 }))
    ));
    layoutMount.appendChild(field('Shown to audiences (none = default layout)', checkboxGroup(audienceOptions(), layout.audiences, (v) => { layout.audiences = v; changed(); })));
    if (!isDefault || ui.layouts.filter(l => l.audiences.length === 0).length > 1) {
      layoutMount.appendChild(el('div', { className: 'cell-actions', style: 'margin-block:8px' },
        el('button', { type: 'button', className: 'btn btn-danger-outline btn-sm', onClick: () => { ui.layouts.splice(selected, 1); selected = 0; changed(); } }, 'Delete this layout')
      ));
    }

    // Home components
    const homeList = el('div', { className: 'rc-list' });
    layout.home.forEach((comp, i) => homeList.appendChild(homeComponentRow(layout.home, comp, i)));
    const addType = selectInput([['', 'Add home component…'], ...Object.entries(rc.catalog.homeComponents).map(([k, v]) => [k, v.name])], '', (v) => {
      if (!v) return;
      const id = layout.home.some(c => c.id === v) ? `${v}_${layout.home.length + 1}` : v;
      const comp = { type: v, id };
      if (v === 'direct_controls') { comp.title = ''; comp.tiles = [{ id: 'water' }, { id: 'leaf' }]; }
      if (v === 'custom_card') { comp.title = 'New card'; comp.body = ''; comp.tone = 'info'; comp.imageUrl = ''; comp.ctaLabel = ''; comp.ctaTarget = null; comp.audiences = []; }
      layout.home.push(comp);
      changed();
    });
    layoutMount.appendChild(el('h3', { className: 'rc-subhead' }, 'Home screen (top to bottom)'));
    layoutMount.appendChild(homeList);
    layoutMount.appendChild(el('div', { style: 'max-width:320px;margin-block:8px' }, addType));

    // Navigation
    const navList = el('div', { className: 'rc-list' });
    layout.tabs.forEach((tab, i) => {
      const cat = rc.catalog.tabs[tab.id];
      const isPage = tab.id.startsWith('page:');
      const featureKey = isPage ? 'dynamic_pages' : cat?.feature;
      const featureOff = featureKey && rc.work.features?.[featureKey] && !rc.work.features[featureKey].enabled;
      navList.appendChild(el('div', { className: 'rc-row' },
        el('div', { className: 'rc-row-main' },
          el('strong', null, isPage ? `Page: ${tab.id.slice(5)}` : `${cat?.label || tab.id}`),
          el('span', { className: 'mono-meta' }, ` ${tab.id}`),
          featureOff ? el('span', { className: 'badge-quiet', style: 'margin-inline-start:6px' }, `hidden: ${featureKey} off`) : null
        ),
        el('div', { className: 'rc-row-fields' },
          textInput(tab.label || '', (v) => { tab.label = v; if (!v) delete tab.label; markDirty('ui'); }, { placeholder: 'Label (default)', maxLength: 14 }),
          selectInput([['', 'Default icon'], ...rc.catalog.icons.map(n => [n, n])], tab.icon || '', (v) => { if (v) tab.icon = v; else delete tab.icon; markDirty('ui'); })
        ),
        reorderControls(layout.tabs, i, changed, { removable: tab.id !== 'settings' })
      ));
    });
    const used = new Set(layout.tabs.map(t => t.id));
    const pageTabs = (rc.work.content?.pages || rc.state.draft.content.pages || []).map(p => [`page:${p.id}`, `Page: ${p.title || p.id}`]);
    const addTab = selectInput([['', 'Add tab…'], ...Object.entries(rc.catalog.tabs).map(([k, v]) => [k, v.label]), ...pageTabs].filter(([k]) => !k || !used.has(k)), '', (v) => {
      if (!v) return;
      if (layout.tabs.length >= rc.catalog.maxVisibleTabs) {
        showToast(`At most ${rc.catalog.maxVisibleTabs} tabs fit in the bottom bar`, 'warn');
        return;
      }
      const settingsIdx = layout.tabs.findIndex(t => t.id === 'settings');
      layout.tabs.splice(settingsIdx >= 0 ? settingsIdx : layout.tabs.length, 0, { id: v });
      changed();
    });
    layoutMount.appendChild(el('h3', { className: 'rc-subhead' }, `Bottom navigation (max ${rc.catalog.maxVisibleTabs})`));
    layoutMount.appendChild(navList);
    layoutMount.appendChild(el('div', { style: 'max-width:320px;margin-block:8px' }, addTab));
  }

  function homeComponentRow(list, comp, i) {
    const meta = rc.catalog.homeComponents[comp.type] || { name: comp.type };
    const row = el('div', { className: 'rc-row rc-row-block' },
      el('div', { className: 'rc-row-head' },
        el('div', { className: 'rc-row-main' }, el('strong', null, meta.name), el('span', { className: 'mono-meta' }, ` ${comp.id}`)),
        reorderControls(list, i, changed)
      )
    );
    if (comp.type === 'direct_controls') {
      row.appendChild(field('Section title (blank = default)', textInput(comp.title || '', (v) => { comp.title = v; markDirty('ui'); }, { maxLength: 60 })));
      const tiles = el('div', { className: 'rc-list rc-list-nested' });
      comp.tiles.forEach((tile, j) => {
        const cat = rc.catalog.homeTiles[tile.id] || {};
        tiles.appendChild(el('div', { className: 'rc-row' },
          el('div', { className: 'rc-row-main' }, el('strong', null, cat.label || tile.id)),
          el('div', { className: 'rc-row-fields' },
            textInput(tile.label || '', (v) => { if (v) tile.label = v; else delete tile.label; markDirty('ui'); }, { placeholder: cat.label, maxLength: 40 }),
            textInput(tile.sublabel || '', (v) => { if (v) tile.sublabel = v; else delete tile.sublabel; markDirty('ui'); }, { placeholder: cat.sublabel, maxLength: 60 }),
            selectInput([['', 'Default icon'], ...rc.catalog.icons.map(n => [n, n])], tile.icon || '', (v) => { if (v) tile.icon = v; else delete tile.icon; markDirty('ui'); })
          ),
          reorderControls(comp.tiles, j, changed)
        ));
      });
      const used = new Set(comp.tiles.map(t => t.id));
      row.appendChild(tiles);
      row.appendChild(el('div', { style: 'max-width:300px' }, selectInput([['', 'Add tile…'], ...Object.entries(rc.catalog.homeTiles).filter(([k]) => !used.has(k)).map(([k, v]) => [k, v.label])], '', (v) => {
        if (v) { comp.tiles.push({ id: v }); changed(); }
      })));
    } else if (comp.type === 'custom_card') {
      row.appendChild(el('div', { className: 'form-grid-2' },
        field('Title', textInput(comp.title, (v) => { comp.title = v; markDirty('ui'); }, { maxLength: 80 })),
        field('Tone', selectInput(['info', 'success', 'warning', 'critical'], comp.tone, (v) => { comp.tone = v; markDirty('ui'); }))
      ));
      row.appendChild(field('Text', textArea(comp.body, (v) => { comp.body = v; markDirty('ui'); }, { maxLength: 600 })));
      row.appendChild(imageRefInput(comp.imageUrl, (v) => { comp.imageUrl = v; markDirty('ui'); }));
      row.appendChild(field('Button label', textInput(comp.ctaLabel || '', (v) => { comp.ctaLabel = v; markDirty('ui'); }, { maxLength: 40 })));
      row.appendChild(ctaEditor(comp.ctaTarget, (t) => { comp.ctaTarget = t && t.type ? { ...t } : null; markDirty('ui'); }));
      row.appendChild(field('Only for audiences (none = everyone on this layout)', checkboxGroup(audienceOptions(), comp.audiences, (v) => { comp.audiences = v; markDirty('ui'); })));
    } else if (comp.type === 'announcements') {
      row.appendChild(el('p', { className: 'field-hint' }, 'Shows active announcements whose placement is "Home banner" (Content tab).'));
    } else {
      row.appendChild(el('p', { className: 'field-hint' }, 'Built-in component.'));
    }
    return row;
  }

  function drawMenu() {
    clear(menuMount);
    for (const [id, meta] of Object.entries(rc.catalog.menuItems)) {
      const item = ui.menu[id] || (ui.menu[id] = { visible: true, enabled: true });
      menuMount.appendChild(el('div', { className: 'rc-row' },
        el('div', { className: 'rc-row-main' }, el('strong', null, meta.label), el('span', { className: 'mono-meta' }, ` ${id} · feature ${meta.feature}`)),
        el('div', { className: 'cell-actions' },
          checkbox('Visible', item.visible, (v) => { item.visible = v; markDirty('ui'); }, { disabled: meta.locked }),
          checkbox('Enabled', item.enabled, (v) => { item.enabled = v; markDirty('ui'); }, { disabled: meta.locked })
        )
      ));
    }
  }

  let locale = 'default';
  function drawLabels() {
    clear(labelsMount);
    const locales = Object.keys(ui.labels);
    const map = ui.labels[locale] || (ui.labels[locale] = {});
    const localeSel = selectInput(locales.map(l => [l, l]), locale, (v) => { locale = v; drawLabels(); });
    let newLocale = '';
    const addLocale = el('button', { type: 'button', className: 'btn btn-outline btn-sm' }, 'Add language');
    const localeIn = textInput('', (v) => { newLocale = v.trim().toLowerCase(); }, { placeholder: 'hi, kn, te…', maxLength: 8 });
    addLocale.addEventListener('click', () => {
      if (!/^[a-z]{2,3}(-[a-z]{2,4})?$/.test(newLocale)) { showToast('Use a language code like hi or kn', 'warn'); return; }
      ui.labels[newLocale] = ui.labels[newLocale] || {};
      locale = newLocale;
      changed();
    });
    labelsMount.appendChild(el('div', { className: 'filter-bar' }, localeSel, localeIn, addLocale));
    const rows = el('div', { className: 'rc-list' });
    for (const [key, text] of Object.entries(map)) {
      rows.appendChild(el('div', { className: 'rc-row' },
        el('div', { className: 'rc-row-main mono' }, key),
        el('div', { className: 'rc-row-fields' }, textInput(text, (v) => { map[key] = v; markDirty('ui'); }, { maxLength: 300 })),
        el('button', { type: 'button', className: 'btn btn-danger-outline btn-xs', onClick: () => { delete map[key]; changed(); } }, 'Remove')
      ));
    }
    if (!Object.keys(map).length) rows.appendChild(el('p', { className: 'field-hint' }, 'No overrides for this language.'));
    labelsMount.appendChild(rows);
    let k = '';
    let v = '';
    const keyIn = textInput('', (x) => { k = x.trim(); }, { placeholder: 'Text key, e.g. home_ctrl_water', maxLength: 80 });
    const valIn = textInput('', (x) => { v = x; }, { placeholder: 'New text', maxLength: 300 });
    const add = el('button', { type: 'button', className: 'btn btn-outline btn-sm' }, 'Add override');
    add.addEventListener('click', () => {
      if (!/^[A-Za-z0-9_.-]{1,80}$/.test(k) || !v.trim()) { showToast('Enter a key and its text', 'warn'); return; }
      map[k] = v.trim();
      changed();
    });
    labelsMount.appendChild(el('div', { className: 'rc-row' }, el('div', { className: 'rc-row-fields' }, keyIn, valIn), add));
  }

  drawImages(imagesMount);
  draw();
}

async function drawImages(mount) {
  clear(mount);
  const fileIn = el('input', { type: 'file', accept: 'image/png,image/jpeg,image/webp,image/gif', disabled: !rc.perms.canUpload });
  const list = el('div', { className: 'rc-asset-grid' });
  fileIn.addEventListener('change', async () => {
    const file = fileIn.files?.[0];
    if (!file) return;
    if (file.size > 200 * 1024) { showToast('Images must be at most 200 KB', 'warn'); return; }
    const dataBase64 = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
      reader.onerror = () => reject(new Error('Could not read the file'));
      reader.readAsDataURL(file);
    });
    try {
      const { asset } = await rcPost('/assets', { name: file.name, contentType: file.type, dataBase64 });
      showToast(`Uploaded - use ${asset.ref}`, 'ok');
      drawImages(mount);
    } catch (err) {
      showToast(err.message, 'critical');
    }
  });
  mount.appendChild(field('Upload image', fileIn));
  mount.appendChild(list);
  try {
    const { assets } = await rcGet('/assets');
    if (!assets.length) list.appendChild(el('p', { className: 'field-hint' }, 'No images uploaded yet.'));
    for (const a of assets) {
      const ref = `asset:${a.id}`;
      list.appendChild(el('div', { className: 'rc-asset' },
        el('div', { style: 'font-weight:600' }, a.name),
        el('div', { className: 'mono-meta' }, `${Math.round(a.size / 1024)} KB · ${fmtDate(a.createdAt)}`),
        el('code', { className: 'inline-code' }, ref),
        el('button', { type: 'button', className: 'btn btn-ghost btn-xs', onClick: () => { navigator.clipboard?.writeText(ref); showToast('Reference copied', 'ok'); } }, 'Copy reference')
      ));
    }
  } catch (err) {
    list.appendChild(errorBox(err.message));
  }
}

// ===========================================================================
// C. Theme & Appearance
// ===========================================================================

export function renderThemeEditor(mount) {
  clear(mount);
  const theme = getWork('theme');
  const previewMount = el('div');
  const issues = el('div');
  const themes = rc.catalog.themes;
  const redraw = () => { markDirty('theme'); drawPreview(); };

  const colourInput = (key) => {
    const color = el('input', { type: 'color', value: theme.palette[key] || (key === 'primary' ? '#0e5431' : '#10b981') });
    const text = el('input', { type: 'text', value: theme.palette[key] || '', placeholder: 'Default', maxlength: '7', style: 'max-width:120px' });
    color.addEventListener('input', () => { theme.palette[key] = color.value.toUpperCase(); text.value = theme.palette[key]; redraw(); });
    text.addEventListener('change', () => { theme.palette[key] = text.value.trim().toUpperCase(); redraw(); });
    const reset = el('button', { type: 'button', className: 'btn btn-ghost btn-xs', onClick: () => { theme.palette[key] = ''; text.value = ''; redraw(); } }, 'Reset');
    return el('div', { className: 'cell-actions' }, color, text, reset);
  };

  mount.appendChild(el('div', { className: 'grid-asymmetric' },
    el('div', { className: 'panel' },
      el('div', { className: 'panel-head' }, el('div', null,
        el('h2', { className: 'panel-title' }, 'Theme & Appearance'),
        el('p', { className: 'panel-note' }, 'Light and dark themes are built into the app. Colour, button, card and type overrides apply on top, live, after publishing.')
      )),
      issues,
      el('div', { className: 'stack-form' },
        el('div', { className: 'form-grid-2' },
          field('Default theme (new users)', selectInput(themes, theme.defaultTheme, (v) => { theme.defaultTheme = v; redraw(); })),
          field('Force one theme for everyone', selectInput([['', 'No - users can choose'], ...themes.map(t => [t, t])], theme.forceTheme, (v) => { theme.forceTheme = v; redraw(); }))
        ),
        field('Themes users may choose', checkboxGroup(themes.map(t => [t, t]), theme.allowedThemes, (v) => { theme.allowedThemes = v; redraw(); })),
        el('div', { className: 'form-grid-2' },
          field('Primary colour', colourInput('primary'), 'Replaces the brand green on buttons, headers and highlights.'),
          field('Accent colour', colourInput('accent'))
        ),
        el('div', { className: 'form-grid-2' },
          field('Button style', selectInput(rc.catalog.buttonStyles, theme.buttonStyle, (v) => { theme.buttonStyle = v; redraw(); })),
          field('Card style', selectInput(rc.catalog.cardStyles, theme.cardStyle, (v) => { theme.cardStyle = v; redraw(); }))
        ),
        el('div', { className: 'form-grid-2' },
          field('Font', selectInput(rc.catalog.fontFamilies, theme.fontFamily, (v) => { theme.fontFamily = v; redraw(); })),
          field('Text size', selectInput([['0.9', 'Small (90%)'], ['1', 'Normal'], ['1.1', 'Large (110%)'], ['1.2', 'Extra large (120%)']], String(theme.fontScale), (v) => { theme.fontScale = Number(v); redraw(); }))
        )
      ),
      sectionFooter('theme', { onAfterDiscard: () => renderThemeEditor(mount) })
    ),
    el('div', { className: 'panel' },
      el('div', { className: 'panel-head' }, el('h2', { className: 'panel-title' }, 'Live preview')),
      previewMount
    )
  ));

  function drawPreview() {
    clear(issues);
    const iss = sectionIssues('theme');
    if (iss) issues.appendChild(iss);
    const sample = {
      navigation: { tabs: [{ id: 'dashboard', label: 'Home' }, { id: 'irrigation', label: 'Drip' }, { id: 'spectroscopy', label: 'Spectro' }, { id: 'settings', label: 'Settings' }] },
      home: [{ type: 'weather_hero' }, { type: 'direct_controls', tiles: [{ id: 'water' }, { id: 'leaf' }, { id: 'soil' }, { id: 'weather' }] }],
      content: { announcements: [{ id: 'x', placement: 'home_banner', tone: 'info', title: 'Sample announcement' }] },
      theme
    };
    previewMount.replaceChildren(renderPhonePreview(sample));
  }
  drawPreview();
}

// ===========================================================================
// D. Content Management (announcements, popups, banners, pages)
// ===========================================================================

export function renderContentEditor(mount) {
  clear(mount);
  const content = getWork('content');
  const issues = el('div');
  const annMount = el('div');
  const pageMount = el('div');
  const changed = () => { markDirty('content'); draw(); };

  const addAnn = el('button', { type: 'button', className: 'btn btn-outline btn-sm' }, 'New announcement');
  addAnn.addEventListener('click', () => {
    const ann = { id: `ann_${Date.now().toString(36)}`, enabled: true, placement: 'home_banner', tone: 'info', title: '', body: '', imageUrl: '', icon: 'bell', ctaLabel: '', ctaTarget: null, dismissible: true, frequency: 'once', priority: 50, audiences: [], startAt: null, endAt: null };
    openAnnouncementModal(ann, () => { content.announcements.push(ann); changed(); });
  });
  const addPage = el('button', { type: 'button', className: 'btn btn-outline btn-sm' }, 'New page');
  addPage.addEventListener('click', () => {
    content.pages.push({ id: `page_${Date.now().toString(36)}`, title: 'New page', icon: 'fileText', audiences: [], blocks: [{ type: 'heading', text: 'Title' }, { type: 'text', text: 'Write something helpful.' }] });
    changed();
  });

  mount.appendChild(el('div', { className: 'panel' },
    el('div', { className: 'panel-head' },
      el('div', null,
        el('h2', { className: 'panel-title' }, 'Announcements, banners & popups'),
        el('p', { className: 'panel-note' }, 'Home banners appear in the Announcements home component, top banners above every screen, popups once (or every launch). Each can be scheduled and targeted.')
      ),
      el('div', { className: 'panel-actions' }, addAnn)
    ),
    issues,
    annMount
  ));
  mount.appendChild(el('div', { className: 'panel' },
    el('div', { className: 'panel-head' },
      el('div', null,
        el('h2', { className: 'panel-title' }, 'Pages'),
        el('p', { className: 'panel-note' }, 'Server-defined pages built from supported blocks. Link them from navigation (Dynamic UI), cards, banners or buttons.')
      ),
      el('div', { className: 'panel-actions' }, addPage)
    ),
    pageMount
  ));
  mount.appendChild(sectionFooter('content', { onAfterDiscard: () => renderContentEditor(mount) }));

  function scheduleLabel(a) {
    const now = Date.now();
    if (!a.enabled) return statusBadge('disabled', 'neutral');
    if (a.startAt && Date.parse(a.startAt) > now) return statusBadge(`starts ${fmtDate(a.startAt)}`, 'warn');
    if (a.endAt && Date.parse(a.endAt) <= now) return statusBadge('expired', 'critical');
    return statusBadge(a.endAt ? `until ${fmtDate(a.endAt)}` : 'active', 'ok');
  }

  function draw() {
    clear(issues);
    const iss = sectionIssues('content');
    if (iss) issues.appendChild(iss);
    clear(annMount);
    if (!content.announcements.length) annMount.appendChild(emptyBox('No announcements', 'Create one to show a banner or popup in the app.'));
    content.announcements.forEach((a, i) => {
      annMount.appendChild(el('div', { className: 'rc-row' },
        el('div', { className: 'rc-row-main' },
          el('strong', null, a.title || '(untitled)'),
          el('div', { className: 'mono-meta' }, `${a.placement} · ${a.tone} · priority ${a.priority}${a.audiences.length ? ` · ${a.audiences.join(', ')}` : ''}`)
        ),
        scheduleLabel(a),
        el('div', { className: 'cell-actions' },
          el('button', { type: 'button', className: 'btn btn-outline btn-xs', onClick: () => openAnnouncementModal(a, changed) }, 'Edit'),
          reorderControls(content.announcements, i, changed)
        )
      ));
    });
    clear(pageMount);
    if (!content.pages.length) pageMount.appendChild(emptyBox('No pages', 'Pages let you add new screens made of text, images and buttons without an app update.'));
    content.pages.forEach((p, i) => pageMount.appendChild(pageEditor(content.pages, p, i)));
  }

  function pageEditor(list, page, i) {
    const box = el('details', { className: 'rc-row rc-row-block' });
    box.appendChild(el('summary', null, el('strong', null, page.title || page.id), el('span', { className: 'mono-meta' }, ` page:${page.id} · ${page.blocks.length} blocks`)));
    box.appendChild(el('div', { className: 'form-grid-2' },
      field('Title', textInput(page.title, (v) => { page.title = v; markDirty('content'); }, { maxLength: 80 })),
      field('Page id', textInput(page.id, (v) => { page.id = v.trim(); markDirty('content'); }, { maxLength: 64 }))
    ));
    box.appendChild(field('Icon', selectInput(rc.catalog.icons, page.icon, (v) => { page.icon = v; markDirty('content'); })));
    box.appendChild(field('Only for audiences (none = everyone)', checkboxGroup(audienceOptions(), page.audiences, (v) => { page.audiences = v; markDirty('content'); })));
    const blocks = el('div', { className: 'rc-list rc-list-nested' });
    page.blocks.forEach((b, j) => {
      const row = el('div', { className: 'rc-row rc-row-block' },
        el('div', { className: 'rc-row-head' }, el('strong', null, b.type), reorderControls(page.blocks, j, changed))
      );
      if (b.type === 'heading' || b.type === 'text') row.appendChild(textArea(b.text, (v) => { b.text = v; markDirty('content'); }, { rows: b.type === 'text' ? 3 : 1, maxLength: b.type === 'text' ? 2000 : 120 }));
      if (b.type === 'image') { row.appendChild(imageRefInput(b.url, (v) => { b.url = v; markDirty('content'); })); row.appendChild(field('Alt text', textInput(b.alt || '', (v) => { b.alt = v; markDirty('content'); }, { maxLength: 120 }))); }
      if (b.type === 'callout') {
        row.appendChild(el('div', { className: 'form-grid-2' },
          field('Tone', selectInput(['info', 'success', 'warning', 'critical'], b.tone, (v) => { b.tone = v; markDirty('content'); })),
          field('Title', textInput(b.title || '', (v) => { b.title = v; markDirty('content'); }, { maxLength: 120 }))
        ));
        row.appendChild(textArea(b.text, (v) => { b.text = v; markDirty('content'); }, { maxLength: 600 }));
      }
      if (b.type === 'button') {
        row.appendChild(field('Label', textInput(b.label || '', (v) => { b.label = v; markDirty('content'); }, { maxLength: 40 })));
        row.appendChild(ctaEditor(b.target, (t) => { b.target = t && t.type ? { ...t } : null; markDirty('content'); }));
      }
      if (b.type === 'list') row.appendChild(field('Items (one per line)', textArea((b.items || []).join('\n'), (v) => { b.items = v.split('\n').map(s => s.trim()).filter(Boolean); markDirty('content'); })));
      blocks.appendChild(row);
    });
    box.appendChild(blocks);
    box.appendChild(el('div', { className: 'cell-actions', style: 'margin-top:8px' },
      selectInput([['', 'Add block…'], ...rc.catalog.pageBlocks.map(t => [t, t])], '', (v) => {
        if (!v) return;
        const blank = { heading: { text: 'Heading' }, text: { text: 'Text' }, image: { url: '', alt: '' }, callout: { tone: 'info', title: '', text: 'Note' }, button: { label: 'Open', target: null }, divider: {}, list: { items: ['Item'] } }[v];
        page.blocks.push({ type: v, ...blank });
        changed();
      }),
      el('button', { type: 'button', className: 'btn btn-danger-outline btn-sm', onClick: () => { list.splice(i, 1); changed(); } }, 'Delete page')
    ));
    box.appendChild(el('h4', { className: 'rc-subhead' }, 'Preview'));
    box.appendChild(renderPagePreview(page));
    return box;
  }

  draw();
}

function openAnnouncementModal(ann, onDone) {
  const a = clone(ann);
  const form = el('form', { className: 'stack-form' },
    el('div', { className: 'form-grid-2' },
      field('Title', textInput(a.title, (v) => { a.title = v; }, { maxLength: 100 })),
      field('Id', textInput(a.id, (v) => { a.id = v.trim(); }, { maxLength: 64 }))
    ),
    field('Message', textArea(a.body, (v) => { a.body = v; }, { maxLength: 600 })),
    el('div', { className: 'form-grid-2' },
      field('Placement', selectInput([['home_banner', 'Home banner'], ['top_banner', 'Top banner (every screen)'], ['popup', 'Popup notification']], a.placement, (v) => { a.placement = v; })),
      field('Tone', selectInput(['info', 'success', 'warning', 'critical'], a.tone, (v) => { a.tone = v; }))
    ),
    el('div', { className: 'form-grid-2' },
      field('Icon', selectInput(rc.catalog.icons, a.icon, (v) => { a.icon = v; })),
      field('Priority (0-100, higher first)', textInput(String(a.priority), (v) => { a.priority = Math.min(100, Math.max(0, parseInt(v, 10) || 0)); }, { type: 'number' }))
    ),
    imageRefInput(a.imageUrl, (v) => { a.imageUrl = v; }),
    field('Button label', textInput(a.ctaLabel || '', (v) => { a.ctaLabel = v; }, { maxLength: 40 })),
    ctaEditor(a.ctaTarget, (t) => { a.ctaTarget = t && t.type ? { ...t } : null; }),
    el('div', { className: 'form-grid-2' },
      field('Publish at (optional)', dateTimeInput(a.startAt, (v) => { a.startAt = v; })),
      field('Expire at (optional)', dateTimeInput(a.endAt, (v) => { a.endAt = v; }))
    ),
    field('Audiences (none = everyone)', checkboxGroup(audienceOptions(), a.audiences, (v) => { a.audiences = v; })),
    el('div', { className: 'cell-actions' },
      checkbox('Enabled', a.enabled, (v) => { a.enabled = v; }),
      checkbox('Users can dismiss', a.dismissible, (v) => { a.dismissible = v; }),
      selectInput([['once', 'Popup: show once'], ['every_launch', 'Popup: every launch']], a.frequency, (v) => { a.frequency = v; })
    ),
    el('div', { className: 'modal-footer' },
      el('button', { type: 'button', className: 'btn btn-outline', onClick: () => closeDialog('formModalDialog') }, 'Cancel'),
      el('button', { type: 'submit', className: 'btn btn-primary' }, 'Apply to draft')
    )
  );
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    Object.keys(ann).forEach(k => delete ann[k]);
    Object.assign(ann, a);
    closeDialog('formModalDialog');
    onDone();
  });
  openFormModal({ title: 'Announcement', bodyNode: form, large: true });
}

// ===========================================================================
// E. Audiences (user groups for targeting)
// ===========================================================================

export function renderAudienceEditor(mount) {
  clear(mount);
  const audiences = getWork('audiences');
  const listMount = el('div');
  const issues = el('div');
  const changed = () => { markDirty('audiences'); draw(); };
  const add = el('button', { type: 'button', className: 'btn btn-outline btn-sm' }, 'New audience');
  add.addEventListener('click', () => {
    const id = `group_${Date.now().toString(36)}`;
    audiences[id] = { name: 'New group', description: '', users: [], roles: [], farmIds: [], platforms: [] };
    changed();
  });
  mount.appendChild(el('div', { className: 'panel' },
    el('div', { className: 'panel-head' },
      el('div', null,
        el('h2', { className: 'panel-title' }, 'User Targeting & Rollout'),
        el('p', { className: 'panel-note' }, `Audiences are reusable groups for features, layouts and content. A listed user always matches; otherwise every criterion set (roles, farms, platforms) must match. "${rc.catalog.internalAudienceId}" receives versions published to testers first.`)
      ),
      el('div', { className: 'panel-actions' }, add)
    ),
    issues,
    listMount,
    sectionFooter('audiences', { onAfterDiscard: () => renderAudienceEditor(mount) })
  ));

  function draw() {
    clear(issues);
    const iss = sectionIssues('audiences');
    if (iss) issues.appendChild(iss);
    clear(listMount);
    for (const [id, a] of Object.entries(audiences)) {
      const isInternal = id === rc.catalog.internalAudienceId;
      listMount.appendChild(el('details', { className: 'rc-row rc-row-block', open: isInternal },
        el('summary', null, el('strong', null, a.name || id), el('span', { className: 'mono-meta' }, ` ${id} · ${a.users.length} users${a.roles.length ? ` · ${a.roles.join('/')}` : ''}${a.platforms.length ? ` · ${a.platforms.join('/')}` : ''}`)),
        el('div', { className: 'form-grid-2' },
          field('Name', textInput(a.name, (v) => { a.name = v; markDirty('audiences'); }, { maxLength: 80 })),
          field('Description', textInput(a.description, (v) => { a.description = v; markDirty('audiences'); }, { maxLength: 300 }))
        ),
        field('Users (uid or email, one per line)', textArea(a.users.join('\n'), (v) => { a.users = parseList(v); markDirty('audiences'); }, { rows: 3 })),
        field('Roles', checkboxGroup(rc.catalog.roles.map(r => [r, r]), a.roles, (v) => { a.roles = v; markDirty('audiences'); })),
        field('Farm ids (one per line)', textArea(a.farmIds.join('\n'), (v) => { a.farmIds = parseList(v); markDirty('audiences'); }, { rows: 2 })),
        field('Platforms', checkboxGroup(rc.catalog.platforms.map(p => [p, p]), a.platforms, (v) => { a.platforms = v; markDirty('audiences'); })),
        isInternal ? null : el('button', { type: 'button', className: 'btn btn-danger-outline btn-sm', onClick: () => { delete audiences[id]; changed(); } }, 'Delete audience')
      ));
    }
  }
  draw();
}

// ===========================================================================
// Behaviour options & app updates
// ===========================================================================

export function renderBehaviourEditor(mount) {
  clear(mount);
  const settings = getWork('settings');
  const app = getWork('app');
  const settingsRows = Object.entries(rc.catalog.settings).map(([key, def]) => {
    let input;
    if (def.type === 'bool') input = checkbox(def.description, settings[key], (v) => { settings[key] = v; markDirty('settings'); });
    else if (def.type === 'int') input = field(`${key} (${def.min}-${def.max})`, textInput(String(settings[key]), (v) => { settings[key] = parseInt(v, 10); markDirty('settings'); }, { type: 'number' }), def.description);
    else input = field(key, textInput(settings[key] || '', (v) => { settings[key] = v; markDirty('settings'); }, { maxLength: def.maxLength || 200 }), def.description);
    return el('div', { className: 'rc-row' }, input);
  });
  mount.appendChild(el('div', { className: 'panel' },
    el('div', { className: 'panel-head' }, el('div', null,
      el('h2', { className: 'panel-title' }, 'Behaviour options'),
      el('p', { className: 'panel-note' }, 'Predefined, typed options the app already understands. New kinds of behaviour need an app release.')
    )),
    sectionIssues('settings'),
    el('div', { className: 'rc-list' }, settingsRows),
    sectionFooter('settings', { onAfterDiscard: () => renderBehaviourEditor(mount) })
  ));
  mount.appendChild(el('div', { className: 'panel' },
    el('div', { className: 'panel-head' }, el('div', null,
      el('h2', { className: 'panel-title' }, 'App versions & mandatory updates'),
      el('p', { className: 'panel-note' }, 'Apps older than the latest version see a dismissible "update available" bar. Apps older than the minimum supported version are blocked with an update screen - only use this when an old build is genuinely unsafe or broken.')
    )),
    sectionIssues('app'),
    el('div', { className: 'form-grid-2' },
      field('Latest version', textInput(app.latestVersion, (v) => { app.latestVersion = v.trim(); markDirty('app'); }, { placeholder: '1.2.0' })),
      field('Minimum supported version', textInput(app.minSupportedVersion, (v) => { app.minSupportedVersion = v.trim(); markDirty('app'); }, { placeholder: 'blank = no block' }))
    ),
    field('Download / store link', textInput(app.updateUrl, (v) => { app.updateUrl = v.trim(); markDirty('app'); }, { maxLength: 500 })),
    field('Update message', textInput(app.updateMessage, (v) => { app.updateMessage = v; markDirty('app'); }, { maxLength: 300 })),
    sectionFooter('app', { onAfterDiscard: () => renderBehaviourEditor(mount) })
  ));
  mount.appendChild(panel('What needs a new app release', 'These cannot be changed remotely; plan them for the next APK / App Store build.',
    el('ul', { className: 'rc-issue-list' }, (rc.catalog.requiresAppRelease || []).map(x => el('li', null, x)))
  ));
}

// ===========================================================================
// Phone preview (shared)
// ===========================================================================

const TONE_BG = { info: '#e0f2fe', success: '#d1fae5', warning: '#fef3c7', critical: '#ffe4e6' };

export function renderPagePreview(page) {
  const wrap = el('div', { className: 'rc-page-preview' });
  wrap.appendChild(el('div', { className: 'rc-pp-title' }, page.title));
  for (const b of page.blocks || []) {
    if (b.type === 'heading') wrap.appendChild(el('div', { className: 'rc-pp-h' }, b.text));
    else if (b.type === 'text') wrap.appendChild(el('p', null, b.text));
    else if (b.type === 'callout') wrap.appendChild(el('div', { className: 'rc-pp-callout', style: `background:${TONE_BG[b.tone] || TONE_BG.info}` }, b.title ? el('strong', null, b.title) : null, el('div', null, b.text)));
    else if (b.type === 'button') wrap.appendChild(el('div', { className: 'rc-pp-btn' }, b.label));
    else if (b.type === 'list') wrap.appendChild(el('ul', null, (b.items || []).map(i => el('li', null, i))));
    else if (b.type === 'image') wrap.appendChild(el('div', { className: 'rc-pp-img' }, b.alt || 'Image'));
    else if (b.type === 'divider') wrap.appendChild(el('hr'));
  }
  return wrap;
}

/**
 * Approximate phone rendering of a resolved config (navigation, home,
 * banners, theme). It is a schematic for checking order/visibility/colour,
 * not a pixel-perfect render of the app.
 */
export function renderPhonePreview(payload) {
  const theme = payload.theme || {};
  const primary = /^#[0-9a-fA-F]{6}$/.test(theme.palette?.primary || '') ? theme.palette.primary : '#0E5431';
  const accent = /^#[0-9a-fA-F]{6}$/.test(theme.palette?.accent || '') ? theme.palette.accent : '#10B981';
  const radius = theme.buttonStyle === 'pill' ? '999px' : theme.buttonStyle === 'square' ? '6px' : '14px';
  const dark = ['aero-field', 'sunlight', 'lush-emerald', 'dark-soil'].includes(theme.forceTheme || theme.defaultTheme);
  const phone = el('div', { className: `rc-phone${dark ? ' rc-phone-dark' : ''}`, style: `--rcp-primary:${primary};--rcp-accent:${accent};--rcp-radius:${radius};font-size:${Math.round((theme.fontScale || 1) * 100)}%` });
  const screen = el('div', { className: 'rc-phone-screen' });
  const label = (key, fallback) => payload.labels?.default?.[key] || fallback;

  for (const a of (payload.content?.announcements || []).filter(x => x.placement === 'top_banner')) {
    screen.appendChild(el('div', { className: 'rc-pp-banner', style: `background:${TONE_BG[a.tone] || TONE_BG.info}` }, a.title));
  }
  if (payload.app?.updateRequired) screen.appendChild(el('div', { className: 'rc-pp-gate' }, 'Update required - app blocked'));
  else if (payload.app?.updateAvailable) screen.appendChild(el('div', { className: 'rc-pp-banner' }, 'Update available'));

  for (const comp of payload.home || []) {
    if (comp.type === 'weather_hero') {
      screen.appendChild(el('div', { className: 'rc-pp-hero' }, el('div', { className: 'rc-pp-temp' }, '28°'), el('div', null, 'Field temperature')));
    } else if (comp.type === 'announcements') {
      for (const a of (payload.content?.announcements || []).filter(x => x.placement === 'home_banner')) {
        screen.appendChild(el('div', { className: 'rc-pp-banner', style: `background:${TONE_BG[a.tone] || TONE_BG.info}` }, a.title));
      }
    } else if (comp.type === 'direct_controls') {
      screen.appendChild(el('div', { className: 'rc-pp-h' }, comp.title || label('home_direct_controls', 'Direct Controls')));
      const tiles = rc.catalog?.homeTiles || {};
      screen.appendChild(el('div', { className: 'rc-pp-tiles' }, (comp.tiles || []).map(t => el('div', { className: 'rc-pp-tile' },
        el('span', { className: 'rc-pp-dot' }),
        el('strong', null, t.label || tiles[t.id]?.label || t.id),
        el('small', null, t.sublabel || tiles[t.id]?.sublabel || '')
      ))));
    } else if (comp.type === 'custom_card') {
      screen.appendChild(el('div', { className: 'rc-pp-card', style: `background:${TONE_BG[comp.tone] || '#fff'}` },
        el('strong', null, comp.title), comp.body ? el('div', null, comp.body) : null,
        comp.ctaLabel ? el('div', { className: 'rc-pp-btn' }, comp.ctaLabel) : null));
    }
  }
  const nav = el('div', { className: 'rc-pp-nav' }, (payload.navigation?.tabs || []).map((t, i) => el('div', { className: i === 0 ? 'rc-pp-tab active' : 'rc-pp-tab' },
    t.label || rc.catalog?.tabs?.[t.id]?.label || t.id.replace('page:', '')
  )));
  phone.appendChild(screen);
  phone.appendChild(nav);
  return phone;
}

export { onStateChange, loadState };
