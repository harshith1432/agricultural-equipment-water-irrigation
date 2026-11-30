/**
 * AgriSpectra Admin Portal
 * Username/password login (checked server-side against ADMIN_USERNAME /
 * ADMIN_PASSWORD env vars, synced into Firestore) backed by real
 * Firestore-durable endpoints. 4 sections via sidebar nav: Identity & Access,
 * Hardware Fleet, Hydraulic Safety, ESP32 Devices. Every list table uses
 * server-side pagination (20 rows per page, "Load 20 more") instead of
 * downloading full collections - see backend/services/firestoreClient.js
 * (countCollection/queryPage) for why that mattered at 800+ scans.
 */
const BACKEND_URL = 'https://agricultural-equipment-water-irrigation.onrender.com';
const TOKEN_STORAGE_KEY = 'agrispectra_admin_token';
const PAGE_SIZE = 20;

const loginWrap = document.getElementById('loginWrap');
const adminMain = document.getElementById('adminMain');
const adminLoading = document.getElementById('adminLoading');
const adminContent = document.getElementById('adminContent');
const signOutBtn = document.getElementById('signOutBtn');
const loginForm = document.getElementById('loginForm');
const loginErrorMsg = document.getElementById('loginErrorMsg');
const rememberMeCheckbox = document.getElementById('rememberMeCheckbox');

let currentToken = null;

function showError(message) {
  loginErrorMsg.textContent = message;
  loginErrorMsg.style.display = 'block';
}

function hideError() {
  loginErrorMsg.style.display = 'none';
}

function escapeHtml(str) {
  return String(str ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function authHeaders(token) {
  return { 'X-Enterprise-Secret': token, 'Authorization': `Bearer ${token}` };
}

async function apiFetch(path, { method = 'GET', body, timeoutMs = 45000 } = {}) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${BACKEND_URL}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...authHeaders(currentToken) },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal
    });
    return res;
  } finally {
    clearTimeout(timeoutId);
  }
}

function showLoggedOut() {
  loginWrap.style.display = 'flex';
  signOutBtn.style.display = 'none';
  adminMain.classList.remove('active');
}

function showLoggedIn() {
  loginWrap.style.display = 'none';
  signOutBtn.style.display = 'inline-flex';
}

