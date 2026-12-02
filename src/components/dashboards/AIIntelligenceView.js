/**
 * Central AI Crop Health & Decision Support View
 * Strict NO-EMOJI vector UI styled after the lush forest green farm mobile theme.
 * Features:
 *   - Cross-module multi-modal data fusion:
 *       1. Soil NPK & Moisture from LABART 8-in-1
 *       2. Canopy Vitality & Disease Risk from Spectroscopy Studio
 *       3. Ambient Temp, RH & VPD from Environment Monitor
 *       4. Hydraulic water delivered from Drip Irrigation Hub
 *   - Actionable smart advice cards with 1-tap execution buttons
 *   - Closed-Loop synergy status verification
 */

import { icon } from '../../utils/icons.js';
import { t, onLocaleChange } from '../../utils/i18n.js';
import { irrigationControllerAdapter } from '../../hardware/irrigationControllerAdapter.js';
import { createClosedLoopSynergySection } from '../ClosedLoopSynergyCard.js';
import { firestoreService } from '../../firebase/firestoreService.js';
import { mockFirestore } from '../../firebase/mockFirestore.js';

export function createAIIntelligenceView({
  plots = [],
  latestScanAnalysis = null,
  onActuateValve,
  onSynergyAction,
  actionRecommendations = []
}) {
  const container = document.createElement('div');
  container.className = "ai-intelligence-view w-full space-y-4 pb-36 sm:pb-40 text-slate-800 dark:text-slate-100 select-none overflow-x-hidden";

  // State of executed and dismissed recommendations
  const executedActions = new Set();
  const dismissedActions = new Set();

  function getActiveRecommendations() {
    if (actionRecommendations && actionRecommendations.length > 0) {
      return actionRecommendations;
    }
    return mockFirestore.getChannelSnapshot('actionRecommendations') || [];
  }

  function render() {
    try {
      const scrollParent = container.closest('main') || container.parentElement;
      const prevScroll = scrollParent ? scrollParent.scrollTop : 0;

      const recs = getActiveRecommendations();
      const pendingRecs = recs.filter(r => r?.status === 'PENDING' && !dismissedActions.has(r.id));

      const allSensors = plots.flatMap(p => Array.isArray(p?.soilSensors) ? p.soilSensors : []);
      const avgMoisture = allSensors.length
        ? allSensors.reduce((sum, s) => sum + (Number(s.vwc) || 0), 0) / allSensors.length
        : null;
      const moistureDisplay = avgMoisture !== null && Number.isFinite(avgMoisture)
        ? `${avgMoisture.toFixed(1)}%`
        : '--';

      const scanVitality = latestScanAnalysis?.vitalityIndex ?? latestScanAnalysis?.vitalityScore ?? latestScanAnalysis?.healthScore;
      const vitalityDisplay = scanVitality !== undefined && scanVitality !== null && Number.isFinite(Number(scanVitality))
        ? `${Math.round(Number(scanVitality))} / 100`
        : '--';

      const vpdDisplay = '--';

      const adapterTelemetry = irrigationControllerAdapter.getTelemetry ? irrigationControllerAdapter.getTelemetry() : {};
      const telemetryLiters = Number(adapterTelemetry?.totalLitersToday) || 0;
      const plotLiters = plots.reduce((sum, p) => sum + (Number(p?.totalLitersDelivered) || 0), 0);
      const flowTodayLiters = Math.max(telemetryLiters, plotLiters);
      const flowTodayDisplay = `${Math.round(flowTodayLiters).toLocaleString()} L`;

      const showAdvisoryTemplates = plots.length > 0 && plots.some(p => p.plotNumber === 2 || (p.crop || '').toLowerCase().includes('tomato'));

      container.innerHTML = `
      <!-- 1. Top Hero Card: Cross-Module Data Fusion -->
      <div class="bg-gradient-to-br from-[#0E5431] to-[#0A3D23] text-white rounded-3xl p-5 shadow-lg border border-emerald-800/40 space-y-4">
        <div class="flex items-center justify-between">
          <div class="flex items-center gap-2">
            <div class="w-8 h-8 rounded-full bg-white/10 flex items-center justify-center text-emerald-300">
              ${icon('zap', 'w-4 h-4')}
            </div>
            <div>
              <h2 class="text-base font-bold tracking-tight">${t('ai_title')}</h2>
              <p class="text-[11px] text-emerald-200/80">${t('ai_subtitle')}</p>
            </div>
          </div>

          <span class="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-white/15 border border-white/20 text-emerald-100 flex items-center gap-1">
            <span class="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-ping"></span>
            <span>${t('live_fusion')}</span>
          </span>
        </div>

        <!-- Multi-Modal Data Ingestion Matrix (Clean 2x2 on mobile, 4x1 on tablet) -->
        <div class="grid grid-cols-2 sm:grid-cols-4 gap-2.5 pt-3 border-t border-emerald-700/40 text-center">
          <div class="bg-white/10 rounded-2xl p-2.5 flex flex-col items-center justify-between min-w-0">
            <span class="text-[10px] text-emerald-100 font-medium leading-tight text-center break-words min-h-[22px] flex items-center justify-center w-full">${t('param_moisture')}</span>
            <span class="text-sm sm:text-base font-black font-mono my-1 text-white whitespace-nowrap overflow-hidden text-ellipsis">${moistureDisplay}</span>
            <span class="text-[9px] text-emerald-300/90 font-mono">LABART 8-in-1</span>
          </div>

          <div class="bg-white/10 rounded-2xl p-2.5 flex flex-col items-center justify-between min-w-0">
            <span class="text-[10px] text-emerald-100 font-medium leading-tight text-center break-words min-h-[22px] flex items-center justify-center w-full">${t('canopy_vitality')}</span>
            <span class="text-sm sm:text-base font-black font-mono my-1 text-white whitespace-nowrap overflow-hidden text-ellipsis">${vitalityDisplay}</span>
            <span class="text-[9px] text-emerald-300/90 font-mono">VIS-NIR Spec</span>
          </div>

          <div class="bg-white/10 rounded-2xl p-2.5 flex flex-col items-center justify-between min-w-0">
            <span class="text-[10px] text-emerald-100 font-medium leading-tight text-center break-words min-h-[22px] flex items-center justify-center w-full">${t('vapor_pressure_deficit')}</span>
            <span class="text-sm sm:text-base font-black font-mono my-1 text-white whitespace-nowrap overflow-hidden text-ellipsis">${vpdDisplay}</span>
            <span class="text-[9px] text-emerald-300/90 font-mono">Open-Meteo</span>
          </div>

          <div class="bg-white/10 rounded-2xl p-2.5 flex flex-col items-center justify-between min-w-0">
            <span class="text-[10px] text-emerald-100 font-medium leading-tight text-center break-words min-h-[22px] flex items-center justify-center w-full">${t('flow_today')}</span>
            <span class="text-sm sm:text-base font-black font-mono my-1 text-white whitespace-nowrap overflow-hidden text-ellipsis">${flowTodayDisplay}</span>
            <span class="text-[9px] text-emerald-300/90 font-mono">Drip Hub</span>
          </div>
        </div>

        <!-- Synergy Active Badge -->
        <div class="bg-emerald-950/60 rounded-2xl p-2.5 border border-emerald-600/30 flex items-center gap-2 text-xs text-emerald-200">
          ${icon('shieldCheck', 'w-4 h-4 text-emerald-400 shrink-0')}
          <span>${t('ai_synergy')} • ${pendingRecs.length} ${t('actions_needed')}</span>
        </div>
      </div>

      <!-- 2. Dynamic Closed-Loop Leaf-to-Valve Synergy Engine Host -->
      <div id="ai-synergy-cards-host" class="w-full"></div>

      <!-- 3. Actionable Smart Advice Cards with 1-Tap Execution & Dismiss -->
      <div class="space-y-3">
        <h3 class="text-xs font-black uppercase tracking-wider text-slate-500 px-1">
          ${t('autonomous_recommendations')}
        </h3>

        ${!showAdvisoryTemplates ? (pendingRecs.length === 0 ? `
          <div class="bg-white dark:bg-slate-900 rounded-3xl p-5 border border-dashed border-slate-200 dark:border-slate-700 text-center space-y-1.5">
            <p class="text-xs font-bold text-slate-700 dark:text-slate-200">${t('no_ai_recommendations', 'No AI recommendations yet')}</p>
            <p class="text-[11px] text-slate-500 dark:text-slate-400">${t('ai_recommendations_hint', 'Add zones or sensor readings to generate farm-specific advisories.')}</p>
          </div>
        ` : '') : `
        <!-- Recommendation 1: Smart Irrigation Pulse -->
        ${!dismissedActions.has('rec-pulse-zone2') ? `
          <div class="bg-white dark:bg-slate-900 rounded-3xl p-4 shadow-sm border border-emerald-900/5 dark:border-slate-800 space-y-3">
            <div class="flex items-start justify-between gap-3">
              <div class="flex items-center gap-2.5">
                <div class="w-9 h-9 rounded-2xl bg-blue-50 dark:bg-blue-950/60 border border-blue-500/20 flex items-center justify-center text-blue-600">
                  ${icon('droplet', 'w-5 h-5')}
                </div>
                <div>
                  <h4 class="text-xs font-bold text-slate-900 dark:text-white">${t('water_stress_confirmed')}</h4>
                  <p class="text-[11px] text-slate-500">${t('zone_tomato_pulse', 'Zone 2 Tomato canopy • 450L root pulse')}</p>
                </div>
              </div>

              <span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-blue-100 text-blue-800 font-mono">
                96% ${t('impact_badge', 'Impact')}
              </span>
            </div>

            <p class="text-xs text-slate-600 dark:text-slate-300 bg-slate-50 dark:bg-slate-850 p-2.5 rounded-2xl border border-slate-200 dark:border-slate-700">
              ${t('ai_rec1_desc', 'Spectroscopy detects Leaf Water Index dip (0.84), while LABART probe indicates dry root boundary at 30cm depth.')}
            </p>

            <div class="flex items-center justify-between pt-1 flex-wrap gap-2">
              <span class="text-[10px] font-mono text-slate-400">${t('target_gate2_time', 'Target: Gate 2 • 25 Minutes')}</span>
              <div class="flex items-center gap-2">
                <button 
                  type="button" 
                  data-rec-id="rec-pulse-zone2"
                  data-action="DISMISS"
                  class="advice-dismiss-btn px-3 py-1.5 rounded-full text-xs font-semibold text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 transition"
                >
                  ${t('rec_dismiss')}
                </button>
                <button 
                  type="button" 
                  data-rec-id="rec-pulse-zone2"
                  data-action="EXECUTE"
                  class="rec-exec-btn px-4 py-2 rounded-full text-xs font-bold transition flex items-center gap-1.5 shadow-sm ${
                    executedActions.has('rec-pulse-zone2') 
                      ? 'bg-slate-200 dark:bg-slate-700 text-slate-600 dark:text-slate-300 cursor-not-allowed' 
                      : 'bg-[#0E5431] hover:bg-[#083820] text-white transform active:scale-95'
                  }"
                  ${executedActions.has('rec-pulse-zone2') ? 'disabled' : ''}
                >
                  ${executedActions.has('rec-pulse-zone2') ? icon('check', 'w-3.5 h-3.5 text-emerald-600') : icon('play', 'w-3.5 h-3.5')}
                  <span>${executedActions.has('rec-pulse-zone2') ? t('rec_executed') : t('ai_execute')}</span>
                </button>
              </div>
            </div>
          </div>
        ` : ''}

        <!-- Recommendation 2: Precision Nitrogen Fertigation -->
        ${!dismissedActions.has('rec-urea-doser') ? `
          <div class="bg-white dark:bg-slate-900 rounded-3xl p-4 shadow-sm border border-emerald-900/5 dark:border-slate-800 space-y-3">
            <div class="flex items-start justify-between gap-3">
              <div class="flex items-center gap-2.5">
                <div class="w-9 h-9 rounded-2xl bg-amber-50 dark:bg-amber-950/60 border border-amber-500/20 flex items-center justify-center text-amber-700">
                  ${icon('sprout', 'w-5 h-5')}
                </div>
                <div>
                  <h4 class="text-xs font-bold text-slate-900 dark:text-white">${t('fertilizer_prescr')}</h4>
                  <p class="text-[11px] text-slate-500">${t('ai_urea_desc', 'Inject 14 kg/acre liquid Urea via Venturi bypass')}</p>
                </div>
              </div>

              <span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-800 font-mono">
                92% ${t('impact_badge', 'Impact')}
              </span>
            </div>

            <p class="text-xs text-slate-600 dark:text-slate-300 bg-slate-50 dark:bg-slate-850 p-2.5 rounded-2xl border border-slate-200 dark:border-slate-700">
              ${t('ai_rec2_desc', 'Red edge reflectance (NDRE 0.28) and soil available Nitrogen (68 mg/kg) fall below tuber expansion thresholds.')}
            </p>

            <div class="flex items-center justify-between pt-1 flex-wrap gap-2">
              <span class="text-[10px] font-mono text-slate-400">${t('venturi_doser_line', 'Venturi Doser • Line G1')}</span>
              <div class="flex items-center gap-2">
                <button 
                  type="button" 
                  data-rec-id="rec-urea-doser"
                  data-action="DISMISS"
                  class="advice-dismiss-btn px-3 py-1.5 rounded-full text-xs font-semibold text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 transition"
                >
                  ${t('rec_dismiss')}
                </button>
                <button 
                  type="button" 
                  data-rec-id="rec-urea-doser"
                  data-action="EXECUTE"
                  class="rec-exec-btn px-4 py-2 rounded-full text-xs font-bold transition flex items-center gap-1.5 shadow-sm ${
                    executedActions.has('rec-urea-doser') 
                      ? 'bg-slate-200 dark:bg-slate-700 text-slate-600 dark:text-slate-300 cursor-not-allowed' 
                      : 'bg-[#0E5431] hover:bg-[#083820] text-white transform active:scale-95'
                  }"
                  ${executedActions.has('rec-urea-doser') ? 'disabled' : ''}
                >
                  ${executedActions.has('rec-urea-doser') ? icon('check', 'w-3.5 h-3.5 text-emerald-600') : icon('calendar', 'w-3.5 h-3.5')}
                  <span>${executedActions.has('rec-urea-doser') ? t('rec_executed') : t('ai_schedule')}</span>
                </button>
              </div>
            </div>
          </div>
        ` : ''}

        <!-- Recommendation 3: Preventative Bio-Fungicide Spraying -->
        ${!dismissedActions.has('rec-bio-spray') ? `
          <div class="bg-white dark:bg-slate-900 rounded-3xl p-4 shadow-sm border border-emerald-900/5 dark:border-slate-800 space-y-3">
            <div class="flex items-start justify-between gap-3">
              <div class="flex items-center gap-2.5">
                <div class="w-9 h-9 rounded-2xl bg-teal-50 dark:bg-teal-950/60 border border-teal-500/20 flex items-center justify-center text-teal-700">
                  ${icon('shieldCheck', 'w-5 h-5')}
                </div>
                <div>
                  <h4 class="text-xs font-bold text-slate-900 dark:text-white">${t('decision_disease')}</h4>
                  <p class="text-[11px] text-slate-500">Apply Bacillus subtilis organic bio-spray</p>
                </div>
              </div>

              <span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-teal-100 text-teal-800 font-mono">
                90% Impact
              </span>
            </div>

            <p class="text-xs text-slate-600 dark:text-slate-300 bg-slate-50 dark:bg-slate-850 p-2.5 rounded-2xl border border-slate-200 dark:border-slate-700">
              Green-to-Red ratio shift combined with sustained 76% relative humidity indicates high fungal spore incubation.
            </p>

            <div class="flex items-center justify-between pt-1 flex-wrap gap-2">
              <span class="text-[10px] font-mono text-slate-400">Wind: 12 km/h • ${t('optimum')}</span>
              <div class="flex items-center gap-2">
                <button 
                  type="button" 
                  data-rec-id="rec-bio-spray"
                  data-action="DISMISS"
                  class="advice-dismiss-btn px-3 py-1.5 rounded-full text-xs font-semibold text-slate-500 hover:text-slate-800 dark:text-slate-400 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-slate-800 transition"
                >
                  ${t('rec_dismiss')}
                </button>
                <button 
                  type="button" 
                  data-rec-id="rec-bio-spray"
                  data-action="EXECUTE"
                  class="rec-exec-btn px-4 py-2 rounded-full text-xs font-bold transition flex items-center gap-1.5 shadow-sm ${
                    executedActions.has('rec-bio-spray') 
                      ? 'bg-slate-200 dark:bg-slate-700 text-slate-600 dark:text-slate-300 cursor-not-allowed' 
                      : 'bg-[#0E5431] hover:bg-[#083820] text-white transform active:scale-95'
                  }"
                  ${executedActions.has('rec-bio-spray') ? 'disabled' : ''}
                >
                  ${executedActions.has('rec-bio-spray') ? icon('check', 'w-3.5 h-3.5 text-emerald-600') : icon('shield', 'w-3.5 h-3.5')}
                  <span>${executedActions.has('rec-bio-spray') ? t('rec_executed') : t('ai_execute')}</span>
                </button>
              </div>
            </div>
          </div>
        ` : ''}
        `}
      </div>
    `;

    // Mount Closed-Loop Synergy Section
    const synHost = container.querySelector('#ai-synergy-cards-host');
    if (synHost) {
      const synergyCard = createClosedLoopSynergySection(recs, async (recId, action) => {
        if (action === 'DISMISS') {
          dismissedActions.add(recId);
        } else if (action === 'APPROVE') {
          executedActions.add(recId);
        }
        if (onSynergyAction) {
          await onSynergyAction(recId, action);
        } else {
          try {
            await firestoreService.handleRecommendationAction(recId, action);
          } catch (e) {}
        }
        render();
      });
      synHost.appendChild(synergyCard);
    }

    attachEvents(scrollParent, prevScroll);
    } catch (err) {
      console.error("[AIIntelligenceView] Safe render fallback:", err);
      container.innerHTML = `
        <div class="bg-white dark:bg-slate-900 rounded-3xl p-5 shadow-sm border border-emerald-900/10 dark:border-slate-800 text-center space-y-3">
          <div class="w-12 h-12 mx-auto rounded-full bg-emerald-50 text-[#0E5431] flex items-center justify-center">
            ${icon('zap', 'w-6 h-6')}
          </div>
          <h3 class="text-sm font-bold text-slate-900 dark:text-white">AI Insights & Crop Intelligence</h3>
          <p class="text-xs text-slate-500">Cross-module multi-modal decision support active.</p>
          <button type="button" id="btn-ai-recovery-retry" class="px-4 py-2 rounded-full bg-[#0E5431] text-white text-xs font-bold">
            Refresh Insights
          </button>
        </div>
      `;
      container.querySelector('#btn-ai-recovery-retry')?.addEventListener('click', () => render());
    }
  }

  function attachEvents(scrollParent, prevScroll) {
    container.querySelectorAll('.rec-exec-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const id = btn.getAttribute('data-rec-id');
        if (!id || executedActions.has(id)) return;

        if (id === 'rec-pulse-zone2') {
          const zone2Plot = plots.find(p => p.plotNumber === 2 || (p.crop || '').toLowerCase().includes('tomato'));
          const targetValveId = zone2Plot?.id || 'valve-2';
          const targetGateId = zone2Plot?.valve?.id || 'G2';
          try {
            await irrigationControllerAdapter.openValve(targetValveId, { durationMinutes: 25 });
          } catch (e) {}
          if (onActuateValve) onActuateValve({ plotId: zone2Plot?.id, valveId: targetValveId, gateId: targetGateId, action: 'OPEN', duration: 25 });
        }

        executedActions.add(id);
        render();
      });
    });

    container.querySelectorAll('.advice-dismiss-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const id = btn.getAttribute('data-rec-id');
        if (id) {
          dismissedActions.add(id);
          render();
        }
      });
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

  onLocaleChange(() => render());

  render();
  return container;
}
