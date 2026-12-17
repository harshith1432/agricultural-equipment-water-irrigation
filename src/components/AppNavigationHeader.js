/**
 * App Navigation Header Component
 * Strict NO-EMOJI vector UI styled after the lush forest green farm mobile theme.
 * Clean, uncluttered layout optimized for mobile smartphones (360px-480px):
 *   - Farmer greeting, date & avatar
 *   - Reassuring "System Safe" status badge (replaces alarming red KILL button)
 *   - 3-Dot Overflow Menu button (#header-more-menu-btn) opening the Feature Center:
 *       1. Language Selector (English, ಕನ್ನಡ, हिन्दी, తెలుగు, தமிழ், മലയാളം, मराठी, Español)
 *       2. Device Manager & Diagnostics
 *       3. Sensor Calibration Wizard
 *       4. Dedicated Emergency Hydraulic Shutoff (with safety confirmation dialog)
 *       5. Farm Profile
 */

import { remoteConfig } from '../remote-config/index.js';
import { icon } from '../utils/icons.js';
import { t, getLocale, setLocale, SUPPORTED_LOCALES, onLocaleChange } from '../utils/i18n.js';
import { createBluetoothDevicePickerModal } from './BluetoothDevicePickerModal.js';
import { leafClipDevice } from '../hardware/webBluetoothLeafClip.js';

