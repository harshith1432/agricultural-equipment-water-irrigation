/**
 * SettingsView Component
 * Clean, well-aligned, farmer-friendly Settings screen:
 *   1. Farmer Profile Header Card
 *   2. Profile Details Editor (Name, Grower ID, Email, Farm Name)
 *   3. Login & Password Security (Set password for Google Auth users so both Google & Email/Password login work, Change Password, Send Password Reset Email)
 *   4. Language Selection (Highlighted Kannada, Telugu, English quick pills + all languages dropdown)
 *   5. Location & Pipe Burst Safety
 *   6. Guide & Offline Cache
 *   7. Log Out
 */
import { icon } from '../utils/icons.js';
import { authService } from '../firebase/authService.js';
import { t, onLocaleChange, getLocale, setLocale, SUPPORTED_LOCALES } from '../utils/i18n.js';
import { setOnboardingCompleted } from './OnboardingCarousel.js';
import { irrigationControllerAdapter } from '../hardware/irrigationControllerAdapter.js';
import { locationService } from '../services/locationService.js';
import { escapeHtml } from '../utils/sanitizer.js';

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
  container.className = "settings-view w-full space-y-4 pb-36 sm:pb-40 text-slate-900 dark:text-slate-100 select-none overflow-x-hidden";

  // Persistent settings state
  let activeUser = currentUser;
  let minOpenValves = irrigationControllerAdapter.getMinOpenValves();
  let bannerMessage = null;
  let bannerType = 'success';
  let isUpdatingGPS = false;
  let isSavingProfile = false;
  let hasAutoSyncedOnView = false;

  // Password setup / reset state
  let isSavingPassword = false;
  let isSendingReset = false;
  let showPasswords = false;
  let passwordFeedback = null; // { type: 'success' | 'error' | 'warning', message: string }
  let currentPasswordDraft = '';
  let newPasswordDraft = '';
  let confirmPasswordDraft = '';

  function saveMinOpenValves(count) {
    const val = irrigationControllerAdapter.setMinOpenValves(count);
    minOpenValves = val;
    return val;
  }

  function getLocationOptOut() {
    try {
      return localStorage.getItem('agrispectra_location_opt_out') === 'true';
    } catch (e) {
      return false;
    }
  }

  function setLocationOptOut(value) {
    try {
      localStorage.setItem('agrispectra_location_opt_out', value ? 'true' : 'false');
    } catch (e) {}
  }

  function render() {
    const scrollParent = container.closest('main') || container.parentElement;
    const prevScroll = scrollParent ? scrollParent.scrollTop : 0;

    const user = activeUser || authService.getCurrentUser() || {
      displayName: t('grower', 'Grower'),
      email: "grower@agrispectra.io",
      role: t('role_farmer_label', 'Farmer'),
      isOffline: false
    };
    activeUser = user;

    const activeLocaleCode = getLocale();
    const location = locationService.getLocation();
    const isGPS = locationService.isGPSVerified();
    const isLocationOn = (location.permissionState === 'granted' || isGPS) && !getLocationOptOut();

    const providerStatus = typeof authService.getAuthProviderStatus === 'function'
      ? authService.getAuthProviderStatus(user)
      : { hasGoogle: false, hasPassword: false, isGoogleOnly: false, canUseBoth: false, email: user.email || '', isGuest: Boolean(user.isAnonymous) };

    const isGoogleOnly = providerStatus.isGoogleOnly || (!providerStatus.hasPassword && providerStatus.hasGoogle);
    const hasPassword = providerStatus.hasPassword;
    const canUseBoth = providerStatus.hasGoogle && providerStatus.hasPassword;

    // Auto-sync user profile to Cloud Database seamlessly upon viewing
    if (user && user.email && !user.isAnonymous && user.uid !== 'guest-offline-farmer' && !hasAutoSyncedOnView) {
      hasAutoSyncedOnView = true;
      authService.syncUserProfile(user, { preferFirestore: true }).then((synced) => {
        if (synced) {
          authService.syncProfileToBackend(synced).catch(() => {});
        }
      }).catch(() => {});
    }

    const featuredLocaleCodes = ['kn', 'te', 'en'];
    const featuredLocales = featuredLocaleCodes
      .map(code => SUPPORTED_LOCALES.find(l => l.code === code))
      .filter(Boolean);

    container.innerHTML = `
      <!-- 1. User Profile Header Card -->
      <div class="dark-surface bg-gradient-to-br from-[#0E5431] to-[#083820] text-white rounded-3xl p-5 shadow-lg border border-emerald-800/40 space-y-3">
        <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div class="flex items-center gap-3.5 min-w-0 flex-1">
            <div class="w-12 h-12 rounded-full bg-emerald-700/80 border-2 border-emerald-300/60 flex items-center justify-center font-black text-lg text-white shadow-inner flex-shrink-0">
              ${escapeHtml(String(user.displayName || 'G').charAt(0).toUpperCase())}
            </div>
            <div class="min-w-0 flex-1">
              <h2 class="text-base font-extrabold text-white tracking-tight leading-snug">${escapeHtml(String(user.displayName || t('grower', 'Grower')))}</h2>
              <span class="inline-flex items-center mt-1 px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-emerald-400/20 text-emerald-100 border border-emerald-300/40 whitespace-nowrap">
                ${escapeHtml(String(user.role || t('role_farmer_label', 'Farmer')))}
              </span>
            </div>
          </div>

          <div class="flex items-center gap-2 flex-wrap sm:flex-nowrap">
            <button
              type="button"
              id="settings-open-auth-btn"
              class="min-h-[40px] px-4 py-2 rounded-xl bg-white/15 hover:bg-white/25 border border-white/25 text-xs font-bold text-white transition cursor-pointer flex items-center justify-center active:scale-95 text-center"
            >
              ${t('menu_profile')}
            </button>
          </div>
        </div>

        <div class="pt-2 border-t border-emerald-700/40">
          <p class="text-xs sm:text-sm text-emerald-100 font-mono truncate">${escapeHtml(String(user.email || 'offline.guest@agrispectra.local'))}</p>
        </div>
      </div>

      <!-- Global Feedback Banner -->
      ${bannerMessage ? `
        <div class="p-3.5 rounded-2xl ${bannerType === 'error' ? 'bg-rose-50 dark:bg-rose-950/60 text-rose-900 dark:text-rose-200 border border-rose-300 dark:border-rose-800' : (bannerType === 'warning' ? 'bg-amber-50 dark:bg-amber-950/60 text-amber-900 dark:text-amber-200 border border-amber-300 dark:border-amber-800' : 'bg-emerald-50 dark:bg-emerald-950/60 text-[#0E5431] dark:text-emerald-200 border border-emerald-300 dark:border-emerald-800')} text-xs sm:text-sm font-semibold flex items-center justify-between gap-2">
          <span class="leading-snug">${escapeHtml(String(bannerMessage))}</span>
          <button type="button" id="dismiss-banner-btn" class="${bannerType === 'error' ? 'text-rose-700 dark:text-rose-300' : 'text-emerald-800 dark:text-emerald-300'} font-bold ml-2 shrink-0 px-2 py-1 cursor-pointer">✕</button>
        </div>
      ` : ''}

      <!-- 2. Language Selector (Highlighted Kannada, Telugu, English) -->
      <div class="bg-white dark:bg-slate-900 rounded-3xl p-4 sm:p-5 shadow-sm border border-emerald-900/10 dark:border-slate-800 space-y-3">
        <div class="flex items-center justify-between gap-2">
          <h3 class="text-sm font-extrabold text-slate-900 dark:text-white flex items-center gap-2">
            ${icon('globe', 'w-4 h-4 text-[#0E5431] dark:text-emerald-400 shrink-0')}
            <span>${t('audio_voice_language')}</span>
          </h3>
          <span class="text-xs font-semibold text-slate-600 dark:text-slate-300 shrink-0">${SUPPORTED_LOCALES.length} ${t('languages_label', 'Languages')}</span>
        </div>

        <!-- Featured Quick Language Pills: Kannada, Telugu, English -->
        <div class="grid grid-cols-3 gap-2">
          ${featuredLocales.map(loc => {
            const selected = loc.code === activeLocaleCode;
            return `
              <button
                type="button"
                data-quick-lang="${escapeHtml(loc.code)}"
                class="settings-quick-lang-btn min-h-[44px] px-2 py-2 rounded-2xl border-2 text-center transition cursor-pointer active:scale-95 ${
                  selected
                    ? 'bg-emerald-50 dark:bg-emerald-950/60 border-[#0E5431] dark:border-emerald-400 text-[#0E5431] dark:text-emerald-200 font-extrabold shadow-xs'
                    : 'bg-slate-50 dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-200 font-bold hover:border-emerald-300'
                }"
              >
                <span class="text-sm block leading-tight">${escapeHtml(loc.native)}</span>
              </button>
            `;
          }).join('')}
        </div>

        <select id="settings-language-select" class="w-full min-h-[46px] px-3.5 py-2.5 rounded-2xl bg-slate-50 dark:bg-slate-800 border border-slate-300 dark:border-slate-700 text-sm font-bold text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-emerald-500 cursor-pointer">
          ${SUPPORTED_LOCALES.map(loc => `
            <option value="${escapeHtml(String(loc.code))}" ${loc.code === activeLocaleCode ? 'selected' : ''}>
              ${escapeHtml(String(loc.native || loc.name))} (${escapeHtml(String(loc.name))})
            </option>
          `).join('')}
        </select>
      </div>

      <!-- 3. Login & Password Security (Google-to-Password Setup & Password Reset) -->
      <div id="password-security-section" class="bg-white dark:bg-slate-900 rounded-3xl p-4 sm:p-5 shadow-sm border border-emerald-900/10 dark:border-slate-800 space-y-3.5">
        <div class="flex items-start justify-between gap-2 pb-2.5 border-b border-slate-100 dark:border-slate-800 flex-wrap">
          <div class="flex items-center gap-2 min-w-0">
            <div class="w-9 h-9 rounded-xl bg-emerald-50 dark:bg-emerald-950/60 text-[#0E5431] dark:text-emerald-300 flex items-center justify-center shrink-0">
              ${icon('lock', 'w-4 h-4')}
            </div>
            <div>
              <h3 class="text-sm font-extrabold text-slate-900 dark:text-white leading-snug">
                ${t('settings_password_title', 'Login & Password')}
              </h3>
              <p class="text-xs font-medium text-slate-600 dark:text-slate-300 leading-snug">
                ${isGoogleOnly
                  ? t('settings_google_setup_sub', 'Add a password to also sign in with email & password')
                  : (canUseBoth
                      ? t('settings_both_methods_sub', 'You can sign in with Google or Email & Password')
                      : t('settings_password_change_sub', 'Update or reset your login password'))}
              </p>
            </div>
          </div>
        </div>

        <!-- Linked Sign-In Method Badges -->
        <div class="flex flex-wrap items-center gap-2">
          <span class="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold border ${
            providerStatus.hasGoogle
              ? 'bg-emerald-50 dark:bg-emerald-950/60 text-[#0E5431] dark:text-emerald-300 border-emerald-300 dark:border-emerald-800'
              : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700'
          }">
            <span class="w-2 h-2 rounded-full ${providerStatus.hasGoogle ? 'bg-emerald-500' : 'bg-slate-400'}"></span>
            <span>${providerStatus.hasGoogle ? t('settings_google_linked', 'Google: Linked') : t('settings_google_not_linked', 'Google: Not linked')}</span>
          </span>

          <span class="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-bold border ${
            hasPassword
              ? 'bg-emerald-50 dark:bg-emerald-950/60 text-[#0E5431] dark:text-emerald-300 border-emerald-300 dark:border-emerald-800'
              : 'bg-amber-50 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border-amber-300 dark:border-amber-800'
          }">
            <span class="w-2 h-2 rounded-full ${hasPassword ? 'bg-emerald-500' : 'bg-amber-500'}"></span>
            <span>${hasPassword ? t('settings_pwd_active', 'Password: Active') : t('settings_pwd_not_set', 'Password: Not set')}</span>
          </span>
        </div>

        ${isGoogleOnly ? `
          <div class="p-3 rounded-2xl bg-emerald-50/80 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-xs font-semibold text-emerald-950 dark:text-emerald-100 leading-relaxed">
            ${t('settings_google_both_hint', 'Signed in with Google. Set a password below so you can log in using either Google or Email & Password next time.')}
          </div>
        ` : ''}

        ${passwordFeedback ? `
          <div id="password-feedback-banner" class="p-3 rounded-2xl text-xs font-semibold leading-snug ${
            passwordFeedback.type === 'error'
              ? 'bg-rose-50 dark:bg-rose-950/60 text-rose-900 dark:text-rose-200 border border-rose-300 dark:border-rose-800'
              : (passwordFeedback.type === 'warning'
                  ? 'bg-amber-50 dark:bg-amber-950/60 text-amber-900 dark:text-amber-200 border border-amber-300 dark:border-amber-800'
                  : 'bg-emerald-50 dark:bg-emerald-950/60 text-[#0E5431] dark:text-emerald-200 border border-emerald-300 dark:border-emerald-800')
          }">
            ${escapeHtml(passwordFeedback.message)}
          </div>
        ` : ''}

        <div class="space-y-3 text-xs sm:text-sm">
          ${hasPassword ? `
            <div>
              <label for="settings-current-password-input" class="font-bold text-slate-800 dark:text-slate-200 block mb-1">
                ${t('settings_current_password', 'Current Password')}
              </label>
              <input
                type="${showPasswords ? 'text' : 'password'}"
                id="settings-current-password-input"
                autocomplete="current-password"
                value="${escapeHtml(currentPasswordDraft)}"
                placeholder="${escapeHtml(t('settings_current_password_ph', 'Enter current password'))}"
                class="w-full min-h-[44px] px-3.5 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white text-sm font-medium focus:outline-none focus:ring-2 focus:ring-emerald-500"
              />
            </div>
          ` : ''}

          <div>
            <label for="settings-new-password-input" class="font-bold text-slate-800 dark:text-slate-200 block mb-1">
              ${t('settings_new_password', 'New Password')}
            </label>
            <input
              type="${showPasswords ? 'text' : 'password'}"
              id="settings-new-password-input"
              autocomplete="new-password"
              minlength="6"
              value="${escapeHtml(newPasswordDraft)}"
              placeholder="${escapeHtml(t('settings_new_password_ph', 'Minimum 6 characters'))}"
              class="w-full min-h-[44px] px-3.5 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white text-sm font-medium focus:outline-none focus:ring-2 focus:ring-emerald-500"
            />
          </div>

          <div>
            <label for="settings-confirm-password-input" class="font-bold text-slate-800 dark:text-slate-200 block mb-1">
              ${t('settings_confirm_password', 'Confirm New Password')}
            </label>
            <input
              type="${showPasswords ? 'text' : 'password'}"
              id="settings-confirm-password-input"
              autocomplete="new-password"
              minlength="6"
              value="${escapeHtml(confirmPasswordDraft)}"
              placeholder="${escapeHtml(t('settings_confirm_password_ph', 'Re-enter new password'))}"
              class="w-full min-h-[44px] px-3.5 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white text-sm font-medium focus:outline-none focus:ring-2 focus:ring-emerald-500"
            />
          </div>

          <label class="inline-flex items-center gap-2 text-xs font-semibold text-slate-700 dark:text-slate-300 cursor-pointer">
            <input type="checkbox" id="settings-show-password-toggle" ${showPasswords ? 'checked' : ''} class="w-4 h-4 rounded text-emerald-600 focus:ring-emerald-500 border-slate-300 cursor-pointer" />
            <span>${t('settings_show_password', 'Show passwords')}</span>
          </label>

          <div class="grid grid-cols-1 gap-2.5 pt-1">
            <button
              type="button"
              id="btn-save-password"
              ${isSavingPassword ? 'disabled' : ''}
              class="w-full min-h-[46px] px-4 py-2.5 rounded-2xl bg-[#0E5431] hover:bg-[#083820] disabled:opacity-60 text-white text-sm font-extrabold shadow-sm transition active:scale-[0.98] cursor-pointer"
            >
              ${isSavingPassword
                ? t('saving_label', 'Saving...')
                : (hasPassword ? t('settings_btn_update_pwd', 'Update Password') : t('settings_btn_setup_pwd', 'Set Up Login Password'))}
            </button>

            <button
              type="button"
              id="btn-send-reset-email"
              ${isSendingReset ? 'disabled' : ''}
              class="w-full min-h-[44px] px-4 py-2.5 rounded-2xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 disabled:opacity-60 text-slate-800 dark:text-slate-100 border border-slate-300 dark:border-slate-700 text-xs sm:text-sm font-bold transition active:scale-[0.98] cursor-pointer"
            >
              ${isSendingReset
                ? t('processing_auth', 'Sending...')
                : t('settings_btn_reset_email', 'Send Password Reset Link to Email')}
            </button>
          </div>
        </div>
      </div>

      <!-- 4. Farmer Profile Details -->
      <div id="farmer-profile-section" class="bg-white dark:bg-slate-900 rounded-3xl p-4 sm:p-5 shadow-sm border border-emerald-900/10 dark:border-slate-800 space-y-3.5">
        <div class="flex items-center justify-between gap-2 pb-2.5 border-b border-slate-100 dark:border-slate-800 flex-wrap">
          <h3 class="text-sm font-extrabold text-slate-900 dark:text-white flex items-center gap-2 min-w-0">
            ${icon('user', 'w-4 h-4 text-[#0E5431] dark:text-emerald-400 shrink-0')}
            <span>${t('profile_details')}</span>
          </h3>
          <span class="px-2.5 py-0.5 rounded-full text-[11px] font-bold ${user.isOffline ? 'bg-amber-100 text-amber-900 dark:bg-amber-950/60 dark:text-amber-200' : 'bg-emerald-100 text-emerald-900 dark:bg-emerald-950/60 dark:text-emerald-200'} shrink-0 whitespace-nowrap flex items-center gap-1.5">
            <span class="w-2 h-2 rounded-full ${user.isOffline ? 'bg-amber-500' : 'bg-emerald-500'}"></span>
            <span>${user.isOffline ? t('status_offline_mode', 'Offline Mode') : t('status_cloud_synced', 'Synced')}</span>
          </span>
        </div>

        <div class="space-y-3 text-xs sm:text-sm">
          <div>
            <label for="profile-name-input" class="font-bold text-slate-800 dark:text-slate-200 block mb-1">${t('full_name_label', 'Full Name')}</label>
            <input
              type="text"
              id="profile-name-input"
              value="${escapeHtml(String(user.displayName || ''))}"
              class="w-full min-h-[44px] px-3.5 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white text-sm font-medium focus:outline-none focus:ring-2 focus:ring-emerald-500"
            />
          </div>

          <div>
            <label for="profile-grower-id-input" class="font-bold text-slate-800 dark:text-slate-200 block mb-1">${t('grower_id_label', 'Grower ID')}</label>
            <input
              type="text"
              id="profile-grower-id-input"
              value="${escapeHtml(user.uid ? ('GRW-' + String(user.uid).slice(0, 10).toUpperCase()) : '—')}"
              readonly
              title="${escapeHtml(String(t('grower_id_readonly_hint', 'System-assigned - not editable')))}"
              class="w-full min-h-[44px] px-3.5 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800/60 text-slate-600 dark:text-slate-300 text-sm font-mono font-medium cursor-not-allowed"
            />
          </div>

          <div>
            <label for="profile-email-input" class="font-bold text-slate-800 dark:text-slate-200 block mb-1">${t('work_email_label', 'Email Address')}</label>
            <input
              type="email"
              id="profile-email-input"
              value="${escapeHtml(String(user.email || ''))}"
              class="w-full min-h-[44px] px-3.5 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white text-sm font-medium focus:outline-none focus:ring-2 focus:ring-emerald-500"
            />
          </div>

          <div>
            <label for="profile-farm-input" class="font-bold text-slate-800 dark:text-slate-200 block mb-1">${t('farm_parcel_label', 'Farm Name')}</label>
            <input
              type="text"
              id="profile-farm-input"
              value="${escapeHtml(String(user.farmName || ''))}"
              placeholder="${escapeHtml(String(t('farm_parcel_placeholder', 'Not set yet')))}"
              class="w-full min-h-[44px] px-3.5 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white text-sm font-medium focus:outline-none focus:ring-2 focus:ring-emerald-500"
            />
          </div>

          <button
            type="button"
            id="save-profile-btn"
            ${isSavingProfile ? 'disabled' : ''}
            class="w-full min-h-[46px] py-2.5 rounded-2xl bg-[#0E5431] hover:bg-[#083820] disabled:opacity-60 text-white text-sm font-extrabold shadow-sm transition active:scale-[0.98] cursor-pointer"
          >
            ${isSavingProfile ? t('saving_label', 'Saving...') : t('save_changes')}
          </button>
        </div>
      </div>

      <!-- 5. Location Toggle -->
      <div class="bg-white dark:bg-slate-900 rounded-3xl p-4 sm:p-5 shadow-sm border border-emerald-900/10 dark:border-slate-800 flex items-center justify-between gap-3">
        <div class="flex items-center gap-3 min-w-0">
          <div class="w-10 h-10 rounded-xl bg-emerald-50 dark:bg-emerald-950/60 text-[#0E5431] dark:text-emerald-300 flex items-center justify-center shrink-0">
            ${icon('satellite', 'w-5 h-5')}
          </div>
          <div class="min-w-0">
            <h3 class="text-sm font-extrabold text-slate-900 dark:text-white">${t('location_title', 'Location')}</h3>
            <p class="text-xs font-medium text-slate-600 dark:text-slate-300 leading-snug">${t('location_desc', 'Used for local weather and watering advice')}</p>
          </div>
        </div>

        <button
          type="button"
          id="btn-toggle-location"
          class="min-h-[42px] px-4 py-2 rounded-full text-xs font-extrabold transition flex items-center gap-1.5 cursor-pointer shrink-0 ${
            isLocationOn
              ? 'bg-emerald-100 dark:bg-emerald-950/70 text-[#0E5431] dark:text-emerald-200 border border-emerald-400 dark:border-emerald-700'
              : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-slate-700 hover:bg-slate-200'
          }"
          ${isUpdatingGPS ? 'disabled' : ''}
        >
          ${isUpdatingGPS ? `
            <svg class="animate-spin w-4 h-4" fill="none" viewBox="0 0 24 24">
              <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle>
              <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
            </svg>
          ` : `<span>${isLocationOn ? t('status_active', 'ON') : t('status_off', 'OFF')}</span>`}
        </button>
      </div>

      <!-- 6. Pipe Burst Safety Interlock -->
      <div class="bg-white dark:bg-slate-900 rounded-3xl p-4 sm:p-5 shadow-sm border border-emerald-900/10 dark:border-slate-800 space-y-3">
        <div class="flex items-center justify-between gap-2 flex-wrap">
          <h3 class="text-sm font-extrabold text-slate-900 dark:text-white flex items-center gap-2">
            ${icon('shieldCheck', 'w-4 h-4 text-emerald-600 shrink-0')}
            <span>${t('min_valves_title')}</span>
          </h3>
          <span class="text-xs font-bold text-[#0E5431] dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/60 px-2.5 py-1 rounded-full border border-emerald-500/20">
            ${minOpenValves > 0 ? `${minOpenValves} ${t('valve_always_open')}` : t('manual_mode')}
          </span>
        </div>
        <p class="text-xs font-medium text-slate-600 dark:text-slate-300 leading-relaxed">${t('min_valves_desc')}</p>

        <div class="grid grid-cols-3 gap-2">
          ${[
            { count: 1, label: t('min_valves_opt_1'), sub: t('min_valves_sub_1') },
            { count: 2, label: t('min_valves_opt_2'), sub: t('min_valves_sub_2') },
            { count: 0, label: t('min_valves_opt_0'), sub: t('min_valves_sub_0') }
          ].map(opt => `
            <button
              type="button"
              data-min-valves="${opt.count}"
              class="min-valves-btn min-h-[64px] p-2.5 rounded-2xl border-2 text-center transition cursor-pointer flex flex-col items-center justify-center ${
                minOpenValves === opt.count
                  ? 'bg-emerald-50 dark:bg-emerald-950/60 border-emerald-600 text-[#0E5431] dark:text-emerald-200 font-bold shadow-xs'
                  : 'bg-slate-50 dark:bg-slate-800 border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 hover:bg-slate-100'
              }"
            >
              <span class="text-xs sm:text-sm font-extrabold">${opt.label}</span>
              <span class="text-[11px] font-medium text-slate-600 dark:text-slate-300 mt-0.5 leading-tight">${opt.sub}</span>
            </button>
          `).join('')}
        </div>
      </div>

      <!-- 7. Guide & Offline Cache -->
      <div class="bg-white dark:bg-slate-900 rounded-3xl p-4 sm:p-5 shadow-sm border border-emerald-900/10 dark:border-slate-800 space-y-3">
        <h3 class="text-sm font-extrabold text-slate-800 dark:text-slate-200">${t('offline_telemetry_cache')}</h3>

        <div class="grid grid-cols-2 gap-2.5">
          <button
            type="button"
            id="replay-onboard-btn"
            class="min-h-[44px] px-3 py-2 rounded-2xl bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-200 text-xs font-bold transition flex items-center justify-center gap-1.5 cursor-pointer text-center"
          >
            ${icon('helpCircle', 'w-4 h-4 text-slate-600 dark:text-slate-300 shrink-0')}
            <span>${t('replay_onboarding')}</span>
          </button>

          <button
            type="button"
            id="flush-cache-btn"
            class="min-h-[44px] px-3 py-2 rounded-2xl bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-200 text-xs font-bold transition flex items-center justify-center gap-1.5 cursor-pointer text-center"
          >
            ${icon('trash', 'w-4 h-4 text-slate-600 dark:text-slate-300 shrink-0')}
            <span>${t('clear_cache')}</span>
          </button>
        </div>
      </div>

      <!-- 8. Log Out Button -->
      <div class="pt-1">
        <button
          type="button"
          id="settings-logout-btn"
          class="w-full min-h-[50px] px-4 py-3 rounded-2xl bg-white dark:bg-slate-900 hover:bg-rose-50 dark:hover:bg-rose-950/40 text-rose-700 dark:text-rose-400 font-extrabold text-sm border-2 border-rose-200 dark:border-rose-900 shadow-sm flex items-center justify-center gap-2 transition duration-200 cursor-pointer active:scale-[0.98]"
        >
          ${icon('logOut', 'w-4 h-4 text-rose-600 dark:text-rose-400')}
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
    const user = activeUser || authService.getCurrentUser() || {
      displayName: t('grower', 'Grower'),
      email: "grower@agrispectra.io",
      role: t('role_farmer_label', 'Farmer'),
      farmName: ""
    };

    // Password input drafts preserved across re-renders (e.g., show password toggle)
    container.querySelector('#settings-current-password-input')?.addEventListener('input', (e) => {
      currentPasswordDraft = e.target.value;
    });
    container.querySelector('#settings-new-password-input')?.addEventListener('input', (e) => {
      newPasswordDraft = e.target.value;
    });
    container.querySelector('#settings-confirm-password-input')?.addEventListener('input', (e) => {
      confirmPasswordDraft = e.target.value;
    });

    // Show/hide password toggle
    container.querySelector('#settings-show-password-toggle')?.addEventListener('change', (e) => {
      showPasswords = Boolean(e.target.checked);
      render();
    });

    // Save / Setup Password (links password to Google accounts so both login methods work)
    container.querySelector('#btn-save-password')?.addEventListener('click', async () => {
      if (isSavingPassword) return;
      const currentPwd = container.querySelector('#settings-current-password-input')?.value || '';
      const newPwd = container.querySelector('#settings-new-password-input')?.value || '';
      const confirmPwd = container.querySelector('#settings-confirm-password-input')?.value || '';

      currentPasswordDraft = currentPwd;
      newPasswordDraft = newPwd;
      confirmPasswordDraft = confirmPwd;

      if (!newPwd || newPwd.length < 6) {
        passwordFeedback = {
          type: 'error',
          message: t('settings_pwd_min_err', 'Password must be at least 6 characters long.')
        };
        render();
        return;
      }

      if (newPwd !== confirmPwd) {
        passwordFeedback = {
          type: 'error',
          message: t('settings_pwd_mismatch_err', 'Passwords do not match. Please re-enter.')
        };
        render();
        return;
      }

      isSavingPassword = true;
      passwordFeedback = null;
      render();

      try {
        const res = await authService.setupOrUpdatePassword({
          newPassword: newPwd,
          currentPassword: currentPwd
        });
        if (res?.success) {
          currentPasswordDraft = '';
          newPasswordDraft = '';
          confirmPasswordDraft = '';
          activeUser = authService.getCurrentUser() || activeUser;
          passwordFeedback = {
            type: 'success',
            message: res.linked
              ? t('settings_pwd_linked_ok', 'Password set! You can now sign in with Google or Email & Password.')
              : (res.message || t('settings_pwd_updated_ok', 'Your login password has been updated.'))
          };
        } else {
          passwordFeedback = {
            type: res?.requiresRecentLogin ? 'warning' : 'error',
            message: res?.message || t('settings_pwd_update_fail', 'Could not update password. Try sending a reset email below.')
          };
        }
      } catch (err) {
        passwordFeedback = {
          type: 'error',
          message: err?.message || t('settings_pwd_update_fail', 'Could not update password.')
        };
      } finally {
        isSavingPassword = false;
        render();
      }
    });

    // Send Password Reset / Setup Link via Email
    container.querySelector('#btn-send-reset-email')?.addEventListener('click', async () => {
      if (isSendingReset) return;
      const email = (container.querySelector('#profile-email-input')?.value || user.email || '').trim();
      if (!email) {
        passwordFeedback = {
          type: 'error',
          message: t('settings_email_required_err', 'Please add your email address first.')
        };
        render();
        return;
      }

      isSendingReset = true;
      passwordFeedback = null;
      render();

      try {
        const res = await authService.sendPasswordReset(email);
        passwordFeedback = {
          type: res?.success ? 'success' : 'error',
          message: res?.success
            ? `${t('settings_reset_sent_ok', 'Password reset link sent to')} ${email}`
            : (res?.message || t('settings_pwd_update_fail', 'Could not send reset email.'))
        };
      } catch (err) {
        passwordFeedback = {
          type: 'error',
          message: err?.message || t('settings_pwd_update_fail', 'Could not send reset email.')
        };
      } finally {
        isSendingReset = false;
        render();
      }
    });

    // Save Profile Changes
    container.querySelector('#save-profile-btn')?.addEventListener('click', async () => {
      if (isSavingProfile) return;
      const name = container.querySelector('#profile-name-input')?.value?.trim() || '';
      const email = container.querySelector('#profile-email-input')?.value?.trim() || '';
      const farm = container.querySelector('#profile-farm-input')?.value?.trim() || '';

      if (!name) {
        bannerType = 'error';
        bannerMessage = t('settings_name_required_err', 'Please enter your full name before saving.');
        render();
        return;
      }

      activeUser = {
        ...user,
        displayName: name,
        email: email || user.email,
        farmName: farm
      };
      isSavingProfile = true;
      bannerMessage = null;
      render();

      try {
        let res;
        if (typeof authService.updateUserProfile === 'function') {
          res = await authService.updateUserProfile({
            displayName: name,
            email: email || user.email,
            farmName: farm
          });
        } else {
          const updated = {
            ...user,
            displayName: name,
            email: email || user.email,
            farmName: farm,
            isOffline: false
          };
          authService.currentUser = updated;
          res = { success: true, cloudSynced: true, user: updated };
        }

        if (res?.user) {
          activeUser = res.user;
        } else {
          activeUser = {
            ...user,
            displayName: name,
            email: email || user.email,
            farmName: farm
          };
        }

        if (res?.success && res?.cloudSynced !== false) {
          bannerType = 'success';
          bannerMessage = t('settings_profile_saved_ok', 'Profile updated and synced.');
        } else if (res?.success) {
          bannerType = 'warning';
          bannerMessage = res?.error
            ? `${t('settings_profile_saved_local', 'Saved on this device')}: ${res.error}`
            : t('settings_profile_saved_local', 'Saved on this device; waiting for cloud sync.');
        } else {
          bannerType = 'error';
          bannerMessage = res?.error || t('settings_profile_save_fail', 'Could not save profile changes.');
        }
      } catch (err) {
        bannerType = 'error';
        bannerMessage = err?.message || t('settings_profile_save_fail', 'Could not save profile changes.');
      } finally {
        isSavingProfile = false;
        render();
      }
    });

    // Jump to profile editor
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

    // Hydraulic pipe burst safety minimum open valves buttons
    container.querySelectorAll('.min-valves-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const count = Number(btn.getAttribute('data-min-valves'));
        saveMinOpenValves(count);
        bannerType = 'success';
        bannerMessage = `${t('min_valves_title')}: ${count > 0 ? `${count} ${t('valve_always_open')}` : t('manual_mode')}`;
        render();
      });
    });

    // Quick featured language pills (Kannada, Telugu, English)
    container.querySelectorAll('.settings-quick-lang-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const code = btn.getAttribute('data-quick-lang');
        if (code) {
          setLocale(code);
          bannerType = 'success';
          bannerMessage = t('settings_lang_updated', 'Language updated.');
          render();
        }
      });
    });

    // Full language dropdown
    container.querySelector('#settings-language-select')?.addEventListener('change', (e) => {
      const code = e.target.value;
      setLocale(code);
      bannerType = 'success';
      bannerMessage = t('settings_lang_updated', 'Language updated.');
      render();
    });

    // Replay Onboarding
    container.querySelector('#replay-onboard-btn')?.addEventListener('click', () => {
      setOnboardingCompleted(false);
      if (onReplayOnboarding) onReplayOnboarding();
    });

    // Flush cache
    container.querySelector('#flush-cache-btn')?.addEventListener('click', () => {
      if (window.confirm(t('settings_flush_confirm', 'Clear offline cached data? Unsaved local edits will be cleared.'))) {
        try {
          localStorage.removeItem('agrispectra_offline_mutation_queue');
          localStorage.removeItem('agrispectra_last_telemetry');
          bannerType = 'success';
          bannerMessage = t('settings_flush_ok', 'Offline cache cleared.');
          render();
        } catch (e) {
          bannerType = 'error';
          bannerMessage = e.message;
          render();
        }
      }
    });

    // Location Toggle
    container.querySelector('#btn-toggle-location')?.addEventListener('click', async () => {
      const currentlyOn = (locationService.getLocation().permissionState === 'granted' || locationService.isGPSVerified()) && !getLocationOptOut();

      if (currentlyOn) {
        setLocationOptOut(true);
        bannerType = 'success';
        bannerMessage = t('settings_location_off_ok', 'Location turned off.');
        render();
        return;
      }

      setLocationOptOut(false);
      isUpdatingGPS = true;
      render();
      try {
        const res = await locationService.requestLocationPermission({ silent: false });
        bannerType = res.success ? 'success' : 'warning';
        bannerMessage = res.success ? t('settings_location_on_ok', 'Location turned on.') : `${t('location_title', 'Location')}: ${res.error || 'Permission denied'}`;
      } catch (err) {
        bannerType = 'error';
        bannerMessage = `${t('location_title', 'Location')}: ${err.message}`;
      } finally {
        isUpdatingGPS = false;
        render();
      }
    });

    // Log Out
    container.querySelector('#settings-logout-btn')?.addEventListener('click', async () => {
      if (window.confirm(t('settings_logout_confirm', 'Are you sure you want to log out?'))) {
        await authService.signOut();
        if (onSignOut) onSignOut();
        else if (onOpenAuthModal) onOpenAuthModal();
      }
    });
  }

  locationService.on('locationUpdated', () => render());
  onLocaleChange(() => render());

  container.updateUser = (nextUser) => {
    activeUser = nextUser || authService.getCurrentUser();
    render();
  };

  render();
  return container;
}
