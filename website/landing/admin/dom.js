/**
 * Safe DOM primitives, formatters, accessible dialog/tab/sortable-table helpers,
 * live announcements, and toast notifications.
 */
import { createIcon } from './icons.js';

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
let uidCounter = 0;

export function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[c]));
}

export function el(tag, attrs = null, ...children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'className') {
        node.className = v;
      } else if (k === 'dataset' && typeof v === 'object') {
        for (const [dk, dv] of Object.entries(v)) {
          if (dv !== undefined && dv !== null) node.dataset[dk] = String(dv);
        }
      } else if (k.startsWith('on') && typeof v === 'function') {
        node.addEventListener(k.slice(2).toLowerCase(), v);
      } else if (v === true) {
        node.setAttribute(k, '');
      } else {
        node.setAttribute(k, String(v));
      }
    }
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    // ParentNode.append() inserts DOM nodes as-is and turns every other
    // value (strings, numbers, user input, error text) into a Text node,
    // so a child can never be parsed as HTML.
    node.append(child instanceof Node ? child : String(child));
  }
  return node;
}

export function clear(node) {
  if (node) node.replaceChildren();
}

/**
 * Collapses a row of individual action buttons into a single "⋮" trigger
 * that opens a floating menu listing them. Items are `{ label, onClick,
 * danger }`; pass `null`/`false` for a conditionally-omitted item (same
 * pattern as el()'s children). Returns just the trigger button - drop it
 * into a 'cell-actions' wrapper like any other button.
 */
export function createActionMenu(items) {
  const validItems = items.filter(Boolean);
  const trigger = el('button', {
    type: 'button',
    className: 'btn btn-outline btn-xs action-menu-trigger',
    'aria-haspopup': 'true',
    'aria-expanded': 'false',
    'aria-label': 'Actions'
  }, createIcon('more-vertical', 14));

  let menuEl = null;
  let outsideHandler = null;
  let dismissHandler = null;

  function closeMenu() {
    if (!menuEl) return;
    menuEl.remove();
    menuEl = null;
    trigger.setAttribute('aria-expanded', 'false');
    document.removeEventListener('mousedown', outsideHandler, true);
    document.removeEventListener('keydown', dismissHandler, true);
    window.removeEventListener('scroll', closeMenu, true);
    window.removeEventListener('resize', closeMenu);
  }

  function openMenu() {
    if (menuEl) { closeMenu(); return; }

    menuEl = el('div', { className: 'action-menu-popover', role: 'menu' },
      validItems.map(item => el('button', {
        type: 'button',
        role: 'menuitem',
        className: `action-menu-item${item.danger ? ' danger' : ''}`,
        onClick: () => { closeMenu(); item.onClick(); }
      }, item.label))
    );
    document.body.appendChild(menuEl);

    const rect = trigger.getBoundingClientRect();
    const menuRect = menuEl.getBoundingClientRect();
    let top = rect.bottom + 4;
    let left = Math.max(8, rect.right - menuRect.width);
    if (top + menuRect.height > window.innerHeight - 8) {
      top = Math.max(8, rect.top - menuRect.height - 4);
    }
    menuEl.style.top = `${top}px`;
    menuEl.style.left = `${left}px`;

    trigger.setAttribute('aria-expanded', 'true');
    outsideHandler = (e) => {
      if (menuEl && !menuEl.contains(e.target) && e.target !== trigger) closeMenu();
    };
    dismissHandler = (e) => {
      if (e.key === 'Escape') { closeMenu(); trigger.focus(); }
    };
    setTimeout(() => {
      document.addEventListener('mousedown', outsideHandler, true);
      document.addEventListener('keydown', dismissHandler, true);
      window.addEventListener('scroll', closeMenu, true);
      window.addEventListener('resize', closeMenu);
    }, 0);
  }

  trigger.addEventListener('click', (e) => {
    e.stopPropagation();
    openMenu();
  });

  return trigger;
}

export function fmtInt(n) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '—';
  return Math.round(Number(n)).toLocaleString();
}