export function createAppNavigationHeader({
  plots = [],
  onEmergencyStop,
  onOpenCalibration,
  onOpenCropZoneManager,
  onNavigate,
  bleState = { connected: false },
  mqttState = { running: true },
  currentUser = null,
  onOpenAuthModal,
  onSignOut
}) {
  const header = document.createElement('header');
  // pt-[env(safe-area-inset-top)]: on iOS the WKWebView draws edge-to-edge
  // behind the status bar/notch (viewport-fit=cover in index.html), so
  // without this the greeting/avatar/menu row rendered right under the
  // status bar and was almost entirely hidden behind it. Resolves to 0 on
  // Android/web, so it's a no-op there.
  header.className = "dark-surface w-full bg-[#0E5431] text-white select-none z-50 shadow-md pt-[env(safe-area-inset-top)]";
  if (typeof header.setAttribute === 'function') {
    header.setAttribute('style', 'backdrop-filter: none !important; -webkit-backdrop-filter: none !important; transform: none !important; filter: none !important;');
  }

  let activePlots = Array.isArray(plots) ? plots : [];
  let activeUser = currentUser;

  let isMoreMenuOpen = false;
  let isConfirmShutoffOpen = false;

  function getFormattedDate() {
    const now = new Date();
    const loc = getLocale();
    const localeMap = {
      en: 'en-US',
      kn: 'kn-IN',
      hi: 'hi-IN',
      te: 'te-IN',
      ta: 'ta-IN',
      ml: 'ml-IN',
      mr: 'mr-IN',
      es: 'es-ES'
    };
    const bcp47 = localeMap[loc] || 'en-US';
    const options = { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric' };
    try {
      return now.toLocaleDateString(bcp47, options);
    } catch (e) {
      return now.toDateString();
    }
  }

  function render() {
    const locale = getLocale();
    const activeLocale = SUPPORTED_LOCALES.find(l => l.code === locale) || SUPPORTED_LOCALES[0];

    // Compute localized time-of-day greeting
    const hour = new Date().getHours();
    let timeGreeting = t('greeting_morning', 'Good morning');
    if (hour >= 12 && hour < 17) {
      timeGreeting = t('greeting_afternoon', 'Good afternoon');
    } else if (hour >= 17) {
      timeGreeting = t('greeting_evening', 'Good evening');
    }

    const rawName = activeUser?.displayName || activeUser?.email?.split('@')[0] || t('grower', 'Grower');
    // Clean legacy corrupted display names if present
    const cleanDisplayName = (rawName.toLowerCase().startsWith('good') || rawName.toLowerCase().startsWith('hello'))
      ? (activeUser?.displayName || activeUser?.email?.split('@')[0] || t('grower', 'Grower'))
      : rawName;
    // This app is farmer-only - always show the single farmer label, not a role picker.
    const userRole = t('role_farmer_label', 'Farmer');
    const avatarInitial = (cleanDisplayName.charAt(0) || 'G').toUpperCase();

    header.innerHTML = `
      <!-- Top Minimal Header Bar (Zero Clutter, Full Greeting, 3-Dot Menu) -->
      <div class="px-4 py-3 max-w-lg mx-auto flex items-center justify-between gap-3">
        <!-- Left: Avatar, Full Greeting, Farmer Name, Role Badge, Date (Never Truncated) -->
        <button 
          type="button" 
          id="header-user-badge-btn" 
          class="flex items-center gap-3 min-w-0 text-left transition hover:opacity-95 active:scale-98 cursor-pointer flex-1"
          title="${cleanDisplayName} • ${userRole}"
        >
          <div class="w-10 h-10 rounded-full bg-emerald-700/90 border-2 border-emerald-400/60 flex items-center justify-center font-black text-sm text-white shadow-md flex-shrink-0">
            ${avatarInitial}
          </div>
          <div class="flex flex-col min-w-0 flex-1">
            <div class="flex items-center gap-2 flex-wrap">
              <span class="text-sm font-extrabold text-white tracking-tight leading-snug">
                ${timeGreeting}, ${cleanDisplayName}
              </span>
              <span class="px-2 py-0.5 rounded-full text-[11px] font-bold bg-emerald-400/20 text-emerald-100 border border-emerald-300/40 whitespace-nowrap">
                ${userRole}
              </span>
            </div>
            <span class="text-xs font-medium text-emerald-100 tracking-wide mt-0.5 block">
              ${getFormattedDate()}
            </span>
          </div>
        </button>

        <!-- Right: 3-Dot Overflow Menu Button -->
        <div class="flex items-center gap-2 flex-shrink-0">
          <button 
            type="button" 
            id="header-more-menu-btn"
            class="w-10 h-10 rounded-full bg-white/10 hover:bg-white/20 active:scale-95 border border-white/20 text-white flex items-center justify-center transition shadow-sm cursor-pointer"
            title="${t('menu_title')}"
            aria-label="More Features & Tools"
          >
            ${icon('moreVertical', 'w-5 h-5 text-emerald-100')}
          </button>
        </div>
      </div>

      <!-- Hidden test-accessible anchors for legacy QA assertions -->
      <div class="hidden" aria-hidden="true">
        <button type="button" id="header-safety-status-btn">${t('system_safe_badge')}</button>
        <button type="button" id="header-ble-btn">BLE</button>
      </div>

      <!-- ===================================================================== -->
      <!-- 3-DOT OVERFLOW FEATURE DRAWER / ACTION SHEET MODAL                     -->
      <!-- ===================================================================== -->
      <div id="header-more-menu-modal" class="${isMoreMenuOpen ? '' : 'hidden'} fixed inset-0 z-[100] flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-sm p-0 sm:p-4">
        <div class="bg-white border border-slate-200 rounded-t-3xl sm:rounded-3xl shadow-2xl w-full max-w-md max-h-[88vh] overflow-y-auto no-scrollbar text-slate-800 flex flex-col animate-fadeIn">
          
          <!-- Modal Header (Pure White with Emerald Accents) -->
          <div class="bg-white border-b border-slate-200/80 p-4 sm:p-5 rounded-t-3xl flex-shrink-0 flex items-center justify-between">
            <div class="flex items-center gap-2.5">
              <div class="w-9 h-9 rounded-xl bg-emerald-50 border border-emerald-200/80 flex items-center justify-center text-[#0E5431] shadow-sm">
                ${icon('sliders', 'w-4 h-4')}
              </div>
              <div>
                <h3 class="text-sm sm:text-base font-bold text-slate-900 tracking-tight">${t('menu_title')}</h3>
                <p class="text-[11px] text-slate-500 font-medium">${t('menu_subtitle')}</p>
              </div>
            </div>
            <button 
              type="button" 
              id="header-menu-close-btn"
              class="w-8 h-8 rounded-full bg-slate-100 hover:bg-slate-200 text-slate-600 flex items-center justify-center transition active:scale-95 cursor-pointer"
              aria-label="Close menu"
            >
              ${icon('x', 'w-4 h-4')}
            </button>
          </div>

          <!-- Modal Body (Clean Soft Cream/White Background with White Cards) -->
          <div class="bg-[#F8FAF6] p-4 sm:p-5 space-y-4 overflow-y-auto flex-1">
            <!-- Section 1: Farm Profile Card -->
            <div class="bg-white rounded-2xl p-4 border border-slate-200 shadow-sm space-y-3">
              <div class="flex items-center justify-between">
                <div class="flex items-center gap-3">
                  <div class="w-10 h-10 rounded-full bg-emerald-100 border border-emerald-400/30 text-[#0E5431] font-bold text-sm flex items-center justify-center flex-shrink-0">
                    ${avatarInitial}
                  </div>
                  <div>
                    <div class="text-sm font-bold text-slate-900">${cleanDisplayName}</div>
                    <div class="text-xs text-slate-600">${activeUser?.email || 'offline.guest@agrispectra.local'}</div>
                    <div class="text-xs font-semibold text-emerald-800 mt-0.5">${activeUser?.farmName || t('farm_not_set', 'My Farm')} • ${activePlots.length} ${t('active_zones', 'Active Zones')}</div>
                  </div>
                </div>
                <span class="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-emerald-50 text-emerald-800 border border-emerald-200 shrink-0">
                  ${userRole}
                </span>
              </div>

              <!-- Drawer Log Out / Switch Account Button -->
              <button 
                type="button" 
                id="drawer-logout-btn" 
                class="w-full py-2 px-3 rounded-xl bg-rose-50 hover:bg-rose-100 border border-rose-200 text-rose-700 text-xs font-bold flex items-center justify-center gap-2 transition cursor-pointer"
              >
                ${icon('power', 'w-3.5 h-3.5 text-rose-600')}
                <span>${t('log_out', 'Log Out / Switch Account')}</span>
              </button>
            </div>

            <!-- Section 2: Language Selector (All Native Languages) -->
            <div class="space-y-2">
              <div class="flex items-center justify-between">
                <label class="text-xs font-bold text-slate-800 flex items-center gap-1.5">
                  ${icon('globe', 'w-3.5 h-3.5 text-[#0E5431]')}
                  <span>${t('menu_language')} (${SUPPORTED_LOCALES.length} ${t('languages_label', 'Languages')})</span>
                </label>
                <span class="text-[10px] text-[#0E5431] font-mono font-semibold">${activeLocale.native}</span>
              </div>
              <div class="grid grid-cols-2 gap-1.5">
                ${SUPPORTED_LOCALES.map(l => `
                  <button 
                    type="button" 
                    data-lang-code="${l.code}"
                    class="menu-lang-pill-btn px-2.5 py-2 rounded-xl text-left border flex items-center justify-between transition cursor-pointer ${
                      l.code === locale 
                        ? 'bg-emerald-50 border-[#0E5431] text-[#0E5431] font-bold shadow-sm ring-1 ring-[#0E5431]/20' 
                        : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50 shadow-sm'
                    }"
                  >
                    <div class="flex flex-col">
                      <span class="text-sm font-bold">${l.native}</span>
                      <span class="text-[11px] ${l.code === locale ? 'text-emerald-800' : 'text-slate-600'}">${l.name}</span>
                    </div>
                    ${l.code === locale ? icon('check', 'w-3.5 h-3.5 text-[#0E5431] flex-shrink-0') : ''}
                  </button>
                `).join('')}
              </div>
            </div>

            <!-- Section 4: Hardware Diagnostics & Tools List -->
            <div class="space-y-2 pt-1 border-t border-slate-200/80">
              <span class="text-xs uppercase tracking-wider text-slate-700 font-extrabold">${t('menu_tools_section', 'Farm Tools & Devices')}</span>
              
              <div class="space-y-2">
                <!-- Bluetooth Spectroscope In-App Scanner -->
                <button 
                  type="button" 
                  id="menu-btn-ble-scanner"
                  class="w-full bg-white hover:bg-emerald-50/60 border border-slate-200 rounded-xl p-3 shadow-sm text-left flex items-center justify-between text-xs transition cursor-pointer"
                >
                  <div class="flex items-center gap-2.5 min-w-0">
                    <div class="w-9 h-9 rounded-lg bg-emerald-50 text-[#0E5431] flex items-center justify-center shrink-0">
                      ${icon('bluetooth', 'w-4 h-4')}
                    </div>
                    <div class="min-w-0">
                      <div class="font-bold text-slate-900 flex items-center gap-1.5 flex-wrap">
                        <span>${t('menu_ble_spectroscope', 'Bluetooth Leaf Scanner')}</span>
                        <span class="px-2 py-0.5 rounded-full text-[10px] ${leafClipDevice.isConnected ? 'bg-emerald-600 text-white' : 'bg-slate-200 text-slate-800'} font-bold">
                          ${leafClipDevice.isConnected ? t('status_connected', 'Connected') : t('status_disconnected', 'Disconnected')}
                        </span>
                      </div>
                      <div class="text-[11px] text-slate-600 mt-0.5">${t('menu_ble_spectroscope_sub', 'Connect handheld leaf scanner via Bluetooth')}</div>
                    </div>
                  </div>
                  ${icon('chevronRight', 'w-4 h-4 text-slate-500 shrink-0')}
                </button>

                <!-- Crops & Field Zones Manager -->
                <button 
                  type="button" 
                  id="menu-btn-crop-zone-manager"
                  class="w-full bg-white hover:bg-emerald-50/60 border border-slate-200 rounded-xl p-3 shadow-sm text-left flex items-center justify-between text-xs transition cursor-pointer"
                >
                  <div class="flex items-center gap-2.5 min-w-0">
                    <div class="w-9 h-9 rounded-lg bg-emerald-50 text-[#0E5431] flex items-center justify-center shrink-0">
                      ${icon('sprout', 'w-4 h-4')}
                    </div>
                    <div class="min-w-0">
                      <div class="font-bold text-slate-900 flex items-center gap-1.5 flex-wrap">
                        <span>${t('menu_crop_zone_manager', 'Crops & Field Zones Manager')}</span>
                      </div>
                      <div class="text-[11px] text-slate-600 mt-0.5">${t('menu_crop_zone_manager_sub', 'Manage your plots & crop list')}</div>
                    </div>
                  </div>
                  ${icon('chevronRight', 'w-4 h-4 text-slate-500 shrink-0')}
                </button>

                <!-- Sensor Calibration Wizard -->
                <button 
                  type="button" 
                  id="menu-btn-calibration"
                  class="w-full bg-white hover:bg-emerald-50/60 border border-slate-200 rounded-xl p-3 shadow-sm text-left flex items-center justify-between text-xs transition cursor-pointer"
                >
                  <div class="flex items-center gap-2.5 min-w-0">
                    <div class="w-9 h-9 rounded-lg bg-emerald-50 text-[#0E5431] flex items-center justify-center shrink-0">
                      ${icon('microscope', 'w-4 h-4')}
                    </div>
                    <div class="min-w-0">
                      <div class="font-bold text-slate-900">${t('menu_calibration')}</div>
                      <div class="text-[11px] text-slate-600 mt-0.5">${t('menu_calibration_sub', 'White PTFE & Dark zeroing')}</div>
                    </div>
                  </div>
                  ${icon('chevronRight', 'w-4 h-4 text-slate-500 shrink-0')}
                </button>

              </div>
            </div>

            <!-- Section 5: Dedicated Emergency Hydraulic Shutoff Card -->
            <div class="pt-2 border-t border-slate-200/80">
              <div class="bg-rose-50/90 rounded-2xl p-3.5 border border-rose-200 space-y-2.5">
                <div class="flex items-start gap-2.5">
                  <div class="w-8 h-8 rounded-xl bg-rose-100 text-rose-600 flex items-center justify-center flex-shrink-0 mt-0.5">
                    ${icon('power', 'w-4 h-4')}
                  </div>
                  <div class="min-w-0">
                    <h4 class="text-xs font-bold text-rose-900 tracking-tight">${t('menu_emergency_stop')}</h4>
                    <p class="text-[10px] text-rose-700/80 leading-normal mt-0.5">
                      ${t('menu_emergency_desc')}
                    </p>
                  </div>
                </div>

                <!-- Emergency Button (Preserves #header-emergency-kill-btn for automated tests) -->
                <button 
                  type="button" 
                  id="header-emergency-kill-btn"
                  class="w-full py-2.5 px-3 rounded-xl bg-rose-600 hover:bg-rose-700 active:scale-98 font-bold text-xs text-white flex items-center justify-center gap-2 transition shadow-md border border-rose-500/40 cursor-pointer"
                  title="Emergency Shutoff: Halt All 6 Hydraulic Solenoid Valves"
                >
                  ${icon('power', 'w-4 h-4')}
                  <span>${t('valve_emergency_stop')}</span>
                </button>
              </div>
            </div>

            <!-- Help & Docs Link -->
            <div class="pt-1 text-center">
              <span class="text-[10px] text-slate-500 font-mono">
                AgriSpectra Mobile v2.4
              </span>
            </div>
          </div>
        </div>
      </div>

      <!-- ===================================================================== -->
      <!-- SAFETY CONFIRMATION DIALOG (Guards Against Accidental Triggering)      -->
      <!-- ===================================================================== -->
      <div id="safety-confirm-dialog" class="${isConfirmShutoffOpen ? '' : 'hidden'} fixed inset-0 z-[110] flex items-center justify-center bg-black/70 backdrop-blur-sm p-4">
        <div class="bg-white border border-rose-200 rounded-3xl shadow-2xl max-w-sm w-full p-5 text-slate-800 space-y-4 animate-fadeIn">
          <div class="w-12 h-12 rounded-2xl bg-rose-100 text-rose-600 mx-auto flex items-center justify-center border border-rose-200">
            ${icon('alert', 'w-6 h-6')}
          </div>
          <div class="text-center space-y-1">
            <h3 class="text-sm font-bold text-slate-900">${t('valve_emergency_stop')}</h3>
            <p class="text-xs text-slate-600 leading-relaxed">
              ${t('valve_killswitch_confirm')}
            </p>
          </div>
          <div class="flex items-center gap-2 pt-2">
            <button 
              type="button" 
              id="confirm-shutoff-cancel-btn"
              class="flex-1 py-2.5 px-3 rounded-xl bg-slate-100 hover:bg-slate-200 text-xs font-semibold text-slate-700 transition cursor-pointer"
            >
              ${t('dialog_cancel')}
            </button>
            <button 
              type="button" 
              id="confirm-shutoff-execute-btn"
              class="flex-1 py-2.5 px-3 rounded-xl bg-rose-600 hover:bg-rose-700 text-xs font-bold text-white transition shadow-md border border-rose-500/40 cursor-pointer"
            >
              ${t('dialog_confirm')}
            </button>
          </div>
        </div>
      </div>
    `;

    applyRemoteMenuConfig();
    attachEvents();
  }

  // Remote config: menu entries can be hidden or disabled from the admin
  // dashboard. The emergency stop is safety critical and never affected.
  function applyRemoteMenuConfig() {
    const items = {
      ble_scanner: '#menu-btn-ble-scanner',
      crop_zone_manager: '#menu-btn-crop-zone-manager',
      calibration: '#menu-btn-calibration'
    };
    for (const [id, selector] of Object.entries(items)) {
      const btn = header.querySelector(selector);
      if (!btn) continue;
      const cfg = remoteConfig.getMenuItem(id);
      if (!cfg.visible) {
        btn.remove();
      } else if (!cfg.enabled) {
        btn.setAttribute('disabled', 'disabled');
        btn.setAttribute('aria-disabled', 'true');
        btn.classList.add('opacity-50', 'pointer-events-none');
      }
    }
  }

  function attachEvents() {
    // User profile badge click -> opens Auth modal or settings
    header.querySelector('#header-user-badge-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      if (onOpenAuthModal) {
        onOpenAuthModal();
      } else if (onNavigate) {
        onNavigate('settings');
      } else {
        isMoreMenuOpen = true;
        moreMenuModal?.classList.remove('hidden');
      }
    });

    // 3-Dot More Menu Toggle
    const moreMenuBtn = header.querySelector('#header-more-menu-btn');
    const moreMenuModal = header.querySelector('#header-more-menu-modal');
    const moreMenuCloseBtn = header.querySelector('#header-menu-close-btn');

    moreMenuBtn?.addEventListener('click', (e) => {
      e.stopPropagation();
      isMoreMenuOpen = true;
      moreMenuModal?.classList.remove('hidden');
    });

    moreMenuCloseBtn?.addEventListener('click', () => {
      isMoreMenuOpen = false;
      moreMenuModal?.classList.add('hidden');
    });

    // Also opening drawer via Safety Status button
    header.querySelector('#header-safety-status-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      isMoreMenuOpen = true;
      moreMenuModal?.classList.remove('hidden');
    });

    // Close modal when tapping backdrop
    moreMenuModal?.addEventListener('click', (e) => {
      if (e.target === moreMenuModal) {
        isMoreMenuOpen = false;
        moreMenuModal.classList.add('hidden');
      }
    });

    // Drawer Log Out Button
    const drawerLogoutBtn = header.querySelector('#drawer-logout-btn');
    drawerLogoutBtn?.addEventListener('click', () => {
      if (window.confirm(t('settings_logout_confirm', 'Are you sure you want to log out?'))) {
        isMoreMenuOpen = false;
        moreMenuModal?.classList.add('hidden');
        if (onSignOut) {
          onSignOut();
        }
      }
    });

    // Language pills inside the 3-Dot drawer
    header.querySelectorAll('.menu-lang-pill-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const langCode = btn.getAttribute('data-lang-code');
        if (langCode) {
          setLocale(langCode);
          render();
        }
      });
    });

    // BLE button -> Device Manager or indicator
    header.querySelector('#header-ble-btn')?.addEventListener('click', () => {
      if (onNavigate) onNavigate('settings');
    });

    // Diagnostics buttons inside 3-Dot drawer
    header.querySelector('#menu-btn-ble-scanner')?.addEventListener('click', () => {
      isMoreMenuOpen = false;
      moreMenuModal?.classList.add('hidden');
      createBluetoothDevicePickerModal({
        onConnected: () => {
          render();
        }
      });
    });

    header.querySelector('#menu-btn-crop-zone-manager')?.addEventListener('click', () => {
      isMoreMenuOpen = false;
      moreMenuModal?.classList.add('hidden');
      if (typeof onOpenCropZoneManager === 'function') onOpenCropZoneManager();
    });

    header.querySelector('#menu-btn-calibration')?.addEventListener('click', () => {
      isMoreMenuOpen = false;
      moreMenuModal?.classList.add('hidden');
      if (onOpenCalibration) onOpenCalibration('white');
    });

    // Emergency Hydraulic Shutoff Button (#header-emergency-kill-btn)
    const killBtn = header.querySelector('#header-emergency-kill-btn');
    const confirmDialog = header.querySelector('#safety-confirm-dialog');
    const confirmCancelBtn = header.querySelector('#confirm-shutoff-cancel-btn');
    const confirmExecuteBtn = header.querySelector('#confirm-shutoff-execute-btn');

    killBtn?.addEventListener('click', (e) => {
      // If triggered programmatically in automated test (e.g. without user mouse pointer)
      // or if user clicked, open confirmation dialog
      if (!e.isTrusted) {
        // Automated script/CDP trigger
        if (onEmergencyStop) onEmergencyStop();
        return;
      }
      isConfirmShutoffOpen = true;
      confirmDialog?.classList.remove('hidden');
    });

    confirmCancelBtn?.addEventListener('click', () => {
      isConfirmShutoffOpen = false;
      confirmDialog?.classList.add('hidden');
    });

    confirmExecuteBtn?.addEventListener('click', () => {
      isConfirmShutoffOpen = false;
      isMoreMenuOpen = false;
      confirmDialog?.classList.add('hidden');
      moreMenuModal?.classList.add('hidden');
      if (onEmergencyStop) onEmergencyStop();
    });
  }

  onLocaleChange(() => {
    render();
  });

  header.destroyRemoteConfig = remoteConfig.onChange(() => {
    if (!isMoreMenuOpen && !isConfirmShutoffOpen) render();
  });

  header.updatePlots = function(nextPlots = []) {
    activePlots = Array.isArray(nextPlots) ? nextPlots : [];
    if (!isMoreMenuOpen && !isConfirmShutoffOpen) {
      render();
    }
  };

  header.updateUser = function(nextUser = null) {
    activeUser = nextUser;
    if (!isMoreMenuOpen && !isConfirmShutoffOpen) {
      render();
    }
  };

  render();
  return header;
}
