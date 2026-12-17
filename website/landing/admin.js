/**
 * AgriSpectra Flow & Field — Super Admin Console Bootstrap & Orchestration
 */
import {
  resolveBackendUrl,
  loginAdmin,
  logoutAdmin,
  apiRequest,
  setAuthToken,
  restoreStoredToken,
  clearAuthToken,
  setUnauthorizedHandler,
  createAdminStreamController,
  invalidateCache,
  onNetworkActivity,
  requestNextSyncFromServer
} from './admin/api.js';
import {
  clear,
  el,
  fmtInt,
  initDialogSystem,
  openDialog,
  closeDialog,
  showToast,
  announcePolite,
  announceAlert,
  skeletonPanel
} from './admin/dom.js';
import { createIcon, hydrateIcons } from './admin/icons.js';
import {
  state,
  refreshFarmsCache,
  getFarmLabel,
  pushLiveEvent,
  triggerSectionRefresh,
  onGlobalRefresh
} from './admin/state.js';
import { initCommandSearch, resetCommandSearch } from './admin/commandSearch.js';

// Code-split: each of the 9 section modules (~200-740 lines) + their only-on-
// first-chart-render dependency (charts.js) are dynamically imported the
// first time a user actually navigates to that section, instead of every
// section's JS being downloaded and parsed before the login screen is even
// interactive. Modules are cached after first load so switching back to an
// already-visited section doesn't re-fetch anything.
const sectionModuleLoaders = {
  overview: () => import('./admin/sections/overview.js'),
  identity: () => import('./admin/sections/identity.js'),
  farms: () => import('./admin/sections/farms.js'),
  fleet: () => import('./admin/sections/fleet.js'),
  irrigation: () => import('./admin/sections/irrigation.js'),
  agronomy: () => import('./admin/sections/agronomy.js'),
  safety: () => import('./admin/sections/safety.js'),
  auditlogs: () => import('./admin/sections/auditlogs.js'),
  commercial: () => import('./admin/sections/commercial.js'),
  system: () => import('./admin/sections/system.js'),
  remoteconfig: () => import('./admin/sections/remoteconfig.js')
};
const sectionModuleCache = {};

async function getSectionModule(id) {
  if (!sectionModuleCache[id]) {
    sectionModuleCache[id] = await sectionModuleLoaders[id]();
  }
  return sectionModuleCache[id];
}

const SECTION_META = {
  overview: {
    title: 'Command Overview',
    subtitle: 'Real-time platform telemetry across managed farms, hydraulic valves, and leaf spectrometers.'
  },
  identity: {
    title: 'Identity & RBAC',
    subtitle: 'Manage enterprise operators, role grants, farm tenant isolation, and active sessions.'
  },
  farms: {
    title: 'Farms & Plots',
    subtitle: 'Provision agricultural farm chambers, canonical plot configurations, and crop catalogs.'
  },
  fleet: {
    title: 'Hardware Fleet',
    subtitle: 'ESP32 valve controller digital twins, provisioning, credentials, and optical peripherals.'
  },
  irrigation: {
    title: 'Irrigation & Water',
    subtitle: 'Live bi-stable solenoid actuation, automated schedules, and immutable water volume ledgers.'
  },
  agronomy: {
    title: 'Spectroscopy & AI',
    subtitle: '76-band VIS-NIR leaf scans, LABART soil probes, calibration drift audits, and AI recommendations.'
  },
  safety: {
    title: 'Hydraulic Safety',
    subtitle: 'Emergency killswitch blast radius control and safety incident triage.'
  },
  auditlogs: {
    title: 'Audit Logs',
    subtitle: 'Security logs and administrative action history.'
  },
  commercial: {
    title: 'Commercial & Support',
    subtitle: 'Subscription plans, tenant quota utilization meters, and customer hardware support triage.'
  },
  system: {
    title: 'System & OTA',
    subtitle: 'Staged firmware OTA rollouts, backend health telemetry, and global governance thresholds.'
  },
  remoteconfig: {
    title: 'Remote App Management',
    subtitle: 'Feature flags, dynamic UI, themes, content, targeting and versioned publishing for the mobile app.'
  }
};

