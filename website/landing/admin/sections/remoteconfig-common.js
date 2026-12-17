/**
 * Remote App Management - shared state, API calls and small form helpers
 * used by every module of the section.
 */
import { apiRequest } from '../api.js';
import { el, showToast } from '../dom.js';

export const rc = {
  catalog: null,
  perms: {},
  state: null,
  work: {},          // section -> working copy being edited
  dirty: new Set(),  // sections with unsaved edits
  listeners: new Set()
};

const BASE = '/api/admin/app-config';

export function clone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

export function onStateChange(fn) {
  rc.listeners.add(fn);
  return () => rc.listeners.delete(fn);
}

function emit() {
  for (const fn of [...rc.listeners]) {
    try { fn(rc.state); } catch (err) { console.warn('[RemoteConfig] listener', err); }
  }
}

export async function rcGet(path, query = null) {
  return apiRequest(`${BASE}${path}`, { query, forceRefresh: true });
}

export async function rcPost(path, body = {}) {
  return apiRequest(`${BASE}${path}`, { method: 'POST', body });
}

export async function loadCatalog() {
  if (rc.catalog) return;
  const res = await rcGet('/catalog');
  rc.catalog = res.catalog;
  rc.perms = res.permissions || {};
}

/** Reload draft/live state. Unsaved working copies are kept unless reset. */
export async function loadState({ resetWork = false } = {}) {
  const res = await rcGet('/state');
  rc.state = res;
  for (const section of rc.catalog?.sections || []) {
    if (resetWork || !rc.dirty.has(section)) {
      rc.work[section] = clone(res.draft[section]);
      rc.dirty.delete(section);
    }
  }
  emit();
  return res;
}

export function getWork(section) {
  if (!rc.work[section]) rc.work[section] = clone(rc.state?.draft?.[section]);
  return rc.work[section];
}

export function markDirty(section) {
  rc.dirty.add(section);
  emit();
}

export function discardWork(section) {
  rc.work[section] = clone(rc.state?.draft?.[section]);
  rc.dirty.delete(section);
  emit();
}