// ---------------------------------------------------------------------------
// Login
// ---------------------------------------------------------------------------
loginForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  hideError();

  const username = document.getElementById('loginUsername').value;
  const password = document.getElementById('loginPassword').value;
  const submitBtn = loginForm.querySelector('button[type="submit"]');
  const originalBtnText = submitBtn.textContent;

  submitBtn.disabled = true;
  submitBtn.textContent = 'Signing in… (waking up server if idle)';

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 45000);

  try {
    const res = await fetch(`${BACKEND_URL}/api/admin/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
      signal: controller.signal
    });
    const body = await res.json();

    if (!res.ok || !body.success) {
      showError(body.error || 'Invalid username or password.');
      return;
    }

    currentToken = body.token;
    if (rememberMeCheckbox.checked) {
      localStorage.setItem(TOKEN_STORAGE_KEY, body.token);
    } else {
      sessionStorage.setItem(TOKEN_STORAGE_KEY, body.token);
    }

    showLoggedIn();
    await loadDashboard();
  } catch (err) {
    if (err.name === 'AbortError') {
      showError('The server took too long to respond (it may be waking up from sleep). Please try again.');
    } else {
      showError(`Sign-in failed: ${err.message}`);
    }
  } finally {
    clearTimeout(timeoutId);
    submitBtn.disabled = false;
    submitBtn.textContent = originalBtnText;
  }
});

signOutBtn.addEventListener('click', () => {
  localStorage.removeItem(TOKEN_STORAGE_KEY);
  sessionStorage.removeItem(TOKEN_STORAGE_KEY);
  currentToken = null;
  showLoggedOut();
});

function getStoredToken() {
  return localStorage.getItem(TOKEN_STORAGE_KEY) || sessionStorage.getItem(TOKEN_STORAGE_KEY);
}

// ---------------------------------------------------------------------------
// Sidebar Navigation
// ---------------------------------------------------------------------------
document.querySelectorAll('.ops-nav-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.ops-nav-btn').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.admin-tab-panel').forEach(p => p.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById(`tab-${btn.dataset.tab}`).classList.add('active');
  });
});

function statusDot(label) {
  return `<span class="status-dot-row ${escapeHtml(label)}"><span class="status-dot ${escapeHtml(label)}"></span>${escapeHtml(label)}</span>`;
}

// ---------------------------------------------------------------------------
// Generic "load 20 more" pagination controller
// Each section owns its own fetchPage(param) -> {items, nextParam, hasMore, total}
// and supplies a renderRow(item) -> <tr>...</tr>. This controller just wires
// the button/count-label/append mechanics shared by every paginated table.
// ---------------------------------------------------------------------------
function createPagination({ tbodyId, loadMoreBtnId, countLabelId, colSpan, emptyMessage, fetchPage, renderRow, onRendered }) {
  const tbody = document.getElementById(tbodyId);
  const loadMoreBtn = document.getElementById(loadMoreBtnId);
  const countLabel = document.getElementById(countLabelId);
  let items = [];
  let param = null;
  let hasMore = false;
  let loading = false;

  function updateCountLabel(total) {
    if (!countLabel) return;
    countLabel.textContent = typeof total === 'number'
      ? `Showing ${items.length} of ${total}`
      : `${items.length} loaded`;
  }

  async function loadPage(isFirstPage) {
    if (loading) return;
    loading = true;
    if (loadMoreBtn) { loadMoreBtn.disabled = true; loadMoreBtn.textContent = 'Loading…'; }
    try {
      const { newItems, nextParam, more, total } = await fetchPage(isFirstPage ? null : param);
      if (isFirstPage) {
        items = [];
        tbody.innerHTML = '';
      }
      if (items.length === 0 && newItems.length === 0) {
        tbody.innerHTML = `<tr><td colspan="${colSpan}" class="admin-empty">${emptyMessage}</td></tr>`;
      } else {
        tbody.insertAdjacentHTML('beforeend', newItems.map(renderRow).join(''));
      }
      items = items.concat(newItems);
      param = nextParam;
      hasMore = Boolean(more);
      updateCountLabel(total);
      if (loadMoreBtn) loadMoreBtn.hidden = !hasMore;
      if (onRendered) onRendered(items);
    } catch (err) {
      console.error(`[AdminPortal] Pagination failed for ${tbodyId}:`, err);
      if (items.length === 0) {
        tbody.innerHTML = `<tr><td colspan="${colSpan}" class="admin-empty">Failed to load - try refreshing.</td></tr>`;
      }
    } finally {
      loading = false;
      if (loadMoreBtn) { loadMoreBtn.disabled = false; loadMoreBtn.textContent = `Load ${PAGE_SIZE} more`; }
    }
  }

  if (loadMoreBtn) loadMoreBtn.addEventListener('click', () => loadPage(false));

  return { reload: () => loadPage(true), getItems: () => items };
}

// ---------------------------------------------------------------------------
// Dashboard Loading
// ---------------------------------------------------------------------------
async function loadDashboard() {
  adminMain.classList.add('active');
  adminLoading.style.display = 'block';
  adminLoading.textContent = 'Loading platform data… (waking up the server if it was idle, this can take up to a minute)';
  adminContent.style.display = 'none';

  let overviewRes, fleetRes;
  try {
    [overviewRes, fleetRes] = await Promise.all([
      apiFetch('/api/admin/platform-overview'),
      apiFetch('/api/admin/fleet')
    ]);
  } catch (err) {
    adminLoading.textContent = err.name === 'AbortError'
      ? 'The server took too long to respond. Please reload this page and try again.'
      : `Failed to load dashboard: ${err.message}`;
    return;
  }

  if ([overviewRes, fleetRes].some(r => r.status === 401 || r.status === 403)) {
    adminLoading.style.display = 'none';
    localStorage.removeItem(TOKEN_STORAGE_KEY);
    sessionStorage.removeItem(TOKEN_STORAGE_KEY);
    showLoggedOut();
    showError('Session expired or invalid. Please sign in again.');
    return;
  }

  const overview = (await overviewRes.json()).data;
  const fleetData = (await fleetRes.json()).data;

  renderKpis(overview);
  renderFleetTab(overview, fleetData);

  await Promise.all([
    usersPagination.reload(),
    auditPagination.reload(),
    devicesPagination.reload(),
    scansPagination.reload()
  ]);

  adminLoading.style.display = 'none';
  adminContent.style.display = 'block';
}

function renderKpis(overview) {
  document.getElementById('kpiDownloads').textContent = overview.totalDownloads ?? 0;
  document.getElementById('kpiUsers').textContent = overview.totalRegisteredUsers ?? 0;
  document.getElementById('kpiFarmers').textContent = overview.totalFarmers ?? 0;
  document.getElementById('kpiScans').textContent = overview.totalScans ?? 0;
  document.getElementById('kpiEvents').textContent = overview.totalAppEvents ?? 0;

  const eventsBody = document.getElementById('recentEventsBody');
  const events = overview.recentAppEvents || [];
  eventsBody.innerHTML = events.length
    ? events.map(e => `
        <tr>
          <td>${escapeHtml(e.eventType)}</td>
          <td class="mono">${escapeHtml(e.email || '—')}</td>
          <td class="mono">${escapeHtml(e.clientTimestamp || e.createdAt || '—')}</td>
        </tr>
      `).join('')
    : `<tr><td colspan="3" class="admin-empty">No app events logged yet</td></tr>`;
}

// ---------------------------------------------------------------------------
// User Directory (20 at a time; search re-queries the server, not a
// client-side filter over already-loaded rows, since the full list is no
// longer downloaded up front)
// ---------------------------------------------------------------------------
let currentUserSearch = '';

const usersPagination = createPagination({
  tbodyId: 'userDirectoryBody',
  loadMoreBtnId: 'usersLoadMoreBtn',
  countLabelId: 'usersCountLabel',
  colSpan: 6,
  emptyMessage: 'No users found',
  renderRow: (u) => `
    <tr>
      <td>${escapeHtml(u.name || u.displayName || '—')}</td>
      <td class="mono">${escapeHtml(u.email || '—')}</td>
      <td><span class="role-badge">${escapeHtml(u.role || 'unknown')}</span></td>
      <td class="mono">${escapeHtml((u.assignedFarms || []).join(', ') || '—')}</td>
      <td class="mono">${escapeHtml(u.lastActive ? new Date(u.lastActive).toLocaleString() : '—')}</td>
      <td><button class="btn btn-outline btn-xs role-change-btn" data-uid="${escapeHtml(u.uid || u.id)}" data-name="${escapeHtml(u.name || u.email)}" data-role="${escapeHtml(u.role)}">Change role</button></td>
    </tr>
  `,
  fetchPage: async (offset) => {
    const params = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset || 0) });
    if (currentUserSearch) params.set('search', currentUserSearch);
    const res = await apiFetch(`/api/admin/users?${params.toString()}`);
    const body = await res.json();

    const roleEl = document.getElementById('roleBreakdown');
    const roles = body.rolesBreakdown || {};
    roleEl.innerHTML = Object.entries(roles).map(([role, count]) =>
      `<span class="breakdown-pill">${escapeHtml(role)}: <b>${count}</b></span>`).join('') || '<span class="admin-empty">No data</span>';

    return {
      newItems: body.data || [],
      nextParam: (Number(body.offset) || 0) + (Number(body.limit) || PAGE_SIZE),
      more: Boolean(body.hasMore),
      total: body.totalMatching
    };
  },
  onRendered: () => {
    document.querySelectorAll('.role-change-btn').forEach(btn => {
      btn.onclick = () => openRoleModal(btn.dataset.uid, btn.dataset.name, btn.dataset.role);
    });
  }
});

let userSearchDebounceId = null;
document.getElementById('userSearchInput').addEventListener('input', (e) => {
  clearTimeout(userSearchDebounceId);
  userSearchDebounceId = setTimeout(() => {
    currentUserSearch = e.target.value.trim();
    usersPagination.reload();
  }, 300);
});

// ---------------------------------------------------------------------------
// Role Change Modal
// ---------------------------------------------------------------------------
const roleModalOverlay = document.getElementById('roleModalOverlay');
let roleModalTargetUid = null;

function openRoleModal(uid, name, currentRole) {
  roleModalTargetUid = uid;
  document.getElementById('roleModalUserLabel').textContent = `Changing role for: ${name}`;
  document.getElementById('roleModalSelect').value = (currentRole || 'field_operator').toLowerCase();
  roleModalOverlay.classList.add('open');
}

document.getElementById('roleModalCancelBtn').addEventListener('click', () => roleModalOverlay.classList.remove('open'));

document.getElementById('roleModalConfirmBtn').addEventListener('click', async () => {
  const newRole = document.getElementById('roleModalSelect').value;
  const btn = document.getElementById('roleModalConfirmBtn');
  btn.disabled = true;
  btn.textContent = 'Saving…';
  try {
    const res = await apiFetch('/api/admin/users/role', {
      method: 'POST',
      body: { userId: roleModalTargetUid, newRole, updatedBy: 'admin_dashboard' }
    });
    const body = await res.json();
    if (!res.ok || !body.success) {
      alert(body.error || 'Failed to update role.');
      return;
    }
    roleModalOverlay.classList.remove('open');
    await usersPagination.reload();
  } catch (err) {
    alert(`Failed to update role: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Save role';
  }
});

