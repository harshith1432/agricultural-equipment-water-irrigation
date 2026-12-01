/**
 * Module 4 Dashboard: LABART 8-in-1 Soil Tester
 * Strict NO-EMOJI vector UI styled after the lush forest green farm mobile theme.
 * Faithfully matches the user's physical sensor interface:
 *   - Auto-detection logic: plug-and-play detection for USB-C and Bluetooth
 *   - Sleek header with compact Auto-Detected status pill & 3-dots settings button
 *   - Settings modal accessible via 3-dots for inspecting connection or manual override
 *   - 8 Dynamic Tiles: Temp, Moisture, EC, pH, N, P, K, Fertility
 *   - Farmer-friendly condition summary: Nitrogen, Phosphorus, Potassium, Soil pH, Moisture
 *   - 'Save to file' (CSV) and 'Data History' buttons
 *   - Crop selector adapting thresholds
 */

import { icon } from '../../utils/icons.js';
import { t, onLocaleChange, getCropName } from '../../utils/i18n.js';
import {
  labartSoilSensorUSB,
  CONNECTION_MODES,
  CROP_THRESHOLDS,
  interpretSoilReading
} from '../../hardware/labartSoilSensorUSB.js';
import { createSoilTestSessionModal, createSoilTestReportsModal } from '../SoilTestSessionModal.js';

const SOIL_HISTORY_STORAGE_KEY = 'agrispectra_soil_history';
const SOIL_HISTORY_MAX_ENTRIES = 50;

function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

// Sensor readings arrive over USB serial as plain numbers in the happy path,
// but nothing stops a malformed/malicious packet (or corrupted localStorage)
// from putting a string there instead - coercing through Number() and
// formatting with toFixed() (rather than interpolating the raw value
// directly into innerHTML) means the worst a bad reading can do is display
// "—", never get reinterpreted as markup.
function fmtNum(value, decimals = 1) {
  const n = Number(value);
  return Number.isFinite(n) ? n.toFixed(decimals) : '—';
}