// ---------------------------------------------------------------------------
// DOM References
// ---------------------------------------------------------------------------
const loginView = document.getElementById('loginView');
const appShell = document.getElementById('appShell');
const loginForm = document.getElementById('loginForm');
const loginErrorMsg = document.getElementById('loginErrorMsg');
const loginSubmitBtn = document.getElementById('loginSubmitBtn');
const loginPassword = document.getElementById('loginPassword');
const togglePasswordBtn = document.getElementById('togglePasswordBtn');
const rememberMeCheckbox = document.getElementById('rememberMeCheckbox');

const sidebar = document.getElementById('sidebar');
const sidebarScrim = document.getElementById('sidebarScrim');
const mobileMenuBtn = document.getElementById('mobileMenuBtn');
const signOutBtn = document.getElementById('signOutBtn');
const scopeFarmSelect = document.getElementById('scopeFarmSelect');
const scopeChip = document.getElementById('scopeChip');
const scopeChipLabel = document.getElementById('scopeChipLabel');
const clearScopeBtn = document.getElementById('clearScopeBtn');
const timeWindowGroup = document.getElementById('timeWindowGroup');
const streamToggleBtn = document.getElementById('streamToggleBtn');
const streamDot = document.getElementById('streamDot');
const streamLabel = document.getElementById('streamLabel');
const forceRefreshBtn = document.getElementById('forceRefreshBtn');
const themeToggleBtn = document.getElementById('themeToggleBtn');
const loginThemeBtn = document.getElementById('loginThemeBtn');
const globalKillswitchBtn = document.getElementById('globalKillswitchBtn');
const globalLoadingBar = document.getElementById('globalLoadingBar');

// ---------------------------------------------------------------------------
// Theme Toggle (color-scheme: dark light + localStorage persistence)
// ---------------------------------------------------------------------------
const THEME_KEY = 'agrispectra_admin_theme';

function getSystemPrefersDark() {
  return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
}

function getEffectiveTheme() {
  try {
    const stored = localStorage.getItem(THEME_KEY);
    if (stored === 'dark' || stored === 'light') return stored;
  } catch (_) {}
  return getSystemPrefersDark() ? 'dark' : 'light';
}

function applyTheme(storedValue) {
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (storedValue === 'light' || storedValue === 'dark') {
    if (meta) meta.content = storedValue;
    document.documentElement.dataset.theme = storedValue;
  } else {
    if (meta) meta.content = 'dark light';
    delete document.documentElement.dataset.theme;
  }
  const effective = getEffectiveTheme();
  if (themeToggleBtn) {
    themeToggleBtn.replaceChildren(createIcon(effective === 'dark' ? 'sun' : 'moon', 16));
    themeToggleBtn.setAttribute('aria-label', effective === 'dark' ? 'Switch to light theme' : 'Switch to dark theme');
    themeToggleBtn.title = effective === 'dark' ? 'Switch to light theme' : 'Switch to dark theme';
  }
  if (loginThemeBtn) {
    loginThemeBtn.replaceChildren(createIcon(effective === 'dark' ? 'sun' : 'moon', 18));
    loginThemeBtn.setAttribute('aria-label', effective === 'dark' ? 'Switch to light theme' : 'Switch to dark theme');
    loginThemeBtn.title = effective === 'dark' ? 'Switch to light theme' : 'Switch to dark theme';
  }
}

function toggleTheme() {
  const current = getEffectiveTheme();
  const target = current === 'dark' ? 'light' : 'dark';
  const systemDark = getSystemPrefersDark();
  const matchesSystem = (target === 'dark' && systemDark) || (target === 'light' && !systemDark);
  try {
    if (matchesSystem) localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, target);
  } catch (_) {}
  applyTheme(matchesSystem ? null : target);
}