// ---------------------------------------------------------------------------
// Tab 2: Hardware Fleet - scans (paginated) + valve zone grid
// ---------------------------------------------------------------------------
function renderFleetTab(overview, fleetData) {
  const zoneGrid = document.getElementById('zoneGrid');
  const zones = fleetData?.zones || [];
  zoneGrid.innerHTML = zones.length
    ? zones.map(z => `
        <div class="zone-card">
          <h4>${escapeHtml(z.zoneName || z.plotId)}</h4>
          ${statusDot(z.valve?.state || 'CLOSED')}
          <div class="zone-meta">Valve ${escapeHtml(z.valve?.id || '')} · Delivered ${(z.totalLitersDelivered ?? 0).toLocaleString()} L</div>
        </div>
      `).join('')
    : '<div class="admin-empty">No zones configured</div>';
}

const scansPagination = createPagination({
  tbodyId: 'recentScansBody',
  loadMoreBtnId: 'scansLoadMoreBtn',
  countLabelId: 'scansCountLabel',
  colSpan: 5,
  emptyMessage: 'No scans recorded yet',
  renderRow: (s) => `
    <tr>
      <td class="mono">${escapeHtml(s.scanId || s.id)}</td>
      <td class="mono">${escapeHtml(s.farmId || '—')}</td>
      <td>${escapeHtml(s.plantNumber || s.plantName || '—')}</td>
      <td class="mono">${escapeHtml(s.timestamp || s.syncedAt || '—')}</td>
      <td class="mono">${escapeHtml(s.chemometrics?.vitalityScore ?? '—')}</td>
    </tr>
  `,
  fetchPage: async (cursor) => {
    const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
    if (cursor) params.set('cursor', cursor);
    const res = await apiFetch(`/api/admin/scan-reports?${params.toString()}`);
    const body = await res.json();

    const sourceEl = document.getElementById('scanSourceBreakdown');
    const sources = body.bySource || {};
    sourceEl.innerHTML = Object.entries(sources).map(([src, count]) =>
      `<span class="breakdown-pill">${escapeHtml(src)}: <b>${count}</b></span>`).join('');

    return { newItems: body.data || [], nextParam: body.cursor, more: Boolean(body.hasMore), total: body.totalScans };
  }
});