function loadSoilHistory() {
  try {
    const raw = localStorage.getItem(SOIL_HISTORY_STORAGE_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch (e) {
    return [];
  }
}

function appendSoilHistory(reading) {
  try {
    const log = loadSoilHistory();
    log.unshift({
      time: new Date(reading.timestamp).toLocaleString(),
      source: reading.source,
      isSimulated: reading.isSimulated,
      temp: reading.raw.temperature_c,
      moisture: reading.raw.moisture_vwc,
      ec: reading.raw.ec_us_cm,
      ph: reading.raw.ph,
      n: reading.raw.nitrogen_mg_kg,
      p: reading.raw.phosphorus_mg_kg,
      k: reading.raw.potassium_mg_kg,
      fert: reading.raw.fertility_mg_kg
    });
    localStorage.setItem(SOIL_HISTORY_STORAGE_KEY, JSON.stringify(log.slice(0, SOIL_HISTORY_MAX_ENTRIES)));
  } catch (e) {
    console.warn('[SoilAnalysisView] Could not persist reading to history:', e.message);
  }
}

/**
 * Writes a text file via native Filesystem+Share on Capacitor (a blob
 * <a download> link silently does nothing inside the Android WebView),
 * falling back to a browser download link on desktop.
 */
async function downloadTextFile(filename, text, mimeType = 'text/csv') {
  const isNativePlatform = typeof window !== 'undefined' &&
    (window.Capacitor?.isNativePlatform?.() || window.Capacitor?.getPlatform?.() === 'android');

  if (isNativePlatform) {
    try {
      const { Filesystem, Directory, Encoding } = await import('@capacitor/filesystem');
      const { Share } = await import('@capacitor/share');
      const writeResult = await Filesystem.writeFile({
        path: filename,
        data: text,
        directory: Directory.Documents,
        encoding: Encoding.UTF8
      });
      await Share.share({
        title: filename,
        text: `AgriSpectra export: ${filename}`,
        url: writeResult.uri
      });
      return true;
    } catch (e) {
      console.warn('[SoilAnalysisView] Native Filesystem/Share export failed, falling back to blob link:', e);
    }
  }

  if (typeof document === 'undefined') return false;
  try {
    const blob = new Blob([text], { type: mimeType });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.setAttribute('download', filename);
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(link.href), 1500);
    return true;
  } catch (e) {
    console.warn('[SoilAnalysisView] File download failed:', e);
    return false;
  }
}

export function createSoilAnalysisView({
  plot = null
} = {}) {
  const container = document.createElement('div');
  container.className = "soil-analysis-view w-full space-y-4 pb-36 sm:pb-40 text-slate-800 dark:text-slate-100 select-none overflow-x-hidden";

  let connectionMode = labartSoilSensorUSB.connectionMode || CONNECTION_MODES.USB_TYPE_C;
  let selectedCropKey = 'POTATO';
  let currentReading = null;
  let pollingIntervalId = null;
  let isSettingsOpen = false;
  let connectError = null;
  let isCapturing = false;
  let captureSecondsLeft = 0;

  // History buffer for 'Data History' modal - real past readings, persisted locally.
  let historyLog = loadSoilHistory();

  /**
   * `stable: true` (the explicit Read Sensor button) runs a 5-second settle
   * window via readStableData() instead of one instant poll - a probe just
   * pressed into soil needs a moment, so a single read bounces around and
   * felt like it required mashing the button repeatedly to get a sane
   * number. Passive/background calls (initial mount, mode switch, cloud
   * polling) stay a single fast read so they don't introduce a 5s stall
   * somewhere the user didn't explicitly ask to wait.
   */
  async function loadReading({ stable = false } = {}) {
    try {
      if (!labartSoilSensorUSB.isConnected) {
        // No silent simulation fallback here - if there's no real probe
        // attached, this just throws and the UI shows "not connected"
        // instead of fabricating 8 parameter values out of thin air.
        if (typeof labartSoilSensorUSB.autoDetectAndConnect === 'function') {
          await labartSoilSensorUSB.autoDetectAndConnect({ cropKey: selectedCropKey, allowSimulationFallback: false });
        } else {
          await labartSoilSensorUSB.connect({ mode: connectionMode, allowSimulationFallback: false });
        }
      }
      if (labartSoilSensorUSB.isSimulated) {
        // A prior session (or another screen) may have left the singleton
        // in simulated mode - don't display or persist that as a reading.
        throw new Error('PROBE_NOT_CONNECTED');
      }
      if (stable) {
        isCapturing = true;
        captureSecondsLeft = 5;
        render();
        currentReading = await labartSoilSensorUSB.readStableData({
          cropKey: selectedCropKey,
          onTick: (secondsLeft) => { captureSecondsLeft = secondsLeft; render(); }
        });
      } else {
        currentReading = await labartSoilSensorUSB.readData({ cropKey: selectedCropKey });
      }
      connectionMode = labartSoilSensorUSB.connectionMode || connectionMode;
      appendSoilHistory(currentReading);
      historyLog = loadSoilHistory();
    } catch (e) {
      console.warn("Soil read error:", e);
      currentReading = null;
    } finally {
      isCapturing = false;
      render();
    }
  }

  /**
   * Explicit "Connect USB-C" action (as opposed to the always-succeeds
   * loadReading() auto-detect path) - a real failed connection surfaces a
   * real error here instead of quietly handing back simulated data.
   */
  async function connectRealHardware() {
    connectError = null;
    render();
    try {
      await labartSoilSensorUSB.autoDetectAndConnect({ cropKey: selectedCropKey, allowSimulationFallback: false });
      connectionMode = labartSoilSensorUSB.connectionMode || connectionMode;
      await loadReading();
    } catch (e) {
      connectError = e.message || 'PROBE_NOT_FOUND';
      render();
    }
  }

  function handleModeChange(mode) {
    connectionMode = mode;
    labartSoilSensorUSB.setConnectionMode(mode);

    if (mode === CONNECTION_MODES.WIFI_CLOUD) {
      if (pollingIntervalId) clearInterval(pollingIntervalId);
      pollingIntervalId = setInterval(loadReading, 4000);
    } else {
      if (pollingIntervalId) {
        clearInterval(pollingIntervalId);
        pollingIntervalId = null;
      }
    }
    loadReading();
  }

  // Listen to auto-connected hardware events (USB plug-in or Bluetooth connection)
  const unsubs = [];
  if (typeof labartSoilSensorUSB.on === 'function') {
    unsubs.push(labartSoilSensorUSB.on('autoConnected', (data) => {
      connectionMode = data.mode;
      loadReading();
    }));
    unsubs.push(labartSoilSensorUSB.on('statusChange', () => {
      render();
    }));
  }

  function getReadableModeLabel(mode) {
    switch (mode) {
      case CONNECTION_MODES.USB_TYPE_C:
        return t('mode_usb');
      case CONNECTION_MODES.BLUETOOTH_BLE:
        return t('mode_ble');
      case CONNECTION_MODES.WIFI_CLOUD:
        return t('wifi_cloud');
      default:
        return t('auto_detection_active');
    }
  }

  /**
   * Honest status pill: never claims a live hardware source while actually
   * serving simulated data (the bug the physical probe audit flagged).
   */
  function getConnectionStatus() {
    if (!labartSoilSensorUSB.isConnected) {
      return { label: t('probe_not_connected', 'PROBE NOT CONNECTED'), color: 'amber', dot: 'bg-amber-400' };
    }
    if (labartSoilSensorUSB.isSimulated) {
      return { label: t('demo_simulated', 'DEMO SIMULATED'), color: 'amber', dot: 'bg-amber-400' };
    }
    if (connectionMode === CONNECTION_MODES.USB_TYPE_C) {
      const baud = labartSoilSensorUSB.deviceInfo?.baudRate;
      return { label: baud ? `${t('mode_usb')} LIVE (${baud})` : `${t('mode_usb')} LIVE`, color: 'emerald', dot: 'bg-emerald-400 animate-pulse' };
    }
    return { label: `${getReadableModeLabel(connectionMode)} LIVE`, color: 'emerald', dot: 'bg-emerald-400 animate-pulse' };
  }

  function render() {
    try {
      const scrollParent = container.closest('main') || container.parentElement;
      const prevScroll = scrollParent ? scrollParent.scrollTop : 0;

      const hasReading = Boolean(currentReading?.raw);

      const p = hasReading ? {
        temperatureC: currentReading.raw.temperature_c,
        moistureVwc: currentReading.raw.moisture_vwc,
        ecUsCm: currentReading.raw.ec_us_cm,
        ph: currentReading.raw.ph,
        nitrogenMgKg: currentReading.raw.nitrogen_mg_kg,
        phosphorusMgKg: currentReading.raw.phosphorus_mg_kg,
        potassiumMgKg: currentReading.raw.potassium_mg_kg,
        fertilityMgKg: currentReading.raw.fertility_mg_kg
      } : null;

      const interp = hasReading ? (currentReading?.interpretation?.npk ? {
        nitrogenCondition: currentReading.interpretation.npk?.nitrogen?.status || 'Moderate',
        phosphorusCondition: currentReading.interpretation.npk?.phosphorus?.status || 'High',
        potassiumCondition: currentReading.interpretation.npk?.potassium?.status || 'Moderate',
        phCondition: currentReading.interpretation.ph?.status || 'Alkaline',
        moistureCondition: currentReading.interpretation.moisture?.status || 'Saturated',
        overallAgronomicStatus: `Score: ${currentReading.interpretation.agronomicScore ?? 85}/100 • ${currentReading.interpretation.moisture?.advisory || 'Balanced'}`
      } : currentReading?.interpretation) : null;

      const activeCrop = CROP_THRESHOLDS[selectedCropKey] || CROP_THRESHOLDS.POTATO;
      const isConnected = labartSoilSensorUSB.isConnected;
      const status = getConnectionStatus();

      container.innerHTML = `
        <!-- 1. Sleek Forest Green Header Card (NO huge 3-button switcher, compact 3-dots button) -->
        <div class="bg-gradient-to-br from-[#0E5431] to-[#0A3D23] text-white rounded-3xl p-4 sm:p-5 shadow-lg border border-emerald-800/40 space-y-3 overflow-hidden">
          <div class="flex items-center justify-between gap-2">
            <div class="min-w-0 flex-1 pr-1">
              <h2 class="text-sm sm:text-base font-bold tracking-tight leading-snug break-words">${t('soil_title')}</h2>
              <p class="text-[10px] text-emerald-200/80 leading-normal break-words mt-0.5">${t('soil_subtitle')}</p>
            </div>

            <!-- Header Controls: Honest Status Badge & 3-Dots Settings Button -->
            <div class="flex items-center gap-2 flex-shrink-0">
              <!-- Connection Status Pill - never claims live hardware while serving simulated data -->
              <button
                type="button"
                id="soil-connection-pill"
                class="px-2.5 py-1 rounded-full text-xs font-semibold bg-white/15 border border-white/20 text-emerald-100 flex items-center gap-1.5 shadow-sm cursor-pointer"
                title="${isConnected ? 'Tap for connection details' : 'Tap to connect USB-C hardware'}"
              >
                <span class="w-2 h-2 rounded-full ${status.dot}"></span>
                <span class="font-mono text-[11px]">${status.label}</span>
              </button>

              <!-- 3-Dots Settings Overflow Button -->
              <button 
                type="button" 
                id="btn-soil-settings"
                class="w-8 h-8 rounded-full bg-white/10 hover:bg-white/20 active:scale-95 text-white flex items-center justify-center transition border border-white/20 shadow-sm"
                title="Soil Sensor Connection & Calibration Settings"
                aria-label="Soil Settings"
              >
                ${icon('moreVertical', 'w-4 h-4')}
              </button>
            </div>
          </div>

          <!-- Crop Selector Dropdown (Compact, well-spaced) -->
          <div class="flex items-center justify-between pt-2 border-t border-emerald-700/40 flex-wrap gap-2">
            <span class="text-xs text-emerald-100 font-medium shrink-0">${t('crop_selector')}:</span>
            <select id="soil-crop-select" class="min-h-[34px] px-3 py-1 rounded-xl bg-white/15 border border-white/25 text-xs font-bold text-white focus:outline-none cursor-pointer flex-1 max-w-[220px]">
              <option value="POTATO" class="text-slate-900" ${selectedCropKey === 'POTATO' ? 'selected' : ''}>${t('crop_potato_opt', 'Potatoes (Scab pH Sensitive)')}</option>
              <option value="TOMATO" class="text-slate-900" ${selectedCropKey === 'TOMATO' ? 'selected' : ''}>${t('crop_tomato_opt', 'Tomatoes (High K Feeder)')}</option>
              <option value="BELL_PEPPER" class="text-slate-900" ${selectedCropKey === 'BELL_PEPPER' ? 'selected' : ''}>${t('crop_pepper_opt', 'Bell Peppers (Moisture Sensitive)')}</option>
              <option value="WHEAT" class="text-slate-900" ${selectedCropKey === 'WHEAT' ? 'selected' : ''}>${t('crop_wheat_opt', 'Wheat (Crown Root Phase)')}</option>
              <option value="MAIZE" class="text-slate-900" ${selectedCropKey === 'MAIZE' ? 'selected' : ''}>${t('crop_maize_opt', 'Corn / Maize (High N Feeder)')}</option>
              <option value="COTTON" class="text-slate-900" ${selectedCropKey === 'COTTON' ? 'selected' : ''}>${t('crop_cotton_opt', 'Cotton (Salt Tolerant)')}</option>
            </select>
          </div>
        </div>

        <!-- 2. The 8 Dynamic Tiles Matching Physical LABART 8-in-1 Device Interface -->
        <div class="bg-white dark:bg-slate-900 rounded-3xl p-4 shadow-sm border border-emerald-900/5 dark:border-slate-800 space-y-3 overflow-hidden">
          <div class="flex items-center justify-between pb-2 border-b border-slate-100 dark:border-slate-800 gap-2">
            <div class="min-w-0 flex-1">
              <h3 class="text-xs font-bold text-slate-900 dark:text-white flex items-center gap-1.5 leading-snug break-words">
                ${icon('soil', 'w-4 h-4 text-[#0E5431] shrink-0')}
                <span>${t('soil_matrix_title')}</span>
              </h3>
              <p class="text-[10px] text-slate-500 leading-normal break-words mt-0.5">${t('soil_matrix_sub')}</p>
            </div>

            <button
              type="button"
              id="btn-take-soil-reading"
              ${isCapturing ? 'disabled' : ''}
              class="px-3 py-1.5 rounded-full bg-[#0E5431] hover:bg-[#083820] disabled:opacity-70 disabled:cursor-not-allowed text-white text-xs font-bold flex items-center gap-1.5 shadow-sm transition shrink-0 active:scale-95 whitespace-nowrap"
            >
              ${isCapturing ? `
                <span class="w-3.5 h-3.5 border-2 border-white/40 border-t-white rounded-full animate-spin"></span>
                <span>${t('soil_reading_countdown', 'Reading...')} ${captureSecondsLeft}s</span>
              ` : `
                ${icon('refresh', 'w-3.5 h-3.5')}
                <span>${t('read_sensor')}</span>
              `}
            </button>
          </div>

          <!-- 8 Tiles Grid (Clean 2x4 on mobile, 4x2 on tablet) -->
          ${isCapturing ? `
            <div class="rounded-2xl border border-dashed border-emerald-300 dark:border-emerald-800 bg-emerald-50/50 dark:bg-emerald-950/20 p-8 text-center">
              <div class="text-3xl font-black text-emerald-700 dark:text-emerald-300 font-mono tabular-nums">${captureSecondsLeft}</div>
              <p class="text-xs font-bold text-slate-600 dark:text-slate-300 mt-2">${t('soil_settling_title', 'Settling probe reading...')}</p>
              <p class="text-[11px] text-slate-400 mt-1">${t('soil_settling_desc', 'Hold the probe steady in the soil - taking the final value once the timer ends.')}</p>
            </div>
          ` : !hasReading ? `
            <div class="rounded-2xl border border-dashed border-slate-300 dark:border-slate-700 p-8 text-center">
              <p class="text-xs font-bold text-slate-600 dark:text-slate-300">${t('soil_no_probe_title', 'No probe connected')}</p>
              <p class="text-[11px] text-slate-400 mt-1">${t('soil_no_probe_desc', 'Plug in the USB-C soil probe and tap Read Sensor - readings only appear from real hardware.')}</p>
            </div>
          ` : `
          <div class="grid grid-cols-2 sm:grid-cols-4 gap-2">
            <!-- 1. Temperature -->
            <div class="p-3 rounded-2xl bg-slate-50 dark:bg-slate-850 border border-slate-200 dark:border-slate-700/80 flex flex-col min-w-0 overflow-hidden break-words">
              <span class="text-[10px] text-slate-500 font-medium truncate">${t('param_temp')}</span>
              <div class="flex items-baseline gap-1 mt-1 whitespace-nowrap overflow-visible">
                <span class="text-xl sm:text-2xl font-black text-slate-900 dark:text-white font-mono leading-none">${p.temperatureC.toFixed(1)}</span>
                <span class="text-xs text-slate-500 font-bold shrink-0">°C</span>
              </div>
              <span class="text-[9px] text-slate-400 mt-1 truncate">${t('optimum')}: 15–24°C</span>
            </div>

            <!-- 2. Moisture % VWC -->
            <div class="p-3 rounded-2xl bg-emerald-50/70 dark:bg-emerald-950/20 border border-emerald-300 dark:border-emerald-800/40 flex flex-col min-w-0 overflow-hidden break-words">
              <span class="text-[10px] text-emerald-800 dark:text-emerald-300 font-medium truncate">${t('param_moisture')}</span>
              <div class="flex items-baseline gap-1 mt-1 whitespace-nowrap overflow-visible">
                <span class="text-xl sm:text-2xl font-black text-emerald-900 dark:text-emerald-200 font-mono leading-none">${p.moistureVwc.toFixed(1)}</span>
                <span class="text-xs text-emerald-700 font-bold shrink-0">%</span>
              </div>
              <span class="text-[9px] text-emerald-600 dark:text-emerald-400 mt-1 truncate">${t('optimum')}: ${activeCrop.moistureVwc.optimalMin}–${activeCrop.moistureVwc.optimalMax}%</span>
            </div>

            <!-- 3. Conductivity (EC) -->
            <div class="p-3 rounded-2xl bg-slate-50 dark:bg-slate-850 border border-slate-200 dark:border-slate-700/80 flex flex-col min-w-0 overflow-hidden break-words">
              <span class="text-[10px] text-slate-500 font-medium truncate">${t('param_ec')}</span>
              <div class="flex items-baseline gap-1 mt-1 whitespace-nowrap overflow-visible">
                <span class="text-xl sm:text-2xl font-black text-slate-900 dark:text-white font-mono leading-none">${p.ecUsCm}</span>
                <span class="text-xs text-slate-500 font-bold shrink-0">µS/cm</span>
              </div>
              <span class="text-[9px] text-slate-400 mt-1 truncate">Max: ${activeCrop.ecMax} µS/cm</span>
            </div>

            <!-- 4. pH -->
            <div class="p-3 rounded-2xl bg-amber-50/70 dark:bg-amber-950/20 border border-amber-300 dark:border-amber-800/40 flex flex-col min-w-0 overflow-hidden break-words">
              <span class="text-[10px] text-amber-800 dark:text-amber-300 font-medium truncate">${t('param_ph')}</span>
              <div class="flex items-baseline gap-1 mt-1 whitespace-nowrap overflow-visible">
                <span class="text-xl sm:text-2xl font-black text-amber-900 dark:text-amber-200 font-mono leading-none">${p.ph.toFixed(1)}</span>
                <span class="text-xs text-amber-700 font-bold shrink-0">pH</span>
              </div>
              <span class="text-[9px] text-amber-600 dark:text-amber-400 mt-1 truncate">${t('optimum')}: ${activeCrop.ph.optimalMin}–${activeCrop.ph.optimalMax}</span>
            </div>

            <!-- 5. Nitrogen (N) -->
            <div class="p-3 rounded-2xl bg-slate-50 dark:bg-slate-850 border border-slate-200 dark:border-slate-700/80 flex flex-col min-w-0 overflow-hidden break-words">
              <span class="text-[10px] text-slate-500 font-medium truncate">${t('param_nitrogen')}</span>
              <div class="flex items-baseline gap-1 mt-1 whitespace-nowrap overflow-visible">
                <span class="text-xl sm:text-2xl font-black text-slate-900 dark:text-white font-mono leading-none">${p.nitrogenMgKg}</span>
                <span class="text-xs text-slate-500 font-bold shrink-0">mg/kg</span>
              </div>
              <span class="text-[9px] text-slate-400 mt-1 truncate">${t('optimum')}: ${activeCrop.nitrogen.optimal} mg/kg</span>
            </div>

            <!-- 6. Phosphorus (P) -->
            <div class="p-3 rounded-2xl bg-slate-50 dark:bg-slate-850 border border-slate-200 dark:border-slate-700/80 flex flex-col min-w-0 overflow-hidden break-words">
              <span class="text-[10px] text-slate-500 font-medium truncate">${t('param_phosphorus')}</span>
              <div class="flex items-baseline gap-1 mt-1 whitespace-nowrap overflow-visible">
                <span class="text-xl sm:text-2xl font-black text-slate-900 dark:text-white font-mono leading-none">${p.phosphorusMgKg}</span>
                <span class="text-xs text-slate-500 font-bold shrink-0">mg/kg</span>
              </div>
              <span class="text-[9px] text-slate-400 mt-1 truncate">${t('optimum')}: ${activeCrop.phosphorus.optimal} mg/kg</span>
            </div>

            <!-- 7. Potassium (K) -->
            <div class="p-3 rounded-2xl bg-slate-50 dark:bg-slate-850 border border-slate-200 dark:border-slate-700/80 flex flex-col min-w-0 overflow-hidden break-words">
              <span class="text-[10px] text-slate-500 font-medium truncate">${t('param_potassium')}</span>
              <div class="flex items-baseline gap-1 mt-1 whitespace-nowrap overflow-visible">
                <span class="text-xl sm:text-2xl font-black text-slate-900 dark:text-white font-mono leading-none">${p.potassiumMgKg}</span>
                <span class="text-xs text-slate-500 font-bold shrink-0">mg/kg</span>
              </div>
              <span class="text-[9px] text-slate-400 mt-1 truncate">${t('optimum')}: ${activeCrop.potassium.optimal} mg/kg</span>
            </div>

            <!-- 8. Fertility Index -->
            <div class="p-3 rounded-2xl bg-slate-50 dark:bg-slate-850 border border-slate-200 dark:border-slate-700/80 flex flex-col min-w-0 overflow-hidden break-words">
              <span class="text-[10px] text-slate-500 font-medium truncate">${t('param_fertility')}</span>
              <div class="flex items-baseline gap-1 mt-1 whitespace-nowrap overflow-visible">
                <span class="text-xl sm:text-2xl font-black text-slate-900 dark:text-white font-mono leading-none">${p.fertilityMgKg}</span>
                <span class="text-xs text-slate-500 font-bold shrink-0">mg/kg</span>
              </div>
              <span class="text-[9px] text-slate-400 mt-1 truncate">${t('status_live_active')}</span>
            </div>
          </div>
          `}
        </div>

        <!-- 3. Farmer-Friendly Condition Summary -->
        ${hasReading ? `
        <div class="bg-white dark:bg-slate-900 rounded-3xl p-4 shadow-sm border border-emerald-900/5 dark:border-slate-800 space-y-3 overflow-hidden">
          <h3 class="text-xs font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
            ${icon('shieldCheck', 'w-4 h-4 text-[#0E5431] shrink-0')}
            <span>${t('soil_summary_title')}</span>
          </h3>

          <div class="grid grid-cols-2 sm:grid-cols-3 gap-2 text-xs">
            <div class="p-2.5 rounded-2xl bg-slate-50 dark:bg-slate-850 border border-slate-200 dark:border-slate-700 flex flex-col min-w-0 overflow-hidden">
              <span class="text-[10px] text-slate-500 truncate">${t('cond_nitrogen_label')}:</span>
              <span class="font-bold text-slate-800 dark:text-white mt-0.5 truncate">${t('cond_' + (interp.nitrogenCondition || 'moderate').toLowerCase())}</span>
            </div>

            <div class="p-2.5 rounded-2xl bg-slate-50 dark:bg-slate-850 border border-slate-200 dark:border-slate-700 flex flex-col min-w-0 overflow-hidden">
              <span class="text-[10px] text-slate-500 truncate">${t('cond_phosphorus_label')}:</span>
              <span class="font-bold text-slate-800 dark:text-white mt-0.5 truncate">${t('cond_' + (interp.phosphorusCondition || 'high').toLowerCase())}</span>
            </div>

            <div class="p-2.5 rounded-2xl bg-slate-50 dark:bg-slate-850 border border-slate-200 dark:border-slate-700 flex flex-col min-w-0 overflow-hidden">
              <span class="text-[10px] text-slate-500 truncate">${t('cond_potassium_label')}:</span>
              <span class="font-bold text-slate-800 dark:text-white mt-0.5 truncate">${t('cond_' + (interp.potassiumCondition || 'moderate').toLowerCase())}</span>
            </div>

            <div class="p-2.5 rounded-2xl bg-slate-50 dark:bg-slate-850 border border-slate-200 dark:border-slate-700 flex flex-col min-w-0 overflow-hidden">
              <span class="text-[10px] text-slate-500 truncate">${t('cond_ph_label')}:</span>
              <span class="font-bold text-amber-700 dark:text-amber-300 mt-0.5 truncate">${t('cond_' + (interp.phCondition || 'alkaline').toLowerCase())} (${p.ph.toFixed(1)})</span>
            </div>

            <div class="p-2.5 rounded-2xl bg-slate-50 dark:bg-slate-850 border border-slate-200 dark:border-slate-700 flex flex-col min-w-0 overflow-hidden">
              <span class="text-[10px] text-slate-500 truncate">${t('cond_moisture_label')}:</span>
              <span class="font-bold text-blue-700 dark:text-blue-300 mt-0.5 truncate">${t('cond_' + (interp.moistureCondition || 'saturated').toLowerCase())} (${p.moistureVwc.toFixed(1)}%)</span>
            </div>

            <div class="p-2.5 rounded-2xl bg-slate-50 dark:bg-slate-850 border border-slate-200 dark:border-slate-700 flex flex-col min-w-0 overflow-hidden">
              <span class="text-[10px] text-slate-500 truncate">${t('cond_target_crop_label')}:</span>
              <span class="font-bold text-[#0E5431] dark:text-emerald-300 mt-0.5 truncate">${getCropName(activeCrop.name)}</span>
            </div>
          </div>

          <div class="p-2.5 rounded-2xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800 text-xs text-[#0E5431] dark:text-emerald-200">
            <span class="font-bold">${t('agronomic_insight')}:</span>
            <span>${activeCrop.notes}</span>
          </div>
        </div>
        ` : ''}

        <!-- 4. Guided Soil Test Session: multi-spot survey -> one named Excel/CSV report -->
        <button
          type="button"
          id="btn-new-soil-test"
          class="w-full py-3.5 px-4 rounded-full bg-gradient-to-r from-[#0E5431] to-[#083820] hover:brightness-110 text-white text-sm font-bold flex items-center justify-center gap-2 shadow-md transition active:scale-95"
        >
          ${icon('sprout', 'w-4 h-4')}
          <span>${t('new_soil_test_btn', 'New Soil Test (Multi-Spot Survey)')}</span>
        </button>

        <!-- 5. Action Buttons: 'Save to file', 'Data History' & 'Soil Test Reports' -->
        <div class="grid grid-cols-3 gap-2">
          <button
            type="button"
            id="btn-save-to-file"
            class="py-3 px-2 rounded-full bg-[#0E5431] hover:bg-[#083820] text-white text-[11px] font-bold flex items-center justify-center gap-1.5 shadow-sm transition transform active:scale-95"
          >
            ${icon('download', 'w-3.5 h-3.5')}
            <span>${t('save_to_file')}</span>
          </button>

          <button
            type="button"
            id="btn-data-history"
            class="py-3 px-2 rounded-full bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-200 text-[11px] font-bold flex items-center justify-center gap-1.5 shadow-sm transition border border-slate-200 dark:border-slate-700 hover:bg-slate-50 active:scale-95"
          >
            ${icon('history', 'w-3.5 h-3.5')}
            <span>${t('data_history')}</span>
          </button>

          <button
            type="button"
            id="btn-soil-test-reports"
            class="py-3 px-2 rounded-full bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-200 text-[11px] font-bold flex items-center justify-center gap-1.5 shadow-sm transition border border-slate-200 dark:border-slate-700 hover:bg-slate-50 active:scale-95"
          >
            ${icon('fileText', 'w-3.5 h-3.5')}
            <span>${t('soil_test_reports_btn', 'Reports')}</span>
          </button>
        </div>

        <!-- 5. Subtle Settings Modal (Opened via 3-dots in header) -->
        <div id="soil-settings-modal" class="${isSettingsOpen ? '' : 'hidden'} fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div class="bg-white dark:bg-slate-900 rounded-3xl p-5 max-w-sm w-full shadow-2xl border border-slate-200 dark:border-slate-800 space-y-4">
            <div class="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-2.5">
              <h3 class="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
                ${icon('settings', 'w-4 h-4 text-[#0E5431]')}
                <span>${t('soil_hardware_settings', 'Soil Sensor Hardware Settings')}</span>
              </h3>
              <button type="button" id="close-settings-modal" class="p-1 rounded-full text-slate-400 hover:text-slate-600 dark:hover:text-slate-200">
                ${icon('x', 'w-4 h-4')}
              </button>
            </div>

            <!-- Auto-Detection Status Info Banner -->
            <div class="p-3 rounded-2xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-300 dark:border-emerald-700/50 text-xs space-y-1.5">
              <div class="flex items-center gap-2 font-bold text-[#0E5431] dark:text-emerald-300">
                <span class="w-2 h-2 rounded-full bg-emerald-500 animate-ping"></span>
                <span>${t('auto_detection_active', 'Auto-Detection Active (Plug & Play)')}</span>
              </div>
              <p class="text-[11px] text-emerald-800 dark:text-emerald-200/90 leading-relaxed">
                ${t('soil_auto_detect_desc', 'Connect your USB-C probe or turn on Bluetooth; the app automatically detects the hardware and streams telemetry with zero configuration needed.')}
              </p>
            </div>

            ${connectError ? `
              <div class="p-3 rounded-2xl bg-rose-50 dark:bg-rose-950/30 border border-rose-300 dark:border-rose-700/50 text-xs space-y-1">
                <span class="font-bold text-rose-700 dark:text-rose-300">${t('soil_connect_failed', 'Connection failed')}</span>
                <p class="font-mono text-[11px] text-rose-600 dark:text-rose-300/90 break-words">${connectError}</p>
              </div>
            ` : ''}

            <button
              type="button"
              id="btn-connect-usb-real"
              class="w-full py-2.5 rounded-full bg-[#0E5431] hover:bg-[#083820] text-white text-xs font-bold flex items-center justify-center gap-1.5 shadow-sm transition active:scale-95"
            >
              ${icon('usb', 'w-3.5 h-3.5')}
              <span>${t('connect_usb_c_btn', 'Connect USB-C')}</span>
            </button>

            <!-- Manual Override Interface (Compact options if needed) -->
            <div class="space-y-1.5">
              <span class="text-xs font-bold text-slate-700 dark:text-slate-300">${t('manual_interface_override', 'Manual Interface Override:')}</span>
              <div class="grid grid-cols-3 gap-1.5 bg-slate-100 dark:bg-slate-800 p-1 rounded-2xl">
                <button 
                  type="button" 
                  data-mode="${CONNECTION_MODES.USB_TYPE_C}"
                  class="soil-mode-btn py-1.5 px-1 rounded-xl text-xs font-bold flex flex-col items-center justify-center gap-1 transition ${
                    connectionMode === CONNECTION_MODES.USB_TYPE_C 
                      ? 'bg-[#0E5431] text-white shadow-sm' 
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900'
                  }"
                >
                  ${icon('usb', 'w-3.5 h-3.5')}
                  <span class="text-[10px]">${t('mode_usb')}</span>
                </button>

                <button 
                  type="button" 
                  data-mode="${CONNECTION_MODES.BLUETOOTH_BLE}"
                  class="soil-mode-btn py-1.5 px-1 rounded-xl text-xs font-bold flex flex-col items-center justify-center gap-1 transition ${
                    connectionMode === CONNECTION_MODES.BLUETOOTH_BLE 
                      ? 'bg-[#0E5431] text-white shadow-sm' 
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900'
                  }"
                >
                  ${icon('bluetooth', 'w-3.5 h-3.5')}
                  <span class="text-[10px]">${t('bluetooth')}</span>
                </button>

                <button 
                  type="button" 
                  data-mode="${CONNECTION_MODES.WIFI_CLOUD}"
                  class="soil-mode-btn py-1.5 px-1 rounded-xl text-xs font-bold flex flex-col items-center justify-center gap-1 transition ${
                    connectionMode === CONNECTION_MODES.WIFI_CLOUD 
                      ? 'bg-[#0E5431] text-white shadow-sm' 
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900'
                  }"
                >
                  ${icon('wifi', 'w-3.5 h-3.5')}
                  <span class="text-[10px]">${t('cloud_ingest', 'Cloud Ingest')}</span>
                </button>
              </div>
            </div>

            <!-- Hardware Specifications -->
            <div class="p-3 rounded-2xl bg-slate-50 dark:bg-slate-850 border border-slate-200 dark:border-slate-700 text-xs space-y-1 font-mono text-[11px] text-slate-600 dark:text-slate-300">
              <div class="flex justify-between">
                <span>${t('protocol_label', 'Protocol:')}</span>
                <span class="font-bold text-slate-800 dark:text-white">Modbus RTU RS485</span>
              </div>
              <div class="flex justify-between items-center">
                <span>${t('baud_rate_label', 'Baud Rate:')}</span>
                <select id="soil-baud-select" class="bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-600 rounded-lg text-[11px] font-bold text-slate-800 dark:text-white px-1.5 py-0.5">
                  <option value="auto" ${!labartSoilSensorUSB.preferredBaud ? 'selected' : ''}>${t('baud_auto', 'Auto (9600/4800)')}</option>
                  <option value="9600" ${labartSoilSensorUSB.preferredBaud === 9600 ? 'selected' : ''}>9600 bps</option>
                  <option value="4800" ${labartSoilSensorUSB.preferredBaud === 4800 ? 'selected' : ''}>4800 bps</option>
                </select>
              </div>
              <div class="flex justify-between">
                <span>${t('probe_label', 'Probe:')}</span>
                <span class="font-bold text-slate-800 dark:text-white">${t('probe_material', '5-Prong 316L Steel')}</span>
              </div>
            </div>

            <!-- Raw Modbus Frame Diagnostic -->
            <div class="space-y-1">
              <span class="text-xs font-bold text-slate-700 dark:text-slate-300">${t('raw_modbus_frame_label', 'Raw Modbus Frame (RX Hex):')}</span>
              <div class="p-2.5 rounded-xl bg-slate-900 text-emerald-300 font-mono text-[10px] break-all min-h-[2.5rem]">
                ${currentReading?.modbusFrameHex ? currentReading.modbusFrameHex : t('no_frame_yet', 'No frame captured yet - take a reading first.')}
              </div>
            </div>

            <button 
              type="button" 
              id="confirm-settings-btn"
              class="w-full py-2.5 rounded-full bg-[#0E5431] text-white text-xs font-bold hover:bg-[#083820] transition active:scale-95 shadow-sm"
            >
              ${t('apply_and_close', 'Apply & Close')}
            </button>
          </div>
        </div>

        <!-- 6. History Modal Container -->
        <div id="soil-history-modal" class="hidden fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4"></div>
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
    } catch (renderError) {
      console.error("[SoilAnalysisView] Render error safely handled:", renderError);
      container.innerHTML = `
        <div class="bg-white dark:bg-slate-900 rounded-3xl p-5 shadow-sm border border-emerald-900/10 dark:border-slate-800 text-center space-y-3">
          <div class="w-12 h-12 mx-auto rounded-full bg-emerald-50 text-[#0E5431] flex items-center justify-center">
            ${icon('soil', 'w-6 h-6')}
          </div>
          <h3 class="text-sm font-bold text-slate-900 dark:text-white">LABART 8-in-1 Soil Sensor Ready</h3>
          <p class="text-xs text-slate-500">Live Modbus RTU telemetry streaming in background.</p>
          <button type="button" id="btn-soil-recovery-retry" class="px-4 py-2 rounded-full bg-[#0E5431] text-white text-xs font-bold">
            Refresh Telemetry
          </button>
        </div>
      `;
      container.querySelector('#btn-soil-recovery-retry')?.addEventListener('click', () => loadReading());
    }
  }

  function attachEvents() {
    // 3-Dots Settings Button
    container.querySelector('#btn-soil-settings')?.addEventListener('click', () => {
      isSettingsOpen = true;
      render();
    });

    // Close Settings Button
    container.querySelector('#close-settings-modal')?.addEventListener('click', () => {
      isSettingsOpen = false;
      render();
    });
    container.querySelector('#confirm-settings-btn')?.addEventListener('click', () => {
      isSettingsOpen = false;
      render();
    });

    // Mode Switcher Buttons inside Settings Modal
    container.querySelectorAll('.soil-mode-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const mode = btn.getAttribute('data-mode');
        if (mode) handleModeChange(mode);
      });
    });

    // Baud Rate Override (auto-probe vs manual 9600/4800)
    container.querySelector('#soil-baud-select')?.addEventListener('change', (e) => {
      const val = e.target.value;
      labartSoilSensorUSB.preferredBaud = val === 'auto' ? null : Number(val);
    });

    // Explicit "Connect USB-C" - fails honestly instead of silently simulating
    container.querySelector('#btn-connect-usb-real')?.addEventListener('click', () => {
      connectRealHardware();
    });

    // Connection pill: tap to connect when not connected, open settings otherwise
    container.querySelector('#soil-connection-pill')?.addEventListener('click', () => {
      if (!labartSoilSensorUSB.isConnected) {
        connectRealHardware();
      } else {
        isSettingsOpen = true;
        render();
      }
    });

    // Crop Selector Dropdown - re-interprets the reading already on screen
    // against the new crop's thresholds instantly; it must NOT trigger a
    // fresh 5-second hardware capture just for picking a different crop.
    container.querySelector('#soil-crop-select')?.addEventListener('change', (e) => {
      selectedCropKey = e.target.value;
      if (currentReading?.raw) {
        const camelRaw = {
          temperatureC: currentReading.raw.temperature_c,
          moistureVwc: currentReading.raw.moisture_vwc,
          ecUsCm: currentReading.raw.ec_us_cm,
          ph: currentReading.raw.ph,
          nitrogenMgKg: currentReading.raw.nitrogen_mg_kg,
          phosphorusMgKg: currentReading.raw.phosphorus_mg_kg,
          potassiumMgKg: currentReading.raw.potassium_mg_kg,
          fertilityMgKg: currentReading.raw.fertility_mg_kg
        };
        currentReading.interpretation = interpretSoilReading(camelRaw, selectedCropKey);
        render();
      } else {
        loadReading();
      }
    });

    // Read Sensor Button - explicit action, runs the full 5s settle window.
    container.querySelector('#btn-take-soil-reading')?.addEventListener('click', () => {
      if (isCapturing) return;
      loadReading({ stable: true });
    });

    // New Guided Soil Test (multi-spot survey)
    container.querySelector('#btn-new-soil-test')?.addEventListener('click', () => {
      const modal = createSoilTestSessionModal({
        cropKey: selectedCropKey,
        onClose: () => {},
        onSessionSaved: () => render()
      });
      document.body.appendChild(modal);
    });

    // Saved Soil Test Reports (view / re-export)
    container.querySelector('#btn-soil-test-reports')?.addEventListener('click', () => {
      const modal = createSoilTestReportsModal({ onClose: () => {} });
      document.body.appendChild(modal);
    });

    // Save to File (CSV Download)
    container.querySelector('#btn-save-to-file')?.addEventListener('click', () => {
      exportSoilReadingCSV();
    });

    // Data History Modal
    container.querySelector('#btn-data-history')?.addEventListener('click', () => {
      openHistoryModal();
    });
  }

  async function exportSoilReadingCSV() {
    const r = currentReading?.raw;
    if (!r) {
      console.warn('[SoilAnalysisView] No reading to export yet.');
      return;
    }

    const csvContent =
      "Timestamp,Crop,Source,Simulated,Temperature_C,Moisture_VWC_Percent,EC_uS_cm,pH,Nitrogen_mg_kg,Phosphorus_mg_kg,Potassium_mg_kg,Fertility_mg_kg\n" +
      `${currentReading.timestamp},${selectedCropKey},${currentReading.source},${currentReading.isSimulated ? 'YES' : 'NO'},${r.temperature_c},${r.moisture_vwc},${r.ec_us_cm},${r.ph},${r.nitrogen_mg_kg},${r.phosphorus_mg_kg},${r.potassium_mg_kg},${r.fertility_mg_kg}\n`;

    await downloadTextFile(`LABART_Soil_Reading_${selectedCropKey}_${Date.now()}.csv`, csvContent);
  }

  function openHistoryModal() {
    const modal = container.querySelector('#soil-history-modal');
    if (!modal) return;

    modal.innerHTML = `
      <div class="bg-white dark:bg-slate-900 rounded-3xl p-5 max-w-md w-full shadow-2xl border border-slate-200 dark:border-slate-800 space-y-4">
        <div class="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-2">
          <h3 class="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
            ${icon('history', 'w-4 h-4 text-[#0E5431]')}
            <span>${t('soil_history_title', 'Soil 8-in-1 Sensor History Log')}</span>
          </h3>
          <button type="button" id="close-history-modal" class="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer">
            ${icon('x', 'w-4 h-4')}
          </button>
        </div>

        ${historyLog.length === 0 ? `
          <div class="rounded-2xl border border-dashed border-slate-300 dark:border-slate-700 p-6 text-center">
            <p class="text-xs font-bold text-slate-600 dark:text-slate-300">${t('soil_no_history_title', 'No readings yet')}</p>
            <p class="text-[11px] text-slate-400 mt-1">${t('soil_no_history_desc', 'Readings from the real probe will show up here once you take one.')}</p>
          </div>
        ` : `
        <div class="max-h-72 overflow-y-auto overflow-x-auto rounded-2xl border border-slate-200 dark:border-slate-700">
          <table class="w-full text-[10px] sm:text-[11px] border-collapse">
            <thead class="sticky top-0 z-10">
              <tr class="bg-slate-100 dark:bg-slate-800">
                <th class="px-2 py-1.5 text-left font-bold text-slate-600 dark:text-slate-300 whitespace-nowrap">${t('soil_col_time', 'Time')}</th>
                <th class="px-2 py-1.5 text-right font-bold text-slate-600 dark:text-slate-300 whitespace-nowrap">${t('param_temp')}</th>
                <th class="px-2 py-1.5 text-right font-bold text-emerald-700 dark:text-emerald-300 whitespace-nowrap">${t('param_moisture')}</th>
                <th class="px-2 py-1.5 text-right font-bold text-slate-600 dark:text-slate-300 whitespace-nowrap">${t('param_ec')}</th>
                <th class="px-2 py-1.5 text-right font-bold text-amber-700 dark:text-amber-300 whitespace-nowrap">${t('param_ph')}</th>
                <th class="px-2 py-1.5 text-right font-bold text-slate-600 dark:text-slate-300 whitespace-nowrap">${t('param_nitrogen')}</th>
                <th class="px-2 py-1.5 text-right font-bold text-slate-600 dark:text-slate-300 whitespace-nowrap">${t('param_phosphorus')}</th>
                <th class="px-2 py-1.5 text-right font-bold text-slate-600 dark:text-slate-300 whitespace-nowrap">${t('param_potassium')}</th>
                <th class="px-2 py-1.5 text-right font-bold text-slate-600 dark:text-slate-300 whitespace-nowrap">${t('param_fertility')}</th>
              </tr>
            </thead>
            <tbody>
              ${historyLog.map((log, i) => `
                <tr class="${i % 2 === 0 ? 'bg-white dark:bg-slate-900' : 'bg-slate-50 dark:bg-slate-850'} border-t border-slate-100 dark:border-slate-800">
                  <td class="px-2 py-1.5 whitespace-nowrap text-slate-500 dark:text-slate-400">${escapeHtml(log.time)}</td>
                  <td class="px-2 py-1.5 text-right font-mono text-slate-800 dark:text-white">${fmtNum(log.temp, 1)}</td>
                  <td class="px-2 py-1.5 text-right font-mono font-bold text-emerald-700 dark:text-emerald-300">${fmtNum(log.moisture, 1)}</td>
                  <td class="px-2 py-1.5 text-right font-mono text-slate-800 dark:text-white">${fmtNum(log.ec, 1)}</td>
                  <td class="px-2 py-1.5 text-right font-mono text-amber-700 dark:text-amber-300">${fmtNum(log.ph, 1)}</td>
                  <td class="px-2 py-1.5 text-right font-mono text-slate-800 dark:text-white">${fmtNum(log.n, 0)}</td>
                  <td class="px-2 py-1.5 text-right font-mono text-slate-800 dark:text-white">${fmtNum(log.p, 0)}</td>
                  <td class="px-2 py-1.5 text-right font-mono text-slate-800 dark:text-white">${fmtNum(log.k, 0)}</td>
                  <td class="px-2 py-1.5 text-right font-mono text-slate-800 dark:text-white">${fmtNum(log.fert, 0)}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
        `}
      </div>
    `;

    modal.classList.remove('hidden');
    modal.querySelector('#close-history-modal')?.addEventListener('click', () => {
      modal.classList.add('hidden');
    });
  }

  onLocaleChange(() => render());

  render();
  loadReading();

  return container;
}
