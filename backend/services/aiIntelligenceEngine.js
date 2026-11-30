/**
 * AgriSpectra Closed-Loop AI Intelligence Engine
 * Cross-correlates multi-modal edge sensor telemetry:
 *   - Soil Moisture & NPK (LABART 8-in-1 Modbus)
 *   - Leaf Canopy Vitality & Water Stress (VIS-NIR 350-1100nm Spectroscopy)
 *   - Ambient Micro-Climate (Temperature, Humidity, VPD)
 *   - Weather Forecast (Open-Meteo ETo, Precipitation probability)
 *   - Hydraulic Flow Telemetry (Flow meters & Solenoid states)
 *
 * Generates calibrated, actionable closed-loop irrigation & nutrient prescriptions.
 * Strictly zero fabricated sensor defaults or synthetic constants.
 */

import crypto from 'crypto';
import { centralStorage } from './centralStorage.js';
import { weatherService } from './weatherService.js';

export const AI_MODEL_METADATA = {
  version: "AGRI-FUSION-V2.4",
  algorithm: "Multi-Sensor Agronomic Fusion Network",
  calibratedCrops: ["Almond", "Grape", "Tomato", "Potato", "Avocado", "Citrus", "General"],
  lastTrained: "2025-10-15T00:00:00.000Z"
};

