/**
 * Module 0 Dashboard: Home (Farmer-First Clean View)
 * Intentionally minimal, high-contrast, and ultra-intuitive:
 *   1. Clear Live Temperature Display Card (temperature, weather condition, high/low, location refresh)
 *   2. Direct Controls Grid with Big, Easy-to-Tap Buttons (Water Control, Soil Check, Leaf Scan, Weather, Smart Advice, Settings)
 * Zero content overload, zero jargon, 100% localized across all supported languages.
 */

import { icon } from '../../utils/icons.js';
import { t, onLocaleChange } from '../../utils/i18n.js';
import { escapeHtml } from '../../utils/sanitizer.js';
import { irrigationControllerAdapter, VALVE_STATES } from '../../hardware/irrigationControllerAdapter.js';
import { locationService } from '../../services/locationService.js';
import { openGPSPermissionModal } from '../GPSPermissionModal.js';

export function createFieldOverviewDashboard({
  plots = [],
  selectedPlotId = 'plot-1',
  onSelectPlot,
  onNavigateTab,
  onActuateValve,
  onSynergyAction,
  onOpenCropZoneManager,
  actionRecommendations = [],
  telemetryMetrics = {}
}) {
  const container = document.createElement('div');
  container.className = "field-overview-dashboard w-full space-y-5 pb-32 text-slate-900 dark:text-slate-100 select-none overflow-x-hidden";

  let isRefreshingLocation = false;
  let isDestroyed = false;

  function render() {
    if (isDestroyed) return;
    try {
      const scrollParent = container.closest('main') || container.parentElement;
      const prevScroll = scrollParent ? scrollParent.scrollTop : 0;

      const valves = irrigationControllerAdapter.getAllValves ? irrigationControllerAdapter.getAllValves() : [];
      const openValvesCount = valves.filter(v => v.state === VALVE_STATES.OPEN).length;
      const pendingAiCount = Array.isArray(actionRecommendations)
        ? actionRecommendations.filter(r => r && r.status === 'PENDING').length
        : 0;

      const location = locationService.getLocation();
      const weather = locationService.getWeather();
      const isGPS = locationService.isGPSVerified();

      const rawTemp = weather?.temperatureC ?? weather?.temp;
      const rawHigh = weather?.tempMaxC ?? weather?.tempHigh;
      const rawLow = weather?.tempMinC ?? weather?.tempLow;
      const tempVal = Number.isFinite(Number(rawTemp)) ? Math.round(Number(rawTemp)) : '--';
      const tempHigh = Number.isFinite(Number(rawHigh)) ? Math.round(Number(rawHigh)) : '--';
      const tempLow = Number.isFinite(Number(rawLow)) ? Math.round(Number(rawLow)) : '--';
      const rawCond = String(weather?.conditionText || weather?.condition || 'Clear Sky');
      const condKeyMap = {
        'Clear Sky': 'cond_clear_sky',
        'Mainly Clear': 'cond_mainly_clear',
        'Partly Cloudy': 'cond_partly_cloudy',
        'Overcast': 'cond_overcast',
        'Fog': 'cond_fog',
        'Drizzle': 'cond_drizzle',
        'Rain': 'cond_rain',
        'Showers': 'cond_showers',
        'Thunderstorm': 'cond_thunderstorm'
      };
      const condKey = weather?.conditionKey || condKeyMap[rawCond] || 'cond_clear_sky';
      const condText = t(condKey, rawCond);
      const weatherCode = Number(weather?.weatherCode ?? 0);
      const weatherIconName = weatherCode >= 51 ? 'droplet' : 'sun';
      const locationLabel = (location?.city && !String(location.city).includes('0.00'))
        ? `${location.city}${location.region ? `, ${location.region}` : ''}`
        : t('home_tap_location', 'Tap to detect location');

      const waterActive = openValvesCount > 0;

      container.innerHTML = `
        <!-- 1. HERO TEMPERATURE DISPLAY CARD -->
        <section
          id="home-temperature-card"
          aria-label="${escapeHtml(t('home_temperature_label', 'Current Temperature'))}"
          class="dark-surface relative overflow-hidden rounded-[28px] bg-gradient-to-br from-[#0E5431] via-[#136A3E] to-[#083820] text-white p-5 sm:p-6 shadow-lg shadow-emerald-950/20 border border-emerald-700/40"
        >
          <!-- Subtle decorative sun/leaf rings -->
          <div class="pointer-events-none absolute -top-12 -right-12 w-44 h-44 rounded-full bg-white/10"></div>
          <div class="pointer-events-none absolute -bottom-16 -left-10 w-40 h-40 rounded-full bg-emerald-400/10"></div>

          <div class="relative z-10 space-y-5">
            <!-- Top Bar: Location Pill + GPS Refresh -->
            <div class="flex items-center justify-between gap-2">
              <button
                type="button"
                id="btn-refresh-location-pill"
                class="inline-flex items-center gap-2 min-h-[38px] px-3.5 py-1.5 rounded-full bg-white/15 hover:bg-white/25 active:scale-95 border border-white/20 text-white text-xs sm:text-sm font-bold transition cursor-pointer min-w-0 max-w-[82%]"
                title="${escapeHtml(t('tap_detect_gps', 'Tap to refresh location'))}"
              >
                ${icon('mapPin', 'w-4 h-4 text-emerald-200 shrink-0')}
                <span class="truncate text-white">${escapeHtml(locationLabel)}</span>
                ${isGPS ? `<span class="w-2 h-2 rounded-full bg-emerald-300 shrink-0" aria-hidden="true"></span>` : ''}
              </button>

              <button
                type="button"
                id="btn-refresh-gps"
                class="w-10 h-10 rounded-full bg-white/15 hover:bg-white/25 active:scale-95 border border-white/20 text-white flex items-center justify-center transition cursor-pointer shrink-0 ${isRefreshingLocation ? 'animate-spin' : ''}"
                title="${escapeHtml(t('tap_detect_gps', 'Tap to refresh location'))}"
                aria-label="${escapeHtml(t('tap_detect_gps', 'Refresh Location'))}"
              >
                ${icon('refresh', 'w-4 h-4 text-white')}
              </button>
            </div>

            <!-- Main Temperature Readout -->
            <div class="flex items-center justify-between gap-4">
              <div class="min-w-0">
                <div class="text-xs sm:text-sm font-bold uppercase tracking-wider text-emerald-100 mb-1">
                  ${t('home_temperature_label', 'Field Temperature')}
                </div>
                <div class="flex items-baseline gap-1">
                  <span id="home-temp-value" class="text-6xl sm:text-7xl font-black tracking-tighter leading-none text-white">
                    ${tempVal}°
                  </span>
                  <span class="text-2xl sm:text-3xl font-extrabold text-emerald-200">C</span>
                </div>
              </div>

              <div class="flex flex-col items-end text-right shrink-0">
                <div class="w-16 h-16 rounded-2xl bg-white/15 border border-white/20 flex items-center justify-center shadow-inner mb-2">
                  ${icon(weatherIconName, 'w-9 h-9 text-amber-300')}
                </div>
                <div class="text-sm sm:text-base font-extrabold text-white leading-snug max-w-[150px]">
                  ${escapeHtml(condText)}
                </div>
                <div class="mt-1 inline-flex items-center gap-2 text-xs sm:text-sm font-bold text-emerald-100">
                  <span>${t('home_temp_high', 'High')}: ${tempHigh}°</span>
                  <span aria-hidden="true">•</span>
                  <span>${t('home_temp_low', 'Low')}: ${tempLow}°</span>
                </div>
              </div>
            </div>
          </div>
        </section>

        <!-- 2. DIRECT CONTROLS — BIG FARMER-FRIENDLY BUTTONS -->
        <section id="home-direct-controls" aria-label="${escapeHtml(t('home_direct_controls', 'Direct Controls'))}" class="space-y-3">
          <h2 class="text-sm sm:text-base font-extrabold text-slate-800 dark:text-slate-100 px-1 tracking-tight">
            ${t('home_direct_controls', 'Direct Controls')}
          </h2>

          <div class="grid grid-cols-2 gap-3.5">
            <!-- Control 1: Water / Drip Control -->
            <button
              type="button"
              data-target-tab="irrigation"
              class="cat-module-btn group w-full min-h-[126px] p-4 rounded-3xl text-left flex flex-col justify-between transition-all duration-150 active:scale-[0.97] cursor-pointer shadow-sm border-2 ${
                waterActive
                  ? 'bg-emerald-50 dark:bg-emerald-950/60 border-emerald-500 shadow-emerald-900/10'
                  : 'bg-white dark:bg-slate-900 border-emerald-900/10 dark:border-slate-700 hover:border-emerald-400'
              }"
            >
              <div class="flex items-start justify-between gap-2 w-full">
                <div class="w-12 h-12 rounded-2xl flex items-center justify-center shrink-0 shadow-xs ${
                  waterActive
                    ? 'bg-[#0E5431] text-white'
                    : 'bg-emerald-100 dark:bg-emerald-900/60 text-[#0E5431] dark:text-emerald-300'
                }">
                  ${icon('droplet', 'w-7 h-7')}
                </div>
                ${waterActive ? `
                  <span class="inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-extrabold bg-[#0E5431] text-white shadow-xs shrink-0">
                    <span class="w-2 h-2 rounded-full bg-emerald-300 animate-pulse"></span>
                    <span>${openValvesCount} ${t('status_active', 'ON')}</span>
                  </span>
                ` : `
                  <span class="inline-flex items-center px-2.5 py-1 rounded-full text-xs font-bold bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 shrink-0">
                    ${t('status_off', 'OFF')}
                  </span>
                `}
              </div>
              <div class="mt-3">
                <div class="text-[15px] sm:text-base font-extrabold text-slate-900 dark:text-white leading-snug">
                  ${t('home_ctrl_water', 'Water Control')}
                </div>
                <div class="text-xs font-semibold text-slate-600 dark:text-slate-300 mt-0.5 leading-snug">
                  ${t('home_ctrl_water_sub', 'Open or close valves')}
                </div>
              </div>
            </button>

            <!-- Control 2: Soil Check -->
            <button
              type="button"
              data-target-tab="soil"
              class="cat-module-btn group w-full min-h-[126px] p-4 rounded-3xl bg-white dark:bg-slate-900 border-2 border-emerald-900/10 dark:border-slate-700 hover:border-amber-400 text-left flex flex-col justify-between transition-all duration-150 active:scale-[0.97] cursor-pointer shadow-sm"
            >
              <div class="w-12 h-12 rounded-2xl bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-300 flex items-center justify-center shrink-0">
                ${icon('soil', 'w-7 h-7')}
              </div>
              <div class="mt-3">
                <div class="text-[15px] sm:text-base font-extrabold text-slate-900 dark:text-white leading-snug">
                  ${t('home_ctrl_soil', 'Soil Check')}
                </div>
                <div class="text-xs font-semibold text-slate-600 dark:text-slate-300 mt-0.5 leading-snug">
                  ${t('home_ctrl_soil_sub', 'Moisture & nutrients')}
                </div>
              </div>
            </button>

            <!-- Control 3: Leaf Scan -->
            <button
              type="button"
              data-target-tab="spectroscopy"
              class="cat-module-btn group w-full min-h-[126px] p-4 rounded-3xl bg-white dark:bg-slate-900 border-2 border-emerald-900/10 dark:border-slate-700 hover:border-teal-400 text-left flex flex-col justify-between transition-all duration-150 active:scale-[0.97] cursor-pointer shadow-sm"
            >
              <div class="w-12 h-12 rounded-2xl bg-teal-100 dark:bg-teal-900/50 text-teal-800 dark:text-teal-300 flex items-center justify-center shrink-0">
                ${icon('spectroscopy', 'w-7 h-7')}
              </div>
              <div class="mt-3">
                <div class="text-[15px] sm:text-base font-extrabold text-slate-900 dark:text-white leading-snug">
                  ${t('home_ctrl_leaf', 'Leaf Scan')}
                </div>
                <div class="text-xs font-semibold text-slate-600 dark:text-slate-300 mt-0.5 leading-snug">
                  ${t('home_ctrl_leaf_sub', 'Check crop health')}
                </div>
              </div>
            </button>

            <!-- Control 4: Weather & Humidity -->
            <button
              type="button"
              data-target-tab="environment"
              class="cat-module-btn group w-full min-h-[126px] p-4 rounded-3xl bg-white dark:bg-slate-900 border-2 border-emerald-900/10 dark:border-slate-700 hover:border-sky-400 text-left flex flex-col justify-between transition-all duration-150 active:scale-[0.97] cursor-pointer shadow-sm"
            >
              <div class="w-12 h-12 rounded-2xl bg-sky-100 dark:bg-sky-900/50 text-sky-700 dark:text-sky-300 flex items-center justify-center shrink-0">
                ${icon('sun', 'w-7 h-7')}
              </div>
              <div class="mt-3">
                <div class="text-[15px] sm:text-base font-extrabold text-slate-900 dark:text-white leading-snug">
                  ${t('home_ctrl_weather', 'Weather')}
                </div>
                <div class="text-xs font-semibold text-slate-600 dark:text-slate-300 mt-0.5 leading-snug">
                  ${t('home_ctrl_weather_sub', 'Humidity & climate')}
                </div>
              </div>
            </button>

            <!-- Control 5: Smart Advice (AI) -->
            <button
              type="button"
              data-target-tab="synergy"
              class="cat-module-btn group w-full min-h-[126px] p-4 rounded-3xl bg-white dark:bg-slate-900 border-2 border-emerald-900/10 dark:border-slate-700 hover:border-indigo-400 text-left flex flex-col justify-between transition-all duration-150 active:scale-[0.97] cursor-pointer shadow-sm"
            >
              <div class="flex items-start justify-between gap-2 w-full">
                <div class="w-12 h-12 rounded-2xl bg-indigo-100 dark:bg-indigo-900/50 text-indigo-700 dark:text-indigo-300 flex items-center justify-center shrink-0">
                  ${icon('synergy', 'w-7 h-7')}
                </div>
                ${pendingAiCount > 0 ? `
                  <span class="inline-flex items-center px-2.5 py-1 rounded-full text-xs font-extrabold bg-amber-500 text-slate-950 shrink-0">
                    ${pendingAiCount > 9 ? '9+' : pendingAiCount}
                  </span>
                ` : ''}
              </div>
              <div class="mt-3">
                <div class="text-[15px] sm:text-base font-extrabold text-slate-900 dark:text-white leading-snug">
                  ${t('home_ctrl_ai', 'Smart Advice')}
                </div>
                <div class="text-xs font-semibold text-slate-600 dark:text-slate-300 mt-0.5 leading-snug">
                  ${t('home_ctrl_ai_sub', 'Farm tips & alerts')}
                </div>
              </div>
            </button>

            <!-- Control 6: Settings -->
            <button
              type="button"
              data-target-tab="settings"
              class="cat-module-btn group w-full min-h-[126px] p-4 rounded-3xl bg-white dark:bg-slate-900 border-2 border-emerald-900/10 dark:border-slate-700 hover:border-emerald-400 text-left flex flex-col justify-between transition-all duration-150 active:scale-[0.97] cursor-pointer shadow-sm"
            >
              <div class="w-12 h-12 rounded-2xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 flex items-center justify-center shrink-0">
                ${icon('settings', 'w-7 h-7')}
              </div>
              <div class="mt-3">
                <div class="text-[15px] sm:text-base font-extrabold text-slate-900 dark:text-white leading-snug">
                  ${t('nav_settings', 'Settings')}
                </div>
                <div class="text-xs font-semibold text-slate-600 dark:text-slate-300 mt-0.5 leading-snug">
                  ${t('home_ctrl_settings_sub', 'Language & password')}
                </div>
              </div>
            </button>
          </div>
        </section>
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
    } catch (renderErr) {
      console.error('[FieldOverviewDashboard] Render error:', renderErr);
      container.innerHTML = `
        <div class="bg-white dark:bg-slate-900 rounded-3xl p-6 shadow-sm border border-emerald-900/10 text-center space-y-3">
          <p class="text-sm font-bold text-slate-900 dark:text-white">${t('home_temperature_label', 'Field Temperature')}</p>
          <button type="button" id="btn-home-reload" class="px-5 py-3 rounded-2xl bg-[#0E5431] text-white text-sm font-bold cursor-pointer">
            ${t('retry', 'Retry')}
          </button>
        </div>
      `;
      container.querySelector('#btn-home-reload')?.addEventListener('click', () => render());
    }
  }

  function triggerLocationRefresh() {
    if (isRefreshingLocation) return;
    isRefreshingLocation = true;
    render();
    const req = typeof locationService.requestLocationPermission === 'function'
      ? locationService.requestLocationPermission({ silent: false })
      : (typeof locationService.refreshWeather === 'function' ? locationService.refreshWeather() : Promise.resolve());
    Promise.resolve(req).finally(() => {
      isRefreshingLocation = false;
      render();
    });
  }

  function attachEvents() {
    container.querySelector('#btn-refresh-gps')?.addEventListener('click', (e) => {
      e.stopPropagation();
      triggerLocationRefresh();
    });

    container.querySelector('#btn-refresh-location-pill')?.addEventListener('click', (e) => {
      e.stopPropagation();
      triggerLocationRefresh();
    });

    container.querySelectorAll('.cat-module-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const target = btn.getAttribute('data-target-tab');
        if (target && onNavigateTab) {
          onNavigateTab(target);
        }
      });
    });
  }

  // Non-destructive telemetry hook kept for compatibility with NativeMobileAppView
  container.updateTelemetry = function() {};

  // Subscribe to live location, weather, and locale updates
  const unsubLocation = locationService.on('locationUpdated', () => render());
  const unsubWeather = locationService.on('weatherUpdated', () => render());
  const unsubLocale = onLocaleChange(() => render());

  container.destroy = function() {
    isDestroyed = true;
    try { if (typeof unsubLocation === 'function') unsubLocation(); } catch (e) {}
    try { if (typeof unsubWeather === 'function') unsubWeather(); } catch (e) {}
    try { if (typeof unsubLocale === 'function') unsubLocale(); } catch (e) {}
  };

  render();

  if (!locationService.hasPrompted() && !locationService.isGPSVerified()) {
    setTimeout(() => {
      if (!isDestroyed && !locationService.hasPrompted() && !locationService.isGPSVerified()) {
        openGPSPermissionModal({
          onResolved: () => render(),
          onDismiss: () => render()
        });
      }
    }, 1500);
  }

  return container;
}