/** Save one section of the draft (optimistic concurrency on draftRevision). */
export async function saveSection(section) {
  try {
    const res = await apiRequest(`${BASE}/draft/${encodeURIComponent(section)}`, {
      method: 'PUT',
      body: { value: rc.work[section], baseRevision: rc.state?.draftRevision }
    });
    rc.dirty.delete(section);
    await loadState();
    const v = res.validation || {};
    if (v.valid === false) {
      showToast(`Saved ${section} draft with ${v.errors.length} issue(s) to fix before publishing`, 'warn');
    } else {
      showToast(`Saved ${section} to the draft`, 'ok');
    }
    return res;
  } catch (err) {
    showToast(err.message || 'Save failed', 'critical');
    if (/changed by someone else/i.test(err.message || '')) await loadState();
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Tiny form helpers
// ---------------------------------------------------------------------------

let uid = 0;
export function nextId(prefix = 'rc') {
  uid += 1;
  return `${prefix}-${uid}`;
}

export function field(label, input, hint = null) {
  const id = input.id || nextId('fld');
  input.id = id;
  return el('div', { className: 'field' },
    el('label', { for: id }, label),
    input,
    hint ? el('p', { className: 'field-hint' }, hint) : null
  );
}

export function textInput(value, onInput, { placeholder = '', maxLength = 300, type = 'text' } = {}) {
  const input = el('input', { type, value: value ?? '', placeholder, maxlength: String(maxLength) });
  input.addEventListener('input', () => onInput(input.value));
  return input;
}

export function textArea(value, onInput, { placeholder = '', maxLength = 2000, rows = 3 } = {}) {
  const ta = el('textarea', { placeholder, maxlength: String(maxLength), rows: String(rows) });
  ta.value = value ?? '';
  ta.addEventListener('input', () => onInput(ta.value));
  return ta;
}

export function selectInput(options, value, onChange) {
  const sel = el('select', null, options.map(o => {
    const [v, label] = Array.isArray(o) ? o : [o, o];
    return el('option', { value: v, selected: String(v) === String(value ?? '') }, label);
  }));
  sel.addEventListener('change', () => onChange(sel.value));
  return sel;
}

export function checkbox(label, checked, onChange, { disabled = false } = {}) {
  const cb = el('input', { type: 'checkbox', checked: Boolean(checked), disabled });
  cb.addEventListener('change', () => onChange(cb.checked));
  return el('label', { className: 'checkbox-row' }, cb, el('span', null, label));
}

export function checkboxGroup(options, selected, onChange) {
  const set = new Set(selected || []);
  return el('div', { className: 'rc-check-grid' }, options.map(o => {
    const [v, label] = Array.isArray(o) ? o : [o, o];
    return checkbox(label, set.has(v), (on) => {
      if (on) set.add(v); else set.delete(v);
      onChange([...set]);
    });
  }));
}

/** "a, b\nc" -> ['a','b','c'] */
export function parseList(text) {
  return String(text || '').split(/[\n,]+/).map(s => s.trim()).filter(Boolean);
}

export function toLocalInput(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function fromLocalInput(value) {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function dateTimeInput(iso, onChange) {
  const input = el('input', { type: 'datetime-local', value: toLocalInput(iso) });
  input.addEventListener('change', () => onChange(fromLocalInput(input.value)));
  return input;
}

/** Up / down / remove controls for an item in an array. */
export function reorderControls(list, index, onChanged, { removable = true } = {}) {
  const move = (delta) => {
    const j = index + delta;
    if (j < 0 || j >= list.length) return;
    [list[index], list[j]] = [list[j], list[index]];
    onChanged();
  };
  return el('div', { className: 'cell-actions' },
    el('button', { type: 'button', className: 'btn btn-ghost btn-xs', 'aria-label': 'Move up', disabled: index === 0, onClick: () => move(-1) }, '↑'),
    el('button', { type: 'button', className: 'btn btn-ghost btn-xs', 'aria-label': 'Move down', disabled: index === list.length - 1, onClick: () => move(1) }, '↓'),
    removable
      ? el('button', { type: 'button', className: 'btn btn-danger-outline btn-xs', onClick: () => { list.splice(index, 1); onChanged(); } }, 'Remove')
      : null
  );
}

/** Save / discard footer for a section editor. */
export function sectionFooter(section, { onAfterDiscard } = {}) {
  const canEdit = rc.perms.canEdit !== false;
  const saveBtn = el('button', { type: 'button', className: 'btn btn-primary', disabled: !canEdit }, 'Save to draft');
  saveBtn.addEventListener('click', async () => {
    saveBtn.disabled = true;
    try { await saveSection(section); } catch {} finally { saveBtn.disabled = !canEdit; }
  });
  const discardBtn = el('button', {
    type: 'button',
    className: 'btn btn-outline',
    onClick: () => { discardWork(section); onAfterDiscard?.(); }
  }, 'Discard edits');
  const note = el('span', { className: 'mono-meta' });
  const refresh = () => {
    note.textContent = rc.dirty.has(section) ? 'Unsaved edits' : 'Saved in draft (not live until published)';
  };
  refresh();
  const off = onStateChange(() => {
    if (!note.isConnected) { off(); return; }
    refresh();
  });
  return el('div', { className: 'rc-footer' }, note, el('div', { className: 'cell-actions' }, discardBtn, saveBtn));
}

/** Validation issues for one section from the server's draft validation. */
export function sectionIssues(section) {
  const v = rc.state?.validation;
  if (!v) return null;
  const errors = (v.errors || []).filter(e => e.path === section || e.path.startsWith(`${section}.`) || e.path.startsWith(`${section}[`));
  const warnings = (v.warnings || []).filter(e => e.path.startsWith(section));
  if (!errors.length && !warnings.length) return null;
  return el('div', { className: 'stack-form', style: 'gap:8px;margin-block-end:12px;' },
    errors.length ? el('div', { className: 'inline-alert', role: 'alert' },
      el('strong', null, `${errors.length} problem(s) block publishing:`),
      el('ul', { className: 'rc-issue-list' }, errors.slice(0, 15).map(e => el('li', null, `${e.path}: ${e.message}`)))
    ) : null,
    warnings.length ? el('div', { className: 'warn-callout' },
      el('ul', { className: 'rc-issue-list' }, warnings.slice(0, 10).map(e => el('li', null, `${e.path}: ${e.message}`)))
    ) : null
  );
}

export function audienceOptions() {
  const audiences = rc.work.audiences || rc.state?.draft?.audiences || {};
  return Object.entries(audiences).map(([id, a]) => [id, `${a.name || id} (${id})`]);
}

/** A target picker for buttons: tab / page / url. */
export function ctaEditor(target, onChange) {
  const t = target || { type: '', value: '' };
  const pages = (rc.work.content?.pages || rc.state?.draft?.content?.pages || []).map(p => [p.id, p.title || p.id]);
  const tabs = Object.keys(rc.catalog?.tabs || {});
  const wrap = el('div', { className: 'form-grid-2' });
  const render = () => {
    wrap.replaceChildren();
    const typeSel = selectInput([['', 'No button'], ['tab', 'Open a tab'], ['page', 'Open a page'], ['url', 'Open a link']], t.type, (v) => {
      t.type = v;
      t.value = '';
      onChange(v ? t : null);
      render();
    });
    wrap.appendChild(field('Button action', typeSel));
    if (t.type === 'tab') {
      wrap.appendChild(field('Tab', selectInput([['', 'Choose…'], ...tabs.map(x => [x, x])], t.value, (v) => { t.value = v; onChange(t); })));
    } else if (t.type === 'page') {
      wrap.appendChild(field('Page', selectInput([['', 'Choose…'], ...pages], t.value, (v) => { t.value = v; onChange(t); })));
    } else if (t.type === 'url') {
      wrap.appendChild(field('Link (https://)', textInput(t.value, (v) => { t.value = v; onChange(t); }, { placeholder: 'https://', maxLength: 500 })));
    }
  };
  render();
  return wrap;
}

export function imageRefInput(value, onChange) {
  const input = textInput(value, onChange, { placeholder: 'https://… or asset:img_…', maxLength: 500 });
  return field('Image', input, 'Paste an https:// image link or an uploaded image reference (Dynamic UI > Images).');
}