themeToggleBtn?.addEventListener('click', toggleTheme);
loginThemeBtn?.addEventListener('click', toggleTheme);
window.addEventListener('storage', (ev) => {
  if (ev.key === THEME_KEY) applyTheme(ev.newValue);
});

// ---------------------------------------------------------------------------
// Initial Icon Hydration & Static Chrome Wiring
// ---------------------------------------------------------------------------
hydrateIcons(document);
applyTheme((() => {
  try { return localStorage.getItem(THEME_KEY); } catch (_) { return null; }
})());
initDialogSystem();


mobileMenuBtn?.replaceChildren(createIcon('menu', 18));
forceRefreshBtn?.replaceChildren(createIcon('refresh-cw', 16));
clearScopeBtn?.replaceChildren(createIcon('x', 12));
togglePasswordBtn?.replaceChildren(createIcon('eye', 16));
document.querySelectorAll('[data-close-dialog]').forEach((btn) => {
  if (!btn.textContent.trim()) btn.replaceChildren(createIcon('x', 16));
});

togglePasswordBtn?.addEventListener('click', () => {
  const isShown = loginPassword.type === 'text';
  loginPassword.type = isShown ? 'password' : 'text';
  togglePasswordBtn.setAttribute('aria-pressed', String(!isShown));
  togglePasswordBtn.setAttribute('aria-label', isShown ? 'Show password' : 'Hide password');
  togglePasswordBtn.replaceChildren(createIcon(isShown ? 'eye' : 'eye-off', 16));
});

// Mobile Sidebar Drawer
function setMobileSidebar(open) {
  sidebar.classList.toggle('is-open', open);
  sidebarScrim.hidden = !open;
  mobileMenuBtn?.setAttribute('aria-expanded', String(open));
  if (open) {
    sidebar.querySelector('.nav-item')?.focus();
  }
}

mobileMenuBtn?.addEventListener('click', () => setMobileSidebar(!sidebar.classList.contains('is-open')));
sidebarScrim?.addEventListener('click', () => {
  setMobileSidebar(false);
  mobileMenuBtn?.focus();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && sidebar.classList.contains('is-open')) {
    setMobileSidebar(false);
    mobileMenuBtn?.focus();
  }
});

// ---------------------------------------------------------------------------
// SSE Real-Time Stream
//
// Deliberately opt-in, not auto-started (see bootstrapConsole()) - data
// loads once on page load/refresh and on explicit navigation/force-refresh.
// Live events (when a user does turn the stream on) only update the tiny
// counters already carried in their own payload and surface toasts; they
// never trigger a full section re-fetch, which used to show the
// "Synchronizing Firestore collections..." bar and re-pull Firestore data
// on every valve ack / device telemetry / audit event even while idle.
// ---------------------------------------------------------------------------

function setStreamBadge(status) {
  state.streamStatus = status;
  if (!streamDot || !streamLabel) return;
  if (status === 'live') {
    streamDot.className = 'status-dot ok';
    streamLabel.textContent = 'Live SSE';
    streamToggleBtn?.setAttribute('aria-pressed', 'false');
    streamToggleBtn?.setAttribute('title', 'Pause real-time SSE stream');
  } else if (status === 'paused') {
    streamDot.className = 'status-dot neutral';
    streamLabel.textContent = 'Paused';
    streamToggleBtn?.setAttribute('aria-pressed', 'true');
    streamToggleBtn?.setAttribute('title', 'Resume real-time SSE stream');
  } else if (status === 'error') {
    streamDot.className = 'status-dot critical';
    streamLabel.textContent = 'Disconnected';
    streamToggleBtn?.setAttribute('aria-pressed', 'false');
    streamToggleBtn?.setAttribute('title', 'Stream disconnected');
  } else if (status === 'reconnecting') {
    streamDot.className = 'status-dot warn';
    streamLabel.textContent = 'Reconnecting';
    streamToggleBtn?.setAttribute('aria-pressed', 'false');
    streamToggleBtn?.setAttribute('title', 'Reconnecting to SSE stream');
  } else {
    streamDot.className = 'status-dot warn';
    streamLabel.textContent = 'Connecting';
    streamToggleBtn?.setAttribute('aria-pressed', 'false');
    streamToggleBtn?.setAttribute('title', 'Connecting to SSE stream');
  }
}