document.getElementById('downloadCsvBtn').addEventListener('click', async () => {
  if (!currentToken) return;
  const res = await apiFetch('/api/admin/scan-reports?format=csv&limit=1000');
  if (!res.ok) {
    alert('Failed to download scan report CSV.');
    return;
  }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `agrispectra_scan_reports_${Date.now()}.csv`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
});

// ---------------------------------------------------------------------------
// Tab 3: Hydraulic Safety - killswitch + paginated audit trail
// ---------------------------------------------------------------------------
const auditPagination = createPagination({
  tbodyId: 'auditLogBody',
  loadMoreBtnId: 'auditLoadMoreBtn',
  countLabelId: 'auditCountLabel',
  colSpan: 5,
  emptyMessage: 'No audit events yet',
  renderRow: (l) => `
    <tr>
      <td>${escapeHtml(l.severity)}</td>
      <td>${escapeHtml(l.category)}</td>
      <td>${escapeHtml(l.action)}</td>
      <td class="mono">${escapeHtml(l.actor)}</td>
      <td class="mono">${escapeHtml(l.timestamp ? new Date(l.timestamp).toLocaleString() : '—')}</td>
    </tr>
  `,
  fetchPage: async (cursor) => {
    const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
    if (cursor) params.set('before', cursor);
    const res = await apiFetch(`/api/admin/audit-logs?${params.toString()}`);
    const body = await res.json();
    return { newItems: body.data || [], nextParam: body.nextCursor, more: Boolean(body.hasMore) };
  }
});

