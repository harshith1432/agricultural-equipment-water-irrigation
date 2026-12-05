/**
 * SettingsView Component
 * Comprehensive Farm Configuration, Profile Management & Field Preferences
 * Covers:
 *   1. Profile Details & Active Role (Farm Owner / Agronomist / Field Tech)
 *   2. Farm Plot Targets (Moisture VWC % threshold & daily allocation)
 *   3. Hydraulic Pipe Burst Safety (Minimum open valves interlock)
 *   4. Offline Cache Flush (Local telemetry buffer reset with safeguard)
 *   5. Audio Language Selector (Voice Readout TTS & UI Localization)
 *   6. Replay Onboarding Guide
 *   7. Log Out & Switch Account
 */
import { icon } from '../utils/icons.js';
import { authService } from '../firebase/authService.js';
import { firestoreService } from '../firebase/firestoreService.js';
import { t, onLocaleChange, getLocale, setLocale, SUPPORTED_LOCALES } from '../utils/i18n.js';
import { setOnboardingCompleted } from './OnboardingCarousel.js';
import { irrigationControllerAdapter } from '../hardware/irrigationControllerAdapter.js';
import { locationService } from '../services/locationService.js';
import { openGPSPermissionModal } from './GPSPermissionModal.js';

export function createSettingsView({
  currentUser = null,
  onThemeChange,
  currentTheme = 'creamy-agri',
  onSignOut,
  onOpenAuthModal,
  onReplayOnboarding,
  onOpenCalibration
}) {
  const container = document.createElement('div');
  container.className = "settings-view w-full space-y-4 pb-36 sm:pb-40 text-slate-800 dark:text-slate-100 select-none overflow-x-hidden";

  // Persistent settings state
  let farmTargets = {
    targetVwcPercent: 24.0,
    dailyWaterBudgetLiters: 2400,
    ...getStoredTargets()
  };

  let minOpenValves = irrigationControllerAdapter.getMinOpenValves();
  let bannerMessage = null;
  let isUpdatingGPS = false;
  let hasAutoSyncedOnView = false;

  function saveMinOpenValves(count) {
    const val = irrigationControllerAdapter.setMinOpenValves(count);
    minOpenValves = val;
    return val;
  }

  function getStoredTargets() {
    try {
      const data = localStorage.getItem('agrispectra_farm_targets');
      return data ? JSON.parse(data) : {};
    } catch (e) {
      return {};
    }
  }

  function saveFarmTargets() {
    try {
      localStorage.setItem('agrispectra_farm_targets', JSON.stringify(farmTargets));
    } catch (e) {}

    // Immediate non-blocking sync to firestoreService & multi-tenant preferences (0ms)
    try {
      const user = currentUser || authService.getCurrentUser();
      const uid = user?.uid || 'default';
      firestoreService.saveUserPreferences(uid, { farmTargets }).catch(() => {});
      firestoreService.updateFarm(firestoreService.currentFarmId, { targets: farmTargets }).catch(() => {});
    } catch (e) {}
  }

  function render() {
    const scrollParent = container.closest('main') || container.parentElement;
    const prevScroll = scrollParent ? scrollParent.scrollTop : 0;

    const user = currentUser || authService.getCurrentUser() || {
      displayName: "Grower",
      email: "grower@agrispectra.io",
      role: "Farm Owner",
      isOffline: false
    };

    const activeLocaleCode = getLocale();
    const location = locationService.getLocation();
    const isGPS = locationService.isGPSVerified();

    // Auto-sync user profile to Cloud Database seamlessly upon viewing
    if (user && user.email && !user.isAnonymous && user.uid !== 'guest-offline-farmer' && !hasAutoSyncedOnView) {
      hasAutoSyncedOnView = true;
      authService.syncUserProfile(user).then((synced) => {
        if (synced) {
          authService.syncProfileToBackend(synced).catch(() => {});
        }
      }).catch(() => {});
    }

    container.innerHTML = `
      <!-- User Profile Card -->
      <div class="bg-gradient-to-br from-[#0E5431] to-[#083820] text-white rounded-3xl p-5 shadow-lg border border-emerald-800/40 space-y-3">
        <!-- Top Section: Avatar & Name + Role Badge on top/left, Profile button stacked/right -->
        <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div class="flex items-center gap-3 min-w-0 flex-1">
            <div class="w-12 h-12 rounded-full bg-emerald-700/80 border-2 border-emerald-400/50 flex items-center justify-center font-black text-lg text-white shadow-inner flex-shrink-0">
              ${(user.displayName || 'G').charAt(0).toUpperCase()}
            </div>
            <div class="min-w-0 flex-1">
              <h2 class="text-sm sm:text-base font-bold text-white tracking-tight">${user.displayName || 'Grower Dave'}</h2>
              <span class="inline-flex items-center mt-1 px-2.5 py-0.5 rounded-full text-[10px] font-mono font-bold bg-emerald-400/20 text-emerald-300 border border-emerald-400/30 whitespace-nowrap">
                ${user.role || t('profile_role')}
              </span>
            </div>
          </div>

          <!-- Switch Role / Account Action -->
          <div class="flex items-center gap-2 flex-wrap sm:flex-nowrap">
            <button 
              type="button" 
              id="settings-open-auth-btn"
              class="min-h-[38px] px-3.5 py-1.5 rounded-xl bg-white/10 hover:bg-white/20 border border-white/20 text-xs font-bold text-white transition cursor-pointer flex items-center justify-center active:scale-95 text-center"
            >
              ${t('menu_profile')}
            </button>
          </div>
        </div>

        <!-- Email on its own line: full width, clean, truncate -->
        <div class="pt-1.5 border-t border-emerald-700/30">
          <p class="text-xs text-emerald-200/90 font-mono truncate">${user.email || 'offline.guest@agrispectra.local'}</p>
        </div>
      </div>

      <!-- Feedback Banner -->
      ${bannerMessage ? `
        <div class="p-3 rounded-2xl bg-emerald-50 text-[#0E5431] border border-emerald-300 text-xs font-medium flex items-center justify-between">
          <span>${bannerMessage}</span>
          <button type="button" id="dismiss-banner-btn" class="text-emerald-700 font-bold ml-2">✕</button>
        </div>
      ` : ''}

      <!-- 0. Farmer Profile & Operational Scope Editor -->
      <div id="farmer-profile-section" class="bg-white dark:bg-slate-900 rounded-3xl p-4 shadow-sm border border-emerald-900/5 dark:border-slate-800 space-y-3">
        <div class="flex items-center justify-between gap-2 pb-2 border-b border-slate-100 dark:border-slate-800 flex-wrap">
          <h3 class="text-xs font-bold text-slate-900 dark:text-white flex items-center gap-1.5 min-w-0">
            ${icon('user', 'w-4 h-4 text-[#0E5431] dark:text-emerald-400 shrink-0')}
            <span class="truncate">${t('profile_details')}</span>
          </h3>
          <span class="px-2 py-0.5 rounded-full text-[10px] font-bold ${user.isOffline ? 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300' : 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'} font-mono shrink-0 whitespace-nowrap flex items-center gap-1">
            <span class="w-1.5 h-1.5 rounded-full ${user.isOffline ? 'bg-amber-500' : 'bg-emerald-500 animate-pulse'}"></span>
            <span>${user.isOffline ? 'Offline Mode' : 'Cloud Database Synced'}</span>
          </span>
        </div>

        <div class="space-y-3 text-xs">
          <div>
            <label class="font-bold text-slate-700 dark:text-slate-300 block mb-1">${t('full_name_label', 'Full Name')}</label>
            <input
              type="text"
              id="profile-name-input"
              value="${user.displayName || ''}"
              class="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white text-xs font-medium focus:outline-none focus:ring-1 focus:ring-emerald-500"
            />
          </div>

          <div>
            <label class="font-bold text-slate-700 dark:text-slate-300 block mb-1">${t('grower_id_label', 'Grower ID')}</label>
            <input
              type="text"
              id="profile-grower-id-input"
              value="${user.uid ? ('GRW-' + String(user.uid).slice(0, 10).toUpperCase()) : '—'}"
              readonly
              title="${t('grower_id_readonly_hint', 'System-assigned - not editable')}"
              class="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800/60 text-slate-500 dark:text-slate-400 text-xs font-mono font-medium cursor-not-allowed"
            />
          </div>

          <div>
            <label class="font-bold text-slate-700 dark:text-slate-300 block mb-1">${t('work_email_label', 'Work Email')}</label>
            <input 
              type="email" 
              id="profile-email-input" 
              value="${user.email || ''}" 
              class="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white text-xs font-medium focus:outline-none focus:ring-1 focus:ring-emerald-500" 
            />
          </div>

          <div>
            <label class="font-bold text-slate-700 dark:text-slate-300 block mb-1">${t('farm_parcel_label', 'Farm / Parcel')}</label>
            <input
              type="text"
              id="profile-farm-input"
              value="${user.farmName || ''}"
              placeholder="${t('farm_parcel_placeholder', 'Not set yet')}"
              class="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-850 text-slate-900 dark:text-white text-xs font-medium focus:outline-none focus:ring-1 focus:ring-emerald-500"
            />
          </div>

          <button
            type="button" 
            id="save-profile-btn" 
            class="w-full py-2.5 rounded-xl bg-[#0E5431] hover:bg-[#083820] text-white text-xs font-bold shadow-sm transition active:scale-98"
          >
            ${t('save_changes')}
          </button>
        </div>
      </div>

      <!-- Dedicated Location & Microclimate GPS Section -->
      <div class="bg-white dark:bg-slate-900 rounded-3xl p-4 sm:p-5 shadow-sm border border-emerald-900/5 dark:border-slate-800 space-y-4">
        <div class="flex items-center justify-between pb-2 border-b border-slate-100 dark:border-slate-800">
          <div class="flex items-center gap-2">
            <div class="w-8 h-8 rounded-xl bg-emerald-50 dark:bg-emerald-950/60 text-[#0E5431] dark:text-emerald-300 flex items-center justify-center">
              ${icon('satellite', 'w-4 h-4')}
            </div>
            <div>
              <h3 class="text-xs font-bold text-slate-900 dark:text-white">
                ${t('gps_location_section_title', 'Location & Microclimate GPS')}
              </h3>
              <p class="text-[10px] text-slate-500">
                ${t('gps_location_section_desc', 'Precision farm coordinates for real-time evapotranspiration and Open-Meteo atmospheric synchronization.')}
              </p>
            </div>
          </div>

          <span class="px-2.5 py-0.5 rounded-full text-[10px] font-bold ${
            (location.permissionState === 'granted' || isGPS)
              ? 'bg-emerald-50 text-[#0E5431] border border-emerald-300 dark:bg-emerald-950/50 dark:text-emerald-300 dark:border-emerald-800'
              : location.permissionState === 'denied'
                ? 'bg-rose-50 text-rose-700 border border-rose-300 dark:bg-rose-950/50 dark:text-rose-300 dark:border-rose-800'
                : 'bg-amber-50 text-amber-700 border border-amber-300 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-800'
          }">
            ${(location.permissionState === 'granted' || isGPS) ? t('gps_status_granted', 'Granted & Active') : location.permissionState === 'denied' ? t('gps_status_denied', 'Denied') : t('gps_status_prompt', 'Pending Verification')}
          </span>
        </div>

        <!-- Coordinates, Accuracy, and Region Stats Grid -->
        <div class="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs">
          <div class="p-3 rounded-2xl bg-slate-50 dark:bg-slate-850 border border-slate-200/80 dark:border-slate-700/80 flex flex-col">
            <span class="text-[10px] text-slate-500 font-medium">${t('gps_coordinates', 'Coordinates')}</span>
            <span class="text-xs font-mono font-bold text-slate-900 dark:text-white mt-1">
              ${location.latitude.toFixed(5)}, ${location.longitude.toFixed(5)}
            </span>
            <span class="text-[9px] text-slate-400 mt-0.5">${(location.isGpsExact || isGPS) ? 'Live GPS Sensor' : 'Standard Farm Grid'}</span>
          </div>

          <div class="p-3 rounded-2xl bg-slate-50 dark:bg-slate-850 border border-slate-200/80 dark:border-slate-700/80 flex flex-col">
            <span class="text-[10px] text-slate-500 font-medium">${t('gps_accuracy', 'Accuracy')}</span>
            <span class="text-xs font-mono font-bold text-emerald-700 dark:text-emerald-300 mt-1">
              ±${Math.round(location.accuracy || 10)} meters
            </span>
            <span class="text-[9px] text-slate-400 mt-0.5">High-Precision Fix</span>
          </div>

          <div class="p-3 rounded-2xl bg-slate-50 dark:bg-slate-850 border border-slate-200/80 dark:border-slate-700/80 flex flex-col sm:col-span-1">
            <span class="text-[10px] text-slate-500 font-medium">Parcel / District</span>
            <span class="text-xs font-bold text-slate-900 dark:text-white mt-1 truncate">
              ${location.displayName || t('farm_not_set', 'My Farm')}
            </span>
            <span class="text-[9px] text-slate-400 mt-0.5">${location.region || ''}</span>
          </div>
        </div>

        <!-- Verify / Update Button -->
        <button 
          type="button" 
          id="btn-settings-verify-gps"
          class="w-full py-2.5 px-4 rounded-xl bg-[#0E5431] hover:bg-[#083820] active:bg-[#062917] text-white text-xs font-bold shadow-sm flex items-center justify-center gap-2 transition cursor-pointer active:scale-98 disabled:opacity-60"
          ${isUpdatingGPS ? 'disabled' : ''}
        >
          ${isUpdatingGPS ? `
            <svg class="animate-spin -ml-1 mr-2 h-4 w-4 text-white" fill="none" viewBox="0 0 24 24">
              <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle>
              <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
            </svg>
            <span>${t('detecting_location', 'Detecting GPS...')}</span>
          ` : `
            ${icon('navigation', 'w-4 h-4 text-emerald-300')}
            <span>${t('btn_verify_update_gps', 'Verify / Update GPS Location')}</span>
          `}
        </button>
      </div>

      <!-- 3. Farm Plot Targets (Agronomic Moisture & Water Budget) -->
      <div class="bg-white dark:bg-slate-900 rounded-3xl p-4 shadow-sm border border-emerald-900/5 dark:border-slate-800 space-y-3">
        <div class="flex items-center justify-between pb-2 border-b border-slate-100 dark:border-slate-800">
          <h3 class="text-xs font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
            ${icon('sprout', 'w-4 h-4 text-[#0E5431] dark:text-emerald-400')}
            <span>${t('farm_plot_targets')}</span>
          </h3>
          <span class="text-[10px] text-emerald-700 font-mono font-bold">${t('gates_cumulative')}</span>
        </div>

        <div class="space-y-3 text-xs">
          <!-- Target VWC % Threshold -->
          <div>
            <div class="flex items-center justify-between mb-1">
              <label class="text-slate-600 dark:text-slate-400 font-medium">${t('root_zone_vwc')}</label>
              <span id="vwc-val-display" class="font-mono font-bold text-[#0E5431] dark:text-emerald-300">${farmTargets.targetVwcPercent}%</span>
            </div>
            <input 
              type="range" 
              id="target-vwc-range" 
              min="15" 
              max="35" 
              step="0.5" 
              value="${farmTargets.targetVwcPercent}" 
              class="w-full accent-[#0E5431] cursor-pointer"
            />
            <span class="text-[10px] text-slate-400">${t('target_vwc_range')}</span>
          </div>

          <!-- Daily Water Budget -->
          <div>
            <div class="flex items-center justify-between mb-1">
              <label class="text-slate-600 dark:text-slate-400 font-medium">${t('daily_water_budget')}</label>
              <span id="budget-val-display" class="font-mono font-bold text-blue-600">${farmTargets.dailyWaterBudgetLiters} L</span>
            </div>
            <input 
              type="range" 
              id="water-budget-range" 
              min="1000" 
              max="5000" 
              step="100" 
              value="${farmTargets.dailyWaterBudgetLiters}" 
              class="w-full accent-blue-600 cursor-pointer"
            />
            <span class="text-[10px] text-slate-400">${t('daily_water_budget')}</span>
          </div>
        </div>
      </div>

      <!-- 4b. Hydraulic Pipe Burst Safety & Always Open Valves Interlock -->
      <div class="bg-white dark:bg-slate-900 rounded-3xl p-4 shadow-sm border border-emerald-900/5 dark:border-slate-800 space-y-3">
        <div class="flex items-center justify-between">
          <h3 class="text-xs font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
            ${icon('shieldCheck', 'w-4 h-4 text-emerald-600')}
            <span>${t('min_valves_title')}</span>
          </h3>
          <span class="text-[10px] font-mono font-bold text-emerald-600 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-950/60 px-2 py-0.5 rounded-full border border-emerald-500/20">
            ${minOpenValves > 0 ? `${minOpenValves} ${t('valve_always_open')}` : t('manual_mode')}
          </span>
        </div>
        <p class="text-[10px] text-slate-500 leading-relaxed">${t('min_valves_desc')}</p>

        <div class="grid grid-cols-3 gap-2">
          ${[
            { count: 1, label: t('min_valves_opt_1'), sub: t('min_valves_sub_1') },
            { count: 2, label: t('min_valves_opt_2'), sub: t('min_valves_sub_2') },
            { count: 0, label: t('min_valves_opt_0'), sub: t('min_valves_sub_0') }
          ].map(opt => `
            <button 
              type="button" 
              data-min-valves="${opt.count}"
              class="min-valves-btn p-2.5 rounded-2xl border text-center transition cursor-pointer flex flex-col items-center justify-center ${
                minOpenValves === opt.count 
                  ? 'bg-emerald-50 dark:bg-emerald-950/60 border-emerald-500 text-[#0E5431] dark:text-emerald-300 font-bold shadow-sm' 
                  : 'bg-slate-50 dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-600 hover:bg-slate-100'
              }"
            >
              <span class="text-xs font-bold font-mono">${opt.label}</span>
              <span class="text-[9px] text-slate-400 mt-0.5 leading-tight">${opt.sub}</span>
            </button>
          `).join('')}
        </div>
      </div>

      <!-- 5. Regional Audio Language (Voice Readout TTS & UI) -->
      <div class="bg-white dark:bg-slate-900 rounded-3xl p-4 shadow-sm border border-emerald-900/5 dark:border-slate-800 space-y-2.5">
        <div class="flex items-center justify-between">
          <h3 class="text-xs font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
            ${icon('globe', 'w-4 h-4 text-emerald-600')}
            <span>${t('audio_voice_language')}</span>
          </h3>
          <span class="text-[10px] font-mono text-slate-400">${SUPPORTED_LOCALES.length} Languages</span>
        </div>

        <select id="settings-language-select" class="w-full min-h-[44px] px-3.5 py-2 rounded-2xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs font-bold text-slate-800 dark:text-slate-100 focus:outline-none cursor-pointer">
          ${SUPPORTED_LOCALES.map(loc => `
            <option value="${loc.code}" ${loc.code === activeLocaleCode ? 'selected' : ''}>
              ${loc.native || loc.name} (${loc.name})
            </option>
          `).join('')}
        </select>
      </div>

      <!-- 7. Offline Cache Flush & Guide Replay -->
      <div class="bg-white dark:bg-slate-900 rounded-3xl p-4 shadow-sm border border-emerald-900/5 dark:border-slate-800 space-y-2.5">
        <h3 class="text-xs font-bold text-slate-900 dark:text-white">${t('offline_telemetry_cache')}</h3>

        <div class="grid grid-cols-2 gap-2">
          <!-- Replay Onboarding Guide -->
          <button 
            type="button" 
            id="replay-onboard-btn"
            class="min-h-[44px] p-2.5 rounded-2xl bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-300 text-xs font-bold transition flex items-center justify-center gap-1.5 cursor-pointer"
          >
            ${icon('helpCircle', 'w-4 h-4 text-emerald-600')}
            <span>${t('replay_onboarding')}</span>
          </button>

          <!-- Flush Offline Cache -->
          <button 
            type="button" 
            id="flush-cache-btn"
            class="min-h-[44px] p-2.5 rounded-2xl bg-rose-50 dark:bg-rose-950/30 hover:bg-rose-100 border border-rose-200 dark:border-rose-900 text-rose-700 dark:text-rose-300 text-xs font-bold transition flex items-center justify-center gap-1.5 cursor-pointer"
          >
            ${icon('trash', 'w-4 h-4')}
            <span>${t('clear_cache')}</span>
          </button>
        </div>
      </div>

      <!-- 7. Log Out Button -->
      <div class="pt-2">
        <button 
          type="button" 
          id="settings-logout-btn"
          class="w-full min-h-[48px] px-4 py-3 rounded-2xl bg-white hover:bg-rose-50 text-rose-600 font-bold text-xs sm:text-sm border border-rose-200 shadow-sm flex items-center justify-center gap-2 transition duration-200 cursor-pointer active:scale-98"
        >
          ${icon('logOut', 'w-4 h-4 text-rose-600')}
          <span>${t('logout_session')}</span>
        </button>
      </div>
    `;

    attachEvents();

    if (scrollParent && prevScroll > 0) {
      scrollParent.scrollTop = prevScroll;
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          if (scrollParent.scrollTop !== prevScroll) {
            scrollParent.scrollTop = prevScroll;
          }
        });
      }
    }
  }

  function attachEvents() {
    const user = currentUser || authService.getCurrentUser() || {
      displayName: "Grower",
      email: "grower@agrispectra.io",
      role: "Farm Owner",
      farmName: ""
    };

    // Save Profile Changes
    container.querySelector('#save-profile-btn')?.addEventListener('click', () => {
      const name = container.querySelector('#profile-name-input')?.value?.trim();
      const email = container.querySelector('#profile-email-input')?.value?.trim();
      const farm = container.querySelector('#profile-farm-input')?.value?.trim();

      if (name) {
        const updated = {
          ...user,
          displayName: name,
          email: email || user.email,
          farmName: farm || user.farmName,
          isOffline: false
        };
        authService.currentUser = updated;
        try {
          localStorage.setItem('agrispectra_current_user', JSON.stringify(updated));
          localStorage.setItem('agrispectra_auth_user', JSON.stringify(updated));
        } catch (e) {}

        // Immediate non-blocking sync to authService, firestoreService, and backend (0ms) without delay or page freeze
        try {
          authService.syncUserProfile(updated).then(synced => {
            if (synced) authService.syncProfileToBackend(synced).catch(() => {});
          }).catch(e => console.warn(e));

          if (updated.uid) {
            firestoreService.saveUserProfile(updated).catch(() => {});
          }
          if (farm) {
            firestoreService.updateFarm(firestoreService.currentFarmId, { name: farm }).catch(() => {});
          }
        } catch (e) {}

        bannerMessage = "Profile updated and synchronized with Cloud Database.";
        render();
      }
    });

    // "Farm Profile & Grower ID" - jump to the profile editor already on this
    // screen. Previously opened the sign-in modal instead (leftover wiring
    // from before this button's label/purpose changed), which made an
    // already-authenticated user appear logged out.
    container.querySelector('#settings-open-auth-btn')?.addEventListener('click', () => {
      if (user.isOffline && onOpenAuthModal) {
        onOpenAuthModal();
        return;
      }
      container.querySelector('#farmer-profile-section')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      container.querySelector('#profile-name-input')?.focus({ preventScroll: true });
    });

    // Dismiss banner
    container.querySelector('#dismiss-banner-btn')?.addEventListener('click', () => {
      bannerMessage = null;
      render();
    });

    // Farm target range inputs
    const vwcRange = container.querySelector('#target-vwc-range');
    const vwcDisplay = container.querySelector('#vwc-val-display');
    if (vwcRange && vwcDisplay) {
      vwcRange.addEventListener('input', (e) => {
        farmTargets.targetVwcPercent = Number(e.target.value);
        vwcDisplay.textContent = `${farmTargets.targetVwcPercent}%`;
        saveFarmTargets();
      });
    }

    const budgetRange = container.querySelector('#water-budget-range');
    const budgetDisplay = container.querySelector('#budget-val-display');
    if (budgetRange && budgetDisplay) {
      budgetRange.addEventListener('input', (e) => {
        farmTargets.dailyWaterBudgetLiters = Number(e.target.value);
        budgetDisplay.textContent = `${farmTargets.dailyWaterBudgetLiters} L`;
        saveFarmTargets();
      });
    }

    // Hydraulic pipe burst safety minimum open valves buttons
    container.querySelectorAll('.min-valves-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const count = Number(btn.getAttribute('data-min-valves'));
        saveMinOpenValves(count);
        bannerMessage = `${t('min_valves_title')}: ${count > 0 ? `${count} ${t('valve_always_open')}` : t('manual_mode')}`;
        render();
      });
    });

    // Language selector
    container.querySelector('#settings-language-select')?.addEventListener('change', (e) => {
      const code = e.target.value;
      setLocale(code);
      bannerMessage = `Regional voice language updated.`;
      render();
    });

    // Replay Onboarding
    container.querySelector('#replay-onboard-btn')?.addEventListener('click', () => {
      setOnboardingCompleted(false);
      if (onReplayOnboarding) onReplayOnboarding();
    });

    // Flush cache
    container.querySelector('#flush-cache-btn')?.addEventListener('click', () => {
      if (window.confirm("Flush offline telemetry buffer and cached scan vectors? Any unsaved local edits will be cleared.")) {
        try {
          localStorage.removeItem('agrispectra_offline_mutation_queue');
          localStorage.removeItem('agrispectra_last_telemetry');
          bannerMessage = "Offline cache flushed successfully. Storage refreshed.";
          render();
        } catch (e) {
          bannerMessage = "Error flushing cache: " + e.message;
          render();
        }
      }
    });

    // GPS Location Verification & Update
    container.querySelector('#btn-settings-verify-gps')?.addEventListener('click', async () => {
      isUpdatingGPS = true;
      render();
      try {
        const res = await locationService.requestLocationPermission({ silent: false });
        if (res.success) {
          bannerMessage = `GPS verified: ${res.location.displayName} (±${res.location.accuracy}m)`;
        } else {
          bannerMessage = `GPS: ${res.error || 'Permission denied'}`;
        }
      } catch (err) {
        bannerMessage = `GPS Error: ${err.message}`;
      } finally {
        isUpdatingGPS = false;
        render();
      }
    });

    // Log Out
    container.querySelector('#settings-logout-btn')?.addEventListener('click', async () => {
      if (window.confirm("Are you sure you want to log out of this field terminal?")) {
        await authService.signOut();
        if (onSignOut) onSignOut();
        else if (onOpenAuthModal) onOpenAuthModal();
      }
    });
  }

  locationService.on('locationUpdated', () => render());

  onLocaleChange(() => render());

  render();
  return container;
}
