/**
 * Module 1 Dashboard: Drip Irrigation Management
 * Strict NO-EMOJI vector UI styled after the lush forest green farm mobile theme.
 * Features:
 *   - Unlimited independent dynamic valves (add, edit, toggle, delete)
 *   - Tactile ON/OFF toggle with status pills: Command Sent -> Acknowledged -> Valve ON / Valve OFF -> Fault / Disconnected
 *   - Multi-slot schedule builder (Slot name, Start/End times, Days, Target volume, Flow limit, Active toggle)
 *   - Live Water Flow Meter widget: Current flow (L/min), session consumption (L), daily consumption (L), animated ripple
 *   - Safety & Emergency Killswitch with confirmation modal
 *   - Compatible with existing tests: .valve-actuate-btn, data-action, data-gate-id, .timer-btn[data-duration]
 */

import { icon } from '../../utils/icons.js';
import { t, onLocaleChange, getCropName } from '../../utils/i18n.js';
import {
  irrigationControllerAdapter,
  VALVE_STATES
} from '../../hardware/irrigationControllerAdapter.js';
import { firestoreService } from '../../firebase/firestoreService.js';
import { backendSyncService } from '../../firebase/backendSyncService.js';
import { remoteConfig } from '../../remote-config/index.js';
import { createLiveValveTelemetryGrid } from '../LiveValveTelemetryGrid.js';

function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

