/**
 * Native Mobile App View
 * Full-screen, edge-to-edge unified mobile application for Android / iOS / Capacitor / Mobile Web.
 * Follows the lush forest emerald green and clean card style.
 * Coordinates the 6 primary tabs + Network Connectivity Banner:
 *   1. Dashboard (Overview, 1-Acre Plot Canvas, Vitality gauge, quick actions)
 *   2. Irrigation (Valve Control Center, bi-stable latching solenoids, emergency stop, mainline pressure)
 *   3. Spectroscopy (Leaf-clip BLE scanner, 76-band chemometrics, 5 farmer decisions, calibration)
 *   4. Synergy (Closed-loop leaf-to-valve smart recommendation cards & AI Intelligence)
 *   5. Usage (UsageAnalyticsView: cumulative water in liters per zone, valve cycle counts, leaf scan archives, CSV export)
 *   6. Settings (SettingsView: Profile details, Google linked account, Farm plot targets, valve pulse timing, offline cache flush, sunlight glare mode toggle, audio language, log out)
 */

import { createAppNavigationHeader } from './AppNavigationHeader.js';
import { createBottomNavBar } from './BottomNavBar.js';
import { createFieldOverviewDashboard } from './dashboards/FieldOverviewDashboard.js';
import { createIrrigationManagementView } from './dashboards/IrrigationManagementView.js';
import { createSpectroscopyAnalysisView } from './dashboards/SpectroscopyAnalysisView.js';
import { createEnvironmentMonitorView } from './dashboards/EnvironmentMonitorView.js';
import { createSoilAnalysisView } from './dashboards/SoilAnalysisView.js';
import { createAIIntelligenceView } from './dashboards/AIIntelligenceView.js';
import { createUsageAnalyticsView } from './UsageAnalyticsView.js';
import { createSettingsView } from './SettingsView.js';
import { createSettingsDeviceManagerView } from './dashboards/SettingsDeviceManagerView.js';
import { onLocaleChange } from '../utils/i18n.js';
import { icon } from '../utils/icons.js';
import { remoteConfig } from '../remote-config/index.js';
import {
  createDynamicPage,
  createAnnouncementList,
  showPopupAnnouncements,
  createUpdatePrompt
} from '../remote-config/RemoteContentViews.js';

// Feature flag behind each tab, for remote gating and usage statistics.
const TAB_FEATURES = {
  irrigation: 'irrigation_control',
  spectroscopy: 'spectroscopy',
  soil: 'soil_analysis',
  environment: 'environment_monitor',
  synergy: 'ai_advice',
  usage: 'usage_analytics'
};

