/**
 * Global Command Search (Cmd+K / Ctrl+K / '/')
 * Safely queries live endpoints and builds results using DOM text nodes only.
 */
import { apiRequest } from './api.js';
import { el, clear, openDialog, closeDialog, statusBadge, emptyBox } from './dom.js';
import { state } from './state.js';

// Dynamically imported (not statically) so commandSearch.js - which loads
// eagerly for the always-available Cmd+K search - doesn't drag these three
// section modules in with it, defeating the point of code-splitting them.

export function initCommandSearch({ onNavigate }) {
  const triggerBtn = document.getElementById('cmdSearchBtn');
  const inputEl = document.getElementById('cmdSearchInput');
  const resultsEl = document.getElementById('cmdSearchResults');
  const dialogEl = document.getElementById('cmdSearchDialog');

  let debounce = null;

  function openSearch() {
    openDialog('cmdSearchDialog');
    inputEl.focus();
    inputEl.select();
    if (!resultsEl.hasChildNodes()) {
      resultsEl.appendChild(emptyBox('Type to search live records', 'Matches across users, farm tenants, irrigation zones, ESP32 devices, and spectral scans.'));
    }
  }

  triggerBtn?.addEventListener('click', openSearch);

  document.addEventListener('keydown', (e) => {
    const shell = document.getElementById('appShell');
    if (shell?.hidden) return;
    const isMetaK = (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k';
    const activeTag = document.activeElement?.tagName;
    const isEditable = activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT' || document.activeElement?.isContentEditable;
    const isSlash = e.key === '/' && !isEditable && !dialogEl?.open;
    if (isMetaK || isSlash) {
      e.preventDefault();
      openSearch();
    }
  });

  async function runQuery(q) {
    clear(resultsEl);
    if (!q) {
      resultsEl.appendChild(emptyBox('Type to search live records', 'Matches across users, farm tenants, irrigation zones, ESP32 devices, and spectral scans.'));
      return;
    }

    resultsEl.appendChild(el('p', { className: 'mono-meta' }, 'Searching live endpoints…'));

    try {
      const [usersRes, farmsRes, fleetRes, devRes, scansRes] = await Promise.all([
        apiRequest('/api/admin/users', { query: { search: q, limit: 5 } }).catch(() => ({ users: [] })),
        apiRequest('/api/admin/farms', { query: { search: q, limit: 5, summaryOnly: 'true' } }).catch(() => ({ farms: [] })),
        apiRequest('/api/admin/fleet', { query: { search: q, farmId: state.scopeFarmId, limit: 5 } }).catch(() => ({ plots: [] })),
        apiRequest('/api/admin/devices', { query: { search: q, limit: 5 } }).catch(() => ({ devices: [] })),
        apiRequest('/api/admin/scans/spectral', { query: { search: q, limit: 5 } }).catch(() => ({ scans: [] }))
      ]);

      clear(resultsEl);
      const items = [];

      for (const u of (usersRes.users || [])) {
        items.push({
          kind: 'User',
          label: `${u.name || u.email} (${u.role})`,
          meta: u.email,
          action: async () => {
            closeDialog('cmdSearchDialog');
            onNavigate('identity');
            const { openUserInspector } = await import('./sections/identity.js');
            openUserInspector(u);
          }
        });
      }
      for (const f of (farmsRes.farms || [])) {
        items.push({
          kind: 'Farm',
          label: f.name || f.id,
          meta: `${f.id} · ${f.location || ''}`,
          action: () => {
            closeDialog('cmdSearchDialog');
            state.subTabs.farms = 'directory';
            onNavigate('farms');
          }
        });
      }
      for (const p of (fleetRes.plots || []).slice(0, 5)) {
        items.push({
          kind: 'Zone',
          label: p.name || p.id,
          meta: `${p.farmId}/${p.id} · ${p.crop || ''}`,
          action: () => {
            closeDialog('cmdSearchDialog');
            state.subTabs.irrigation = 'zones';
            onNavigate('irrigation');
          }
        });
      }
      for (const d of (devRes.devices || [])) {
        items.push({
          kind: 'ESP32',
          label: d.deviceId,
          meta: `${d.connectivity || d.status} · ${d.assignedFarmId || 'unassigned'}`,
          action: async () => {
            closeDialog('cmdSearchDialog');
            state.subTabs.fleet = 'twins';
            onNavigate('fleet');
            const { openDeviceInspector } = await import('./sections/fleet.js');
            openDeviceInspector(d);
          }
        });
      }
      for (const s of (scansRes.scans || [])) {
        const sid = s.scanId || s.id;
        items.push({
          kind: 'Scan',
          label: sid,
          meta: `${s.farmId || ''}/${s.plotId || ''} · ${s.crop || ''}`,
          action: async () => {
            closeDialog('cmdSearchDialog');
            state.subTabs.agronomy = 'spectral';
            onNavigate('agronomy');
            const { openScanInspector } = await import('./sections/agronomy.js');
            openScanInspector(sid, s.farmId);
          }
        });
      }

      if (!items.length) {
        resultsEl.appendChild(emptyBox(`No matches for "${q}"`, 'Try a user email, farm ID, plot name, ESP32 device ID, or scan ID.'));
        return;
      }

      for (const it of items) {
        resultsEl.appendChild(el('button', {
          type: 'button',
          className: 'cmd-result-btn',
          onClick: it.action
        },
          el('div', null,
            el('div', null, it.label),
            el('div', { className: 'mono-meta' }, it.meta)
          ),
          statusBadge(it.kind, 'neutral')
        ));
      }
    } catch (err) {
      clear(resultsEl);
      resultsEl.appendChild(emptyBox('Search failed', err.message));
    }
  }

  inputEl?.addEventListener('input', (e) => {
    clearTimeout(debounce);
    const val = e.target.value.trim();
    debounce = setTimeout(() => runQuery(val), 240);
  });
}

export function resetCommandSearch() {
  const inputEl = document.getElementById('cmdSearchInput');
  const resultsEl = document.getElementById('cmdSearchResults');
  if (inputEl) inputEl.value = '';
  clear(resultsEl);
}