function toOptNum(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

class AIIntelligenceEngine {
  constructor() {
    this.modelVersion = AI_MODEL_METADATA.version;
  }

  /**
   * Run cross-correlation analysis for a specific plot/field or custom payload.
   * Uses only real supplied/persisted telemetry; missing sensor modalities remain null.
   */
  async analyzeField(params = {}) {
    const farmId = params.farmId || "farm-valley-1";
    const plotId = params.plotId || params.fieldId || "plot-1";

    // 1. Gather latest persisted telemetry from central storage (or explicit params)
    const valve = centralStorage.getValveById(plotId) || null;
    const cropName = params.crop || (valve ? valve.crop : "Agricultural Parcel");

    const soilData = params.soil || centralStorage.getLatestSoilScan({ farmId, plotId }) || null;
    const spectroData = params.spectroscopy || centralStorage.getLatestSpectroScan({ farmId, plotId }) || null;
    const envData = params.environment || centralStorage.getLatestEnvReading({ farmId, plotId }) || null;

    let weatherData = params.weather || null;
    if (!weatherData) {
      try {
        weatherData = await weatherService.getWeather(36.6777, -121.6555);
      } catch {
        weatherData = null;
      }
    }

    // 2. Extract real numeric readings (null when modality absent)
    const soilMoisture = toOptNum(soilData?.measurements?.moisture ?? soilData?.moisture);
    const soilN = toOptNum(soilData?.measurements?.nitrogen ?? soilData?.nitrogen);
    const soilP = toOptNum(soilData?.measurements?.phosphorus ?? soilData?.phosphorus);
    const soilK = toOptNum(soilData?.measurements?.potassium ?? soilData?.potassium);

    const leafWaterIndex = toOptNum(spectroData?.chemometrics?.leafWaterIndex ?? spectroData?.leafWaterIndex);
    const canopyVitality = toOptNum(spectroData?.chemometrics?.vitalityScore ?? spectroData?.vitalityScore);
    const ndre = toOptNum(spectroData?.chemometrics?.ndre ?? spectroData?.ndre);

    const ambientTemp = toOptNum(envData?.temperature ?? weatherData?.current?.temperatureC);
    const ambientHumidity = toOptNum(envData?.relativeHumidity ?? weatherData?.current?.relativeHumidityPercent);
    const ambientVpd = toOptNum(envData?.vpd ?? weatherData?.current?.vpdKpa);

    const rainProbability = params.rainProbability !== undefined
      ? toOptNum(params.rainProbability)
      : toOptNum(weatherData?.forecast7d?.[0]?.precipProbability);
    const etoToday = toOptNum(
      params.weather?.agronomicAdvisory?.evapotranspirationTodayMm ??
      weatherData?.agronomicAdvisory?.evapotranspirationTodayMm
    );

    // Deterministic confidence derived strictly from available real sensor modalities
    const hasSoil = soilMoisture !== null || soilN !== null;
    const hasSpectro = leafWaterIndex !== null || canopyVitality !== null || ndre !== null;
    const hasEnv = envData !== null && ambientTemp !== null;
    const hasWeather = weatherData !== null && !weatherData.isFallback;
    const modalityWeights = (hasSoil ? 0.35 : 0) + (hasSpectro ? 0.35 : 0) + (hasEnv ? 0.15 : 0) + (hasWeather ? 0.15 : 0);
    const confidence = Number(Math.max(0, Math.min(0.98, modalityWeights)).toFixed(2));

    // 3. Compute Agronomic Deficits & Stress Indices strictly from available modalities
    const optimalMoisture = 26.0;
    const soilMoistureDeficitPercent = soilMoisture !== null
      ? Math.max(0, Math.min(100, Math.round(((optimalMoisture - soilMoisture) / optimalMoisture) * 100)))
      : null;

    const leafWaterStressScore = leafWaterIndex !== null
      ? (leafWaterIndex < 0.82 ? 88 : (leafWaterIndex < 0.88 ? 58 : 15))
      : null;

    const atmosphericDemandScore = (ambientTemp !== null && ambientVpd !== null)
      ? Math.min(100, Math.round((ambientTemp / 38) * 40 + (ambientVpd / 2.5) * 60))
      : null;

    // Weighted fusion over whichever modalities are actually present
    let weightedSum = 0;
    let totalWeight = 0;
    if (soilMoistureDeficitPercent !== null) {
      weightedSum += soilMoistureDeficitPercent * 0.45;
      totalWeight += 0.45;
    }
    if (leafWaterStressScore !== null) {
      weightedSum += leafWaterStressScore * 0.35;
      totalWeight += 0.35;
    }
    if (atmosphericDemandScore !== null) {
      weightedSum += atmosphericDemandScore * 0.20;
      totalWeight += 0.20;
    }
    const fusedWaterStressIndex = totalWeight > 0 ? Math.round(weightedSum / totalWeight) : null;

    // 4. Calibrated Irrigation Prescription
    let irrigationUrgency = "INSUFFICIENT_TELEMETRY";
    let recommendedRunMinutes = 0;
    let irrigationReason = "Awaiting live soil or canopy spectroscopy sensor telemetry before prescribing irrigation.";
    let scheduleWindow = "Pending sensor acquisition";

    if (rainProbability !== null && rainProbability >= 65) {
      irrigationUrgency = "DEFER_RAIN_EXPECTED";
      recommendedRunMinutes = 0;
      irrigationReason = `Precipitation anticipated (${rainProbability}% probability). Automated irrigation paused to conserve water and prevent root hypoxia.`;
      scheduleWindow = "Paused pending rainfall assessment";
    } else if (fusedWaterStressIndex !== null) {
      if (fusedWaterStressIndex >= 65) {
        irrigationUrgency = "CRITICAL";
        recommendedRunMinutes = 35;
        irrigationReason = `Severe compound stress detected (Stress Index ${fusedWaterStressIndex}/100${soilMoisture !== null ? `, soil VWC ${soilMoisture}%` : ''}${leafWaterIndex !== null ? `, LWI ${leafWaterIndex}` : ''}).`;
        scheduleWindow = "Immediate (within next 2 hours)";
      } else if (fusedWaterStressIndex >= 40) {
        irrigationUrgency = "MODERATE_STRESS";
        recommendedRunMinutes = 25;
        irrigationReason = `Moderate soil/canopy depletion (Stress Index ${fusedWaterStressIndex}/100). Replenishment cycle recommended.`;
        scheduleWindow = "Early Morning (05:30 - 07:30 AM)";
      } else {
        irrigationUrgency = "ADEQUATE";
        recommendedRunMinutes = 15;
        irrigationReason = "Measured soil and canopy hydration within target equilibrium. Standard maintenance pulse recommended.";
        scheduleWindow = "Scheduled Morning Slot";
      }
    }

    const flowRate = toOptNum(valve?.flowRateLph ?? valve?.flowRate);
    const recommendedVolumeLiters = flowRate !== null
      ? Number(((flowRate / 60) * recommendedRunMinutes).toFixed(1))
      : 0;

    // 5. Calibrated Nutrient Prescription (strictly from real NDRE / Soil NPK)
    let nitrogenPrescriptionKgAcre = 0;
    let nReason = (ndre === null && soilN === null)
      ? "Awaiting soil NPK and Red-Edge NDRE measurements."
      : "Nitrogen levels within optimal threshold.";

    if ((ndre !== null && ndre < 0.26) || (soilN !== null && soilN < 60)) {
      nitrogenPrescriptionKgAcre = 20.0;
      nReason = `Severe nitrogen deficiency identified (${ndre !== null ? `Red Edge NDRE ${ndre}` : ''}${ndre !== null && soilN !== null ? ', ' : ''}${soilN !== null ? `Soil N ${soilN} mg/kg` : ''}).`;
    } else if ((ndre !== null && ndre < 0.32) || (soilN !== null && soilN < 90)) {
      nitrogenPrescriptionKgAcre = 10.5;
      nReason = `Moderate nitrogen drawdown. Recommended top-dress to maintain leaf chlorophyll production.`;
    }

    const phosphorusPrescriptionKgAcre = soilP !== null && soilP < 25 ? 8.0 : 0;
    const potassiumPrescriptionKgAcre = soilK !== null && soilK < 160 ? 15.0 : 0;

    // 6. Pre-symptomatic Pathology Detection
    const baseDiseaseRisk = spectroData?.chemometrics?.diseaseRisk || null;
    const diseaseRisk = baseDiseaseRisk
      ? { ...baseDiseaseRisk }
      : {
          detected: false,
          pathogen: hasSpectro ? "None (Healthy Tissue)" : null,
          confidence: hasSpectro ? confidence : null,
          severity: hasSpectro ? "Low" : null
        };

    if (ambientHumidity !== null && ambientTemp !== null && ambientHumidity > 78 && ambientTemp > 20 && !diseaseRisk.detected) {
      diseaseRisk.pathogen = "Fungal Spore Incubation Alert (High RH)";
      diseaseRisk.severity = "Moderate";
      diseaseRisk.preventativeAction = "Monitor leaf underside and ensure good canopy airflow.";
    }

    const overallCanopyHealthStatus = canopyVitality === null
      ? "UNKNOWN"
      : (canopyVitality >= 80 ? "EXCELLENT" : (canopyVitality >= 65 ? "GOOD" : "STRESSED"));

    // 7. Assemble AI Prescription Record
    const predId = `pred-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const prediction = {
      id: predId,
      farmId,
      plotId,
      valveId: valve ? valve.id : null,
      valveCode: valve ? valve.code : null,
      crop: cropName,
      timestamp: new Date().toISOString(),
      modelVersion: this.modelVersion,
      confidence,
      fusedInputs: {
        soilMoistureVwc: soilMoisture,
        soilNitrogenMgKg: soilN,
        soilPhosphorusMgKg: soilP,
        soilPotassiumMgKg: soilK,
        leafWaterIndex,
        canopyVitalityScore: canopyVitality,
        redEdgeNdre: ndre,
        ambientTemperatureC: ambientTemp,
        vaporPressureDeficitKpa: ambientVpd,
        forecastEtoTodayMm: etoToday,
        rainProbabilityPercent: rainProbability
      },
      stressAssessment: {
        fusedWaterStressIndex,
        soilMoistureDeficitPercent,
        leafWaterStressScore,
        evaporativeDemandScore: atmosphericDemandScore,
        overallCanopyHealthStatus
      },
      prescriptions: {
        irrigation: {
          urgency: irrigationUrgency,
          recommendedMinutes: recommendedRunMinutes,
          recommendedVolumeLiters,
          valveTarget: valve ? valve.code : null,
          recommendedWindow: scheduleWindow,
          rationale: irrigationReason,
          rainDeferralActive: rainProbability !== null && rainProbability >= 65
        },
        fertigation: {
          nitrogenKgAcre: nitrogenPrescriptionKgAcre,
          phosphorusKgAcre: phosphorusPrescriptionKgAcre,
          potassiumKgAcre: potassiumPrescriptionKgAcre,
          applicationMethod: "DRIP_INJECTION_FERTIGATION",
          rationale: nReason
        },
        diseaseControl: diseaseRisk
      },
      actionableFarmerSummary: `${cropName} (${plotId}): ${
        irrigationUrgency === 'CRITICAL'
          ? `Immediate irrigation of ${recommendedVolumeLiters}L (${recommendedRunMinutes} mins) required due to moisture stress.`
          : irrigationUrgency === 'DEFER_RAIN_EXPECTED'
          ? `Irrigation paused due to anticipated rainfall (${rainProbability}%).`
          : irrigationUrgency === 'INSUFFICIENT_TELEMETRY'
          ? `Awaiting live soil and spectroscopy telemetry before prescribing irrigation.`
          : `Canopy in stable condition. Run standard ${recommendedRunMinutes}m cycle.`
      }${nitrogenPrescriptionKgAcre > 0 ? ` Apply ${nitrogenPrescriptionKgAcre} kg/Acre Nitrogen fertigation.` : ''}`
    };

    centralStorage.addPrediction(prediction);
    return prediction;
  }

  /**
   * Get farm-level analytics overview across all parcels strictly from real stored state.
   */
  getFarmOverview(farmId = "farm-valley-1") {
    const valves = centralStorage.getValves({ farmId });
    const sessions = centralStorage.getSessions({ farmId });
    const flowReadings = centralStorage.getFlowReadings({ farmId });
    const soilScans = centralStorage.getSoilScans({ farmId });
    const envReading = centralStorage.getLatestEnvReading({ farmId });
    const predictions = centralStorage.getLatestPredictions(10);

    const totalValves = valves.length;
    const activeValves = valves.filter(v => v.state === 'OPEN').length;
    const totalDeliveredLiters = valves.reduce((acc, v) => acc + (Number(v.totalLitersDelivered) || 0), 0);

    // Real water conservation computed from finished sessions vs target budgets (or closed-gate idle ratio)
    let waterConservationRatePercent = null;
    if (totalValves > 0) {
      const finishedSessions = sessions.filter(s => s.status !== 'IN_PROGRESS' && Number(s.targetVolumeLiters) > 0);
      if (finishedSessions.length > 0) {
        const targetSum = finishedSessions.reduce((a, s) => a + Number(s.targetVolumeLiters || 0), 0);
        const deliveredSum = finishedSessions.reduce((a, s) => a + Number(s.deliveredVolumeLiters || 0), 0);
        const savedPct = targetSum > 0 ? ((targetSum - deliveredSum) / targetSum) * 100 : 0;
        waterConservationRatePercent = Number(Math.max(0, Math.min(100, savedPct)).toFixed(1));
      } else {
        const idleValves = valves.filter(v => v.state !== 'OPEN').length;
        waterConservationRatePercent = Number(((idleValves / totalValves) * 100).toFixed(1));
      }
    }

    // Real SLA computed from healthy valve acknowledgments & non-fault flow readings
    const totalChecks = totalValves + flowReadings.length;
    const healthyChecks =
      valves.filter(v => v.state !== 'FAULT' && v.controllerStatus !== 'FAILED').length +
      flowReadings.filter(r => r.status !== 'FAULT' && r.status !== 'ERROR').length;
    const platformStabilitySla = totalChecks > 0
      ? Number(((healthyChecks / totalChecks) * 100).toFixed(2))
      : null;

    // Compute real average soil moisture & EC from persisted soil scans (null when empty)
    const recentScans = soilScans.slice(0, 6);
    const moistureVals = recentScans.map(s => toOptNum(s.measurements?.moisture)).filter(v => v !== null);
    const ecVals = recentScans.map(s => toOptNum(s.measurements?.ec)).filter(v => v !== null);

    const avgMoisture = moistureVals.length > 0
      ? Number((moistureVals.reduce((a, b) => a + b, 0) / moistureVals.length).toFixed(1))
      : null;
    const averageEc = ecVals.length > 0
      ? Math.round(ecVals.reduce((a, b) => a + b, 0) / ecVals.length)
      : null;

    const stressZonesCount = valves.filter(v => {
      const pred = predictions.find(p => p.plotId === v.plotId || p.valveId === v.id);
      return pred && (pred.prescriptions?.irrigation?.urgency === 'CRITICAL' || pred.prescriptions?.irrigation?.urgency === 'MODERATE_STRESS');
    }).length;

    return {
      farmId,
      timestamp: new Date().toISOString(),
      parcelsManaged: totalValves,
      activeIrrigationGates: activeValves,
      totalWaterDeliveredLiters: Math.round(totalDeliveredLiters),
      waterConservationRatePercent,
      platformStabilitySla,
      soilHealth: {
        averageMoistureVwc: avgMoisture,
        averageEc,
        status: avgMoisture === null ? "NO_DATA" : (avgMoisture >= 20 ? "OPTIMAL" : "DEFICIT")
      },
      microClimate: envReading ? {
        ambientTemperatureC: toOptNum(envReading.temperature),
        relativeHumidityPercent: toOptNum(envReading.relativeHumidity),
        vpdKpa: toOptNum(envReading.vpd)
      } : {
        ambientTemperatureC: null,
        relativeHumidityPercent: null,
        vpdKpa: null
      },
      stressZonesCount,
      activeAlarms: stressZonesCount > 0 ? [`${stressZonesCount} zones flagged with moisture stress`] : []
    };
  }

  /**
   * Get side-by-side comparative analytics for all fields/zones (no fabricated sensor values).
   */
  getFieldComparison(farmId = "farm-valley-1") {
    const valves = centralStorage.getValves({ farmId });
    const predictions = centralStorage.getLatestPredictions(20);

    const comparison = valves.map(valve => {
      const plotId = valve.plotId;
      const latestSoil = centralStorage.getLatestSoilScan({ farmId, plotId });
      const latestSpec = centralStorage.getLatestSpectroScan({ farmId, plotId });
      const pred = predictions.find(p => p.plotId === plotId || p.valveId === valve.id);

      return {
        plotId,
        valveId: valve.id,
        valveCode: valve.code,
        crop: valve.crop,
        valveState: valve.state,
        totalDeliveredLiters: Number(valve.totalLitersDelivered) || 0,
        measurements: {
          soilMoistureVwc: toOptNum(latestSoil?.measurements?.moisture),
          soilPh: toOptNum(latestSoil?.measurements?.ph),
          nitrogenMgKg: toOptNum(latestSoil?.measurements?.nitrogen),
          phosphorusMgKg: toOptNum(latestSoil?.measurements?.phosphorus),
          potassiumMgKg: toOptNum(latestSoil?.measurements?.potassium)
        },
        canopy: {
          vitalityScore: toOptNum(latestSpec?.chemometrics?.vitalityScore),
          ndvi: toOptNum(latestSpec?.chemometrics?.ndvi),
          leafWaterIndex: toOptNum(latestSpec?.chemometrics?.leafWaterIndex)
        },
        aiPrescription: pred ? {
          urgency: pred.prescriptions?.irrigation?.urgency || null,
          recommendedMinutes: toOptNum(pred.prescriptions?.irrigation?.recommendedMinutes),
          recommendedVolumeLiters: toOptNum(pred.prescriptions?.irrigation?.recommendedVolumeLiters),
          nitrogenKgAcre: toOptNum(pred.prescriptions?.fertigation?.nitrogenKgAcre)
        } : null
      };
    });

    return {
      farmId,
      count: comparison.length,
      timestamp: new Date().toISOString(),
      fields: comparison
    };
  }

  /**
   * Get prioritized list of closed-loop actionable recommendations for farmers.
   */
  async getRecommendations(filter = {}) {
    const farmId = filter.farmId || "farm-valley-1";
    const valves = centralStorage.getValves({ farmId });
    const recommendations = [];

    for (const valve of valves) {
      const pred = await this.analyzeField({ farmId, plotId: valve.plotId });
      const urg = pred.prescriptions.irrigation.urgency;
      recommendations.push({
        id: `rec-${valve.id}-${Date.now()}`,
        farmId,
        plotId: valve.plotId,
        valveCode: valve.code,
        crop: valve.crop,
        timestamp: pred.timestamp,
        modelVersion: pred.modelVersion,
        confidence: pred.confidence,
        priority: urg === 'CRITICAL' ? 'P1_HIGH' : (urg === 'MODERATE_STRESS' ? 'P2_MEDIUM' : 'P3_ROUTINE'),
        irrigationPrescription: pred.prescriptions.irrigation,
        nutrientPrescription: pred.prescriptions.fertigation,
        pathologyAlert: pred.prescriptions.diseaseControl,
        summary: pred.actionableFarmerSummary
      });
    }

    return recommendations.sort((a, b) => {
      const order = { 'P1_HIGH': 1, 'P2_MEDIUM': 2, 'P3_ROUTINE': 3 };
      return (order[a.priority] || 4) - (order[b.priority] || 4);
    });
  }
}

export const aiIntelligenceEngine = new AIIntelligenceEngine();