const sseStream = createAdminStreamController({
  onStatus: setStreamBadge,
  onEvent: (eventType, payload) => {
    if (eventType === 'hello') {
      if (payload && typeof payload.clientsOnline === 'number') {
        state.clientsOnline = payload.clientsOnline;
      }
      return;
    }
    if (eventType === 'heartbeat') {
      if (payload && typeof payload.openValves === 'number') {
        state.openValvesCount = payload.openValves;
      }
      if (payload && typeof payload.clientsOnline === 'number') {
        state.clientsOnline = payload.clientsOnline;
      }
      return;
    }

    pushLiveEvent(eventType, payload);

    if (eventType === 'safety_incident') {
      const msg = payload?.message || `Safety incident: ${payload?.type || 'Alert'}`;
      showToast(msg, 'critical');
      announceAlert(msg);
    } else if (eventType === 'valve_ack') {
      const target = [payload?.farmId, payload?.plotId].filter(Boolean).join('/');
      const execStatus = String(payload?.executionStatus || 'CONFIRMED').toUpperCase();
      const tone = (execStatus === 'FAILED' || execStatus === 'OFFLINE' || execStatus === 'TIMEOUT')
        ? 'critical'
        : (execStatus === 'PENDING' ? 'warn' : 'ok');
      const label = execStatus === 'PENDING'
        ? `Command dispatched (${payload?.desiredState || '...'})`
        : execStatus === 'TIMEOUT'
          ? 'Hardware ACK timed out'
          : execStatus === 'OFFLINE'
            ? 'Device offline — command rejected'
            : execStatus === 'FAILED'
              ? `Command failed: ${payload?.error || 'Error'}`
              : `Confirmed ${payload?.hardwareState || payload?.state || 'OK'}`;
      showToast(`Valve${target ? ` ${target}` : ''}: ${label}`, tone);
      invalidateCache();
      if (['irrigation', 'fleet', 'overview'].includes(state.activeSection)) {
        renderCurrentSection();
      }
    } else if (eventType === 'device_event') {
      invalidateCache();
      if (['fleet', 'irrigation', 'overview'].includes(state.activeSection)) {
        renderCurrentSection();
      }
    } else if (eventType === 'metrics_invalidate' && ['farms', 'plots'].includes(payload?.scope)) {
      populateScopeSelect().catch(() => {});
    }
  }
});

let streamEverStarted = false;
streamToggleBtn?.addEventListener('click', () => {
  if (!streamEverStarted) {
    streamEverStarted = true;
    sseStream.start(state.scopeFarmId);
    return;
  }
  if (sseStream.isPaused()) sseStream.resume();
  else sseStream.pause();
});

// ---------------------------------------------------------------------------
// Navigation & Section Rendering
// ---------------------------------------------------------------------------
const sectionRenderers = {
  overview: async (c) => (await getSectionModule('overview')).renderOverviewSection(c, { onNavigate: navigateTo }),
  identity: async (c) => (await getSectionModule('identity')).renderIdentitySection(c),
  farms: async (c) => (await getSectionModule('farms')).renderFarmsSection(c, { onFarmsChanged: populateScopeSelect }),
  fleet: async (c) => (await getSectionModule('fleet')).renderFleetSection(c),
  irrigation: async (c) => (await getSectionModule('irrigation')).renderIrrigationSection(c),
  agronomy: async (c) => (await getSectionModule('agronomy')).renderAgronomySection(c),
  safety: async (c) => (await getSectionModule('safety')).renderSafetySection(c, { onOpenKillswitchModal: openKillswitchModal }),
  auditlogs: async (c) => (await getSectionModule('auditlogs')).renderAuditLogsSection(c),
  commercial: async (c) => (await getSectionModule('commercial')).renderCommercialSection(c),
  system: async (c) => (await getSectionModule('system')).renderSystemSection(c),
  remoteconfig: async (c) => (await getSectionModule('remoteconfig')).renderRemoteConfigSection(c)
};