const killswitchModalOverlay = document.getElementById('killswitchModalOverlay');
document.getElementById('killswitchBtn').addEventListener('click', () => killswitchModalOverlay.classList.add('open'));
document.getElementById('killswitchModalCancelBtn').addEventListener('click', () => killswitchModalOverlay.classList.remove('open'));

document.getElementById('killswitchModalConfirmBtn').addEventListener('click', async () => {
  const btn = document.getElementById('killswitchModalConfirmBtn');
  btn.disabled = true;
  btn.textContent = 'Shutting down…';
  try {
    const res = await apiFetch('/api/admin/emergency-killswitch', {
      method: 'POST',
      body: { operatorId: 'admin_dashboard', reason: 'Manual 1-tap killswitch via Admin Portal' }
    });
    const body = await res.json();
    if (!res.ok || !body.success) {
      alert(body.error || 'Killswitch failed.');
      return;
    }
    document.getElementById('lastKillswitchInfo').textContent =
      `Last triggered: ${new Date(body.data.timestamp).toLocaleString()} — ${body.data.closedCount} zones closed.`;
    killswitchModalOverlay.classList.remove('open');
    await auditPagination.reload();
    document.querySelector('.ops-nav-btn[data-tab="hydraulic"]').click();
  } catch (err) {
    alert(`Killswitch request failed: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Confirm shutdown';
  }
});

// ---------------------------------------------------------------------------
// Tab 4: ESP32 Device Registry (provisioning / block / unblock)
// ---------------------------------------------------------------------------
const devicesPagination = createPagination({
  tbodyId: 'deviceRegistryBody',
  loadMoreBtnId: 'devicesLoadMoreBtn',
  countLabelId: 'devicesCountLabel',
  colSpan: 6,
  emptyMessage: 'No devices have registered yet',
  renderRow: (d) => {
    const statusLabel = d.blocked ? 'BLOCKED' : (d.status || 'UNASSIGNED');
    const plotLabel = (d.farmId && d.plotId) ? `${d.farmId} / ${d.plotId}` : '—';
    const lastSeen = d.lastSeenAt ? new Date(d.lastSeenAt).toLocaleString() : '—';
    return `
      <tr>
        <td class="mono">${escapeHtml(d.deviceId)}</td>
        <td>${statusDot(statusLabel)}</td>
        <td class="mono">${escapeHtml(plotLabel)}</td>
        <td class="mono">${escapeHtml(d.firmwareVersion || '—')}</td>
        <td class="mono">${escapeHtml(lastSeen)}</td>
        <td style="display:flex;gap:6px;flex-wrap:wrap;">
          <button class="btn btn-outline btn-xs device-assign-btn" data-device-id="${escapeHtml(d.deviceId)}" data-farm-id="${escapeHtml(d.farmId || '')}" data-plot-id="${escapeHtml(d.plotId || '')}">
            ${d.status === 'ASSIGNED' ? 'Reassign' : 'Assign'}
          </button>
          <button class="btn btn-outline btn-xs device-block-btn" data-device-id="${escapeHtml(d.deviceId)}" data-blocked="${d.blocked ? '1' : '0'}">
            ${d.blocked ? 'Unblock' : 'Block'}
          </button>
        </td>
      </tr>
    `;
  },
  fetchPage: async (offset) => {
    const params = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(offset || 0) });
    const res = await apiFetch(`/api/admin/devices?${params.toString()}`);
    const body = await res.json();
    return {
      newItems: body.data || [],
      nextParam: (Number(body.offset) || 0) + (Number(body.limit) || PAGE_SIZE),
      more: Boolean(body.hasMore),
      total: body.totalMatching
    };
  },
  onRendered: () => {
    document.querySelectorAll('.device-assign-btn').forEach(btn => {
      btn.onclick = () => openAssignModal(btn.dataset.deviceId, btn.dataset.farmId, btn.dataset.plotId);
    });
    document.querySelectorAll('.device-block-btn').forEach(btn => {
      btn.onclick = () => toggleDeviceBlock(btn.dataset.deviceId, btn.dataset.blocked === '1');
    });
  }
});

document.getElementById('refreshDevicesBtn').addEventListener('click', () => devicesPagination.reload());

const assignModalOverlay = document.getElementById('assignModalOverlay');
let assignModalDeviceId = null;

function openAssignModal(deviceId, farmId, plotId) {
  assignModalDeviceId = deviceId;
  document.getElementById('assignModalDeviceLabel').textContent = `Assigning device: ${deviceId}`;
  document.getElementById('assignModalFarmId').value = farmId || 'farm-valley-1';
  document.getElementById('assignModalPlotId').value = plotId || '';
  assignModalOverlay.classList.add('open');
}

document.getElementById('assignModalCancelBtn').addEventListener('click', () => assignModalOverlay.classList.remove('open'));

document.getElementById('assignModalConfirmBtn').addEventListener('click', async () => {
  const farmId = document.getElementById('assignModalFarmId').value.trim();
  const plotId = document.getElementById('assignModalPlotId').value.trim();
  if (!farmId || !plotId) {
    alert('Farm ID and Plot ID are both required.');
    return;
  }

  const btn = document.getElementById('assignModalConfirmBtn');
  btn.disabled = true;
  btn.textContent = 'Assigning…';
  try {
    const res = await apiFetch(`/api/admin/devices/${encodeURIComponent(assignModalDeviceId)}/assign`, {
      method: 'POST',
      body: { farmId, plotId }
    });
    const body = await res.json();
    if (!res.ok || !body.success) {
      alert(body.error || 'Failed to assign device.');
      return;
    }
    assignModalOverlay.classList.remove('open');
    await devicesPagination.reload();
    document.querySelector('.ops-nav-btn[data-tab="commercial"]').click();
  } catch (err) {
    alert(`Failed to assign device: ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Assign device';
  }
});

async function toggleDeviceBlock(deviceId, isCurrentlyBlocked) {
  const action = isCurrentlyBlocked ? 'unblock' : 'block';
  if (!isCurrentlyBlocked && !confirm(`Block device ${deviceId}? It will be forced closed and stop reporting state until unblocked.`)) {
    return;
  }
  try {
    const res = await apiFetch(`/api/admin/devices/${encodeURIComponent(deviceId)}/${action}`, { method: 'POST' });
    const body = await res.json();
    if (!res.ok || !body.success) {
      alert(body.error || `Failed to ${action} device.`);
      return;
    }
    await devicesPagination.reload();
    document.querySelector('.ops-nav-btn[data-tab="commercial"]').click();
  } catch (err) {
    alert(`Failed to ${action} device: ${err.message}`);
  }
}

// ---------------------------------------------------------------------------
// Auto-login if a remembered token exists
// ---------------------------------------------------------------------------
const existingToken = getStoredToken();
if (existingToken) {
  currentToken = existingToken;
  showLoggedIn();
  loadDashboard();
} else {
  showLoggedOut();
}