export function createIrrigationManagementView({
  plots = [],
  onActuateValve,
  onEmergencyStop
}) {
  const container = document.createElement('div');
  container.className = "irrigation-management-view w-full space-y-4 pb-36 sm:pb-40 text-slate-800 dark:text-slate-100 select-none overflow-x-hidden";

  // Selected duration for manual open countdown (default 45 min for test compatibility)
  let selectedDurationMin = 45;

  // Active pulse animation state
  let activePulseAnimation = null;

  // Pipe burst safety alert message
  let safetyAlertMessage = null;

  // Track status transitions: 'IDLE' | 'COMMAND_SENT' | 'ACKNOWLEDGED' | 'ON' | 'OFF' | 'FAULT'
  const valveStatusPills = new Map();

  // Keep an internal mutable list of plots that stays synchronized when parent
  // updates arrive via container.updatePlots() or local add/delete actions.
  let activePlots = Array.isArray(plots) ? [...plots] : [];

  // Live six-zone valve telemetry grid. Created once and re-mounted after each
  // render so it keeps updating in place from the WebSocket bridge.
  const liveTelemetryGrid = createLiveValveTelemetryGrid({ plots: activePlots });

  // Real, backend/Firestore-persisted irrigation schedules for the active farm
  // (replaces the old irrigationControllerAdapter-only stub, which never
  // persisted anywhere and had no execution path).
  let farmSchedules = [];

  async function loadFarmSchedules() {
    const farmId = firestoreService.currentFarmId;
    if (!farmId) return;
    try {
      const res = await backendSyncService.listSchedules({ farmId });
      if (res.ok) {
        farmSchedules = Array.isArray(res.schedules) ? res.schedules : [];
        render();
      }
    } catch (e) {
      console.warn('[IrrigationManagementView] Could not load schedules:', e?.message || e);
    }
  }

  function addMinutesToTime(hhmm, minutesToAdd) {
    if (!hhmm || !hhmm.includes(':')) return hhmm;
    const [h, m] = hhmm.split(':').map(Number);
    const total = ((h * 60 + m + Number(minutesToAdd || 0)) % (24 * 60) + 24 * 60) % (24 * 60);
    return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
  }

  function minutesBetweenTimes(startHHMM, endHHMM) {
    if (!startHHMM || !endHHMM) return 20;
    const [sh, sm] = startHHMM.split(':').map(Number);
    const [eh, em] = endHHMM.split(':').map(Number);
    let diff = (eh * 60 + em) - (sh * 60 + sm);
    if (diff <= 0) diff += 24 * 60;
    return diff;
  }

  // Reconcile the hardware controller singleton deterministically against the
  // farmer's real plots (keyed by plot.id) so deleted or prior-session valves
  // never linger and newly created valves never duplicate.
  irrigationControllerAdapter.reconcileValvesFromPlots(activePlots);

  // Only auto-open valves if the user explicitly configured minOpenValves > 0
  if (irrigationControllerAdapter.getMinOpenValves() > 0) {
    irrigationControllerAdapter.ensureMinimumValvesOpen();
  }

  function render() {
    try {
      const scrollParent = container.closest('main') || container.parentElement;
      const prevScroll = scrollParent ? scrollParent.scrollTop : 0;

      const valves = irrigationControllerAdapter.getAllValves ? irrigationControllerAdapter.getAllValves() : [];
      const telemetry = irrigationControllerAdapter.getTelemetry ? irrigationControllerAdapter.getTelemetry() : { totalActiveFlowRateLph: 0, totalLitersDeliveredAllTime: 0, totalLitersToday: 0, mainlinePressureBar: 2.1 };
      const activeValvesCount = valves.filter(v => v.state === VALVE_STATES.OPEN).length;
      const currentFlowLpm = (((telemetry && telemetry.totalActiveFlowRateLph) || 0) / 60).toFixed(1);

    container.innerHTML = `
      <!-- 1. Header Card with Live Water Flow Meter -->
      <div class="bg-gradient-to-br from-[#0E5431] to-[#083820] text-white rounded-3xl p-5 shadow-lg border border-emerald-800/30">
        <div class="flex items-center justify-between mb-3">
          <div class="flex items-center gap-2">
            <div class="w-8 h-8 rounded-full bg-white/10 flex items-center justify-center text-emerald-300">
              ${icon('droplet', 'w-4 h-4')}
            </div>
            <div>
              <h2 class="text-base font-bold tracking-tight">${t('irrigation_title')}</h2>
              <p class="text-[11px] text-emerald-200/80">${t('irrigation_subtitle')}</p>
            </div>
          </div>

          <!-- Emergency Killswitch -->
          <button 
            type="button" 
            id="irrigation-emergency-kill-btn"
            class="px-3.5 py-1.5 rounded-full bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold flex items-center gap-1.5 shadow-md border border-rose-400/30 transition transform active:scale-95"
          >
            ${icon('power', 'w-3.5 h-3.5')}
            <span>${t('valve_killswitch')}</span>
          </button>
        </div>

        <!-- Flow Meter Stats Grid -->
        <div class="grid grid-cols-3 gap-1.5 sm:gap-2 mt-4 pt-3 border-t border-emerald-700/40">
          <div class="bg-white/10 rounded-2xl p-2 sm:p-2.5 flex flex-col justify-between min-w-0">
            <span class="text-[9px] sm:text-[10px] text-emerald-200/90 font-semibold leading-tight min-h-[26px] flex items-center break-words whitespace-normal">${t('flow_rate_live', 'Live Flow')}</span>
            <div class="flex flex-col my-1 min-w-0">
              <span class="text-base sm:text-lg font-black text-white font-mono leading-none">${currentFlowLpm}</span>
              <span class="text-[8.5px] sm:text-[9px] text-emerald-300 font-bold leading-tight mt-0.5 break-words whitespace-normal">${t('unit_lpm', 'L/min')}</span>
            </div>
            <div class="flex items-center gap-1 mt-1 text-[8px] sm:text-[8.5px] text-emerald-300/90 leading-tight">
              <span class="w-1.5 h-1.5 rounded-full shrink-0 ${activeValvesCount > 0 ? 'bg-emerald-400 animate-ping' : 'bg-slate-400'}"></span>
              <span class="font-medium break-words whitespace-normal leading-none">${activeValvesCount} ${t('valves_active', 'Active')}</span>
            </div>
          </div>

          <div class="bg-white/10 rounded-2xl p-2 sm:p-2.5 flex flex-col justify-between min-w-0">
            <span class="text-[9px] sm:text-[10px] text-emerald-200/90 font-semibold leading-tight min-h-[26px] flex items-center break-words whitespace-normal">${t('flow_session', 'Session Volume')}</span>
            <div class="flex flex-col my-1 min-w-0">
              <span class="text-base sm:text-lg font-black text-white font-mono leading-none">${telemetry.totalLitersDeliveredAllTime.toFixed(0)}</span>
              <span class="text-[8.5px] sm:text-[9px] text-emerald-300 font-bold leading-tight mt-0.5 break-words whitespace-normal">${t('liters', 'L')}</span>
            </div>
            <span class="text-[8px] sm:text-[8.5px] text-emerald-300/90 mt-1 break-words whitespace-normal leading-none font-mono">${t('latching_12v', 'Holds Position')}</span>
          </div>

          <div class="bg-white/10 rounded-2xl p-2 sm:p-2.5 flex flex-col justify-between min-w-0">
            <span class="text-[9px] sm:text-[10px] text-emerald-200/90 font-semibold leading-tight min-h-[26px] flex items-center break-words whitespace-normal">${t('flow_today', 'Daily Total')}</span>
            <div class="flex flex-col my-1 min-w-0">
              <span class="text-base sm:text-lg font-black text-white font-mono leading-none">${telemetry.totalLitersToday.toFixed(0)}</span>
              <span class="text-[8.5px] sm:text-[9px] text-emerald-300 font-bold leading-tight mt-0.5 break-words whitespace-normal">${t('liters', 'L')}</span>
            </div>
            <span class="text-[8px] sm:text-[8.5px] text-emerald-300/90 mt-1 break-words whitespace-normal leading-none font-mono">${telemetry.mainlinePressureBar.toFixed(2)} ${t('bar_line', 'Bar Line')}</span>
          </div>
        </div>
      </div>

      <!-- Active valve change banner -->
      ${activePulseAnimation ? `
        <div class="p-3.5 rounded-2xl border flex items-center justify-between shadow-sm animate-fadeIn ${
          activePulseAnimation.action === 'OPEN'
            ? 'bg-emerald-50 dark:bg-emerald-950/60 border-emerald-400 text-[#0E5431] dark:text-emerald-300'
            : 'bg-amber-50 dark:bg-amber-950/60 border-amber-400 text-amber-900 dark:text-amber-200'
        }">
          <div class="flex items-center gap-2.5">
            <div class="w-8 h-8 rounded-xl flex items-center justify-center shadow-sm ${
              activePulseAnimation.action === 'OPEN' ? 'bg-[#0E5431] text-white animate-pulse' : 'bg-amber-600 text-white animate-pulse'
            }">
              ${icon(activePulseAnimation.action === 'OPEN' ? 'droplet' : 'pause', 'w-4 h-4')}
            </div>
            <div>
              <div class="text-xs font-bold">
                ${activePulseAnimation.action === 'OPEN'
                  ? t('pulse_actuated_gate_open', 'Zone {gate} is now OPEN').replace('{gate}', escapeHtml(activePulseAnimation.gateId))
                  : t('pulse_actuated_gate_close', 'Zone {gate} is now CLOSED').replace('{gate}', escapeHtml(activePulseAnimation.gateId))}
              </div>
              <p class="text-[10px] opacity-80">${t('bistable_zero_current', 'Valve holds its position without using power.')}</p>
            </div>
          </div>
          <span class="w-2.5 h-2.5 rounded-full ${activePulseAnimation.action === 'OPEN' ? 'bg-emerald-500 animate-ping' : 'bg-amber-500 animate-ping'}"></span>
        </div>
      ` : ''}

      <!-- Hydraulic Pipe Burst Safety Alert Banner -->
      ${safetyAlertMessage ? `
        <div class="p-3.5 rounded-2xl bg-amber-50 dark:bg-amber-950/70 border-2 border-amber-500 text-amber-950 dark:text-amber-200 shadow-md animate-bounce-short">
          <div class="flex items-start gap-3">
            <div class="w-8 h-8 rounded-xl bg-amber-500 text-white flex items-center justify-center shrink-0 font-bold">
              ${icon('alert-triangle', 'w-5 h-5')}
            </div>
            <div class="flex-1 min-w-0">
              <h4 class="text-xs font-bold text-amber-900 dark:text-amber-100 flex items-center gap-1.5">
                <span>${t('pipe_safety_alert_title', 'Hydraulic Safety Alert')}</span>
              </h4>
              <p class="text-[11px] mt-0.5 leading-snug font-medium text-amber-800 dark:text-amber-200">
                ${escapeHtml(safetyAlertMessage)}
              </p>
            </div>
            <button type="button" id="dismiss-safety-alert-btn" class="text-amber-700 dark:text-amber-300 hover:text-amber-900 text-xs font-bold px-2 py-1 rounded-lg bg-amber-200/60 dark:bg-amber-800/60 transition cursor-pointer">
              ${t('ok_got_it', 'Got it')}
            </button>
          </div>
        </div>
      ` : ''}

      <!-- 1b. Live Valve Telemetry Grid (mounted after render) -->
      <div id="live-valve-telemetry-slot"></div>

      <!-- 2. Manual Timer Duration Selector (Required for automated tests) -->
      <div class="bg-white dark:bg-slate-900 rounded-3xl p-4 shadow-sm border border-emerald-900/5 dark:border-slate-800 space-y-2">
        <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
          <span class="text-xs font-bold text-slate-700 dark:text-slate-300 flex items-center gap-1.5">
            ${icon('clock', 'w-4 h-4 text-[#0E5431] dark:text-emerald-400')}
            <span>${t('pulse_duration', 'Actuation Pulse Duration:')}</span>
          </span>
          <div class="flex items-center gap-1.5 flex-wrap">
            ${[15, 30, 45, 60].map(dur => `
              <button 
                type="button" 
                data-duration="${dur}"
                class="timer-btn px-2.5 py-1 rounded-xl text-xs font-semibold transition ${
                  selectedDurationMin === dur 
                    ? 'bg-[#0E5431] text-white shadow-sm' 
                    : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 hover:bg-slate-200'
                }"
              >
                ${dur}${t('unit_minute_short', 'm')}
              </button>
            `).join('')}

            <div class="flex items-center gap-1 bg-slate-100 dark:bg-slate-800 rounded-xl px-2.5 py-1 border border-slate-200 dark:border-slate-700">
              <input 
                type="number" 
                id="custom-duration-input" 
                min="1" 
                max="360" 
                value="${selectedDurationMin}" 
                class="w-12 bg-transparent text-xs font-mono font-bold text-center text-slate-800 dark:text-white focus:outline-none"
                title="Custom Duration (Minutes)"
              />
              <span class="text-[10px] text-slate-400 font-mono">${t('unit_minute_short', 'min')}</span>
            </div>
          </div>
        </div>
      </div>

      <!-- 3. Dynamic Multi-Valve Control List -->
      <div class="bg-white dark:bg-slate-900 rounded-3xl p-4 shadow-sm border border-emerald-900/5 dark:border-slate-800 space-y-3">
        <div class="flex items-center justify-between pb-2 border-b border-slate-100 dark:border-slate-800">
          <div>
            <h3 class="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
              ${icon('layers', 'w-4 h-4 text-[#0E5431]')}
              <span>${t('dynamic_solenoids', 'Dynamic Hydraulic Solenoids')}</span>
            </h3>
            <p class="text-[11px] text-slate-500">${t('bistable_latching_desc', 'No power needed to hold the valve open')}</p>
          </div>

          <button 
            type="button" 
            id="btn-add-valve"
            class="px-3 py-1.5 rounded-full bg-emerald-50 dark:bg-emerald-950/60 hover:bg-emerald-100 text-[#0E5431] dark:text-emerald-300 text-xs font-bold flex items-center gap-1 transition border border-emerald-600/20"
          >
            ${icon('plus', 'w-3.5 h-3.5')}
            <span>${t('valve_add')}</span>
          </button>
        </div>

        <!-- Hydraulic Pipe Burst Safety Status Card -->
        <div class="flex items-center justify-between px-3.5 py-2.5 rounded-2xl bg-emerald-50/70 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800/60 text-xs min-w-0">
          <div class="flex items-center gap-2 min-w-0">
            <span class="w-2.5 h-2.5 rounded-full shrink-0 ${irrigationControllerAdapter.getMinOpenValves() > 0 ? 'bg-emerald-500 animate-pulse' : 'bg-slate-400'}"></span>
            <div class="min-w-0">
              <span class="font-bold text-emerald-950 dark:text-emerald-100 block truncate">
                ${irrigationControllerAdapter.getMinOpenValves() > 0 
                  ? t('pipe_safety_active_badge', 'Safety Interlock: At least {count} open valve(s) required').replace('{count}', irrigationControllerAdapter.getMinOpenValves())
                  : t('manual_mode', 'Manual Mode (0 Always Open)')}
              </span>
              <span class="text-[10px] text-emerald-700 dark:text-emerald-400 truncate block">
                ${t('min_valves_desc', 'Keeps line open to prevent pressure blast damage')}
              </span>
            </div>
          </div>
          <span class="px-2 py-0.5 rounded-full bg-emerald-200/80 dark:bg-emerald-800/60 text-emerald-900 dark:text-emerald-200 text-[10.5px] font-mono font-bold shrink-0 ml-2">
            ${valves.filter(v => v.state === VALVE_STATES.OPEN).length} ${t('valve_open', 'Open')}
          </span>
        </div>

        <!-- Valves Grid -->
        <div class="space-y-2.5" id="valves-list-container">
          ${valves.length === 0 ? `
            <div class="bg-white dark:bg-slate-900 rounded-3xl p-5 border border-dashed border-slate-200 dark:border-slate-700 text-center">
              <p class="text-xs font-bold text-slate-700 dark:text-slate-300">${t('no_valves_yet', 'No valves yet')}</p>
              <p class="text-[11px] text-slate-400 mt-1">${t('no_valves_yet_desc', 'Add your first solenoid valve to start controlling irrigation.')}</p>
            </div>
          ` : valves.map(valve => {
            const matchingPlot = activePlots.find(p => p.id === valve.plotId || p.id === valve.id);
            const plotExecStatus = String(matchingPlot?.valve?.executionStatus || '').toUpperCase();
            const isOpen = (matchingPlot?.valve?.state || valve.state) === VALVE_STATES.OPEN;
            let liveDerivedPill = isOpen ? 'ON' : 'OFF';
            if (matchingPlot?.valve?.deviceId && matchingPlot?.valve?.deviceOnline === false) {
              liveDerivedPill = 'OFFLINE';
            } else if (plotExecStatus === 'PENDING') {
              liveDerivedPill = 'COMMAND_SENT';
            } else if (plotExecStatus === 'OFFLINE') {
              liveDerivedPill = 'OFFLINE';
            } else if (plotExecStatus === 'TIMEOUT') {
              liveDerivedPill = 'TIMEOUT';
            } else if (plotExecStatus === 'FAILED') {
              liveDerivedPill = 'FAULT';
            }
            const currentPill = valveStatusPills.get(valve.id) || liveDerivedPill;
            const targetAction = isOpen ? 'CLOSE' : 'OPEN';
            const closeCheck = isOpen ? irrigationControllerAdapter.canCloseValve(valve.id) : { allowed: true };
            const mustStayOpen = isOpen && !closeCheck.allowed;

            return `
              <div 
                data-valve-id="${escapeHtml(valve.id)}"
                class="valve-card p-3 rounded-2xl border transition-all min-w-0 overflow-hidden ${
                  isOpen 
                    ? 'bg-emerald-50/60 dark:bg-emerald-950/30 border-emerald-500/40 shadow-sm' 
                    : 'bg-slate-50/60 dark:bg-slate-850 border-slate-200 dark:border-slate-700/60'
                }"
              >
                <div class="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 min-w-0">
                  <!-- Left: Valve Info -->
                  <div class="flex items-center gap-2.5 min-w-0 flex-1">
                    <div class="w-9 h-9 rounded-xl flex items-center justify-center font-mono font-bold text-xs shrink-0 ${
                      isOpen 
                        ? 'bg-[#0E5431] text-white shadow-sm' 
                        : 'bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-300'
                    }">
                      ${escapeHtml(valve.gateIdentifier || 'G')}
                    </div>

                    <div class="flex flex-col min-w-0 flex-1">
                      <div class="flex items-center gap-1.5 flex-wrap min-w-0">
                        <span class="text-xs font-bold text-slate-900 dark:text-white break-words leading-snug">${escapeHtml(getValveDisplayName(valve))}</span>
                        <!-- Status Pill -->
                        ${renderStatusPill(currentPill)}
                        ${mustStayOpen ? `
                          <span class="inline-flex items-center gap-1 text-[9px] font-semibold px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 dark:bg-amber-950/80 dark:text-amber-300 border border-amber-300/60 dark:border-amber-700/60 shrink-0">
                            ${icon('lock', 'w-2.5 h-2.5')}
                            <span>${t('min_valves_must_remain_open', 'Must Stay Open')}</span>
                          </span>
                        ` : ''}
                      </div>
                      <div class="flex items-center gap-1 text-[10px] text-slate-500 font-mono mt-0.5 truncate min-w-0">
                        <span class="truncate">${t('flow_rate', 'Rate')}: ${Number(valve.nominalFlowRateLph) || 450} ${t('unit_lph', 'LPH')}</span>
                        <span>•</span>
                        <span class="truncate">${Number(valve.litersDeliveredSession || 0).toFixed(0)} ${t('liters', 'L')}</span>
                      </div>
                    </div>
                  </div>

                  <!-- Right: Manual Toggle & Actions -->
                  <div class="flex items-center gap-1.5 shrink-0 self-end sm:self-auto flex-wrap">
                    <!-- Tactile Toggle Switch (Preserves .valve-actuate-btn class + data-action/data-gate-id/data-valve-id for CDP automated testing) -->
                    <div class="flex items-center gap-1.5 shrink-0">
                      <span class="text-[9px] font-bold uppercase tracking-wide ${isOpen ? 'text-[#0E5431] dark:text-emerald-400' : 'text-slate-400'}">
                        ${isOpen ? t('valve_irrigate', 'Irrigate') : t('valve_status_off', 'Off')}
                      </span>
                      <button
                        type="button"
                        role="switch"
                        aria-checked="${isOpen}"
                        data-valve-id="${escapeHtml(valve.id)}"
                        data-gate-id="${escapeHtml(valve.gateIdentifier)}"
                        data-action="${escapeHtml(targetAction)}"
                        title="${isOpen ? t('valve_close', 'Close') : t('valve_irrigate', 'Irrigate')}"
                        class="valve-actuate-btn relative inline-flex items-center h-6 w-11 rounded-full transition-colors shadow-sm active:scale-95 shrink-0 ${
                          isOpen
                            ? (mustStayOpen ? 'bg-amber-600' : 'bg-[#0E5431]')
                            : 'bg-slate-300 dark:bg-slate-700'
                        }"
                      >
                        <span class="inline-block w-5 h-5 rounded-full bg-white shadow-md transform transition-transform flex items-center justify-center ${isOpen ? 'translate-x-5' : 'translate-x-0.5'}">
                          ${mustStayOpen ? icon('lock', 'w-3 h-3 text-amber-600') : ''}
                        </span>
                      </button>
                    </div>

                    <!-- Edit / Rename Valve -->
                    <button 
                      type="button" 
                      data-edit-valve-id="${escapeHtml(valve.id)}"
                      data-plot-id="${escapeHtml(matchingPlot?.id || valve.plotId || valve.id)}"
                      class="p-1.5 rounded-full hover:bg-emerald-50 text-slate-400 hover:text-[#0E5431] transition shrink-0 cursor-pointer"
                      title="${t('edit_valve_title', 'Rename / Edit Valve')}"
                    >
                      ${icon('edit', 'w-3.5 h-3.5')}
                    </button>

                    <!-- Delete Valve -->
                    <button 
                      type="button" 
                      data-delete-valve-id="${escapeHtml(valve.id)}"
                      data-plot-id="${escapeHtml(matchingPlot?.id || valve.plotId || valve.id)}"
                      class="p-1.5 rounded-full hover:bg-rose-50 text-slate-400 hover:text-rose-600 transition shrink-0 cursor-pointer"
                      title="${t('remove_valve_title', 'Remove Valve')}"
                    >
                      ${icon('trash', 'w-3.5 h-3.5')}
                    </button>
                  </div>
                </div>
              </div>
            `;
          }).join('')}
        </div>
      </div>

      <!-- 4. Multi-Slot Schedule Builder -->
      <div class="bg-white dark:bg-slate-900 rounded-3xl p-4 shadow-sm border border-emerald-900/5 dark:border-slate-800 space-y-3">
        <div class="flex items-center justify-between gap-2 pb-2 border-b border-slate-100 dark:border-slate-800">
          <div class="min-w-0 flex-1">
            <h3 class="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
              ${icon('calendar', 'w-4 h-4 text-[#0E5431] shrink-0')}
              <span>${t('schedules_title')}</span>
            </h3>
            <p class="text-[11px] text-slate-500">${t('watchdog_desc', 'Automatically closes the valve when its scheduled time is up')}</p>
          </div>

          <button
            type="button"
            id="btn-add-schedule"
            class="px-3 py-1.5 rounded-full bg-emerald-50 dark:bg-emerald-950/60 hover:bg-emerald-100 text-[#0E5431] dark:text-emerald-300 text-xs font-bold flex items-center gap-1 transition border border-emerald-600/20 shrink-0 whitespace-nowrap"
          >
            ${icon('plus', 'w-3.5 h-3.5 shrink-0')}
            <span>${t('schedule_add')}</span>
          </button>
        </div>

        <!-- Schedule Items -->
        <div class="space-y-2">
          ${renderSchedules(valves)}
        </div>
      </div>

      <!-- Add Valve Modal Container -->
      <div id="add-valve-modal" class="hidden fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4"></div>

      <!-- Edit / Rename Valve Modal Container -->
      <div id="edit-valve-modal" class="hidden fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4"></div>
      
      <!-- Add Schedule Modal Container -->
      <div id="add-schedule-modal" class="hidden fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center p-4"></div>
    `;

    const gridSlot = container.querySelector('#live-valve-telemetry-slot');
    if (gridSlot && !remoteConfig.isFeatureEnabled('live_valve_grid')) {
      gridSlot.remove();
    } else if (gridSlot) {
      liveTelemetryGrid.updatePlots(activePlots);
      gridSlot.appendChild(liveTelemetryGrid);
    }

    attachEvents(scrollParent, prevScroll);
    } catch (err) {
      console.error("[IrrigationManagementView] Safe render fallback:", err);
      container.innerHTML = `
        <div class="bg-white dark:bg-slate-900 rounded-3xl p-5 shadow-sm border border-emerald-900/10 dark:border-slate-800 text-center space-y-3">
          <div class="w-12 h-12 mx-auto rounded-full bg-emerald-50 text-[#0E5431] flex items-center justify-center">
            ${icon('droplet', 'w-6 h-6')}
          </div>
          <h3 class="text-sm font-bold text-slate-900 dark:text-white">Drip Irrigation Hub</h3>
          <p class="text-xs text-slate-500">Something went wrong loading your valves.</p>
          <button type="button" id="btn-irrigation-recovery-retry" class="px-4 py-2 rounded-full bg-[#0E5431] text-white text-xs font-bold">
            Refresh Valves
          </button>
        </div>
      `;
      container.querySelector('#btn-irrigation-recovery-retry')?.addEventListener('click', () => render());
    }
  }

  function getValveDisplayName(valve) {
    if (!valve) return '';
    const plot = activePlots.find(p => p.id === valve.plotId || p.id === valve.id);
    if (plot?.name) {
      return plot.name;
    }
    if (plot?.crop) {
      return `${t('zone_label', 'Zone')} ${plot.plotNumber || 1}: ${getCropName(plot.crop)}`;
    }
    return valve.name || valve.gateIdentifier || 'Valve';
  }

  function renderStatusPill(status) {
    switch (status) {
      case 'COMMAND_SENT':
        return `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-800 border border-amber-300 flex items-center gap-1">
          <span class="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse"></span>
          <span>${t('valve_status_sent')}</span>
        </span>`;
      case 'ACKNOWLEDGED':
        return `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-blue-100 text-blue-800 border border-blue-300 flex items-center gap-1">
          <span class="w-1.5 h-1.5 rounded-full bg-blue-500"></span>
          <span>${t('valve_status_ack')}</span>
        </span>`;
      case 'ON':
        return `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-[#0E5431] border border-emerald-300 flex items-center gap-1">
          <span class="w-1.5 h-1.5 rounded-full bg-[#0E5431] animate-ping"></span>
          <span>${t('valve_status_on')}</span>
        </span>`;
      case 'OFFLINE':
        return `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-200 text-slate-700 border border-slate-300 flex items-center gap-1">
          <span>Offline</span>
        </span>`;
      case 'TIMEOUT':
        return `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-900 border border-amber-300 flex items-center gap-1">
          <span>ACK Timeout</span>
        </span>`;
      case 'FAULT':
        return `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-100 text-rose-800 border border-rose-300 flex items-center gap-1">
          <span>${t('valve_status_fault')}</span>
        </span>`;
      default:
        return `<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-100 text-slate-600 border border-slate-200">
          ${t('valve_status_off')}
        </span>`;
    }
  }

  function renderSchedules(valves) {
    if (farmSchedules.length === 0) {
      return `<p class="text-xs text-slate-400 py-2 text-center">${t('no_schedules', 'No active schedules configured. Tap + to add one.')}</p>`;
    }

    const dayLabels = { Sun: 'Su', Mon: 'Mo', Tue: 'Tu', Wed: 'We', Thu: 'Th', Fri: 'Fr', Sat: 'Sa' };

    return farmSchedules.map(sch => {
      const valve = valves.find(v => v.id === sch.valveId || v.plotId === sch.plotId);
      const gate = valve?.gateIdentifier || 'G';
      const endTime = addMinutesToTime(sch.startTime, sch.durationMinutes);
      const daysText = Array.isArray(sch.daysOfWeek) && sch.daysOfWeek.length > 0 && sch.daysOfWeek.length < 7
        ? sch.daysOfWeek.map(d => dayLabels[d] || d).join(' ')
        : t('every_day', 'Every day');

      return `
      <div class="p-2.5 rounded-2xl bg-slate-50 dark:bg-slate-850 border border-slate-200 dark:border-slate-700 flex items-center justify-between">
        <div class="flex items-center gap-2">
          <div class="w-7 h-7 rounded-lg bg-emerald-100 text-[#0E5431] flex items-center justify-center text-xs font-bold font-mono">
            ${escapeHtml(gate)}
          </div>
          <div>
            <div class="text-xs font-bold text-slate-800 dark:text-white">${escapeHtml(sch.name)}</div>
            <div class="text-[10px] text-slate-500 font-mono">
              ${escapeHtml(sch.startTime)} - ${escapeHtml(endTime)} • ${escapeHtml(daysText)}
            </div>
          </div>
        </div>

        <div class="flex items-center gap-2">
          <span class="text-[10px] font-bold px-2 py-0.5 rounded-full ${sch.enabled ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-200 text-slate-600'}">
            ${sch.enabled ? t('status_active', 'ACTIVE') : t('status_paused', 'PAUSED')}
          </span>
          <button
            type="button"
            data-delete-schedule-id="${escapeHtml(sch.id)}"
            class="text-slate-400 hover:text-rose-600 p-1"
          >
            ${icon('trash', 'w-3.5 h-3.5')}
          </button>
        </div>
      </div>
    `;
    }).join('');
  }

  function attachEvents(scrollParent, prevScroll) {
    // Dismiss pipe burst safety alert
    container.querySelector('#dismiss-safety-alert-btn')?.addEventListener('click', () => {
      safetyAlertMessage = null;
      render();
    });

    // Custom Duration Input
    const customDurationInput = container.querySelector('#custom-duration-input');
    if (customDurationInput) {
      customDurationInput.addEventListener('change', (e) => {
        const val = parseInt(e.target.value, 10);
        if (!isNaN(val) && val > 0) {
          selectedDurationMin = Math.min(360, Math.max(1, val));
          render();
        }
      });
    }

    // Duration Buttons
    container.querySelectorAll('.timer-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const d = parseInt(btn.getAttribute('data-duration'), 10);
        if (!isNaN(d)) {
          selectedDurationMin = d;
          render();
        }
      });
    });

    // Tactile ON/OFF Toggle with ±12V pulse animations
    container.querySelectorAll('.valve-actuate-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const valveId = btn.getAttribute('data-valve-id');
        const gateId = btn.getAttribute('data-gate-id');
        const action = btn.getAttribute('data-action');

        if (!valveId) return;

        // Hydraulic Pipe Burst Protection Interlock:
        // If attempting to close a valve, check if it violates minimum open valve safety.
        if (action === 'CLOSE') {
          const check = irrigationControllerAdapter.canCloseValve(valveId);
          if (!check.allowed) {
            safetyAlertMessage = t('pipe_safety_alert_body', 'Pipe Burst Protection: At least {count} valve(s) must stay open. Please open another valve first before closing this one.')
              .replace('{count}', String(check.minRequired));
            render();
            return;
          }
        } else if (action === 'OPEN') {
          // Reset safety alert when opening another valve
          safetyAlertMessage = null;
        }

        // Trigger visible valve-change animation
        activePulseAnimation = {
          gateId: gateId || 'G',
          action
        };

        // Transition to PENDING immediately; wait for real hardware/backend ACK rather than faking confirmation
        valveStatusPills.set(valveId, 'COMMAND_SENT');
        render();

        try {
          const allValves = irrigationControllerAdapter.getAllValves();
          const targetValveObj = allValves.find(v => v.id === valveId);
          const matchingPlot = activePlots.find(
            p => p.id === targetValveObj?.plotId || p.id === targetValveObj?.id
          );

          let actResult = null;
          if (onActuateValve) {
            actResult = await onActuateValve({
              valveId,
              plotId: matchingPlot?.id || targetValveObj?.plotId || valveId,
              gateId,
              action,
              duration: selectedDurationMin,
              durationMinutes: selectedDurationMin
            });
          }

          if (actResult && actResult.success === false) {
            valveStatusPills.set(
              valveId,
              actResult.deviceOffline ? 'OFFLINE' : (actResult.timedOut ? 'TIMEOUT' : 'FAULT')
            );
          } else {
            if (action === 'OPEN') {
              await irrigationControllerAdapter.openValve(valveId, { durationMinutes: selectedDurationMin });
              valveStatusPills.set(valveId, 'ON');
            } else {
              await irrigationControllerAdapter.closeValve(valveId);
              valveStatusPills.set(valveId, 'OFF');
            }
          }
        } catch (e) {
          console.error(e);
          valveStatusPills.set(valveId, 'FAULT');
        }
        render();

        setTimeout(() => {
          activePulseAnimation = null;
          render();
        }, 4000);
      });
    });

    // Emergency Killswitch
    container.querySelector('#irrigation-emergency-kill-btn')?.addEventListener('click', async () => {
      const confirmed = typeof confirm !== 'undefined' ? confirm(t('valve_killswitch_confirm')) : true;
      if (confirmed) {
        await irrigationControllerAdapter.emergencyAllStop('MANUAL_USER_KILLSWITCH');
        if (onEmergencyStop) onEmergencyStop();
        render();
      }
    });

    // Edit / Rename Valve
    container.querySelectorAll('[data-edit-valve-id]').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-edit-valve-id');
        const plotId = btn.getAttribute('data-plot-id') || id;
        const valve = irrigationControllerAdapter.getAllValves().find(v => v.id === id);
        const matchingPlot = activePlots.find(p => p.id === plotId || p.id === id);
        if (valve || matchingPlot) {
          openEditValveModal(valve, matchingPlot, plotId);
        }
      });
    });

    // Delete Valve
    container.querySelectorAll('[data-delete-valve-id]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-delete-valve-id');
        const plotId = btn.getAttribute('data-plot-id') || id;
        const confirmed = typeof confirm !== 'undefined' ? confirm(`Delete valve ${id}?`) : true;
        if (id && confirmed) {
          irrigationControllerAdapter.unregisterValve(id);
          activePlots = activePlots.filter(p => p.id !== plotId);
          render();
          try {
            if (plotId) {
              await firestoreService.deletePlot(plotId);
            }
          } catch (err) {
            console.warn('[IrrigationManagementView] Could not delete valve from cloud farm:', err?.message || err);
          }
        }
      });
    });

    // Delete Schedule
    container.querySelectorAll('[data-delete-schedule-id]').forEach(btn => {
      btn.addEventListener('click', async () => {
        const schId = btn.getAttribute('data-delete-schedule-id');
        const farmId = firestoreService.currentFarmId;
        if (schId && farmId) {
          btn.disabled = true;
          const res = await backendSyncService.deleteSchedule({ farmId, scheduleId: schId });
          if (res.ok) {
            farmSchedules = farmSchedules.filter(s => s.id !== schId);
          } else {
            console.warn('[IrrigationManagementView] Could not delete schedule:', res.error);
          }
          render();
        }
      });
    });

    // Add Valve Modal Trigger
    container.querySelector('#btn-add-valve')?.addEventListener('click', () => {
      openAddValveModal();
    });

    // Add Schedule Modal Trigger
    container.querySelector('#btn-add-schedule')?.addEventListener('click', () => {
      openAddScheduleModal();
    });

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

  function openAddValveModal() {
    const modal = container.querySelector('#add-valve-modal');
    if (!modal) return;
    const maxPlotNum = activePlots.reduce((max, p) => Math.max(max, Number(p?.plotNumber) || 0), 0);
    const nextNum = Math.max(maxPlotNum, irrigationControllerAdapter.getAllValves().length) + 1;

    modal.innerHTML = `
      <div class="bg-white dark:bg-slate-900 rounded-3xl p-5 max-w-sm w-full shadow-2xl border border-slate-200 dark:border-slate-800 space-y-4">
        <div class="flex items-center justify-between border-b pb-2">
          <h3 class="text-sm font-bold text-slate-900 dark:text-white">${t('add_valve_title', 'Add New Solenoid Valve')}</h3>
          <button type="button" id="close-add-valve-modal" class="text-slate-400 hover:text-slate-600">
            ${icon('x', 'w-4 h-4')}
          </button>
        </div>

        <div class="space-y-3 text-xs">
          <div>
            <label class="font-bold text-slate-700 dark:text-slate-300">${t('valve_name_label', 'Valve Name')}</label>
            <input type="text" id="new-valve-name" maxlength="100" value="Zone ${nextNum} Lateral Drip" class="w-full mt-1 px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white" />
          </div>

          <div>
            <label class="font-bold text-slate-700 dark:text-slate-300">${t('gate_identifier_label', 'Gate Identifier')}</label>
            <input type="text" id="new-valve-gate" maxlength="10" value="G${nextNum}" class="w-full mt-1 px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white uppercase font-mono" />
          </div>

          <div>
            <label class="font-bold text-slate-700 dark:text-slate-300">${t('nominal_flow_rate_label', 'Nominal Flow Rate (LPH)')}</label>
            <input type="number" id="new-valve-flow" min="1" max="10000" value="450" class="w-full mt-1 px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white" />
          </div>
        </div>

        <div class="flex items-center gap-2 pt-2">
          <button type="button" id="confirm-add-valve" class="flex-1 py-2 rounded-full bg-[#0E5431] text-white text-xs font-bold hover:bg-[#093820] transition">
            ${t('save_valve_btn', 'Save Valve')}
          </button>
        </div>
      </div>
    `;

    modal.classList.remove('hidden');

    modal.querySelector('#close-add-valve-modal')?.addEventListener('click', () => {
      modal.classList.add('hidden');
    });

    let isSavingValve = false;
    modal.querySelector('#confirm-add-valve')?.addEventListener('click', async () => {
      if (isSavingValve) return;
      isSavingValve = true;

      const rawName = (modal.querySelector('#new-valve-name')?.value || '').trim();
      const rawGate = (modal.querySelector('#new-valve-gate')?.value || '').trim().toUpperCase().slice(0, 10);
      const rawFlow = parseFloat(modal.querySelector('#new-valve-flow')?.value);

      const name = (rawName || `Zone ${nextNum} Lateral Drip`).slice(0, 100);
      const gate = rawGate || `G${nextNum}`;
      const flow = Number.isFinite(rawFlow) && rawFlow > 0 ? Math.min(10000, rawFlow) : 450;

      // Deterministic plot ID shared across local hardware state, mockFirestore, and Cloud Firestore
      // so there is never a duplicate cosmetic valve ID alongside the cloud plot ID.
      const newPlotId = `plot-${Date.now()}-${Math.floor(Math.random() * 1000)}`;

      irrigationControllerAdapter.registerValve({
        id: newPlotId,
        plotId: newPlotId,
        gateIdentifier: gate,
        name,
        nominalFlowRateLph: flow,
        state: VALVE_STATES.CLOSED
      });

      const optimisticPlot = {
        id: newPlotId,
        name,
        plotNumber: nextNum,
        crop: null,
        stage: null,
        soilSensors: [],
        valve: { id: gate, name, state: 'CLOSED', flowRate: flow, timerEnd: null }
      };
      activePlots = [...activePlots, optimisticPlot];

      modal.classList.add('hidden');
      render();

      // Persist durably as a real plot/valve under the farmer's own farm (localStorage + Cloud Firestore).
      try {
        const createdPlot = await firestoreService.createPlot({
          id: newPlotId,
          name,
          plotNumber: nextNum,
          crop: null,
          stage: null,
          soilSensors: [],
          valve: { id: gate, name, state: 'CLOSED', flowRate: flow, timerEnd: null }
        });
        if (createdPlot?.id) {
          activePlots = activePlots.map(p => (p.id === newPlotId ? createdPlot : p));
        }
        if (createdPlot?._cloudSynced === false && firestoreService.useLive) {
          safetyAlertMessage = `Valve "${name}" saved on device; cloud database sync pending (${firestoreService.lastCloudError || 'check network/sign-in'}).`;
          render();
        }
      } catch (err) {
        console.warn('[IrrigationManagementView] Could not persist new valve to cloud farm:', err?.message || err);
        safetyAlertMessage = `Valve "${name}" saved locally, cloud sync error: ${err?.message || err}`;
        render();
      } finally {
        isSavingValve = false;
      }
    });
  }

  function openEditValveModal(valve, matchingPlot, plotId) {
    const modal = container.querySelector('#edit-valve-modal');
    if (!modal) return;
    const currentName = matchingPlot?.valve?.name || matchingPlot?.name || valve?.name || '';
    const currentGate = matchingPlot?.valve?.id || valve?.gateIdentifier || 'G1';
    const currentFlow = Number(matchingPlot?.valve?.flowRate ?? valve?.nominalFlowRateLph) || 450;

    modal.innerHTML = `
      <div class="bg-white dark:bg-slate-900 rounded-3xl p-5 max-w-sm w-full shadow-2xl border border-slate-200 dark:border-slate-800 space-y-4">
        <div class="flex items-center justify-between border-b pb-2">
          <h3 class="text-sm font-bold text-slate-900 dark:text-white">${t('edit_valve_title', 'Rename / Edit Valve')}</h3>
          <button type="button" id="close-edit-valve-modal" class="text-slate-400 hover:text-slate-600">
            ${icon('x', 'w-4 h-4')}
          </button>
        </div>

        <div class="space-y-3 text-xs">
          <div>
            <label class="font-bold text-slate-700 dark:text-slate-300">${t('valve_name_label', 'Valve Name')}</label>
            <input type="text" id="edit-valve-name" maxlength="100" value="${escapeHtml(currentName)}" class="w-full mt-1 px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white" />
          </div>

          <div>
            <label class="font-bold text-slate-700 dark:text-slate-300">${t('gate_identifier_label', 'Gate Identifier')}</label>
            <input type="text" id="edit-valve-gate" maxlength="24" value="${escapeHtml(currentGate)}" class="w-full mt-1 px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white uppercase font-mono" />
          </div>

          <div>
            <label class="font-bold text-slate-700 dark:text-slate-300">${t('nominal_flow_rate_label', 'Nominal Flow Rate (LPH)')}</label>
            <input type="number" id="edit-valve-flow" min="1" max="10000" value="${escapeHtml(String(currentFlow))}" class="w-full mt-1 px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white" />
          </div>
        </div>

        <div class="flex items-center gap-2 pt-2">
          <button type="button" id="confirm-edit-valve" class="flex-1 py-2 rounded-full bg-[#0E5431] text-white text-xs font-bold hover:bg-[#093820] transition">
            ${t('save_changes', 'Save Changes')}
          </button>
        </div>
      </div>
    `;

    modal.classList.remove('hidden');

    modal.querySelector('#close-edit-valve-modal')?.addEventListener('click', () => {
      modal.classList.add('hidden');
    });

    let isSavingEdit = false;
    modal.querySelector('#confirm-edit-valve')?.addEventListener('click', async () => {
      if (isSavingEdit) return;
      isSavingEdit = true;

      const rawName = (modal.querySelector('#edit-valve-name')?.value || '').trim();
      const rawGate = (modal.querySelector('#edit-valve-gate')?.value || '').trim().toUpperCase().slice(0, 24);
      const rawFlow = parseFloat(modal.querySelector('#edit-valve-flow')?.value);

      const nextName = (rawName || currentName || 'Valve').slice(0, 100);
      const nextGate = rawGate || currentGate || 'G1';
      const nextFlow = Number.isFinite(rawFlow) && rawFlow > 0 ? Math.min(10000, rawFlow) : currentFlow;

      const nextValve = {
        ...(matchingPlot?.valve || {}),
        id: nextGate,
        name: nextName,
        state: matchingPlot?.valve?.state || valve?.state || 'CLOSED',
        flowRate: nextFlow,
        timerEnd: matchingPlot?.valve?.timerEnd ?? null
      };

      activePlots = activePlots.map(p => (p.id === plotId ? { ...p, name: nextName, valve: nextValve } : p));
      irrigationControllerAdapter.reconcileValvesFromPlots(activePlots);
      modal.classList.add('hidden');
      render();

      try {
        const res = await firestoreService.updatePlot(plotId, {
          name: nextName,
          valve: nextValve
        });
        if (res?.cloudSynced === false && firestoreService.useLive) {
          safetyAlertMessage = `Valve rename saved locally; cloud database sync pending (${res?.error || firestoreService.lastCloudError || 'check network/sign-in'}).`;
          render();
        }
      } catch (err) {
        console.warn('[IrrigationManagementView] Could not persist valve rename to cloud farm:', err?.message || err);
        safetyAlertMessage = `Valve rename saved locally, cloud sync error: ${err?.message || err}`;
        render();
      } finally {
        isSavingEdit = false;
      }
    });
  }

  function openAddScheduleModal() {
    const modal = container.querySelector('#add-schedule-modal');
    if (!modal) return;
    const valves = irrigationControllerAdapter.getAllValves();

    modal.innerHTML = `
      <div class="bg-white dark:bg-slate-900 rounded-3xl p-5 max-w-sm w-full shadow-2xl border border-slate-200 dark:border-slate-800 space-y-4">
        <div class="flex items-center justify-between border-b pb-2">
          <h3 class="text-sm font-bold text-slate-900 dark:text-white">${t('add_schedule_title', 'Add Irrigation Schedule')}</h3>
          <button type="button" id="close-add-sch-modal" class="text-slate-400 hover:text-slate-600">
            ${icon('x', 'w-4 h-4')}
          </button>
        </div>

        <div class="space-y-3 text-xs">
          <div>
            <label class="font-bold text-slate-700 dark:text-slate-300">${t('select_valve_label', 'Target Valve')}</label>
            <select id="sch-valve-select" class="w-full mt-1 px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white">
              ${valves.map(v => `<option value="${escapeHtml(v.id)}">${escapeHtml(v.gateIdentifier)} - ${escapeHtml(v.name)}</option>`).join('')}
            </select>
          </div>

          <div>
            <label class="font-bold text-slate-700 dark:text-slate-300">${t('schedule_slot_name_label', 'Slot Name')}</label>
            <input type="text" id="sch-slot-name" value="Evening Soak" class="w-full mt-1 px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white" />
          </div>

          <div>
            <label class="font-bold text-slate-700 dark:text-slate-300">${t('schedule_days_label', 'Repeat On')}</label>
            <div class="flex gap-1 mt-1" id="sch-days-row">
              ${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(d => `
                <button
                  type="button"
                  data-day="${d}"
                  data-selected="true"
                  class="sch-day-btn flex-1 py-1.5 rounded-lg text-[10px] font-bold border transition bg-[#0E5431] text-white border-[#0E5431]"
                >${d.slice(0, 1)}</button>
              `).join('')}
            </div>
          </div>

          <div class="grid grid-cols-2 gap-2">
            <div>
              <label class="font-bold text-slate-700 dark:text-slate-300">${t('start_time_label', 'Start Time')}</label>
              <input type="time" id="sch-start" value="18:00" class="w-full mt-1 px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white font-mono" />
            </div>
            <div>
              <label class="font-bold text-slate-700 dark:text-slate-300">${t('end_time_label', 'End Time')}</label>
              <input type="time" id="sch-end" value="18:35" class="w-full mt-1 px-3 py-2 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white font-mono" />
            </div>
          </div>
          <p id="sch-error" class="text-[11px] text-rose-600 font-semibold hidden"></p>
        </div>

        <div class="flex items-center gap-2 pt-2">
          <button type="button" id="confirm-add-sch" class="flex-1 py-2 rounded-full bg-[#0E5431] text-white text-xs font-bold hover:bg-[#093820] transition">
            ${t('save_schedule_btn', 'Save Schedule')}
          </button>
        </div>
      </div>
    `;

    modal.classList.remove('hidden');

    modal.querySelector('#close-add-sch-modal')?.addEventListener('click', () => {
      modal.classList.add('hidden');
    });

    modal.querySelectorAll('.sch-day-btn').forEach(dayBtn => {
      dayBtn.addEventListener('click', () => {
        const nowSelected = dayBtn.getAttribute('data-selected') !== 'true';
        dayBtn.setAttribute('data-selected', String(nowSelected));
        dayBtn.classList.toggle('bg-[#0E5431]', nowSelected);
        dayBtn.classList.toggle('text-white', nowSelected);
        dayBtn.classList.toggle('border-[#0E5431]', nowSelected);
        dayBtn.classList.toggle('bg-slate-50', !nowSelected);
        dayBtn.classList.toggle('dark:bg-slate-800', !nowSelected);
        dayBtn.classList.toggle('text-slate-500', !nowSelected);
        dayBtn.classList.toggle('border-slate-300', !nowSelected);
        dayBtn.classList.toggle('dark:border-slate-700', !nowSelected);
      });
    });

    let isSavingSchedule = false;
    modal.querySelector('#confirm-add-sch')?.addEventListener('click', async () => {
      if (isSavingSchedule) return;
      const errorEl = modal.querySelector('#sch-error');
      errorEl?.classList.add('hidden');

      const vId = modal.querySelector('#sch-valve-select')?.value;
      const slotName = modal.querySelector('#sch-slot-name')?.value;
      const startTime = modal.querySelector('#sch-start')?.value;
      const endTime = modal.querySelector('#sch-end')?.value;
      const daysOfWeek = Array.from(modal.querySelectorAll('.sch-day-btn[data-selected="true"]'))
        .map(btn => btn.getAttribute('data-day'));

      const farmId = firestoreService.currentFarmId;
      const targetValve = irrigationControllerAdapter.getAllValves().find(v => v.id === vId);
      const plotId = targetValve?.plotId || vId;

      if (!vId || !startTime || !farmId || !plotId) {
        if (errorEl) {
          errorEl.textContent = t('schedule_missing_fields', 'Select a valve and a start time before saving.');
          errorEl.classList.remove('hidden');
        }
        return;
      }
      if (daysOfWeek.length === 0) {
        if (errorEl) {
          errorEl.textContent = t('schedule_no_days', 'Select at least one day for this schedule to repeat on.');
          errorEl.classList.remove('hidden');
        }
        return;
      }

      isSavingSchedule = true;
      const durationMinutes = minutesBetweenTimes(startTime, endTime);

      const res = await backendSyncService.createSchedule({
        farmId,
        plotId,
        valveId: vId,
        name: slotName || 'Scheduled Slot',
        daysOfWeek,
        startTime,
        durationMinutes,
        enabled: true
      });

      isSavingSchedule = false;

      if (!res.ok) {
        if (errorEl) {
          errorEl.textContent = res.error || t('schedule_save_failed', 'Could not save schedule. Please try again.');
          errorEl.classList.remove('hidden');
        }
        return;
      }

      modal.classList.add('hidden');
      await loadFarmSchedules();
      render();
    });
  }

  onLocaleChange(() => render());
  if (typeof irrigationControllerAdapter.on === 'function') {
    irrigationControllerAdapter.on('hydraulicSafetyConfigChange', () => render());
  }

  container.updatePlots = function(nextPlots = []) {
    activePlots = Array.isArray(nextPlots) ? [...nextPlots] : [];
    irrigationControllerAdapter.reconcileValvesFromPlots(activePlots);
    liveTelemetryGrid.updatePlots(activePlots);

    const addValveModalOpen = !container.querySelector('#add-valve-modal')?.classList.contains('hidden');
    const editValveModalOpen = !container.querySelector('#edit-valve-modal')?.classList.contains('hidden');
    const addScheduleModalOpen = !container.querySelector('#add-schedule-modal')?.classList.contains('hidden');
    if (!addValveModalOpen && !editValveModalOpen && !addScheduleModalOpen) {
      render();
    }
  };

  container.destroy = function() {
    liveTelemetryGrid.destroy();
  };

  render();
  loadFarmSchedules();
  return container;
}