// Only show the global loading banner when an actual network fetch is in flight
// for more than 150ms. Cached section switches stay instant with zero banner flash.
let loadingShowTimer = null;
onNetworkActivity(({ inFlight }) => {
  if (!globalLoadingBar) return;
  if (inFlight > 0) {
    if (!loadingShowTimer && globalLoadingBar.hidden) {
      loadingShowTimer = setTimeout(() => {
        loadingShowTimer = null;
        if (globalLoadingBar) globalLoadingBar.hidden = false;
      }, 150);
    }
  } else {
    clearTimeout(loadingShowTimer);
    loadingShowTimer = null;
    globalLoadingBar.hidden = true;
  }
});

async function renderCurrentSection() {
  const id = state.activeSection;
  const meta = SECTION_META[id] || SECTION_META.overview;
  document.getElementById('viewTitle').textContent = meta.title;
  document.getElementById('viewSubtitle').textContent = meta.subtitle;
  document.title = `${meta.title} — AgriSpectra Super Admin`;

  for (const panel of document.querySelectorAll('.section-panel')) {
    const isTarget = panel.id === `section-${id}`;
    panel.hidden = !isTarget;
    if (isTarget) {
      panel.classList.remove('is-entering');
      void panel.offsetWidth;
      panel.classList.add('is-entering');
    }
  }

  const mount = document.getElementById(`section-${id}`);
  const renderFn = sectionRenderers[id];
  if (mount && renderFn) {
    // First visit to a section: show a skeleton while its module and data load.
    if (!mount.childElementCount) {
      mount.replaceChildren(skeletonPanel({ lines: 6, label: `Loading ${meta.title}` }));
    }
    await renderFn(mount);
  }
}

function navigateTo(sectionId) {
  if (!SECTION_META[sectionId]) return;
  state.activeSection = sectionId;
  document.querySelectorAll('#sidebarNav .nav-item').forEach((btn) => {
    if (btn.dataset.section === sectionId) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });
  setMobileSidebar(false);
  renderCurrentSection();
}

document.querySelectorAll('#sidebarNav .nav-item').forEach((btn) => {
  btn.addEventListener('click', () => navigateTo(btn.dataset.section));
});

onGlobalRefresh(() => renderCurrentSection());
forceRefreshBtn?.addEventListener('click', async () => {
  invalidateCache(); // Explicit manual sync clears client cache and refreshes from server
  requestNextSyncFromServer();
  await populateScopeSelect(true);
  requestNextSyncFromServer();
  await renderCurrentSection();
  showToast('Synced latest records', 'ok');
  announcePolite('Console refreshed');
});

// ---------------------------------------------------------------------------
// Tenant Scope & Time Window Selectors
// ---------------------------------------------------------------------------
async function populateScopeSelect(forceRefresh = false) {
  await refreshFarmsCache(forceRefresh);
  const prev = state.scopeFarmId;
  clear(scopeFarmSelect);
  scopeFarmSelect.appendChild(el('option', { value: '' }, 'All farms (global)'));
  for (const f of state.farms) {
    scopeFarmSelect.appendChild(el('option', { value: f.id, selected: prev === f.id }, `${f.name} (${f.id})`));
  }
  if (prev && !state.farms.some(f => f.id === prev)) {
    state.scopeFarmId = '';
  }
  updateScopeChip();
}

function updateScopeChip() {
  if (state.scopeFarmId) {
    scopeChipLabel.textContent = getFarmLabel(state.scopeFarmId);
    scopeChip.hidden = false;
  } else {
    scopeChip.hidden = true;
  }
}

scopeFarmSelect?.addEventListener('change', () => {
  state.scopeFarmId = scopeFarmSelect.value;
  updateScopeChip();
  sseStream.setFarmId(state.scopeFarmId);
  renderCurrentSection();
});