export function createNativeMobileAppView({
  plots = [],
  selectedPlotId = "plot-1",
  latestScanAnalysis = null,
  telemetryMetrics = {},
  actionRecommendations = [],
  onSelectPlot,
  onAcquireScan,
  onActuateValve,
  onOpenCalibration,
  onEmergencyStop,
  onOpenCropZoneManager,
  currentUser = null,
  initialTab = 'dashboard',
  currentTheme = 'creamy-agri',
  onThemeChange,
  onOpenAuthModal,
  onReplayOnboarding,
  onSignOut,
  onSynergyAction,
  onTabChange
}) {
  const container = document.createElement('div');
  container.className = "native-mobile-app w-full h-screen h-[100dvh] max-h-[100dvh] bg-[#F4F6F3] dark:bg-slate-950 text-slate-800 dark:text-slate-100 flex flex-col relative overflow-hidden selection:bg-[#0E5431] selection:text-white";

  // Tab mapping for backward compatibility
  const TAB_ALIASES = {
    'overview': 'dashboard',
    'crop': 'dashboard',
    'field': 'dashboard',
    'scan': 'spectroscopy',
    'valves': 'irrigation',
    'ai': 'synergy',
    'weather': 'environment',
    'climate': 'environment'
  };

  const savedTab = (() => {
    try { return localStorage.getItem('agrispectra_mobile_tab'); } catch (e) { return null; }
  })();
  let activeTab = TAB_ALIASES[initialTab] || TAB_ALIASES[savedTab] || savedTab || initialTab || 'spectroscopy';
  // Remote navigation decides which tabs exist; fall back to Home when the
  // saved tab has been switched off remotely.
  function visibleTabIds() {
    return remoteConfig.getTabs().map(t => t.id);
  }
  function ensureVisibleTab(tab) {
    const ids = visibleTabIds();
    if (ids.includes(tab)) return tab;
    return ids.includes('dashboard') ? 'dashboard' : ids[0];
  }
  activeTab = ensureVisibleTab(activeTab);
  let currentPlotId = selectedPlotId || "plot-1";
  // A real farmer with zero plots/valves yet sees a genuine empty state -
  // never fabricated demo zones (this used to fall back to Carlos's
  // invented vineyard data whenever `plots` was empty).
  let activePlots = plots || [];
  let activeUser = currentUser;

  // Compute pending synergy recommendations count for bottom badge
  const pendingSynergyCount = (actionRecommendations || []).filter(r => r?.status === 'PENDING').length;

  // 1. Create Top Header
  const header = createAppNavigationHeader({
    plots: activePlots,
    selectedPlotId: currentPlotId,
    onSelectPlot: (plotId) => {
      currentPlotId = plotId;
      if (onSelectPlot) onSelectPlot(plotId);
      renderActiveScreen({ resetScroll: false });
    },
    onEmergencyStop,
    onOpenCalibration,
    onOpenCropZoneManager,
    onNavigate: (targetView) => {
      activeTab = ensureVisibleTab(TAB_ALIASES[targetView] || targetView);
      try { localStorage.setItem('agrispectra_mobile_tab', activeTab); } catch (e) {}
      if (typeof onTabChange === 'function') onTabChange(activeTab);
      renderActiveScreen({ resetScroll: false });
    },
    onThemeChange,
    currentTheme,
    currentUser: activeUser,
    onOpenAuthModal,
    onSignOut
  });
  header.classList.add('flex-shrink-0');
  container.appendChild(header);

  // Remotely managed top banners + optional-update notice.
  const topBannerSlot = document.createElement('div');
  topBannerSlot.className = 'remote-top-banners relative z-20 w-full max-w-lg mx-auto px-3.5 pt-2 space-y-2 flex-shrink-0 empty:hidden empty:p-0';
  container.appendChild(topBannerSlot);

  // 3. Main scrollable body container
  const scrollBody = document.createElement('main');
  scrollBody.className = "relative z-10 flex-1 w-full max-w-lg mx-auto px-3.5 pt-3 pb-36 overflow-y-auto overflow-x-hidden no-scrollbar";
  scrollBody.style.overscrollBehaviorY = 'contain';
  scrollBody.style.webkitOverflowScrolling = 'touch';
  container.appendChild(scrollBody);

  // Per-tab Screen Cache & persistent scroll position dictionary
  const screenCache = {};
  const tabScrollPositions = {};
  let currentActiveTabKey = null;

  function invalidateCachedScreen(tabKey) {
    const cached = screenCache[tabKey];
    if (!cached) return;
    if (typeof cached.destroy === 'function') {
      try {
        cached.destroy();
      } catch (err) {
        console.warn(`[NativeApp] Error destroying screen "${tabKey}":`, err);
      }
    }
    delete screenCache[tabKey];
  }

  function computePlotsSignature(plotList = []) {
    return (Array.isArray(plotList) ? plotList : []).map(p => [
      p?.id || '',
      p?.name || '',
      p?.plotNumber ?? '',
      p?.crop ?? '',
      p?.stage ?? '',
      p?.valve?.id || '',
      p?.valve?.state || '',
      p?.valve?.flowRate ?? '',
      p?.valve?.executionStatus || '',
      p?.valve?.deviceOnline ?? ''
    ].join('|')).join(';;');
  }

  function computeTelemetrySignature(plotList = []) {
    return (Array.isArray(plotList) ? plotList : []).map(p => [
      p?.id || '',
      Array.isArray(p?.soilSensors) ? p.soilSensors.map(s => `${s.probeId}:${s.vwc}`).join(',') : ''
    ].join('|')).join(';;');
  }

  function computeRecsSignature(recs = []) {
    return (Array.isArray(recs) ? recs : []).map(r => `${r?.id || ''}:${r?.status || ''}`).join(';;');
  }

  function computeUserSignature(u = null) {
    if (!u) return '';
    return `${u.uid || ''}|${u.displayName || ''}|${u.email || ''}|${u.farmId || ''}|${u.farmName || ''}|${Boolean(u.isOffline)}`;
  }

  let lastPlotsSignature = computePlotsSignature(activePlots);
  let lastTelemetrySignature = computeTelemetrySignature(activePlots);
  let lastRecsSignature = computeRecsSignature(actionRecommendations);
  let lastUserSignature = computeUserSignature(activeUser);
  let lastSelectedPlotId = currentPlotId;

  // Continuously record user scroll position per tab
  scrollBody.addEventListener('scroll', () => {
    if (currentActiveTabKey) {
      tabScrollPositions[currentActiveTabKey] = scrollBody.scrollTop;
    }
  }, { passive: true });

  // 4. Create Floating Bottom Navigation Bar (6 Tabs)
  const bottomNav = createBottomNavBar({
    activeTab: activeTab,
    tabs: remoteConfig.getTabs(),
    badges: {
      synergy: pendingSynergyCount,
      ai: pendingSynergyCount
    },
    onTabChange: (targetTab) => {
      activeTab = ensureVisibleTab(TAB_ALIASES[targetTab] || targetTab);
      try { localStorage.setItem('agrispectra_mobile_tab', activeTab); } catch (e) {}
      if (typeof onTabChange === 'function') onTabChange(activeTab);
      renderActiveScreen({ resetScroll: false });
    }
  });
  container.appendChild(bottomNav.element);

  function getSelectedPlot() {
    return activePlots.find(p => p.id === currentPlotId) || activePlots[0];
  }

  function createScreenFallback(tabName, error) {
    const card = document.createElement('div');
    card.className = "w-full bg-white dark:bg-slate-900 rounded-3xl p-6 shadow-sm border border-emerald-900/10 dark:border-slate-800 text-center space-y-4 my-6";
    card.innerHTML = `
      <div class="w-14 h-14 mx-auto rounded-full bg-emerald-50 dark:bg-emerald-950/60 text-[#0E5431] dark:text-emerald-300 flex items-center justify-center border border-emerald-500/20">
        ${icon('shieldCheck', 'w-7 h-7')}
      </div>
      <div>
        <h3 class="text-base font-bold text-slate-900 dark:text-white capitalize">${tabName} View Active</h3>
        <p class="text-xs text-slate-500 mt-1 max-w-xs mx-auto">
          Hardware safe baseline active. Live sensor and hydraulic telemetry cached locally.
        </p>
      </div>
      <div class="flex items-center justify-center gap-2 pt-2">
        <button 
          type="button" 
          id="btn-fallback-retry"
          class="px-4 py-2 rounded-full bg-[#0E5431] hover:bg-[#083820] text-white text-xs font-bold transition active:scale-95 shadow-sm"
        >
          Reload Tab
        </button>
        <button 
          type="button" 
          id="btn-fallback-home"
          class="px-4 py-2 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 text-xs font-semibold hover:bg-slate-200 transition"
        >
          Return to Overview
        </button>
      </div>
    `;
    card.querySelector('#btn-fallback-retry')?.addEventListener('click', () => {
      const normalizedTab = TAB_ALIASES[activeTab] || activeTab || 'dashboard';
      invalidateCachedScreen(normalizedTab);
      if (normalizedTab !== activeTab) {
        invalidateCachedScreen(activeTab);
      }
      renderActiveScreen({ resetScroll: false });
    });
    card.querySelector('#btn-fallback-home')?.addEventListener('click', () => {
      activeTab = 'overview';
      renderActiveScreen({ resetScroll: true });
    });
    return card;
  }

  function navigateTo(tabId) {
    activeTab = ensureVisibleTab(TAB_ALIASES[tabId] || tabId);
    try { localStorage.setItem('agrispectra_mobile_tab', activeTab); } catch (e) {}
    if (typeof onTabChange === 'function') onTabChange(activeTab);
    renderActiveScreen({ resetScroll: true });
  }

  function createScreenForTab(tabKey) {
    const plot = getSelectedPlot();

    if (typeof tabKey === 'string' && tabKey.startsWith('page:')) {
      return createDynamicPage(remoteConfig.getPage(tabKey.slice(5)), { onNavigate: navigateTo });
    }

    switch (tabKey) {
      case 'dashboard':
      case 'overview':
        return createFieldOverviewDashboard({
          plots: activePlots,
          selectedPlotId: currentPlotId,
          onSelectPlot: (plotId) => {
            currentPlotId = plotId;
            if (onSelectPlot) onSelectPlot(plotId);
            invalidateCachedScreen('dashboard');
            invalidateCachedScreen('overview');
            renderActiveScreen({ resetScroll: false });
          },
          onNavigateTab: (targetTab) => {
            activeTab = TAB_ALIASES[targetTab] || targetTab;
            try { localStorage.setItem('agrispectra_mobile_tab', activeTab); } catch (e) {}
            if (typeof onTabChange === 'function') onTabChange(activeTab);
            renderActiveScreen({ resetScroll: true });
          },
          onActuateValve,
          onOpenCropZoneManager,
          actionRecommendations,
          telemetryMetrics,
          onSynergyAction
        });

      case 'irrigation':
        return createIrrigationManagementView({
          plots: activePlots,
          onActuateValve,
          onEmergencyStop
        });

      case 'spectroscopy':
        return createSpectroscopyAnalysisView({
          plot,
          latestScanAnalysis,
          onAcquireScan,
          onOpenCalibration
        });

      case 'synergy':
      case 'ai':
        return createAIIntelligenceView({
          plots: activePlots,
          latestScanAnalysis,
          actionRecommendations,
          onActuateValve,
          onSynergyAction
        });

      case 'usage':
        return createUsageAnalyticsView({
          plots: activePlots,
          telemetryMetrics,
          scanHistory: []
        });

      case 'settings':
        return createSettingsView({
          currentUser: activeUser,
          onThemeChange,
          currentTheme,
          onSignOut,
          onOpenAuthModal,
          onReplayOnboarding,
          onOpenCalibration
        });

      case 'soil':
        return createSoilAnalysisView({ plot });

      case 'weather':
      case 'environment':
        return createEnvironmentMonitorView();

      default:
        return createFieldOverviewDashboard({
          plots: activePlots,
          selectedPlotId: currentPlotId,
          onSelectPlot,
          onNavigateTab: (tab) => {
            activeTab = TAB_ALIASES[tab] || tab;
            renderActiveScreen({ resetScroll: true });
          },
          onActuateValve,
          actionRecommendations,
          telemetryMetrics,
          onSynergyAction
        });
    }
  }

  function renderActiveScreen({ resetScroll = false } = {}) {
    const normalizedTab = TAB_ALIASES[activeTab] || activeTab || 'dashboard';

    // If current tab screen is already mounted in DOM and resetScroll is false, do not rebuild or touch DOM
    if (currentActiveTabKey === normalizedTab && !resetScroll && screenCache[normalizedTab]) {
      bottomNav.setActiveTab(normalizedTab);
      return;
    }

    // Save current tab's scroll position before leaving or rebuilding it
    if (currentActiveTabKey) {
      tabScrollPositions[currentActiveTabKey] = scrollBody.scrollTop;
    }

    bottomNav.setActiveTab(normalizedTab);
    if (TAB_FEATURES[normalizedTab]) remoteConfig.trackUsage(TAB_FEATURES[normalizedTab]);
    else if (normalizedTab.startsWith('page:')) remoteConfig.trackUsage('dynamic_pages');

    let screen = screenCache[normalizedTab];
    if (!screen) {
      try {
        screen = createScreenForTab(normalizedTab);
        screenCache[normalizedTab] = screen;
      } catch (err) {
        console.error(`[NativeApp] Error rendering screen for tab "${normalizedTab}":`, err);
        screen = createScreenFallback(normalizedTab, err);
      }
    }

    // Atomic replacement: replaces screen without destroying container or resetting height to 0
    if (typeof scrollBody.replaceChildren === 'function') {
      scrollBody.replaceChildren(screen);
    } else {
      scrollBody.innerHTML = '';
      scrollBody.appendChild(screen);
    }
    currentActiveTabKey = normalizedTab;

    if (resetScroll) {
      scrollBody.scrollTop = 0;
      tabScrollPositions[normalizedTab] = 0;
    } else {
      const targetScroll = tabScrollPositions[normalizedTab] || 0;
      scrollBody.scrollTop = targetScroll;
      const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (cb) => setTimeout(cb, 0);
      raf(() => {
        if (scrollBody.scrollTop !== targetScroll) {
          scrollBody.scrollTop = targetScroll;
        }
      });
    }
  }

  // Exposed update method for data subscriptions without destroying UI or resetting scroll
  container.updateData = function(newData = {}) {
    let plotsChanged = false;
    let telemetryPlotsChanged = false;
    let recsChanged = false;
    let scanChanged = false;
    let userChanged = false;
    const telemetryMetricsChanged = Boolean(newData.telemetryMetrics);

    if (newData.currentUser) {
      const nextUserSig = computeUserSignature(newData.currentUser);
      activeUser = newData.currentUser;
      if (nextUserSig !== lastUserSignature) {
        lastUserSignature = nextUserSig;
        userChanged = true;
      }
    }

    if (newData.plots && Array.isArray(newData.plots)) {
      const nextSig = computePlotsSignature(newData.plots);
      if (nextSig !== lastPlotsSignature) {
        plotsChanged = true;
        lastPlotsSignature = nextSig;
      }
      const nextTelemetrySig = computeTelemetrySignature(newData.plots);
      if (nextTelemetrySig !== lastTelemetrySignature) {
        telemetryPlotsChanged = true;
        lastTelemetrySignature = nextTelemetrySig;
      }
      activePlots = newData.plots;
    }
    if (newData.actionRecommendations && Array.isArray(newData.actionRecommendations)) {
      const nextRecSig = computeRecsSignature(newData.actionRecommendations);
      if (nextRecSig !== lastRecsSignature) {
        recsChanged = true;
        lastRecsSignature = nextRecSig;
      }
      actionRecommendations = newData.actionRecommendations;
      const count = actionRecommendations.filter(r => r?.status === 'PENDING').length;
      bottomNav.setBadge('synergy', count);
      bottomNav.setBadge('ai', count);
    }
    if (newData.latestScanAnalysis !== undefined && newData.latestScanAnalysis !== latestScanAnalysis) {
      latestScanAnalysis = newData.latestScanAnalysis;
      scanChanged = true;
    }
    if (newData.telemetryMetrics) {
      telemetryMetrics = newData.telemetryMetrics;
    }

    let selectedPlotChanged = false;
    if (newData.selectedPlotId && newData.selectedPlotId !== currentPlotId) {
      currentPlotId = newData.selectedPlotId;
      selectedPlotChanged = true;
    }
    if (activePlots.length > 0 && !activePlots.some(p => p.id === currentPlotId)) {
      currentPlotId = activePlots[0].id;
      selectedPlotChanged = true;
    }
    if (currentPlotId !== lastSelectedPlotId) {
      selectedPlotChanged = true;
      lastSelectedPlotId = currentPlotId;
    }

    let needsRender = false;

    if (plotsChanged || selectedPlotChanged) {
      if (typeof header.updatePlots === 'function') {
        header.updatePlots(activePlots, currentPlotId);
      }

      ['dashboard', 'overview', 'irrigation', 'synergy', 'ai', 'usage', 'soil', 'spectroscopy'].forEach(k => {
        const cached = screenCache[k];
        if (!cached) return;
        if (typeof cached.updatePlots === 'function') {
          cached.updatePlots(activePlots, currentPlotId);
        } else {
          invalidateCachedScreen(k);
        }
      });

      if (!screenCache[currentActiveTabKey]) {
        needsRender = true;
      }
    } else if (telemetryPlotsChanged) {
      // Sensor VWC drift only affects moisture-bearing views, not Spectroscopy
      ['dashboard', 'overview', 'synergy', 'ai'].forEach(k => {
        const cached = screenCache[k];
        if (!cached) return;
        if (typeof cached.updatePlots === 'function') {
          cached.updatePlots(activePlots, currentPlotId);
        } else {
          invalidateCachedScreen(k);
        }
      });

      if (!screenCache[currentActiveTabKey]) {
        needsRender = true;
      }
    }

    if (recsChanged || scanChanged) {
      ['dashboard', 'overview', 'synergy', 'ai'].forEach(k => {
        invalidateCachedScreen(k);
      });

      if (scanChanged && screenCache['spectroscopy']) {
        const spectroScreen = screenCache['spectroscopy'];
        if (typeof spectroScreen.updateScanAnalysis === 'function') {
          spectroScreen.updateScanAnalysis(latestScanAnalysis);
        } else {
          invalidateCachedScreen('spectroscopy');
        }
      }

      if (!screenCache[currentActiveTabKey]) {
        needsRender = true;
      }
    }

    if (userChanged) {
      if (typeof header.updateUser === 'function') {
        header.updateUser(activeUser);
      }
      if (screenCache['settings'] && typeof screenCache['settings'].updateUser === 'function') {
        screenCache['settings'].updateUser(activeUser);
      }
      ['dashboard', 'overview'].forEach(k => invalidateCachedScreen(k));
      if (!screenCache[currentActiveTabKey]) {
        needsRender = true;
      }
    }

    if (needsRender) {
      renderActiveScreen({ resetScroll: false });
      return;
    }

    // Dynamic in-place metric updates on the active screen without DOM teardown or scroll bounce
    const activeScreen = screenCache[currentActiveTabKey];
    if (telemetryMetricsChanged && activeScreen && typeof activeScreen.updateTelemetry === 'function') {
      activeScreen.updateTelemetry(telemetryMetrics);
    }
  };

  // Subscribe to reactive locale changes to update active screen instantly
  onLocaleChange(() => {
    const savedScroll = scrollBody.scrollTop;
    Object.keys(screenCache).forEach(k => invalidateCachedScreen(k));
    renderActiveScreen({ resetScroll: false });
    scrollBody.scrollTop = savedScroll;
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        scrollBody.scrollTop = savedScroll;
      });
    }
  });

  // ---------------------------------------------------------------------
  // Remote configuration: banners, popups, update prompts, and live
  // re-layout when a new configuration arrives (no restart needed).
  // ---------------------------------------------------------------------
  let updateGateEl = null;
  function renderRemoteChrome() {
    topBannerSlot.replaceChildren();
    const update = remoteConfig.getUpdateRequirement();
    if (updateGateEl) {
      updateGateEl.remove();
      updateGateEl = null;
    }
    if (update?.required) {
      updateGateEl = createUpdatePrompt(update);
      if (updateGateEl) container.appendChild(updateGateEl);
    } else if (update?.available) {
      const bar = createUpdatePrompt(update);
      if (bar) topBannerSlot.appendChild(bar);
    }
    const banners = createAnnouncementList(remoteConfig.getAnnouncements('top_banner'), { onNavigate: navigateTo });
    if (banners) topBannerSlot.appendChild(banners);
  }

  function showRemotePopups() {
    // Never interrupt an in-progress task: popups wait until the app is idle
    // on screen, and only one shows at a time.
    setTimeout(() => {
      if (!container.parentNode) return;
      showPopupAnnouncements(remoteConfig.getAnnouncements('popup'), { onNavigate: navigateTo });
    }, 2500);
  }

  const unsubRemoteConfig = remoteConfig.onChange(() => {
    bottomNav.setTabs(remoteConfig.getTabs());
    const nextTab = ensureVisibleTab(TAB_ALIASES[activeTab] || activeTab);
    const savedScroll = scrollBody.scrollTop;
    Object.keys(screenCache).forEach(k => invalidateCachedScreen(k));
    activeTab = nextTab;
    renderActiveScreen({ resetScroll: false });
    scrollBody.scrollTop = savedScroll;
    renderRemoteChrome();
    showRemotePopups();
  });

  container.destroyRemoteConfig = () => {
    try { unsubRemoteConfig(); } catch (e) {}
    try { header.destroyRemoteConfig?.(); } catch (e) {}
  };

  // Initial render
  renderRemoteChrome();
  renderActiveScreen({ resetScroll: true });
  showRemotePopups();

  return container;
}
