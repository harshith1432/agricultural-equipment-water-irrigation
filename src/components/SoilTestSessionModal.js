/**
 * Guided Soil Test Session Flow
 *
 * Lets a farmer run one structured soil-survey session across several spots
 * in a field (Spot 1, Spot 2, ...), capturing a real hardware reading per
 * spot, reviewing/retesting it before it's kept, and finally exporting the
 * whole session as one Excel-compatible (CSV) report named after the test.
 *
 * Flow: NAMING -> CAPTURING(spot N) -> REVIEW(spot N) -> [retest | save]
 *       -> SAVED (waits here - probe needs to physically move) -> [scan new
 *       spot -> CAPTURING(spot N+1) | end test] -> ... -> FINALIZED (export
 *       + persisted report)
 */
import { icon } from '../utils/icons.js';
import { t } from '../utils/i18n.js';
import { labartSoilSensorUSB, CROP_THRESHOLDS } from '../hardware/labartSoilSensorUSB.js';

const SESSIONS_STORAGE_KEY = 'agrispectra_soil_test_sessions';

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

export function loadSoilTestSessions() {
  try {
    const raw = localStorage.getItem(SESSIONS_STORAGE_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch (e) {
    return [];
  }
}

function saveSoilTestSessions(sessions) {
  try {
    localStorage.setItem(SESSIONS_STORAGE_KEY, JSON.stringify(sessions));
  } catch (e) {
    console.warn('[SoilTestSession] Could not persist sessions:', e.message);
  }
}

function sanitizeFilenamePart(name) {
  return String(name || 'Soil_Test').trim().replace(/[^a-zA-Z0-9 _-]/g, '').replace(/\s+/g, '_').slice(0, 60) || 'Soil_Test';
}

function timestampForFilename(date = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function buildSessionCSV(session) {
  const lines = [];
  lines.push(`Soil Test Report,${csvEscape(session.reportName)}`);
  lines.push(`Crop,${csvEscape(session.cropKey)}`);
  lines.push(`Created At,${session.createdAt}`);
  lines.push(`Ended At,${session.endedAt || ''}`);
  lines.push(`Total Spots,${session.spots.length}`);
  lines.push('');
  lines.push('Spot,Timestamp,Source,Simulated,Temperature_C,Moisture_VWC_Percent,EC_uS_cm,pH,Nitrogen_mg_kg,Phosphorus_mg_kg,Potassium_mg_kg,Fertility_mg_kg');
  session.spots.forEach(spot => {
    const r = spot.raw || {};
    lines.push([
      csvEscape(spot.label),
      spot.timestamp,
      spot.source || '',
      spot.isSimulated ? 'YES' : 'NO',
      r.temperature_c ?? '',
      r.moisture_vwc ?? '',
      r.ec_us_cm ?? '',
      r.ph ?? '',
      r.nitrogen_mg_kg ?? '',
      r.phosphorus_mg_kg ?? '',
      r.potassium_mg_kg ?? '',
      r.fertility_mg_kg ?? ''
    ].join(','));
  });
  return lines.join('\n');
}

function csvEscape(value) {
  const str = String(value ?? '');
  if (str.includes(',') || str.includes('"') || str.includes('\n')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Writes a text file via native Filesystem+Share on Capacitor (the only
 * reliable path on Android - a blob <a download> link silently does nothing
 * inside the WebView), falling back to a browser download link on desktop.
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
        text: `AgriSpectra soil test report: ${filename}`,
        url: writeResult.uri
      });
      return true;
    } catch (e) {
      console.warn('[SoilTestSession] Native Filesystem/Share export failed, falling back to blob link:', e);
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
    console.warn('[SoilTestSession] File download failed:', e);
    return false;
  }
}

async function exportSession(session) {
  const filename = `${sanitizeFilenamePart(session.reportName)}_${timestampForFilename(new Date(session.endedAt || session.createdAt))}.csv`;
  const csv = buildSessionCSV(session);
  const ok = await downloadTextFile(filename, csv);
  return { ok, filename };
}

/**
 * Guided capture modal: NAMING -> CAPTURING -> REVIEW -> ... -> FINALIZED
 */
export function createSoilTestSessionModal({ cropKey = 'DEFAULT', onClose, onSessionSaved } = {}) {
  const overlay = document.createElement('div');
  overlay.className = "fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4";

  let step = 'NAMING'; // NAMING | CAPTURING | REVIEW | SAVED | ERROR | FINALIZING | FINALIZED
  let reportName = '';
  let spots = [];
  let spotNumber = 1;
  let pendingReading = null;
  let errorMessage = null;
  let exportInfo = null;
  let captureSecondsLeft = 5;
  let lastSavedLabel = '';

  function close() {
    if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
    if (onClose) onClose();
  }

  async function startCapture() {
    step = 'CAPTURING';
    captureSecondsLeft = 5;
    render();
    try {
      // A guided survey must never silently substitute simulated readings
      // into a real report - if there's no probe attached, this throws.
      if (!labartSoilSensorUSB.isConnected || labartSoilSensorUSB.isSimulated) {
        await labartSoilSensorUSB.autoDetectAndConnect({ cropKey, allowSimulationFallback: false });
      }
      // Settle window: a probe just pressed into a new spot needs a moment,
      // so the value taken is the last stable poll at the end of 5 seconds
      // rather than one instant (and often noisy) read.
      const reading = await labartSoilSensorUSB.readStableData({
        cropKey,
        onTick: (secondsLeft) => { captureSecondsLeft = secondsLeft; render(); }
      });
      pendingReading = reading;
      step = 'REVIEW';
    } catch (e) {
      errorMessage = e.message || 'Could not read the sensor. Make sure the USB-C probe is connected.';
      step = 'ERROR';
    }
    render();
  }

  function retestCurrentSpot() {
    pendingReading = null;
    errorMessage = null;
    startCapture();
  }

  function saveCurrentSpot(label) {
    const savedLabel = label || `Spot ${spotNumber}`;
    spots.push({
      spotNumber,
      label: savedLabel,
      timestamp: pendingReading.timestamp,
      source: pendingReading.source,
      isSimulated: pendingReading.isSimulated,
      raw: pendingReading.raw,
      modbusFrameHex: pendingReading.modbusFrameHex
    });
    spotNumber += 1;
    pendingReading = null;
    lastSavedLabel = savedLabel;
    // Just saves - does NOT start reading the next spot. The probe is still
    // physically sitting in the spot that was just saved, so scanning again
    // immediately would just re-read the same ground. Scanning only resumes
    // once the user has moved the probe and explicitly taps "Scan New Spot".
    step = 'SAVED';
    render();
  }

  async function endTest() {
    if (spots.length === 0) return;
    step = 'FINALIZING';
    render();

    const now = new Date().toISOString();
    const session = {
      id: `soiltest_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      reportName: reportName || 'Soil Test',
      cropKey,
      createdAt: spots[0]?.timestamp || now,
      endedAt: now,
      spots
    };

    const sessions = loadSoilTestSessions();
    sessions.unshift(session);
    saveSoilTestSessions(sessions);

    exportInfo = await exportSession(session);
    step = 'FINALIZED';
    render();

    if (onSessionSaved) onSessionSaved(session);
  }

  function render() {
    const activeCrop = CROP_THRESHOLDS[cropKey] || CROP_THRESHOLDS.DEFAULT;

    let bodyHtml = '';

    if (step === 'NAMING') {
      bodyHtml = `
        <div class="space-y-3">
          <p class="text-xs text-slate-500 dark:text-slate-400">${t('soil_test_naming_desc', 'Give this soil survey a name. It becomes the report/Excel file name once you end the test.')}</p>
          <div>
            <label class="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">${t('soil_test_name_label', 'Test / Report Name')}</label>
            <input type="text" id="soil-test-name-input" autofocus
              placeholder="${t('soil_test_name_placeholder', 'e.g. North Field Survey')}"
              class="w-full px-3 py-2.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white text-sm font-medium focus:outline-none focus:ring-2 focus:ring-emerald-500" />
          </div>
          <button type="button" id="soil-test-start-btn" class="w-full py-3 rounded-full bg-[#0E5431] hover:bg-[#083820] text-white text-sm font-bold shadow-sm transition active:scale-95">
            ${t('soil_test_start_btn', 'Start Test')}
          </button>
        </div>
      `;
    } else if (step === 'FINALIZING') {
      bodyHtml = `
        <div class="py-10 flex flex-col items-center justify-center gap-3 text-center">
          <div class="w-10 h-10 border-4 border-emerald-200 border-t-emerald-600 rounded-full animate-spin"></div>
          <p class="text-sm font-bold text-slate-800 dark:text-white">${t('soil_test_finalizing', 'Saving report...')}</p>
        </div>
      `;
    } else if (step === 'CAPTURING') {
      bodyHtml = `
        <div class="py-8 flex flex-col items-center justify-center gap-3 text-center">
          <div class="text-4xl font-black text-emerald-600 dark:text-emerald-400 font-mono tabular-nums">${captureSecondsLeft}</div>
          <p class="text-sm font-bold text-slate-800 dark:text-white">${t('soil_test_reading_spot', `Reading Spot ${spotNumber}...`)}</p>
          <p class="text-xs text-slate-400">${t('soil_test_hold_probe', 'Hold the probe steady in the soil - taking the final value once the timer ends.')}</p>
        </div>
      `;
    } else if (step === 'ERROR') {
      bodyHtml = `
        <div class="py-6 flex flex-col items-center justify-center gap-3 text-center">
          <div class="w-12 h-12 rounded-full bg-rose-50 dark:bg-rose-950/40 text-rose-600 flex items-center justify-center">
            ${icon('alert', 'w-6 h-6')}
          </div>
          <p class="text-sm font-bold text-slate-800 dark:text-white">${t('soil_test_read_failed', 'Could not read the sensor')}</p>
          <p class="text-xs text-slate-500 font-mono">${escapeHtml(errorMessage)}</p>
          <div class="flex gap-2 w-full mt-2">
            <button type="button" id="soil-test-retry-btn" class="flex-1 py-2.5 rounded-full bg-[#0E5431] text-white text-xs font-bold">${t('retry', 'Retry')}</button>
            ${spots.length > 0 ? `<button type="button" id="soil-test-end-btn-error" class="flex-1 py-2.5 rounded-full bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 text-xs font-bold">${t('end_test', 'End Test')}</button>` : ''}
          </div>
        </div>
      `;
    } else if (step === 'REVIEW') {
      const r = pendingReading.raw;
      bodyHtml = `
        <div class="space-y-3">
          <div class="flex items-center justify-between">
            <span class="text-xs font-bold text-slate-700 dark:text-slate-300">${t('soil_test_spot_label', 'Spot label')}</span>
            <span class="text-[10px] font-mono px-2 py-0.5 rounded-full ${pendingReading.isSimulated ? 'bg-amber-100 text-amber-700' : 'bg-emerald-100 text-emerald-700'}">
              ${pendingReading.isSimulated ? t('demo_simulated', 'DEMO SIMULATED') : t('live_hardware', 'LIVE HARDWARE')}
            </span>
          </div>
          <input type="text" id="soil-test-spot-label-input" value="Spot ${spotNumber}"
            class="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white text-sm font-bold focus:outline-none focus:ring-2 focus:ring-emerald-500" />

          <div class="grid grid-cols-4 gap-1.5 text-center">
            <div class="p-2 rounded-xl bg-slate-50 dark:bg-slate-850 border border-slate-200 dark:border-slate-700">
              <div class="text-[9px] text-slate-400">${t('param_temp')}</div>
              <div class="text-xs font-bold text-slate-800 dark:text-white font-mono">${fmtNum(r.temperature_c, 1)}°C</div>
            </div>
            <div class="p-2 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800">
              <div class="text-[9px] text-emerald-600">${t('param_moisture')}</div>
              <div class="text-xs font-bold text-emerald-800 dark:text-emerald-200 font-mono">${fmtNum(r.moisture_vwc, 1)}%</div>
            </div>
            <div class="p-2 rounded-xl bg-slate-50 dark:bg-slate-850 border border-slate-200 dark:border-slate-700">
              <div class="text-[9px] text-slate-400">${t('param_ec')}</div>
              <div class="text-xs font-bold text-slate-800 dark:text-white font-mono">${fmtNum(r.ec_us_cm, 1)}</div>
            </div>
            <div class="p-2 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800">
              <div class="text-[9px] text-amber-600">${t('param_ph')}</div>
              <div class="text-xs font-bold text-amber-800 dark:text-amber-200 font-mono">${fmtNum(r.ph, 1)}</div>
            </div>
            <div class="p-2 rounded-xl bg-slate-50 dark:bg-slate-850 border border-slate-200 dark:border-slate-700">
              <div class="text-[9px] text-slate-400">${t('param_nitrogen')}</div>
              <div class="text-xs font-bold text-slate-800 dark:text-white font-mono">${fmtNum(r.nitrogen_mg_kg, 0)}</div>
            </div>
            <div class="p-2 rounded-xl bg-slate-50 dark:bg-slate-850 border border-slate-200 dark:border-slate-700">
              <div class="text-[9px] text-slate-400">${t('param_phosphorus')}</div>
              <div class="text-xs font-bold text-slate-800 dark:text-white font-mono">${fmtNum(r.phosphorus_mg_kg, 0)}</div>
            </div>
            <div class="p-2 rounded-xl bg-slate-50 dark:bg-slate-850 border border-slate-200 dark:border-slate-700">
              <div class="text-[9px] text-slate-400">${t('param_potassium')}</div>
              <div class="text-xs font-bold text-slate-800 dark:text-white font-mono">${fmtNum(r.potassium_mg_kg, 0)}</div>
            </div>
            <div class="p-2 rounded-xl bg-slate-50 dark:bg-slate-850 border border-slate-200 dark:border-slate-700">
              <div class="text-[9px] text-slate-400">${t('param_fertility')}</div>
              <div class="text-xs font-bold text-slate-800 dark:text-white font-mono">${fmtNum(r.fertility_mg_kg, 0)}</div>
            </div>
          </div>

          <div class="flex gap-2">
            <button type="button" id="soil-test-retest-btn" class="flex-1 py-2.5 rounded-full bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 text-xs font-bold active:scale-95 transition">
              ${t('soil_test_retest_btn', 'Retest This Spot')}
            </button>
            <button type="button" id="soil-test-save-next-btn" class="flex-1 py-2.5 rounded-full bg-[#0E5431] hover:bg-[#083820] text-white text-xs font-bold active:scale-95 transition">
              ${t('soil_test_save_btn', 'Save Spot')}
            </button>
          </div>

          ${spots.length > 0 ? `
            <button type="button" id="soil-test-end-btn" class="w-full py-2 rounded-full text-rose-600 dark:text-rose-400 text-xs font-bold hover:bg-rose-50 dark:hover:bg-rose-950/30 transition">
              ${t('end_test_count', `End Test (${spots.length} spot${spots.length === 1 ? '' : 's'} saved)`)}
            </button>
          ` : ''}
        </div>
      `;
    } else if (step === 'SAVED') {
      bodyHtml = `
        <div class="py-6 flex flex-col items-center justify-center gap-3 text-center">
          <div class="w-12 h-12 rounded-full bg-emerald-50 dark:bg-emerald-950/40 text-[#0E5431] dark:text-emerald-300 flex items-center justify-center">
            ${icon('shieldCheck', 'w-6 h-6')}
          </div>
          <p class="text-sm font-bold text-slate-800 dark:text-white">${t('soil_test_spot_saved', `${escapeHtml(lastSavedLabel)} saved`)}</p>
          <p class="text-xs text-slate-400">${t('soil_test_move_probe_desc', 'Move the probe to the next spot, then tap Scan New Spot when it\'s in place.')}</p>
          <button type="button" id="soil-test-scan-next-btn" class="w-full py-3 rounded-full bg-[#0E5431] hover:bg-[#083820] text-white text-sm font-bold shadow-sm transition active:scale-95 mt-2">
            ${t('soil_test_scan_new_spot_btn', 'Scan New Spot')}
          </button>
          <button type="button" id="soil-test-end-btn-saved" class="w-full py-2 rounded-full text-rose-600 dark:text-rose-400 text-xs font-bold hover:bg-rose-50 dark:hover:bg-rose-950/30 transition">
            ${t('end_test_count', `End Test (${spots.length} spot${spots.length === 1 ? '' : 's'} saved)`)}
          </button>
        </div>
      `;
    } else if (step === 'FINALIZED') {
      bodyHtml = `
        <div class="py-4 flex flex-col items-center justify-center gap-3 text-center">
          <div class="w-12 h-12 rounded-full bg-emerald-50 dark:bg-emerald-950/40 text-[#0E5431] dark:text-emerald-300 flex items-center justify-center">
            ${icon('shieldCheck', 'w-6 h-6')}
          </div>
          <p class="text-sm font-bold text-slate-800 dark:text-white">${t('soil_test_saved', 'Test report saved')}</p>
          <p class="text-xs text-slate-500">${escapeHtml(reportName)} • ${spots.length} spot${spots.length === 1 ? '' : 's'}</p>
          ${exportInfo?.ok ? `<p class="text-[11px] text-emerald-600 font-mono">${escapeHtml(exportInfo.filename)}</p>` : `<p class="text-[11px] text-amber-600">${t('soil_test_export_failed', 'Could not export the file - the report is still saved in the app.')}</p>`}
          <button type="button" id="soil-test-done-btn" class="w-full py-2.5 rounded-full bg-[#0E5431] text-white text-xs font-bold mt-2">${t('done', 'Done')}</button>
        </div>
      `;
    }

    overlay.innerHTML = `
      <div class="bg-white dark:bg-slate-900 rounded-3xl p-5 max-w-sm w-full shadow-2xl border border-slate-200 dark:border-slate-800 space-y-4">
        <div class="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-2.5">
          <h3 class="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
            ${icon('soil', 'w-4 h-4 text-[#0E5431]')}
            <span>${t('soil_test_modal_title', 'Guided Soil Test')}</span>
          </h3>
          ${step !== 'CAPTURING' && step !== 'FINALIZING' ? `
            <button type="button" id="soil-test-close-btn" class="p-1 rounded-full text-slate-400 hover:text-slate-600 dark:hover:text-slate-200">
              ${icon('x', 'w-4 h-4')}
            </button>
          ` : ''}
        </div>
        ${bodyHtml}
      </div>
    `;

    attachEvents();
  }

  function attachEvents() {
    overlay.querySelector('#soil-test-close-btn')?.addEventListener('click', close);

    overlay.querySelector('#soil-test-start-btn')?.addEventListener('click', () => {
      const input = overlay.querySelector('#soil-test-name-input');
      reportName = (input?.value || '').trim() || 'Soil Test';
      startCapture();
    });
    overlay.querySelector('#soil-test-name-input')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') overlay.querySelector('#soil-test-start-btn')?.click();
    });

    overlay.querySelector('#soil-test-retry-btn')?.addEventListener('click', retestCurrentSpot);
    overlay.querySelector('#soil-test-end-btn-error')?.addEventListener('click', endTest);

    overlay.querySelector('#soil-test-retest-btn')?.addEventListener('click', retestCurrentSpot);
    overlay.querySelector('#soil-test-save-next-btn')?.addEventListener('click', () => {
      const labelInput = overlay.querySelector('#soil-test-spot-label-input');
      saveCurrentSpot((labelInput?.value || '').trim());
    });
    overlay.querySelector('#soil-test-end-btn')?.addEventListener('click', endTest);

    overlay.querySelector('#soil-test-scan-next-btn')?.addEventListener('click', startCapture);
    overlay.querySelector('#soil-test-end-btn-saved')?.addEventListener('click', endTest);

    overlay.querySelector('#soil-test-done-btn')?.addEventListener('click', close);
  }

  render();
  return overlay;
}

/**
 * List + detail viewer for previously saved soil test sessions, with a
 * re-export action - mirrors the spectroscope's local scan archive pattern.
 */
export function createSoilTestReportsModal({ onClose } = {}) {
  const overlay = document.createElement('div');
  overlay.className = "fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4";

  let sessions = loadSoilTestSessions();
  let openSessionId = null;

  function close() {
    if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
    if (onClose) onClose();
  }

  function render() {
    const openSession = sessions.find(s => s.id === openSessionId);

    overlay.innerHTML = `
      <div class="bg-white dark:bg-slate-900 rounded-3xl p-5 ${openSession ? 'max-w-md' : 'max-w-sm'} w-full max-h-[85vh] shadow-2xl border border-slate-200 dark:border-slate-800 flex flex-col">
        <div class="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-2.5 mb-3 shrink-0">
          <h3 class="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
            ${icon('history', 'w-4 h-4 text-[#0E5431]')}
            <span>${openSession ? escapeHtml(openSession.reportName) : t('soil_test_reports_title', 'Soil Test Reports')}</span>
          </h3>
          <button type="button" id="soil-reports-close-btn" class="p-1 rounded-full text-slate-400 hover:text-slate-600 dark:hover:text-slate-200">
            ${icon('x', 'w-4 h-4')}
          </button>
        </div>

        <div class="overflow-y-auto space-y-2 pr-1 flex-1">
          ${openSession ? `
            <button type="button" id="soil-reports-back-btn" class="text-xs font-bold text-[#0E5431] dark:text-emerald-400 mb-1">&larr; ${t('back', 'Back')}</button>
            <p class="text-[11px] text-slate-400 mb-2">${new Date(openSession.endedAt || openSession.createdAt).toLocaleString()} • ${Number(openSession.spots?.length) || 0} ${t('spots', 'spots')}</p>
            <div class="overflow-x-auto rounded-2xl border border-slate-200 dark:border-slate-700">
              <table class="w-full text-[10px] sm:text-[11px] border-collapse">
                <thead class="sticky top-0 z-10">
                  <tr class="bg-slate-100 dark:bg-slate-800">
                    <th class="px-2 py-1.5 text-left font-bold text-slate-600 dark:text-slate-300 whitespace-nowrap">${t('soil_col_spot', 'Spot')}</th>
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
                  ${openSession.spots.map((spot, i) => `
                    <tr class="${i % 2 === 0 ? 'bg-white dark:bg-slate-900' : 'bg-slate-50 dark:bg-slate-850'} border-t border-slate-100 dark:border-slate-800">
                      <td class="px-2 py-1.5 whitespace-nowrap font-bold text-slate-800 dark:text-white">${escapeHtml(spot.label)}</td>
                      <td class="px-2 py-1.5 text-right font-mono text-slate-800 dark:text-white">${fmtNum(spot.raw?.temperature_c, 1)}</td>
                      <td class="px-2 py-1.5 text-right font-mono font-bold text-emerald-700 dark:text-emerald-300">${fmtNum(spot.raw?.moisture_vwc, 1)}</td>
                      <td class="px-2 py-1.5 text-right font-mono text-slate-800 dark:text-white">${fmtNum(spot.raw?.ec_us_cm, 1)}</td>
                      <td class="px-2 py-1.5 text-right font-mono text-amber-700 dark:text-amber-300">${fmtNum(spot.raw?.ph, 1)}</td>
                      <td class="px-2 py-1.5 text-right font-mono text-slate-800 dark:text-white">${fmtNum(spot.raw?.nitrogen_mg_kg, 0)}</td>
                      <td class="px-2 py-1.5 text-right font-mono text-slate-800 dark:text-white">${fmtNum(spot.raw?.phosphorus_mg_kg, 0)}</td>
                      <td class="px-2 py-1.5 text-right font-mono text-slate-800 dark:text-white">${fmtNum(spot.raw?.potassium_mg_kg, 0)}</td>
                      <td class="px-2 py-1.5 text-right font-mono text-slate-800 dark:text-white">${fmtNum(spot.raw?.fertility_mg_kg, 0)}</td>
                    </tr>
                  `).join('')}
                </tbody>
              </table>
            </div>
            <button type="button" id="soil-reports-export-btn" class="w-full mt-2 py-2.5 rounded-full bg-[#0E5431] text-white text-xs font-bold flex items-center justify-center gap-1.5">
              ${icon('download', 'w-3.5 h-3.5')}
              <span>${t('export_csv', 'Export CSV')}</span>
            </button>
          ` : (sessions.length === 0 ? `
            <div class="py-8 text-center text-xs text-slate-400">${t('soil_test_no_reports', 'No saved soil tests yet. Start a Guided Soil Test to create one.')}</div>
          ` : sessions.map(s => `
            <button type="button" data-session-id="${escapeHtml(s.id)}" class="soil-report-row w-full text-left p-3 rounded-xl bg-slate-50 dark:bg-slate-850 border border-slate-200 dark:border-slate-700 hover:border-emerald-400 transition">
              <div class="flex items-center justify-between">
                <span class="text-xs font-bold text-slate-800 dark:text-white truncate">${escapeHtml(s.reportName)}</span>
                <span class="text-[10px] font-mono text-slate-400">${Number(s.spots?.length) || 0} ${t('spots', 'spots')}</span>
              </div>
              <div class="text-[10px] text-slate-400 mt-0.5">${new Date(s.endedAt || s.createdAt).toLocaleString()}</div>
            </button>
          `).join(''))}
        </div>
      </div>
    `;

    attachEvents();
  }

  function attachEvents() {
    overlay.querySelector('#soil-reports-close-btn')?.addEventListener('click', close);
    overlay.querySelector('#soil-reports-back-btn')?.addEventListener('click', () => {
      openSessionId = null;
      render();
    });
    overlay.querySelectorAll('.soil-report-row').forEach(btn => {
      btn.addEventListener('click', () => {
        openSessionId = btn.getAttribute('data-session-id');
        render();
      });
    });
    overlay.querySelector('#soil-reports-export-btn')?.addEventListener('click', async () => {
      const session = sessions.find(s => s.id === openSessionId);
      if (session) await exportSession(session);
    });
  }

  render();
  return overlay;
}