clearScopeBtn?.addEventListener('click', () => {
  state.scopeFarmId = '';
  scopeFarmSelect.value = '';
  updateScopeChip();
  sseStream.setFarmId('');
  renderCurrentSection();
});

timeWindowGroup?.querySelectorAll('.seg-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.timeWindow = btn.dataset.window || '24h';
    timeWindowGroup.querySelectorAll('.seg-btn').forEach((b) => {
      b.setAttribute('aria-pressed', String(b === btn));
    });
    renderCurrentSection();
  });
});

// ---------------------------------------------------------------------------
// Global 2-Step Emergency Killswitch Modal
// ---------------------------------------------------------------------------
const killswitchForm = document.getElementById('killswitchForm');
const ksBlastRadius = document.getElementById('ksBlastRadius');
const ksReasonInput = document.getElementById('ksReasonInput');
const ksConfirmPhraseInput = document.getElementById('ksConfirmPhraseInput');
const ksFormError = document.getElementById('ksFormError');
const ksConfirmSubmitBtn = document.getElementById('ksConfirmSubmitBtn');
let killswitchAfterCallback = null;

async function openKillswitchModal(onDone = null) {
  killswitchAfterCallback = onDone;
  ksFormError.hidden = true;
  ksConfirmPhraseInput.value = '';
  ksReasonInput.value = '';
  ksBlastRadius.textContent = `Checking live open valves for ${getFarmLabel(state.scopeFarmId)}…`;
  openDialog('confirmKillswitchDialog');

  try {
    const fleet = await apiRequest('/api/admin/fleet', { query: { farmId: state.scopeFarmId, limit: 1 } });
    const openCount = fleet.openValves ?? (fleet.plots || []).filter(p => p.valve?.state === 'OPEN').length;
    state.openValvesCount = Number(openCount) || 0;
    const totalZones = fleet.total ?? (fleet.plots || []).length;
    ksBlastRadius.textContent = `Target: ${getFarmLabel(state.scopeFarmId)}. Blast radius: ${fmtInt(state.openValvesCount)} currently OPEN valves across ${fmtInt(totalZones)} zones will be latched CLOSED (-12V pulse) and active schedules disabled.`;
  } catch (_) {
    ksBlastRadius.textContent = `Target: ${getFarmLabel(state.scopeFarmId)}. Estimated open valves: ${fmtInt(state.openValvesCount)}.`;
  }
}

globalKillswitchBtn?.addEventListener('click', () => openKillswitchModal(null));

killswitchForm?.addEventListener('submit', async (e) => {
  e.preventDefault();
  ksFormError.hidden = true;
  const phrase = ksConfirmPhraseInput.value.trim();
  const reason = ksReasonInput.value.trim();
  if (phrase !== 'EMERGENCY STOP') {
    ksFormError.textContent = 'Type EMERGENCY STOP exactly to authorize hydraulic shutdown.';
    ksFormError.hidden = false;
    ksConfirmPhraseInput.focus();
    return;
  }
  if (!reason) {
    ksFormError.textContent = 'Provide an operational reason for the immutable audit log.';
    ksFormError.hidden = false;
    ksReasonInput.focus();
    return;
  }

  ksConfirmSubmitBtn.disabled = true;
  try {
    const res = await apiRequest('/api/admin/emergency-killswitch', {
      method: 'POST',
      body: {
        farmId: state.scopeFarmId || undefined,
        reason,
        confirmPhrase: phrase
      }
    });
    closeDialog('confirmKillswitchDialog');
    const summary = `Emergency stop executed: ${fmtInt(res.closedValvesCount)} valves closed across ${fmtInt(res.affectedFarmsCount)} farm(s). Incident ${res.incidentId || ''}`;
    showToast(summary, 'critical');
    announceAlert(summary);
    state.openValvesCount = 0;
    if (killswitchAfterCallback) killswitchAfterCallback();
    await renderCurrentSection();
  } catch (err) {
    ksFormError.textContent = err.message;
    ksFormError.hidden = false;
  } finally {
    ksConfirmSubmitBtn.disabled = false;
  }
});