export function fmtNum(n, digits = 1) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '—';
  return Number(n).toLocaleString(undefined, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits
  });
}

export function fmtLiters(liters) {
  if (liters === null || liters === undefined || Number.isNaN(Number(liters))) return '—';
  const v = Number(liters);
  if (v >= 10000) return `${fmtNum(v / 1000, 1)} kL`;
  return `${fmtNum(v, 0)} L`;
}

export function fmtDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

export function fmtFullDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toISOString().replace('T', ' ').slice(0, 19) + 'Z';
}

export function fmtRelativeAge(iso) {
  if (!iso) return 'Never';
  const ms = Date.now() - new Date(iso).getTime();
  if (Number.isNaN(ms)) return '—';
  if (ms < 0) return 'Just now';
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 48) return `${hr}h ago`;
  const days = Math.floor(hr / 24);
  return `${days}d ago`;
}

export function fmtDurationSec(sec) {
  if (sec === null || sec === undefined || Number.isNaN(Number(sec))) return '—';
  const s = Math.max(0, Math.floor(Number(sec)));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m ${s % 60}s`;
}

export function statusTone(raw) {
  const s = String(raw || '').toLowerCase();
  if ([
    'ok', 'online', 'active', 'open', 'assigned', 'healthy', 'resolved',
    'approved', 'executed', 'completed', 'adequate', 'fresh', 'applied',
    'released', 'calibrated', 'operational'
  ].includes(s)) return 'ok';
  if ([
    'warn', 'warning', 'unassigned', 'pending', 'moderate', 'moderate_stress',
    'in_progress', 'waiting_customer', 'stale', 'stale_calibration',
    'calibration_due', 'drift_warning', 'degraded', 'canary', 'pilot',
    'rolling_out', 'acknowledged', 'paused', 'queued', 'trialing', 'past_due', 'p2'
  ].includes(s)) return 'warn';
  if ([
    'critical', 'blocked', 'suspended', 'fault', 'offline', 'failed',
    'rolled_back', 'p1', 'high', 'expired', 'overpressure', 'saturated',
    'decommissioned', 'revoked', 'circuit_open', 'emergency_shutoff'
  ].includes(s)) return 'critical';
  return 'neutral';
}

export function statusBadge(label, explicitTone = null) {
  const text = label || 'Unknown';
  const tone = explicitTone || statusTone(text);
  return el('span', { className: `status-badge ${tone}` },
    el('span', { className: `status-dot ${tone}`, 'aria-hidden': 'true' }),
    el('span', null, text)
  );
}

export function kv(label, val, mono = false) {
  return el('div', { className: 'kv-item' },
    el('span', { className: 'kv-label' }, label),
    el('span', { className: mono ? 'kv-val mono' : 'kv-val' }, String(val ?? '—'))
  );
}

export function emptyBox(title, description, actionBtn = null) {
  return el('div', { className: 'empty-state' },
    el('p', { className: 'empty-state-title' }, title),
    el('p', { className: 'empty-state-desc' }, description),
    actionBtn ? el('div', { style: 'margin-top:16px;' }, actionBtn) : null
  );
}

/**
 * Infinite scroll: observes `triggerEl` (typically a "Load N more" button
 * already in the DOM) and invokes `onReachEnd` once when it scrolls into
 * view, instead of requiring the user to click it. The button stays as a
 * visible, keyboard-accessible fallback - this only adds automatic
 * triggering on top of it. Returns a disconnect function; callers should
 * call it before replacing/removing the observed element.
 */
/**
 * Standard 10-per-page pagination footer bar (Prev / Page X of Y / Next).
 * Pulls strictly one page at a time without infinite-scroll auto-fetching.
 */
export function renderPaginationBar(footerMount, {
  page = 0,
  pageSize = 10,
  itemCount = 0,
  total = 0,
  hasMore = false,
  itemLabel = 'records',
  pageSizes = [10, 25, 50],
  onPageChange,
  onPageSizeChange = null
} = {}) {
  clear(footerMount);
  const safeTotal = Math.max(Number(total) || 0, page * pageSize + itemCount);
  const totalPages = Math.max(1, Math.ceil(safeTotal / pageSize));
  const start = itemCount === 0 ? 0 : page * pageSize + 1;
  const end = itemCount === 0 ? 0 : page * pageSize + itemCount;

  const leftChildren = [
    el('span', { className: 'mono-meta' },
      itemCount === 0
        ? `Showing 0 of ${fmtInt(safeTotal)} ${itemLabel}`
        : `Showing ${fmtInt(start)}–${fmtInt(end)} of ${fmtInt(safeTotal)} ${itemLabel}`
    )
  ];

  if (typeof onPageSizeChange === 'function' && Array.isArray(pageSizes) && pageSizes.length > 1) {
    const sizeSelect = el('select', {
      'aria-label': `${itemLabel} per page`,
      style: 'width:auto;min-inline-size:64px;'
    }, pageSizes.map(n => el('option', { value: String(n), selected: n === pageSize }, String(n))));
    sizeSelect.addEventListener('change', () => {
      onPageSizeChange(Number(sizeSelect.value) || 10);
    });
    leftChildren.push(
      el('span', { className: 'mono-meta', style: 'margin-inline-start:12px;' }, 'Show:'),
      sizeSelect,
      el('span', { className: 'mono-meta' }, 'per page')
    );
  }

  footerMount.appendChild(el('div', { style: 'display:flex;align-items:center;gap:var(--space-2);flex-wrap:wrap;' }, ...leftChildren));

  const canNext = hasMore || page < totalPages - 1;
  footerMount.appendChild(el('div', { className: 'cell-actions' },
    el('button', {
      type: 'button',
      className: 'btn btn-outline btn-sm',
      disabled: page <= 0,
      onClick: () => { if (page > 0 && onPageChange) onPageChange(page - 1); }
    }, 'Prev'),
    el('span', { className: 'mono-meta' }, `Page ${page + 1} of ${totalPages}`),
    el('button', {
      type: 'button',
      className: 'btn btn-outline btn-sm',
      disabled: !canNext,
      onClick: () => { if (canNext && onPageChange) onPageChange(page + 1); }
    }, 'Next')
  ));
}

/**
 * Small stateful pager for server-paginated tables. Each table asks the
 * backend for one page (default 10 rows) via `pager.query()` and renders the
 * Prev/Next footer with `pager.render(res, rowsOnPage)`.
 */
export function createPager({ itemLabel = 'records', onChange, pageSize = 10, pageSizes = [10, 25, 50] } = {}) {
  const footer = el('div', { className: 'table-footer' });
  const pager = {
    page: 0,
    pageSize,
    footer,
    query() {
      return { limit: pager.pageSize, offset: pager.page * pager.pageSize };
    },
    reset() {
      pager.page = 0;
    },
    clear() {
      clear(footer);
    },
    render(res = {}, itemCount = 0) {
      if (itemCount === 0 && pager.page > 0) {
        // The last row on this page was removed: step back one page.
        pager.page -= 1;
        onChange?.();
        return;
      }
      renderPaginationBar(footer, {
        page: pager.page,
        pageSize: pager.pageSize,
        itemCount,
        total: res.total ?? itemCount,
        hasMore: Boolean(res.hasMore),
        itemLabel,
        pageSizes,
        onPageChange: (next) => {
          pager.page = next;
          onChange?.();
        },
        onPageSizeChange: (size) => {
          pager.pageSize = size;
          pager.page = 0;
          onChange?.();
        }
      });
    }
  };
  return pager;
}

export function attachInfiniteScroll(triggerEl, onReachEnd) {
  if (!triggerEl || typeof IntersectionObserver === 'undefined') return () => {};
  let firing = false;
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (entry.isIntersecting && !firing) {
        firing = true;
        Promise.resolve(onReachEnd()).finally(() => { firing = false; });
      }
    }
  }, { root: null, rootMargin: '200px', threshold: 0 });
  observer.observe(triggerEl);
  return () => observer.disconnect();
}

export function errorBox(message, onRetry = null) {
  const box = el('div', { className: 'inline-alert', role: 'alert' },
    el('div', null, message || 'Unable to load data.')
  );
  if (onRetry) {
    box.appendChild(
      el('div', { style: 'margin-top:10px;' },
        el('button', { type: 'button', className: 'btn btn-outline btn-sm', onClick: onRetry }, 'Retry')
      )
    );
  }
  return box;
}

export function announcePolite(message) {
  const node = document.getElementById('livePolite');
  if (!node) return;
  node.textContent = '';
  requestAnimationFrame(() => {
    node.textContent = message;
  });
}

export function announceAlert(message) {
  const node = document.getElementById('liveAlert');
  if (!node) return;
  node.textContent = '';
  requestAnimationFrame(() => {
    node.textContent = message;
  });
}

export function showToast(message, tone = 'ok') {
  const stack = document.getElementById('toastStack');
  if (!stack) return;
  const toast = el('div', { className: `toast ${tone}` },
    el('span', null, message),
    el('button', {
      type: 'button',
      className: 'btn btn-ghost btn-xs',
      'aria-label': 'Dismiss notification',
      onClick: () => toast.remove()
    }, createIcon('x', 14))
  );
  stack.appendChild(toast);
  announcePolite(message);
  setTimeout(() => {
    if (toast.isConnected) toast.remove();
  }, 5000);
}

/**
 * Native <dialog> open/close + close-button & closedby fallback.
 */
export function initDialogSystem() {
  document.addEventListener('click', (e) => {
    const closeBtn = e.target.closest('[data-close-dialog]');
    if (closeBtn) {
      const targetId = closeBtn.getAttribute('data-close-dialog');
      const dlg = document.getElementById(targetId);
      if (dlg && dlg.open) dlg.close('cancel');
    }
  });

  for (const dlg of document.querySelectorAll('dialog')) {
    dlg.addEventListener('close', () => {
      dlg.returnValue = '';
      const opener = dlg._returnFocusEl;
      dlg._returnFocusEl = null;
      if (opener && opener.isConnected && !opener.disabled && !document.querySelector('dialog[open]')) {
        requestAnimationFrame(() => {
          if (opener.isConnected && !document.querySelector('dialog[open]')) {
            opener.focus();
          }
        });
      }
      document.dispatchEvent(new CustomEvent('admin:dialog-closed', { detail: { id: dlg.id } }));
    });

    if (!('closedBy' in HTMLDialogElement.prototype) && dlg.getAttribute('closedby') === 'any') {
      let pressedOutside = false;
      const isOutside = (ev) => {
        const r = dlg.getBoundingClientRect();
        return ev.clientX < r.left || ev.clientX > r.right || ev.clientY < r.top || ev.clientY > r.bottom;
      };
      dlg.addEventListener('pointerdown', (ev) => {
        pressedOutside = isOutside(ev);
      });
      dlg.addEventListener('pointerup', (ev) => {
        if (pressedOutside && isOutside(ev) && dlg.open) dlg.close('backdrop');
      });
    }
  }
}

export function openDialog(id) {
  const dlg = document.getElementById(id);
  if (dlg && !dlg.open) {
    dlg._returnFocusEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dlg.showModal();
  }
  return dlg;
}

export function closeDialog(id) {
  const dlg = document.getElementById(id);
  if (dlg && dlg.open) dlg.close('done');
}

export function openFormModal({ title, bodyNode, large = false }) {
  const dlg = document.getElementById('formModalDialog');
  const titleEl = document.getElementById('formModalTitle');
  const bodyEl = document.getElementById('formModalBody');
  dlg.classList.toggle('modal-lg', Boolean(large));
  titleEl.textContent = title;
  clear(bodyEl);
  bodyEl.appendChild(bodyNode);
  if (!dlg.open) {
    dlg._returnFocusEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dlg.showModal();
  }
  return dlg;
}

export function openDrawer({ eyebrow = 'Inspector', title, bodyNode }) {
  const dlg = document.getElementById('inspectorDrawer');
  document.getElementById('drawerEyebrow').textContent = eyebrow;
  document.getElementById('drawerTitle').textContent = title;
  const body = document.getElementById('drawerBody');
  clear(body);
  body.appendChild(bodyNode);
  if (!dlg.open) {
    dlg._returnFocusEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dlg.showModal();
  }
  return dlg;
}

/**
 * Accessible sub-tab pattern following modern-web-guidance tabs spec.
 */
export function buildTabGroup({ tabs, activeId, onChange, label = 'Section tabs' }) {
  const tabBtns = new Map();
  const panels = new Map();

  const tablist = el('div', {
    className: 'tablist',
    role: 'tablist',
    'aria-label': label
  });

  const wrapper = el('div', { className: 'tabs-container' }, tablist);

  function selectTab(id, moveFocus = false) {
    for (const [tid, btn] of tabBtns.entries()) {
      const selected = tid === id;
      btn.setAttribute('aria-selected', String(selected));
      btn.tabIndex = selected ? 0 : -1;
      const panel = panels.get(tid);
      if (panel) panel.hidden = !selected;
      if (selected && moveFocus) btn.focus();
    }
    if (onChange) onChange(id, panels.get(id));
  }

  tabs.forEach((t, idx) => {
    const isSel = t.id === activeId || (!activeId && idx === 0);
    const btnId = `subtab-${t.id}-${++uidCounter}`;
    const btn = el('button', {
      type: 'button',
      id: btnId,
      className: 'tab-btn',
      role: 'tab',
      'aria-selected': String(isSel),
      tabindex: isSel ? '0' : '-1',
      onClick: () => selectTab(t.id, false)
    }, t.label);

    btn.addEventListener('keydown', (e) => {
      const keys = ['ArrowRight', 'ArrowLeft', 'Home', 'End'];
      if (!keys.includes(e.key)) return;
      e.preventDefault();
      const ordered = tabs.map(x => x.id);
      const curIdx = ordered.indexOf(t.id);
      let nextIdx = curIdx;
      if (e.key === 'ArrowRight') nextIdx = (curIdx + 1) % ordered.length;
      if (e.key === 'ArrowLeft') nextIdx = (curIdx - 1 + ordered.length) % ordered.length;
      if (e.key === 'Home') nextIdx = 0;
      if (e.key === 'End') nextIdx = ordered.length - 1;
      selectTab(ordered[nextIdx], true);
    });

    const panel = el('div', {
      role: 'tabpanel',
      'aria-labelledby': btnId,
      hidden: !isSel
    });

    tabBtns.set(t.id, btn);
    panels.set(t.id, panel);
    tablist.appendChild(btn);
    wrapper.appendChild(panel);
  });

  return {
    root: wrapper,
    getPanel: (id) => panels.get(id),
    selectTab
  };
}

/**
 * Accessible Sortable Table builder.
 * Uses <th scope="col"><button type="button" aria-description="Sortable">...</button></th>
 * and sets aria-sort on <th> only, moving existing <tr> nodes cleanly.
 */
/* --------------------------------------------------------------------------
   Skeleton loaders: grey shimmering placeholders shaped like the content
   that is about to load, shown instead of "Loading..." text.
   -------------------------------------------------------------------------- */
function skel(className, style = null) {
  return el('span', { className: `skel ${className}`, style, 'aria-hidden': 'true' });
}

/** A few text lines of varying width. */
export function skeletonLines(count = 3) {
  const widths = ['92%', '78%', '64%', '86%', '70%'];
  return el('div', { 'aria-hidden': 'true' },
    Array.from({ length: count }, (_, i) => skel('skel-line', `inline-size:${widths[i % widths.length]}`))
  );
}

/** A panel with a title bar and some lines or a chart block. */
export function skeletonPanel({ lines = 4, chart = false, label = 'Loading' } = {}) {
  return el('div', { className: 'panel', role: 'status', 'aria-busy': 'true', 'aria-label': label },
    el('div', { className: 'skel-row', style: 'margin-block-end:var(--space-4);' },
      el('div', { style: 'flex:1;' }, skel('skel-title'), skel('skel-meta', 'inline-size:30%;margin-block-start:8px;')),
      skel('skel-pill')
    ),
    chart ? skel('skel-chart') : skeletonLines(lines)
  );
}

/** A KPI strip with `count` placeholder cells (matches .kpi-strip). */
export function skeletonKpiStrip(count = 6) {
  return el('div', { className: 'kpi-strip', 'aria-hidden': 'true' },
    Array.from({ length: count }, () => el('div', { className: 'kpi-cell' },
      skel('skel-meta', 'inline-size:50%'),
      skel('skel-value'),
      skel('skel-meta')
    ))
  );
}

/** A stack of bordered placeholder cards (lists, fleet matrices, zone grids). */
export function skeletonCards(count = 4, className = 'skel-stack') {
  return el('div', { className, 'aria-hidden': 'true' },
    Array.from({ length: count }, () => el('div', { className: 'skel-card' },
      el('div', { className: 'skel-row' }, skel('skel-title', 'inline-size:45%'), skel('skel-pill')),
      skel('skel-meta', 'margin-block-start:12px;')
    ))
  );
}

/** Placeholder table rows for a <tbody> with `columns` cells each. */
export function skeletonTableRows(columns = 4, rows = 5) {
  return Array.from({ length: rows }, (_, r) => el('tr', { className: 'skel-tr', dataset: { emptyRow: '1' }, 'aria-hidden': 'true' },
    Array.from({ length: columns }, (_, c) => el('td', null,
      skel('skel-line', `inline-size:${c === 0 ? 70 : 40 + ((r * 7 + c * 13) % 45)}%`)
    ))
  ));
}

/**
 * `selectable: true` adds a checkbox column: one per row plus a header
 * checkbox that selects every row currently shown (one table page). Pass the
 * records behind the rows as setRows(rowNodes, records) so getSelected() can
 * return them. Selection resets on every setRows()/setLoading().
 */
export function createSortableTable({ caption, columns, emptyTitle, emptyDesc, selectable = false, onSelectionChange = null }) {
  const captionId = `cap-${caption.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${++uidCounter}`;
  const tbody = el('tbody');
  const theadRow = el('tr');
  const table = el('table', { className: 'data-table' },
    el('caption', { id: captionId }, caption),
    el('thead', null, theadRow),
    tbody
  );

  const region = el('div', {
    className: 'table-region',
    tabindex: '0',
    role: 'region',
    'aria-labelledby': captionId
  }, table);

  function sortByButton(btn) {
    const th = btn.closest('th');
    if (!th) return;
    const prev = th.getAttribute('aria-sort');
    const dir = prev === 'ascending' ? 'descending' : 'ascending';
    for (const h of theadRow.cells) h.removeAttribute('aria-sort');
    th.setAttribute('aria-sort', dir);

    const rows = Array.from(tbody.rows).filter(r => !r.dataset.emptyRow && !r.dataset.detailRow);
    const colIdx = th.cellIndex;
    const type = th.dataset.type || 'text';
    const factor = dir === 'ascending' ? 1 : -1;

    rows.sort((a, b) => {
      const cellA = a.cells[colIdx];
      const cellB = b.cells[colIdx];
      const va = cellA?.dataset.value ?? cellA?.textContent.trim() ?? '';
      const vb = cellB?.dataset.value ?? cellB?.textContent.trim() ?? '';
      if (type === 'number' || type === 'date') {
        const na = va !== '' && Number.isFinite(Number(va)) ? Number(va) : -Infinity;
        const nb = vb !== '' && Number.isFinite(Number(vb)) ? Number(vb) : -Infinity;
        return factor * (na - nb);
      }
      return factor * collator.compare(va, vb);
    });

    const moveRow = (row) => {
      if (typeof tbody.moveBefore === 'function') {
        tbody.moveBefore(row, null);
      } else {
        tbody.appendChild(row);
      }
    };

    for (const row of rows) {
      moveRow(row);
      if (row._detailRow && row._detailRow.parentNode === tbody) {
        moveRow(row._detailRow);
      }
    }
    announcePolite(`Sorted ${caption} by ${btn.textContent.trim()}, ${dir}, ${rows.length} rows`);
  }

  const selected = new Set(); // row <tr> nodes
  let headerCheckbox = null;

  function bodyRows() {
    return Array.from(tbody.rows).filter(r => r._selectBox);
  }

  function syncSelection() {
    const rows = bodyRows();
    for (const r of rows) r.classList.toggle('row-selected', selected.has(r));
    if (headerCheckbox) {
      headerCheckbox.checked = rows.length > 0 && selected.size === rows.length;
      headerCheckbox.indeterminate = selected.size > 0 && selected.size < rows.length;
      headerCheckbox.disabled = rows.length === 0;
    }
    if (onSelectionChange) onSelectionChange(getSelected());
  }

  function getSelected() {
    return bodyRows().filter(r => selected.has(r)).map(r => r._record);
  }

  function clearSelection() {
    selected.clear();
    for (const r of bodyRows()) r._selectBox.checked = false;
    syncSelection();
  }

  if (selectable) {
    headerCheckbox = el('input', {
      type: 'checkbox',
      className: 'row-select',
      'aria-label': `Select all rows shown in ${caption}`,
      disabled: true,
      onChange: (e) => {
        const on = e.currentTarget.checked;
        selected.clear();
        for (const r of bodyRows()) {
          r._selectBox.checked = on;
          if (on) selected.add(r);
        }
        syncSelection();
      }
    });
    theadRow.appendChild(el('th', { scope: 'col', className: 'select-col' }, headerCheckbox));
  }

  for (const col of columns) {
    const th = el('th', {
      scope: 'col',
      className: col.numeric ? 'num' : '',
      dataset: { type: col.type || 'text' }
    });
    if (col.sortable !== false) {
      const btn = el('button', {
        type: 'button',
        className: 'sort-btn',
        'aria-description': 'Sortable',
        onClick: (e) => sortByButton(e.currentTarget)
      },
        el('span', null, col.label),
        el('span', { className: 'sort-indicator', 'aria-hidden': 'true' }, createIcon('chevron-up', 14))
      );
      th.appendChild(btn);
    } else {
      th.textContent = col.label;
    }
    theadRow.appendChild(th);
  }

  // Show shimmering placeholder rows until the first setRows() call.
  const colCount = columns.length + (selectable ? 1 : 0);

  function resetSelection() {
    const had = selected.size > 0;
    selected.clear();
    if (selectable) {
      if (headerCheckbox) {
        headerCheckbox.checked = false;
        headerCheckbox.indeterminate = false;
        headerCheckbox.disabled = bodyRows().length === 0;
      }
      if (had && onSelectionChange) onSelectionChange([]);
    }
  }

  function setLoading(rows = 5) {
    clear(tbody);
    for (const r of skeletonTableRows(colCount, rows)) tbody.appendChild(r);
    resetSelection();
  }
  setLoading();

  function addSelectCell(row, record, index) {
    const label = row.cells[0]?.textContent.trim().split('\n')[0] || `row ${index + 1}`;
    const box = el('input', {
      type: 'checkbox',
      className: 'row-select',
      'aria-label': `Select ${label.slice(0, 80)}`,
      onChange: (e) => {
        if (e.currentTarget.checked) selected.add(row);
        else selected.delete(row);
        syncSelection();
      }
    });
    row._selectBox = box;
    row._record = record;
    row.insertBefore(el('td', { className: 'select-col' }, box), row.firstChild);
  }

  function setRows(rowNodes, records = null) {
    clear(tbody);
    if (!rowNodes || rowNodes.length === 0) {
      const tr = el('tr', { dataset: { emptyRow: '1' } },
        el('td', { colspan: String(colCount) }, emptyBox(emptyTitle || 'No records found', emptyDesc || ''))
      );
      tbody.appendChild(tr);
      resetSelection();
      return;
    }
    rowNodes.forEach((r, i) => {
      if (selectable && records && records[i] !== undefined && !r.dataset.detailRow) addSelectCell(r, records[i], i);
      tbody.appendChild(r);
    });
    resetSelection();
  }

  return { region, table, tbody, setRows, setLoading, getSelected, clearSelection };
}