// ---------------------------------------------------------------------------
// Auth Flow & Session Lifecycle
// ---------------------------------------------------------------------------
function showLoginError(msg) {
  loginErrorMsg.textContent = msg;
  loginErrorMsg.hidden = false;
}

function showAuthenticatedShell() {
  loginView.hidden = true;
  appShell.hidden = false;
}

function showLoginScreen(errorMessage = '') {
  sseStream.stop();
  streamEverStarted = false;
  setMobileSidebar(false);
  for (const dlg of document.querySelectorAll('dialog[open]')) {
    dlg.close('logout');
  }
  loginPassword.value = '';
  appShell.hidden = true;
  loginView.hidden = false;
  if (errorMessage) showLoginError(errorMessage);
}

setUnauthorizedHandler(() => {
  clearAuthToken();
  if (!loginView.hidden) return;
  showLoginScreen('Your administrator session expired or was revoked. Please sign in again.');
});

let commandSearchInitialized = false;

async function bootstrapConsole() {
  showAuthenticatedShell();
  // Fire the profile check, the farm list and the first section's data at
  // the same time instead of one after another: three sequential round
  // trips were the main cause of the slow first paint. The section shows a
  // skeleton immediately and fills in as soon as its own data arrives.
  const mePromise = apiRequest('/api/admin/me');
  const scopePromise = populateScopeSelect(false).catch(() => {});
  if (!commandSearchInitialized) {
    initCommandSearch({ onNavigate: navigateTo });
    commandSearchInitialized = true;
  }
  const sectionPromise = renderCurrentSection().catch(() => {});

  try {
    const me = await mePromise;
    state.user = me.user || { name: 'Platform Admin', role: 'superadmin' };
    document.getElementById('sidebarUserName').textContent = state.user.name || state.user.email || 'Platform Admin';
    document.getElementById('sidebarUserRole').textContent = state.user.role || 'superadmin';
  } catch (err) {
    clearAuthToken();
    showLoginScreen(err.message);
    return;
  }
  // Live SSE push is opt-in (Live SSE toggle), not started automatically -
  // see the "SSE Real-Time Stream" comment below for why.
  await Promise.all([scopePromise, sectionPromise]);
}

// Wake the backend (Render free instances sleep when idle) as soon as the
// page opens, so it is already starting while the admin types a password.
function warmBackend() {
  try {
    fetch(`${resolveBackendUrl()}/`, { mode: 'no-cors', cache: 'no-store' }).catch(() => {});
  } catch (_) {}
}

loginForm?.addEventListener('submit', async (e) => {
  e.preventDefault();
  loginErrorMsg.hidden = true;
  const username = document.getElementById('loginUsername').value.trim();
  const password = loginPassword.value;
  if (!username || !password) {
    showLoginError('Enter both administrator username and password.');
    return;
  }

  const orig = loginSubmitBtn.textContent;
  loginSubmitBtn.disabled = true;
  loginSubmitBtn.textContent = 'Signing in…';

  try {
    const res = await loginAdmin(username, password);
    loginPassword.value = '';
    setAuthToken(res.token, rememberMeCheckbox.checked);
    await bootstrapConsole();
  } catch (err) {
    showLoginError(err.name === 'AbortError'
      ? 'The backend server took too long to respond while waking up. Try again.'
      : err.message);
  } finally {
    loginSubmitBtn.disabled = false;
    loginSubmitBtn.textContent = orig;
  }
});

signOutBtn?.addEventListener('click', () => {
  logoutAdmin();
  clearAuthToken();
  invalidateCache();
  state.user = null;
  state.farms = [];
  state.crops = [];
  state.liveFeed = [];
  state.openValvesCount = 0;
  resetCommandSearch();
  showLoginScreen();
});

// Auto-restore remembered session without altering storage persistence
const existingToken = restoreStoredToken();
if (existingToken) {
  bootstrapConsole();
} else {
  warmBackend();
  showLoginScreen();
}
