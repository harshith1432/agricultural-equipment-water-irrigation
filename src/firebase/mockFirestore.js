/**
 * Reactive In-Memory & LocalStorage Persisted Multi-Tenant Firestore Store
 * Implements real-time Firestore NoSQL API semantics (onSnapshot, updateDoc, setDoc, addDoc)
 * Ensures instantaneous out-of-the-box operation, offline resilience, and strict user/farm isolation chambers.
 */

export const PRIMARY_STORAGE_KEY = "agrispectra_offline_db";
export const LEGACY_STORAGE_KEY = "AGRISPECTRA_FIRESTORE_DATA_V2";
const STORAGE_KEY = PRIMARY_STORAGE_KEY;
export const USER_PREFS_STORAGE_KEY = "agrispectra_user_prefs";

// Bump this whenever the *shape or intent* of seeded/default data changes -
// e.g. when farm-valley-1 stopped being fabricated demo content. A device
// that already has an older cached chamber in localStorage (from before
// this fix) would otherwise keep serving that stale fake data forever,
// since loadData() normally trusts whatever's already cached over
// re-deriving fresh seed data. Any cached chamber stamped with an older
// version is discarded and regenerated on next load instead.
const SEED_SCHEMA_VERSION = 3;

/**
 * Generates an authoritative 76-band reflectance array (350nm to 1100nm in 10nm increments)
 * bounded strictly within [0.0 ... 1.0]. Models standard plant chlorophyll reflectance peak
 * at ~550nm, red absorption pit at ~680nm, sharp red-edge jump (680-750nm), NIR plateau,
 * and 970nm water absorption band dip.
 */
export function generate76BandReflectance(ndvi = 0.78, vitality = 88) {
  const bands = [];
  for (let i = 0; i < 76; i++) {
    const nm = 350 + i * 10;
    let r;
    if (nm < 500) {
      r = 0.04 + (nm - 350) * 0.0002;
    } else if (nm < 560) {
      r = 0.07 + ((nm - 500) / 60) * 0.08 * (vitality / 100);
    } else if (nm < 680) {
      r = 0.15 - ((nm - 560) / 120) * 0.11;
    } else if (nm < 750) {
      const progress = (nm - 680) / 70;
      r = 0.04 + progress * (0.45 + (ndvi * 0.3));
    } else if (nm < 930) {
      r = 0.50 + (ndvi * 0.25) - ((nm - 750) / 180) * 0.05;
    } else if (nm < 1000) {
      const dip = 1.0 - Math.exp(-Math.pow((nm - 970) / 25, 2)) * 0.18;
      r = (0.50 + ndvi * 0.20) * dip;
    } else {
      r = 0.42 + (ndvi * 0.15);
    }
    bands.push(Number(Math.max(0.01, Math.min(0.99, r)).toFixed(4)));
  }
  return bands;
}

export const PRESEEDED_CROPS = {
  "crop-potato": {
    id: "crop-potato",
    name: "Potato",
    scientificName: "Solanum tuberosum",
    optimalVwcMin: 22.0,
    optimalVwcMax: 35.0,
    optimalPhMin: 5.5,
    optimalPhMax: 6.5,
    targetNitrogen: 140,
    growthStages: ["Sprouting", "Vegetative", "Tuber Initiation", "Tuber Bulking", "Maturation"],
    category: "Tubers",
    defaultCycleDays: 90,
    areaHaDefault: 1.4,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  },
  "crop-tomato": {
    id: "crop-tomato",
    name: "Tomato",
    scientificName: "Solanum lycopersicum",
    optimalVwcMin: 20.0,
    optimalVwcMax: 32.0,
    optimalPhMin: 6.0,
    optimalPhMax: 6.8,
    targetNitrogen: 120,
    growthStages: ["Germination", "Vegetative", "Flowering", "Fruit Sizing", "Ripening"],
    category: "Vegetables",
    defaultCycleDays: 90,
    areaHaDefault: 1.2,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  },
  "crop-bell-pepper": {
    id: "crop-bell-pepper",
    name: "Bell Pepper",
    scientificName: "Capsicum annuum",
    optimalVwcMin: 22.0,
    optimalVwcMax: 34.0,
    optimalPhMin: 6.0,
    optimalPhMax: 7.0,
    targetNitrogen: 110,
    growthStages: ["Seedling", "Vegetative", "Budding", "Fruiting", "Harvest"],
    category: "Vegetables",
    defaultCycleDays: 85,
    areaHaDefault: 1.0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  },
  "crop-sweet-corn": {
    id: "crop-sweet-corn",
    name: "Sweet Corn",
    scientificName: "Zea mays var. saccharata",
    optimalVwcMin: 24.0,
    optimalVwcMax: 38.0,
    optimalPhMin: 5.8,
    optimalPhMax: 7.0,
    targetNitrogen: 160,
    growthStages: ["Emergence", "V4-V8 Vegetative", "Tasseling & Silking", "Blister/Milk", "Maturity"],
    category: "Cereals",
    defaultCycleDays: 75,
    areaHaDefault: 1.6,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  },
  "crop-wheat": {
    id: "crop-wheat",
    name: "Wheat",
    scientificName: "Triticum aestivum",
    optimalVwcMin: 18.0,
    optimalVwcMax: 28.0,
    optimalPhMin: 6.0,
    optimalPhMax: 7.5,
    targetNitrogen: 120,
    growthStages: ["Germination", "Tillering", "Stem Elongation", "Booting & Heading", "Grain Fill & Ripening"],
    category: "Cereals",
    defaultCycleDays: 120,
    areaHaDefault: 2.0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  },
  "crop-cotton": {
    id: "crop-cotton",
    name: "Cotton",
    scientificName: "Gossypium hirsutum",
    optimalVwcMin: 20.0,
    optimalVwcMax: 30.0,
    optimalPhMin: 5.8,
    optimalPhMax: 7.5,
    targetNitrogen: 150,
    growthStages: ["Emergence", "Squaring", "Flowering & Boll Setting", "Boll Maturation", "Defoliation & Opening"],
    category: "Cash Crops",
    defaultCycleDays: 150,
    areaHaDefault: 2.5,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  },
  "crop-sugarcane": {
    id: "crop-sugarcane",
    name: "Sugarcane",
    scientificName: "Saccharum officinarum",
    optimalVwcMin: 28.0,
    optimalVwcMax: 42.0,
    optimalPhMin: 6.0,
    optimalPhMax: 7.5,
    targetNitrogen: 200,
    growthStages: ["Germination", "Tillering", "Grand Growth", "Ripening & Sugar Accumulation"],
    category: "Cash Crops",
    defaultCycleDays: 360,
    areaHaDefault: 3.0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  },
  "crop-paddy-rice": {
    id: "crop-paddy-rice",
    name: "Paddy Rice",
    scientificName: "Oryza sativa",
    optimalVwcMin: 35.0,
    optimalVwcMax: 50.0,
    optimalPhMin: 5.0,
    optimalPhMax: 6.5,
    targetNitrogen: 130,
    growthStages: ["Seedling", "Tillering", "Panicle Initiation", "Flowering/Heading", "Dough & Ripening"],
    category: "Cereals",
    defaultCycleDays: 120,
    areaHaDefault: 1.8,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  },
  "crop-chilli": {
    id: "crop-chilli",
    name: "Chilli",
    scientificName: "Capsicum frutescens",
    optimalVwcMin: 20.0,
    optimalVwcMax: 32.0,
    optimalPhMin: 6.0,
    optimalPhMax: 7.0,
    targetNitrogen: 100,
    growthStages: ["Seedling", "Vegetative Growth", "Flowering", "Pod Development", "Red Ripe Maturation"],
    category: "Vegetables / Spices",
    defaultCycleDays: 100,
    areaHaDefault: 0.8,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  },
  "crop-groundnut": {
    id: "crop-groundnut",
    name: "Groundnut",
    scientificName: "Arachis hypogaea",
    optimalVwcMin: 18.0,
    optimalVwcMax: 28.0,
    optimalPhMin: 5.8,
    optimalPhMax: 6.8,
    targetNitrogen: 40,
    growthStages: ["Emergence", "Vegetative", "Flowering & Pegging", "Pod Development", "Maturity"],
    category: "Oilseeds / Legumes",
    defaultCycleDays: 110,
    areaHaDefault: 1.5,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  },
  "crop-soybean": {
    id: "crop-soybean",
    name: "Soybean",
    scientificName: "Glycine max",
    optimalVwcMin: 22.0,
    optimalVwcMax: 32.0,
    optimalPhMin: 6.0,
    optimalPhMax: 7.0,
    targetNitrogen: 60,
    growthStages: ["Emergence", "Vegetative Branches", "Flowering (R1-R2)", "Pod Development (R3-R4)", "Seed Fill (R5-R6)", "Full Maturity"],
    category: "Oilseeds / Legumes",
    defaultCycleDays: 100,
    areaHaDefault: 2.0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z"
  }
};

export const DEFAULT_USER_PREFERENCES = {
  theme: "dark",
  telemetryRefreshRateMs: 3000,
  preferredPlotId: "plot-1",
  notificationsEnabled: true,
  offlineAutoSync: true,
  unitSystem: "metric",
  language: "en",
  autoRecommendationApproval: false,
  hapticFeedback: true
};

// =========================================================================
// Persona Chamber 1: AgriSpectra Precision Block A (1-Acre High-Density)
// =========================================================================
export const SEED_CARLOS_FARM = {
  farmId: "farm-valley-1",
  name: "AgriSpectra Precision Block A (1-Acre High-Density)",
  totalArea: "1.00 Acre (6 Zones)",
  location: { latitude: 36.7783, longitude: -119.4179 },
  createdAt: new Date(Date.now() - 720 * 3600000).toISOString(),
  ownerId: "system-admin-harshith",
  managers: ["system-admin-harshith"],
  operators: ["system-admin-harshith"],
  members: ["system-admin-harshith"],
  plots: {
    "plot-1": {
      id: "plot-1",
      name: "Zone 1 - Potato Field Zone",
      plotNumber: 1,
      crop: "Potato Crop",
      stage: "Tuber Bulking & Maturity",
      targetVwcMin: 22.0,
      targetVwcMax: 35.0,
      plantAgeDays: 63,
      totalCycleDays: 83,
      daysToHarvest: 20,
      areaHa: 1.4,
      projectedYieldTons: 7.0,
      currentHeightCm: 74,
      growthRateData: [
        { day: 0, heightCm: 0, label: "Day 0" },
        { day: 15, heightCm: 30, label: "Day 15" },
        { day: 30, heightCm: 45, label: "Day 30" },
        { day: 45, heightCm: 60, label: "Day 45" },
        { day: 60, heightCm: 72, label: "Day 60" },
        { day: 75, heightCm: 82, label: "Day 75" },
        { day: 90, heightCm: 88, label: "Day 90" }
      ],
      valve: {
        id: "G1",
        state: "CLOSED",
        flowRate: 480.0,
        timerEnd: null
      },
      soilSensors: [
        { probeId: "S1_10cm", depthCm: 10, vwc: 24.8, temperature: 22.8, salinityEc: 1.15, lastUpdated: new Date().toISOString() },
        { probeId: "S1_30cm", depthCm: 30, vwc: 28.2, temperature: 21.4, salinityEc: 1.05, lastUpdated: new Date().toISOString() },
        { probeId: "S1_50cm", depthCm: 50, vwc: 31.0, temperature: 20.1, salinityEc: 0.90, lastUpdated: new Date().toISOString() }
      ],
      createdAt: new Date(Date.now() - 720 * 3600000).toISOString(),
      updatedAt: new Date().toISOString()
    },
    "plot-2": {
      id: "plot-2",
      name: "Zone 2 - Heirloom Tomatoes Block",
      plotNumber: 2,
      crop: "Heirloom Tomatoes",
      stage: "Fruit Sizing & Ripening",
      targetVwcMin: 20.0,
      targetVwcMax: 32.0,
      plantAgeDays: 54,
      totalCycleDays: 90,
      daysToHarvest: 36,
      areaHa: 1.2,
      projectedYieldTons: 9.5,
      currentHeightCm: 68,
      growthRateData: [
        { day: 0, heightCm: 0, label: "Day 0" },
        { day: 15, heightCm: 22, label: "Day 15" },
        { day: 30, heightCm: 42, label: "Day 30" },
        { day: 45, heightCm: 58, label: "Day 45" },
        { day: 60, heightCm: 70, label: "Day 60" },
        { day: 75, heightCm: 85, label: "Day 75" },
        { day: 90, heightCm: 92, label: "Day 90" }
      ],
      valve: {
        id: "G2",
        state: "CLOSED",
        flowRate: 520.0,
        timerEnd: null
      },
      soilSensors: [
        { probeId: "S2_10cm", depthCm: 10, vwc: 13.8, temperature: 27.8, salinityEc: 1.85, lastUpdated: new Date().toISOString() },
        { probeId: "S2_30cm", depthCm: 30, vwc: 17.2, temperature: 25.1, salinityEc: 1.60, lastUpdated: new Date().toISOString() },
        { probeId: "S2_50cm", depthCm: 50, vwc: 22.0, temperature: 22.0, salinityEc: 1.30, lastUpdated: new Date().toISOString() }
      ],
      createdAt: new Date(Date.now() - 720 * 3600000).toISOString(),
      updatedAt: new Date().toISOString()
    },
    "plot-3": {
      id: "plot-3",
      name: "Zone 3 - Bell Pepper High-Tunnel",
      plotNumber: 3,
      crop: "Bell Pepper",
      stage: "Fruiting",
      targetVwcMin: 22.0,
      targetVwcMax: 34.0,
      plantAgeDays: 48,
      totalCycleDays: 85,
      daysToHarvest: 37,
      areaHa: 1.0,
      projectedYieldTons: 6.8,
      currentHeightCm: 55,
      growthRateData: [
        { day: 0, heightCm: 0, label: "Day 0" },
        { day: 15, heightCm: 18, label: "Day 15" },
        { day: 30, heightCm: 35, label: "Day 30" },
        { day: 45, heightCm: 50, label: "Day 45" },
        { day: 60, heightCm: 65, label: "Day 60" },
        { day: 75, heightCm: 72, label: "Day 75" },
        { day: 90, heightCm: 75, label: "Day 90" }
      ],
      valve: {
        id: "G3",
        state: "CLOSED",
        flowRate: 440.0,
        timerEnd: null
      },
      soilSensors: [
        { probeId: "S3_10cm", depthCm: 10, vwc: 26.5, temperature: 23.0, salinityEc: 1.10, lastUpdated: new Date().toISOString() },
        { probeId: "S3_30cm", depthCm: 30, vwc: 29.0, temperature: 21.5, salinityEc: 0.98, lastUpdated: new Date().toISOString() },
        { probeId: "S3_50cm", depthCm: 50, vwc: 32.0, temperature: 20.2, salinityEc: 0.88, lastUpdated: new Date().toISOString() }
      ],
      createdAt: new Date(Date.now() - 720 * 3600000).toISOString(),
      updatedAt: new Date().toISOString()
    },
    "plot-4": {
      id: "plot-4",
      name: "Zone 4 - Sweet Corn Block",
      plotNumber: 4,
      crop: "Sweet Corn",
      stage: "Tasseling & Silking",
      targetVwcMin: 24.0,
      targetVwcMax: 38.0,
      plantAgeDays: 48,
      totalCycleDays: 75,
      daysToHarvest: 27,
      areaHa: 1.6,
      projectedYieldTons: 12.0,
      currentHeightCm: 145,
      growthRateData: [
        { day: 0, heightCm: 0, label: "Day 0" },
        { day: 15, heightCm: 35, label: "Day 15" },
        { day: 30, heightCm: 80, label: "Day 30" },
        { day: 45, heightCm: 130, label: "Day 45" },
        { day: 60, heightCm: 170, label: "Day 60" },
        { day: 75, heightCm: 195, label: "Day 75" },
        { day: 90, heightCm: 210, label: "Day 90" }
      ],
      valve: {
        id: "G4",
        state: "CLOSED",
        flowRate: 610.0,
        timerEnd: null
      },
      soilSensors: [
        { probeId: "S4_10cm", depthCm: 10, vwc: 31.2, temperature: 22.5, salinityEc: 1.05, lastUpdated: new Date().toISOString() },
        { probeId: "S4_30cm", depthCm: 30, vwc: 34.0, temperature: 21.0, salinityEc: 0.92, lastUpdated: new Date().toISOString() },
        { probeId: "S4_50cm", depthCm: 50, vwc: 36.5, temperature: 19.8, salinityEc: 0.81, lastUpdated: new Date().toISOString() }
      ],
      createdAt: new Date(Date.now() - 720 * 3600000).toISOString(),
      updatedAt: new Date().toISOString()
    },
    "plot-5": {
      id: "plot-5",
      name: "Zone 5 - Amber Durum Wheat",
      plotNumber: 5,
      crop: "Wheat",
      stage: "Grain Fill & Ripening",
      targetVwcMin: 18.0,
      targetVwcMax: 28.0,
      plantAgeDays: 95,
      totalCycleDays: 120,
      daysToHarvest: 25,
      areaHa: 2.0,
      projectedYieldTons: 8.5,
      currentHeightCm: 85,
      growthRateData: [
        { day: 0, heightCm: 0, label: "Day 0" },
        { day: 15, heightCm: 15, label: "Day 15" },
        { day: 30, heightCm: 35, label: "Day 30" },
        { day: 45, heightCm: 55, label: "Day 45" },
        { day: 60, heightCm: 70, label: "Day 60" },
        { day: 75, heightCm: 80, label: "Day 75" },
        { day: 90, heightCm: 85, label: "Day 90" }
      ],
      valve: {
        id: "G5",
        state: "CLOSED",
        flowRate: 390.0,
        timerEnd: null
      },
      soilSensors: [
        { probeId: "S5_10cm", depthCm: 10, vwc: 21.0, temperature: 24.0, salinityEc: 1.15, lastUpdated: new Date().toISOString() },
        { probeId: "S5_30cm", depthCm: 30, vwc: 24.0, temperature: 22.5, salinityEc: 1.00, lastUpdated: new Date().toISOString() },
        { probeId: "S5_50cm", depthCm: 50, vwc: 26.5, temperature: 21.0, salinityEc: 0.90, lastUpdated: new Date().toISOString() }
      ],
      createdAt: new Date(Date.now() - 720 * 3600000).toISOString(),
      updatedAt: new Date().toISOString()
    },
    "plot-6": {
      id: "plot-6",
      name: "Zone 6 - Pima Cotton Parcel",
      plotNumber: 6,
      crop: "Cotton",
      stage: "Flowering & Boll Setting",
      targetVwcMin: 20.0,
      targetVwcMax: 30.0,
      plantAgeDays: 110,
      totalCycleDays: 150,
      daysToHarvest: 40,
      areaHa: 2.5,
      projectedYieldTons: 11.0,
      currentHeightCm: 105,
      growthRateData: [
        { day: 0, heightCm: 0, label: "Day 0" },
        { day: 15, heightCm: 20, label: "Day 15" },
        { day: 30, heightCm: 45, label: "Day 30" },
        { day: 45, heightCm: 70, label: "Day 45" },
        { day: 60, heightCm: 90, label: "Day 60" },
        { day: 75, heightCm: 100, label: "Day 75" },
        { day: 90, heightCm: 105, label: "Day 90" }
      ],
      valve: {
        id: "G6",
        state: "CLOSED",
        flowRate: 350.0,
        timerEnd: null
      },
      soilSensors: [
        { probeId: "S6_10cm", depthCm: 10, vwc: 23.5, temperature: 25.0, salinityEc: 1.20, lastUpdated: new Date().toISOString() },
        { probeId: "S6_30cm", depthCm: 30, vwc: 26.0, temperature: 23.0, salinityEc: 1.05, lastUpdated: new Date().toISOString() },
        { probeId: "S6_50cm", depthCm: 50, vwc: 28.5, temperature: 21.5, salinityEc: 0.92, lastUpdated: new Date().toISOString() }
      ],
      createdAt: new Date(Date.now() - 720 * 3600000).toISOString(),
      updatedAt: new Date().toISOString()
    }
  },
  leafScans: [
    {
      id: "scan-plot2-stress-01",
      plotId: "plot-2",
      crop: "Heirloom Tomatoes",
      scannedAt: new Date(Date.now() - 18 * 60000).toISOString(),
      vitalityScore: 54.2,
      leafWaterIndex: 0.62,
      nitrogenPrescriptionKg: 14.5,
      rawSpectrumPreview: [0.06, 0.07, 0.14, 0.22, 0.18, 0.45, 0.58, 0.59, 0.38, 0.52],
      diseaseRisk: {
        pathogen: "Early Powdery Mildew",
        confidence: 84.5,
        preventativeAction: "Apply Potassium Bicarbonate foliar spray."
      },
      gpsLocation: { latitude: 38.2920, longitude: -122.4582 },
      scannedBy: "user-carlos-1",
      notes: "Canopy upper foliage shows severe cellular dehydration and incipient fungal conidia."
    },
    {
      id: "scan-plot1-optimal-01",
      plotId: "plot-1",
      crop: "Potato Crop",
      scannedAt: new Date(Date.now() - 52 * 60000).toISOString(),
      vitalityScore: 89.4,
      leafWaterIndex: 1.82,
      nitrogenPrescriptionKg: 0.0,
      rawSpectrumPreview: [0.05, 0.06, 0.13, 0.15, 0.08, 0.46, 0.61, 0.63, 0.49, 0.55],
      diseaseRisk: null,
      gpsLocation: { latitude: 38.2918, longitude: -122.4579 },
      scannedBy: "user-carlos-1",
      notes: "High chlorophyll density, robust turgor pressure across south canopy."
    }
  ],
  spectralScans: [
    {
      id: "scan-20261119-042",
      plantNumber: "PLANT-042",
      portNumber: "PORT-08",
      plantName: "Roma Tomato",
      plotId: "plot-1",
      plotNumber: 1,
      crop: "tomato",
      calibrationRef: {
        darkCurrent: 0.012,
        whiteReference: 0.985,
        calibratedAt: new Date(Date.now() - 52 * 60000).toISOString()
      },
      rawReflectance: generate76BandReflectance(0.78, 89),
      indices: {
        ndvi: 0.78,
        ndre: 0.35,
        wbi: 0.92,
        cire: 2.15,
        vitality: 89,
        lwi: 0.94
      },
      nitrogenPrescriptionKg: 0.0,
      irrigationNeedHours: 36,
      diseaseRisk: "HEALTHY_OPTIMAL",
      hardwareLink: "BLE_NUS",
      timestamp: new Date(Date.now() - 52 * 60000).toISOString()
    },
    {
      id: "scan-20261119-041",
      plantNumber: "PLANT-018",
      portNumber: "PORT-02",
      plantName: "Heirloom Tomatoes",
      plotId: "plot-2",
      plotNumber: 2,
      crop: "tomato",
      calibrationRef: {
        darkCurrent: 0.015,
        whiteReference: 0.980,
        calibratedAt: new Date(Date.now() - 18 * 60000).toISOString()
      },
      rawReflectance: generate76BandReflectance(0.52, 54),
      indices: {
        ndvi: 0.52,
        ndre: 0.22,
        wbi: 0.81,
        cire: 1.35,
        vitality: 54,
        lwi: 0.62
      },
      nitrogenPrescriptionKg: 14.5,
      irrigationNeedHours: 4,
      diseaseRisk: "Early Powdery Mildew",
      hardwareLink: "USB_SERIAL",
      timestamp: new Date(Date.now() - 18 * 60000).toISOString()
    }
  ],
  irrigationLogs: [
    {
      id: "log-irr-101",
      plotId: "plot-1",
      valveId: "G1",
      action: "CLOSE",
      durationMinutes: 15.0,
      litersDelivered: 112.5,
      triggeredBy: "MANUAL",
      timestamp: new Date(Date.now() - 3600000 * 6).toISOString(),
      operatorId: "user-carlos-1",
      notes: "Pre-sunrise baseline pulse across South High-Tunnel"
    },
    {
      id: "log-irr-102",
      plotId: "plot-4",
      valveId: "G4",
      action: "CLOSE",
      durationMinutes: 20.0,
      litersDelivered: 203.3,
      triggeredBy: "CLOSED_LOOP_SPECTROSCOPY",
      timestamp: new Date(Date.now() - 3600000 * 4).toISOString(),
      operatorId: "user-carlos-1",
      notes: "Autonomous replenishment following high mid-morning evapotranspiration"
    },
    {
      id: "log-irr-103",
      plotId: "plot-3",
      valveId: "G3",
      action: "CLOSE",
      durationMinutes: 12.0,
      litersDelivered: 88.0,
      triggeredBy: "CLOSED_LOOP_SPECTROSCOPY",
      timestamp: new Date(Date.now() - 3600000 * 2.5).toISOString(),
      operatorId: "user-carlos-1",
      notes: "Cooling foliar micro-burst for high tunnel"
    },
    {
      id: "log-irr-104",
      plotId: "plot-6",
      valveId: "G6",
      action: "CLOSE",
      durationMinutes: 18.0,
      litersDelivered: 105.0,
      triggeredBy: "MANUAL_TOUCH",
      timestamp: new Date(Date.now() - 3600000 * 1.2).toISOString(),
      operatorId: "user-carlos-1",
      notes: "Cotton deep parcel wetting verification"
    }
  ],
  actionRecommendations: [
    {
      id: "rec-plot1-optimal-01",
      plotId: "plot-1",
      plotNumber: 1,
      crop: "Potato Crop",
      gateId: "G1",
      status: "PENDING",
      generatedAt: new Date(Date.now() - 5 * 60000).toISOString(),
      title: "Potato Field Zone Optimal Hydration",
      details: "Irrigation is recommended to ensure optimal growth during tuber bulking stage. 1.4 ha parcel target delivery.",
      triggerReason: "Irrigation is recommended to ensure optimal growth",
      suggestedAction: "OPEN",
      suggestedDurationMinutes: 20.0,
      nitrogenPrescriptionKg: 10.0,
      leafScanId: "scan-plot1-pot-01"
    },
    {
      id: "rec-plot2-urgent-01",
      plotId: "plot-2",
      plotNumber: 2,
      crop: "Heirloom Tomatoes",
      gateId: "G2",
      status: "PENDING",
      generatedAt: new Date(Date.now() - 15 * 60000).toISOString(),
      title: "Urgent Drip Hydration & Nitrogen Foliar Correction",
      details: "Handheld spectroscopy detected acute leaf dehydration (LWI 0.62, Vitality 54%). 10cm FDR probe confirms critical moisture deficit at 13.8% (Target: >20.0%).",
      triggerReason: "Plot 2 leaf stress (LWI 0.62, Vitality 54%) confirmed by 13.8% FDR soil moisture (Target: >20.0%).",
      suggestedAction: "OPEN",
      suggestedDurationMinutes: 25.0,
      nitrogenPrescriptionKg: 14.5,
      leafScanId: "scan-plot2-stress-01",
      diseaseAlert: {
        detected: true,
        pathogen: "Early Powdery Mildew",
        confidence: 84.5,
        preventativeAction: "Apply Potassium Bicarbonate foliar spray."
      }
    }
  ],
  crops: JSON.parse(JSON.stringify(PRESEEDED_CROPS))
};

export const INITIAL_FARM_DATA = SEED_CARLOS_FARM;

// =========================================================================
// Persona Chamber 2: Dr. Elena Rostova (Salinas Agronomy Research Hub)
// =========================================================================
export const SEED_ELENA_FARM = {
  farmId: "farm-elena-research-2",
  name: "Salinas Agronomy Research Hub",
  totalArea: "4.50 Hectares (Research Experimental Plots)",
  location: { latitude: 36.6777, longitude: -121.6555 },
  createdAt: new Date(Date.now() - 720 * 3600000).toISOString(),
  ownerId: "user-elena-2",
  managers: ["user-elena-2"],
  operators: ["usr-ent-02"],
  members: [],
  plots: {
    "plot-elena-1": {
      id: "plot-elena-1",
      name: "Trial Sector A - Sugarcane Clones",
      plotNumber: 1,
      crop: "Sugarcane",
      stage: "Grand Growth",
      targetVwcMin: 28.0,
      targetVwcMax: 42.0,
      plantAgeDays: 120,
      totalCycleDays: 360,
      daysToHarvest: 240,
      areaHa: 1.8,
      projectedYieldTons: 85.0,
      currentHeightCm: 180,
      valve: { id: "G1", state: "CLOSED", flowRate: 450.0, timerEnd: null },
      soilSensors: [
        { probeId: "SE1_10cm", depthCm: 10, vwc: 32.5, temperature: 21.0, salinityEc: 1.05, lastUpdated: new Date().toISOString() },
        { probeId: "SE1_30cm", depthCm: 30, vwc: 35.0, temperature: 20.0, salinityEc: 0.95, lastUpdated: new Date().toISOString() },
        { probeId: "SE1_50cm", depthCm: 50, vwc: 38.0, temperature: 19.0, salinityEc: 0.85, lastUpdated: new Date().toISOString() }
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    },
    "plot-elena-2": {
      id: "plot-elena-2",
      name: "Trial Sector B - Paddy Rice Hydroponics",
      plotNumber: 2,
      crop: "Paddy Rice",
      stage: "Panicle Initiation",
      targetVwcMin: 35.0,
      targetVwcMax: 50.0,
      plantAgeDays: 60,
      totalCycleDays: 120,
      daysToHarvest: 60,
      areaHa: 1.5,
      projectedYieldTons: 14.0,
      currentHeightCm: 75,
      valve: { id: "G2", state: "CLOSED", flowRate: 500.0, timerEnd: null },
      soilSensors: [
        { probeId: "SE2_10cm", depthCm: 10, vwc: 42.0, temperature: 22.0, salinityEc: 0.90, lastUpdated: new Date().toISOString() },
        { probeId: "SE2_30cm", depthCm: 30, vwc: 44.5, temperature: 21.5, salinityEc: 0.85, lastUpdated: new Date().toISOString() },
        { probeId: "SE2_50cm", depthCm: 50, vwc: 47.0, temperature: 20.5, salinityEc: 0.80, lastUpdated: new Date().toISOString() }
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    },
    "plot-elena-3": {
      id: "plot-elena-3",
      name: "Trial Sector C - Bio-Fortified Chilli",
      plotNumber: 3,
      crop: "Chilli",
      stage: "Pod Development",
      targetVwcMin: 20.0,
      targetVwcMax: 32.0,
      plantAgeDays: 70,
      totalCycleDays: 100,
      daysToHarvest: 30,
      areaHa: 1.2,
      projectedYieldTons: 8.0,
      currentHeightCm: 65,
      valve: { id: "G3", state: "CLOSED", flowRate: 360.0, timerEnd: null },
      soilSensors: [
        { probeId: "SE3_10cm", depthCm: 10, vwc: 24.0, temperature: 24.0, salinityEc: 1.10, lastUpdated: new Date().toISOString() },
        { probeId: "SE3_30cm", depthCm: 30, vwc: 26.5, temperature: 22.5, salinityEc: 1.00, lastUpdated: new Date().toISOString() },
        { probeId: "SE3_50cm", depthCm: 50, vwc: 29.0, temperature: 21.0, salinityEc: 0.90, lastUpdated: new Date().toISOString() }
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }
  },
  leafScans: [
    {
      id: "scan-elena-101",
      plotId: "plot-elena-1",
      crop: "Sugarcane",
      scannedAt: new Date(Date.now() - 30 * 60000).toISOString(),
      vitalityScore: 94.5,
      leafWaterIndex: 1.95,
      nitrogenPrescriptionKg: 0.0,
      rawSpectrumPreview: [0.04, 0.05, 0.12, 0.18, 0.10, 0.48, 0.65, 0.68, 0.52, 0.58],
      diseaseRisk: null,
      gpsLocation: { latitude: 36.6780, longitude: -121.6560 },
      scannedBy: "user-elena-2",
      notes: "Exceptional vigor in transgenic drought-resistant sugarcane clone R-44."
    }
  ],
  spectralScans: [
    {
      id: "scan-20261119-099",
      plantNumber: "PLANT-099",
      portNumber: "PORT-01",
      plantName: "Transgenic Sugarcane Clone R-44",
      plotId: "plot-elena-1",
      plotNumber: 1,
      crop: "sugarcane",
      calibrationRef: {
        darkCurrent: 0.010,
        whiteReference: 0.990,
        calibratedAt: new Date(Date.now() - 30 * 60000).toISOString()
      },
      rawReflectance: generate76BandReflectance(0.85, 95),
      indices: {
        ndvi: 0.85,
        ndre: 0.38,
        wbi: 0.95,
        cire: 2.30,
        vitality: 95,
        lwi: 0.98
      },
      nitrogenPrescriptionKg: 0.0,
      irrigationNeedHours: 48,
      diseaseRisk: "HEALTHY_OPTIMAL",
      hardwareLink: "BLE_NUS",
      timestamp: new Date(Date.now() - 30 * 60000).toISOString()
    }
  ],
  irrigationLogs: [
    {
      id: "log-elena-101",
      plotId: "plot-elena-2",
      valveId: "G2",
      action: "CLOSE",
      durationMinutes: 25.0,
      litersDelivered: 208.3,
      triggeredBy: "RESEARCH_AUTOMATION",
      timestamp: new Date(Date.now() - 3600000 * 3).toISOString(),
      operatorId: "user-elena-2",
      notes: "Scheduled flooding for hydroponic rice rhizosphere"
    }
  ],
  actionRecommendations: [],
  crops: {
    "crop-sugarcane": JSON.parse(JSON.stringify(PRESEEDED_CROPS["crop-sugarcane"])),
    "crop-paddy-rice": JSON.parse(JSON.stringify(PRESEEDED_CROPS["crop-paddy-rice"])),
    "crop-chilli": JSON.parse(JSON.stringify(PRESEEDED_CROPS["crop-chilli"])),
    "crop-groundnut": JSON.parse(JSON.stringify(PRESEEDED_CROPS["crop-groundnut"])),
    "crop-soybean": JSON.parse(JSON.stringify(PRESEEDED_CROPS["crop-soybean"]))
  }
};

// =========================================================================
// Persona Chamber 3: Mateo Silva (Central Valley Hydraulic Orchard)
// =========================================================================
export const SEED_MATEO_FARM = {
  farmId: "farm-mateo-hydraulic-3",
  name: "Central Valley Hydraulic Orchard",
  totalArea: "12.0 Hectares (High-Flow Micro-Sprinklers)",
  location: { latitude: 36.3302, longitude: -119.2921 },
  createdAt: new Date(Date.now() - 720 * 3600000).toISOString(),
  ownerId: "user-mateo-3",
  managers: ["user-mateo-3"],
  operators: [],
  members: [],
  plots: {
    "plot-mateo-1": {
      id: "plot-mateo-1",
      name: "Orchard Block 1 - Valencia Orange",
      plotNumber: 1,
      crop: "Citrus",
      stage: "Active Root Establishment",
      targetVwcMin: 20.0,
      targetVwcMax: 32.0,
      plantAgeDays: 150,
      totalCycleDays: 365,
      daysToHarvest: 215,
      areaHa: 4.0,
      projectedYieldTons: 40.0,
      currentHeightCm: 160,
      valve: { id: "G1", state: "CLOSED", flowRate: 420.0, timerEnd: null },
      soilSensors: [
        { probeId: "SM1_10cm", depthCm: 10, vwc: 25.0, temperature: 23.0, salinityEc: 1.10, lastUpdated: new Date().toISOString() },
        { probeId: "SM1_30cm", depthCm: 30, vwc: 27.0, temperature: 22.0, salinityEc: 1.00, lastUpdated: new Date().toISOString() },
        { probeId: "SM1_50cm", depthCm: 50, vwc: 30.0, temperature: 21.0, salinityEc: 0.90, lastUpdated: new Date().toISOString() }
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    },
    "plot-mateo-2": {
      id: "plot-mateo-2",
      name: "Orchard Block 2 - Nonpareil Almonds",
      plotNumber: 2,
      crop: "Almonds",
      stage: "Nut Development",
      targetVwcMin: 18.0,
      targetVwcMax: 28.0,
      plantAgeDays: 180,
      totalCycleDays: 365,
      daysToHarvest: 185,
      areaHa: 4.5,
      projectedYieldTons: 35.0,
      currentHeightCm: 220,
      valve: { id: "G2", state: "CLOSED", flowRate: 460.0, timerEnd: null },
      soilSensors: [
        { probeId: "SM2_10cm", depthCm: 10, vwc: 22.0, temperature: 24.0, salinityEc: 1.20, lastUpdated: new Date().toISOString() },
        { probeId: "SM2_30cm", depthCm: 30, vwc: 24.5, temperature: 23.0, salinityEc: 1.10, lastUpdated: new Date().toISOString() },
        { probeId: "SM2_50cm", depthCm: 50, vwc: 26.0, temperature: 22.0, salinityEc: 1.00, lastUpdated: new Date().toISOString() }
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    },
    "plot-mateo-3": {
      id: "plot-mateo-3",
      name: "Orchard Block 3 - Kerman Pistachios",
      plotNumber: 3,
      crop: "Pistachio",
      stage: "Kernel Filling",
      targetVwcMin: 16.0,
      targetVwcMax: 26.0,
      plantAgeDays: 200,
      totalCycleDays: 365,
      daysToHarvest: 165,
      areaHa: 3.5,
      projectedYieldTons: 28.0,
      currentHeightCm: 195,
      valve: { id: "G3", state: "CLOSED", flowRate: 380.0, timerEnd: null },
      soilSensors: [
        { probeId: "SM3_10cm", depthCm: 10, vwc: 19.0, temperature: 25.0, salinityEc: 1.30, lastUpdated: new Date().toISOString() },
        { probeId: "SM3_30cm", depthCm: 30, vwc: 21.0, temperature: 24.0, salinityEc: 1.15, lastUpdated: new Date().toISOString() },
        { probeId: "SM3_50cm", depthCm: 50, vwc: 23.5, temperature: 23.0, salinityEc: 1.05, lastUpdated: new Date().toISOString() }
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }
  },
  leafScans: [],
  spectralScans: [],
  irrigationLogs: [],
  actionRecommendations: [],
  crops: {
    "crop-citrus": {
      id: "crop-citrus",
      name: "Citrus",
      scientificName: "Citrus sinensis",
      optimalVwcMin: 20.0,
      optimalVwcMax: 32.0,
      optimalPhMin: 6.0,
      optimalPhMax: 7.0,
      targetNitrogen: 120,
      growthStages: ["Root Establishment", "Flowering", "Fruit Set", "Fruit Growth", "Harvest"],
      category: "Fruit Trees",
      defaultCycleDays: 365
    },
    "crop-almonds": {
      id: "crop-almonds",
      name: "Almonds",
      scientificName: "Prunus dulcis",
      optimalVwcMin: 18.0,
      optimalVwcMax: 28.0,
      optimalPhMin: 6.5,
      optimalPhMax: 7.5,
      targetNitrogen: 140,
      growthStages: ["Dormancy", "Bloom", "Nut Development", "Hull Split", "Harvest"],
      category: "Nuts",
      defaultCycleDays: 365
    },
    "crop-pistachio": {
      id: "crop-pistachio",
      name: "Pistachio",
      scientificName: "Pistacia vera",
      optimalVwcMin: 16.0,
      optimalVwcMax: 26.0,
      optimalPhMin: 7.0,
      optimalPhMax: 8.0,
      targetNitrogen: 100,
      growthStages: ["Bud Break", "Flowering", "Shell Hardening", "Kernel Filling", "Harvest"],
      category: "Nuts",
      defaultCycleDays: 365
    }
  }
};

// =========================================================================
// Persona Chamber 4: Guest / Offline Technician (Offline Sandbox Parcel)
// =========================================================================
export const SEED_GUEST_FARM = {
  farmId: "farm-guest-local-0",
  name: "Offline Sandbox Parcel",
  totalArea: "0.5 Acre Sandbox",
  location: { latitude: 37.0000, longitude: -120.0000 },
  createdAt: new Date().toISOString(),
  ownerId: "offline-guest",
  managers: ["offline-guest"],
  operators: [],
  members: [],
  plots: {
    "plot-guest-1": {
      id: "plot-guest-1",
      name: "Sandbox Zone 1 - Demo Spuds",
      plotNumber: 1,
      crop: "Potato",
      stage: "Vegetative",
      targetVwcMin: 20.0,
      targetVwcMax: 35.0,
      plantAgeDays: 25,
      totalCycleDays: 90,
      daysToHarvest: 65,
      areaHa: 0.25,
      projectedYieldTons: 2.0,
      currentHeightCm: 30,
      valve: { id: "G1", state: "CLOSED", flowRate: 400.0, timerEnd: null },
      soilSensors: [
        { probeId: "SG1_10cm", depthCm: 10, vwc: 24.0, temperature: 22.0, salinityEc: 1.0, lastUpdated: new Date().toISOString() },
        { probeId: "SG1_30cm", depthCm: 30, vwc: 26.0, temperature: 21.0, salinityEc: 0.95, lastUpdated: new Date().toISOString() },
        { probeId: "SG1_50cm", depthCm: 50, vwc: 28.0, temperature: 20.0, salinityEc: 0.9, lastUpdated: new Date().toISOString() }
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    },
    "plot-guest-2": {
      id: "plot-guest-2",
      name: "Sandbox Zone 2 - Cherry Tomatoes",
      plotNumber: 2,
      crop: "Tomato",
      stage: "Flowering",
      targetVwcMin: 20.0,
      targetVwcMax: 32.0,
      plantAgeDays: 35,
      totalCycleDays: 90,
      daysToHarvest: 55,
      areaHa: 0.25,
      projectedYieldTons: 1.8,
      currentHeightCm: 45,
      valve: { id: "G2", state: "CLOSED", flowRate: 400.0, timerEnd: null },
      soilSensors: [
        { probeId: "SG2_10cm", depthCm: 10, vwc: 22.0, temperature: 23.0, salinityEc: 1.1, lastUpdated: new Date().toISOString() },
        { probeId: "SG2_30cm", depthCm: 30, vwc: 24.0, temperature: 22.0, salinityEc: 1.0, lastUpdated: new Date().toISOString() },
        { probeId: "SG2_50cm", depthCm: 50, vwc: 26.0, temperature: 21.0, salinityEc: 0.95, lastUpdated: new Date().toISOString() }
      ],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    }
  },
  leafScans: [],
  spectralScans: [],
  irrigationLogs: [],
  actionRecommendations: [],
  crops: JSON.parse(JSON.stringify(PRESEEDED_CROPS))
};

class ReactiveMockFirestore {
  constructor() {
    this.currentFarmId = "farm-valley-1";
    this.farmsData = {};
    this.subscribers = new Map(); // channel -> Array of callbacks

    // Initialize active chamber
    this.farmsData[this.currentFarmId] = this.loadData(this.currentFarmId);
  }

  normalizeFarmId(farmId) {
    if (!farmId) return "farm-valley-1";
    return farmId;
  }

  getSeedDataForFarm(farmId) {
    const norm = this.normalizeFarmId(farmId);
    // "farm-valley-1" is a real user's actual working farm (it's the farm
    // the admin dashboard, backend, and ESP32 device-assignment flow all
    // operate on) - it must never be pre-filled with Carlos's fictional
    // demo vineyard data. The explicitly-named "farm-carlos-valley-1" below
    // is where that demo persona's data actually belongs.
    if (norm === "farm-carlos-valley-1") {
      const carlosSeed = JSON.parse(JSON.stringify(SEED_CARLOS_FARM));
      carlosSeed.farmId = "farm-carlos-valley-1";
      carlosSeed.name = "Sonoma Valley Drip Vineyard";
      carlosSeed.ownerId = "user-carlos-1";
      return carlosSeed;
    }
    if (norm === "farm-elena-research-2") return JSON.parse(JSON.stringify(SEED_ELENA_FARM));
    if (norm === "farm-mateo-hydraulic-3") return JSON.parse(JSON.stringify(SEED_MATEO_FARM));
    if (norm === "farm-guest-local-0") return JSON.parse(JSON.stringify(SEED_GUEST_FARM));

    // Genuinely clean chamber for a newly registered/real farmer - no
    // fabricated zones, growth curves, or sensor readings. `crops` is just
    // a selectable reference catalog (not "your data"), so it's fine to
    // keep populated; everything that would imply real field activity
    // starts empty until the farmer actually adds it.
    return {
      farmId: norm,
      name: `Precision Agro Parcel (${norm.replace(/^farm[_-]/, '')})`,
      totalArea: "0.00 Acre (0 Zones)",
      location: { latitude: 36.7783, longitude: -119.4179 },
      createdAt: new Date().toISOString(),
      ownerId: norm.replace(/^farm[_-]/, ''),
      managers: [norm.replace(/^farm[_-]/, '')],
      operators: [],
      members: [],
      plots: {},
      leafScans: [],
      spectralScans: [],
      irrigationLogs: [],
      actionRecommendations: [],
      crops: JSON.parse(JSON.stringify(PRESEEDED_CROPS))
    };
  }

  loadData(farmId = this.currentFarmId) {
    if (!farmId) {
      return {
        farmId: null,
        name: 'Unauthenticated',
        plots: {},
        crops: {},
        leafScans: [],
        spectralScans: [],
        irrigationLogs: [],
        actionRecommendations: []
      };
    }
    const normId = this.normalizeFarmId(farmId);
    try {
      if (typeof localStorage !== 'undefined') {
        const key = `agrispectra_offline_db_${normId}`;
        const stored = localStorage.getItem(key);
        if (stored) {
          const parsed = JSON.parse(stored);
          if (parsed.__seedVersion !== SEED_SCHEMA_VERSION) {
            // Stale cache from before a seed-data fix (e.g. still holding
            // fabricated demo zones for a real farm) - discard and
            // regenerate fresh instead of trusting it.
            return this.getSeedDataForFarm(normId);
          }
          if (!parsed.crops || Object.keys(parsed.crops).length === 0) {
            parsed.crops = this.getSeedDataForFarm(normId).crops;
          }
          if (!parsed.plots) parsed.plots = {};
          if (!parsed.leafScans) parsed.leafScans = [];
          if (!parsed.spectralScans) parsed.spectralScans = this.getSeedDataForFarm(normId).spectralScans || [];
          if (!parsed.irrigationLogs) parsed.irrigationLogs = [];
          if (!parsed.actionRecommendations) parsed.actionRecommendations = [];
          return parsed;
        }

        // Backward compatibility fallback for Carlos's primary farm
        if (normId === "farm-carlos-valley-1") {
          const legacy = localStorage.getItem(PRIMARY_STORAGE_KEY) || localStorage.getItem(LEGACY_STORAGE_KEY);
          if (legacy) {
            const parsed = JSON.parse(legacy);
            if (parsed.__seedVersion !== SEED_SCHEMA_VERSION) {
              return this.getSeedDataForFarm(normId);
            }
            if (!parsed.crops || Object.keys(parsed.crops).length === 0) {
              parsed.crops = JSON.parse(JSON.stringify(PRESEEDED_CROPS));
            }
            if (!parsed.leafScans) parsed.leafScans = [];
            if (!parsed.spectralScans) parsed.spectralScans = this.getSeedDataForFarm(normId).spectralScans || [];
            return parsed;
          }
        }
      }
    } catch (e) {
      console.warn(`Could not read localStorage for farm chamber ${normId}:`, e);
    }

    return this.getSeedDataForFarm(normId);
  }

  saveData(farmId = this.currentFarmId) {
    if (!farmId) return;
    const normId = this.normalizeFarmId(farmId);
    try {
      if (typeof localStorage !== 'undefined') {
        const payload = this.farmsData[normId] || this.getSeedDataForFarm(normId);
        payload.__seedVersion = SEED_SCHEMA_VERSION;
        const serialized = JSON.stringify(payload);
        // Isolated partition key
        localStorage.setItem(`agrispectra_offline_db_${normId}`, serialized);

        // Mirror active farm to primary legacy keys for backward test compatibility
        if (normId === this.normalizeFarmId(this.currentFarmId)) {
          localStorage.setItem(PRIMARY_STORAGE_KEY, serialized);
          localStorage.setItem(LEGACY_STORAGE_KEY, serialized);
        }
      }
    } catch (e) {
      console.warn(`Could not persist to localStorage for farm ${normId}:`, e);
    }
  }

  getFarmData(farmId = this.currentFarmId) {
    if (!farmId) {
      return {
        farmId: null,
        name: 'Unauthenticated',
        plots: {},
        crops: {},
        leafScans: [],
        spectralScans: [],
        irrigationLogs: [],
        actionRecommendations: []
      };
    }
    const normId = this.normalizeFarmId(farmId);
    if (!this.farmsData[normId]) {
      this.farmsData[normId] = this.loadData(normId);
    }
    return this.farmsData[normId];
  }

  /**
   * Transparent getter/setter for backwards compatibility with code accessing mockFirestore.data
   */
  get data() {
    return this.getFarmData(this.currentFarmId);
  }

  set data(val) {
    if (val && val.farmId) {
      const normId = this.normalizeFarmId(val.farmId);
      this.farmsData[normId] = val;
    } else if (this.currentFarmId) {
      this.farmsData[this.normalizeFarmId(this.currentFarmId)] = val;
    }
  }

  /**
   * Resets the active user chamber and clears in-memory caches
   * of plots, irrigation logs, telemetry, and recommendations
   */
  resetActiveChamber() {
    this.currentFarmId = null;
    this.activeUserChamber = null;
    Object.keys(this.farmsData).forEach(k => {
      if (k.startsWith('farm_') || k.startsWith('usr') || k.startsWith('farm-guest')) {
        delete this.farmsData[k];
      }
    });
    this.notifyAll();
  }

  /**
   * Switch the active isolation chamber dynamically
   * @param {string} farmId
   * @param {Object} user
   */
  setActiveFarm(farmId, user = null) {
    if (!farmId) {
      this.resetActiveChamber();
      return null;
    }
    const normId = this.normalizeFarmId(farmId);
    this.currentFarmId = normId;
    if (!this.farmsData[normId]) {
      this.farmsData[normId] = this.loadData(normId);
    }
    this.saveData(normId);
    this.notifyAll();
    return this.farmsData[normId];
  }

  notifyAll() {
    this.notify('plots');
    this.notify('crops');
    this.notify('cropCatalog');
    this.notify('leafScans');
    this.notify('spectralScans');
    this.notify('irrigationLogs');
    this.notify('actionRecommendations');
    this.notify('farm');
    this.notify('userPreferences');
  }

  subscribe(channel, callback) {
    if (!this.subscribers.has(channel)) {
      this.subscribers.set(channel, []);
    }
    this.subscribers.get(channel).push(callback);
    callback(this.getChannelSnapshot(channel));

    return () => {
      const list = this.subscribers.get(channel) || [];
      this.subscribers.set(channel, list.filter(cb => cb !== callback));
    };
  }

  notify(channel) {
    if (this.subscribers.has(channel)) {
      const snap = this.getChannelSnapshot(channel);
      this.subscribers.get(channel).forEach(cb => {
        try { cb(snap); } catch (e) { console.error(`Error in subscriber for ${channel}:`, e); }
      });
    }
  }

  getPlots(farmId = this.currentFarmId) {
    if (!farmId) return [];
    return Object.values(this.getFarmData(farmId).plots || {});
  }

  getCrops(farmId = this.currentFarmId) {
    if (!farmId) return [];
    return Object.values(this.getFarmData(farmId).crops || {});
  }

  getChannelSnapshot(channel, farmId = this.currentFarmId) {
    if (!farmId) {
      if (channel === 'plots') return [];
      if (channel === 'crops' || channel === 'cropCatalog') return [];
      if (channel === 'leafScans') return [];
      if (channel === 'spectralScans') return [];
      if (channel === 'irrigationLogs') return [];
      if (channel === 'actionRecommendations') return [];
      if (channel === 'farm') return null;
      if (channel === 'userPreferences') return this.getUserPreferences();
      return null;
    }
    const farmData = this.getFarmData(farmId);
    if (channel === 'plots') {
      return Object.values(farmData.plots || {}).sort((a, b) => (a.plotNumber || 0) - (b.plotNumber || 0));
    }
    if (channel === 'crops' || channel === 'cropCatalog') {
      return Object.values(farmData.crops || {}).sort((a, b) => a.name.localeCompare(b.name));
    }
    if (channel === 'leafScans') {
      return [...(farmData.leafScans || [])].reverse();
    }
    if (channel === 'spectralScans') {
      return this.getSpectralScans({}, farmId);
    }
    if (channel === 'irrigationLogs') {
      return [...(farmData.irrigationLogs || [])].reverse();
    }
    if (channel === 'actionRecommendations') {
      return [...(farmData.actionRecommendations || [])].reverse();
    }
    if (channel === 'farm') {
      return {
        farmId: farmData.farmId,
        name: farmData.name,
        totalArea: farmData.totalArea,
        location: farmData.location
      };
    }
    if (channel === 'userPreferences') {
      return this.getUserPreferences();
    }
    return null;
  }

  // --- API Mutators Scoped to Chamber ---

  createPlot(plotData = {}, farmId = this.currentFarmId) {
    const farm = this.getFarmData(farmId);
    const id = plotData.id || `plot-${Date.now()}-${Math.floor(Math.random() * 1000)}`;
    const existingPlotNumbers = Object.values(farm.plots || {}).map(p => Number(p?.plotNumber) || 0);
    const nextPlotNumber = existingPlotNumbers.length > 0 ? Math.max(...existingPlotNumbers) + 1 : 1;
    const plotNumber = plotData.plotNumber !== undefined ? Number(plotData.plotNumber) : nextPlotNumber;
    // Preserve explicit `crop: null` for standalone valves so we never fabricate "Potato Crop"
    const crop = plotData.crop !== undefined ? plotData.crop : "Potato Crop";
    const name = plotData.name || (crop ? `Zone ${plotNumber} - ${crop}` : `Zone ${plotNumber} Valve`);
    const targetVwcMin = Number(plotData.targetVwcMin !== undefined ? plotData.targetVwcMin : 20.0);
    const targetVwcMax = Number(plotData.targetVwcMax !== undefined ? plotData.targetVwcMax : 35.0);
    const stage = plotData.stage !== undefined
      ? plotData.stage
      : (plotData.growthStage !== undefined ? plotData.growthStage : (crop ? "Vegetative" : null));

    const soilSensors = Array.isArray(plotData.soilSensors)
      ? plotData.soilSensors
      : (crop
          ? [
              { probeId: `S${plotNumber}_10cm`, depthCm: 10, vwc: Number((targetVwcMin + 4.5).toFixed(1)), temperature: 23.5, salinityEc: 1.10, lastUpdated: new Date().toISOString() },
              { probeId: `S${plotNumber}_30cm`, depthCm: 30, vwc: Number((targetVwcMin + 7.2).toFixed(1)), temperature: 22.0, salinityEc: 1.00, lastUpdated: new Date().toISOString() },
              { probeId: `S${plotNumber}_50cm`, depthCm: 50, vwc: Number((targetVwcMin + 10.0).toFixed(1)), temperature: 20.5, salinityEc: 0.90, lastUpdated: new Date().toISOString() }
            ]
          : []);

    const valve = plotData.valve ? {
      id: plotData.valve.id || `G${plotNumber}`,
      ...(plotData.valve.name ? { name: plotData.valve.name } : {}),
      state: plotData.valve.state || "CLOSED",
      flowRate: Number(plotData.valve.flowRate) || 480.0,
      timerEnd: plotData.valve.timerEnd || null
    } : {
      id: `G${plotNumber}`,
      state: "CLOSED",
      flowRate: 480.0,
      timerEnd: null
    };

    const newPlot = {
      id,
      farmId,
      name,
      plotNumber,
      crop,
      stage,
      ...(plotData.soilType ? { soilType: plotData.soilType } : {}),
      targetVwcMin,
      targetVwcMax,
      ...(crop || plotData.plantAgeDays !== undefined ? { plantAgeDays: Number(plotData.plantAgeDays) || 30 } : {}),
      ...(crop || plotData.totalCycleDays !== undefined ? { totalCycleDays: Number(plotData.totalCycleDays) || 90 } : {}),
      ...(crop || plotData.daysToHarvest !== undefined ? { daysToHarvest: Number(plotData.daysToHarvest) || 60 } : {}),
      ...(plotData.areaHa !== undefined ? { areaHa: Number(plotData.areaHa) } : (crop ? { areaHa: 1.0 } : {})),
      ...(crop || plotData.projectedYieldTons !== undefined ? { projectedYieldTons: Number(plotData.projectedYieldTons) || 5.0 } : {}),
      ...(crop || plotData.currentHeightCm !== undefined ? { currentHeightCm: Number(plotData.currentHeightCm) || 40 } : {}),
      ...(Array.isArray(plotData.growthRateData)
        ? { growthRateData: plotData.growthRateData }
        : (crop
            ? {
                growthRateData: [
                  { day: 0, heightCm: 0, label: "Day 0" },
                  { day: 15, heightCm: 20, label: "Day 15" },
                  { day: 30, heightCm: 40, label: "Day 30" },
                  { day: 45, heightCm: 55, label: "Day 45" },
                  { day: 60, heightCm: 70, label: "Day 60" },
                  { day: 75, heightCm: 80, label: "Day 75" },
                  { day: 90, heightCm: 85, label: "Day 90" }
                ]
              }
            : {})),
      valve,
      soilSensors,
      createdAt: plotData.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    if (!farm.plots) farm.plots = {};
    farm.plots[id] = newPlot;
    this.saveData(farmId);
    if (this.normalizeFarmId(farmId) === this.normalizeFarmId(this.currentFarmId)) {
      this.notify('plots');
    }
    return newPlot;
  }

  updatePlot(plotId, updates, farmId = this.currentFarmId) {
    const farm = this.getFarmData(farmId);
    if (farm.plots && farm.plots[plotId]) {
      farm.plots[plotId] = {
        ...farm.plots[plotId],
        ...updates,
        farmId: updates?.farmId || farm.plots[plotId].farmId || farmId,
        id: plotId,
        updatedAt: new Date().toISOString()
      };
      this.saveData(farmId);
      if (this.normalizeFarmId(farmId) === this.normalizeFarmId(this.currentFarmId)) {
        this.notify('plots');
      }
      return farm.plots[plotId];
    }
    return null;
  }

  deletePlot(plotId, farmId = this.currentFarmId) {
    const farm = this.getFarmData(farmId);
    if (!farm.plots || !farm.plots[plotId]) {
      return { success: false, error: `Plot with ID "${plotId}" not found in chamber ${farmId}.` };
    }
    delete farm.plots[plotId];
    if (Array.isArray(farm.actionRecommendations)) {
      farm.actionRecommendations = farm.actionRecommendations.filter(r => r.plotId !== plotId);
      if (this.normalizeFarmId(farmId) === this.normalizeFarmId(this.currentFarmId)) {
        this.notify('actionRecommendations');
      }
    }
    this.saveData(farmId);
    if (this.normalizeFarmId(farmId) === this.normalizeFarmId(this.currentFarmId)) {
      this.notify('plots');
    }
    return { success: true, id: plotId };
  }

  getCropCatalog(farmId = this.currentFarmId) {
    const farm = this.getFarmData(farmId);
    if (!farm.crops || Object.keys(farm.crops).length === 0) {
      farm.crops = this.getSeedDataForFarm(farmId).crops;
      this.saveData(farmId);
    }
    return Object.values(farm.crops);
  }

  subscribeCropCatalog(callback, farmId = this.currentFarmId) {
    return this.subscribe('crops', callback);
  }

  addCropType(cropData = {}, farmId = this.currentFarmId) {
    if (!cropData.name) {
      throw new Error("Crop name is required to add a crop type.");
    }
    const farm = this.getFarmData(farmId);
    const cleanSlug = cropData.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const id = cropData.id || `crop-${cleanSlug || Date.now()}`;
    const newCrop = {
      id,
      name: cropData.name,
      scientificName: cropData.scientificName || `${cropData.name} sp.`,
      optimalVwcMin: Number(cropData.optimalVwcMin !== undefined ? cropData.optimalVwcMin : 20.0),
      optimalVwcMax: Number(cropData.optimalVwcMax !== undefined ? cropData.optimalVwcMax : 35.0),
      optimalPhMin: Number(cropData.optimalPhMin !== undefined ? cropData.optimalPhMin : 6.0),
      optimalPhMax: Number(cropData.optimalPhMax !== undefined ? cropData.optimalPhMax : 7.0),
      targetNitrogen: Number(cropData.targetNitrogen !== undefined ? cropData.targetNitrogen : 100),
      growthStages: Array.isArray(cropData.growthStages) && cropData.growthStages.length > 0 
        ? cropData.growthStages 
        : ["Germination", "Vegetative", "Flowering", "Maturity"],
      category: cropData.category || "General",
      defaultCycleDays: Number(cropData.defaultCycleDays) || 90,
      createdAt: cropData.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };

    if (!farm.crops) farm.crops = {};
    farm.crops[id] = newCrop;
    this.saveData(farmId);
    if (this.normalizeFarmId(farmId) === this.normalizeFarmId(this.currentFarmId)) {
      this.notify('crops');
    }
    return newCrop;
  }

  updateCropType(cropId, updates = {}, farmId = this.currentFarmId) {
    const farm = this.getFarmData(farmId);
    if (!farm.crops || !farm.crops[cropId]) return null;

    farm.crops[cropId] = {
      ...farm.crops[cropId],
      ...updates,
      id: cropId,
      updatedAt: new Date().toISOString()
    };
    this.saveData(farmId);
    if (this.normalizeFarmId(farmId) === this.normalizeFarmId(this.currentFarmId)) {
      this.notify('crops');
    }
    return farm.crops[cropId];
  }

  deleteCropType(cropId, farmId = this.currentFarmId) {
    const farm = this.getFarmData(farmId);
    if (!farm.crops || !farm.crops[cropId]) {
      return { success: false, error: `Crop type with ID "${cropId}" not found in chamber ${farmId}.` };
    }
    delete farm.crops[cropId];
    this.saveData(farmId);
    if (this.normalizeFarmId(farmId) === this.normalizeFarmId(this.currentFarmId)) {
      this.notify('crops');
    }
    return { success: true, id: cropId };
  }

  // =========================================================================
  // SPECTRAL SCANS SPECIMEN REPOSITORY & MULTI-DIMENSIONAL INDEXING ENGINE
  // Indexes scans by: plantNumber, plotId, and timestamp
  // =========================================================================

  _buildSpectralIndices(farmId) {
    const normId = this.normalizeFarmId(farmId);
    const farm = this.getFarmData(normId);
    const scans = farm.spectralScans || [];

    const byPlantNumber = new Map();
    const byPlotId = new Map();

    for (const scan of scans) {
      if (scan.plantNumber) {
        const pk = String(scan.plantNumber).toUpperCase().trim();
        if (!byPlantNumber.has(pk)) byPlantNumber.set(pk, []);
        byPlantNumber.get(pk).push(scan);
      }
      if (scan.plotId) {
        const plk = String(scan.plotId).trim();
        if (!byPlotId.has(plk)) byPlotId.set(plk, []);
        byPlotId.get(plk).push(scan);
      }
    }

    const sortByTsDesc = (a, b) => new Date(b.timestamp || b.scannedAt || 0).getTime() - new Date(a.timestamp || a.scannedAt || 0).getTime();

    for (const list of byPlantNumber.values()) {
      list.sort(sortByTsDesc);
    }
    for (const list of byPlotId.values()) {
      list.sort(sortByTsDesc);
    }

    const byTimestamp = [...scans].sort(sortByTsDesc);

    const indexObj = { byPlantNumber, byPlotId, byTimestamp, builtAt: Date.now() };
    if (!this._spectralIndices) this._spectralIndices = new Map();
    this._spectralIndices.set(normId, indexObj);
    return indexObj;
  }

  _getSpectralIndices(farmId) {
    const normId = this.normalizeFarmId(farmId);
    if (!this._spectralIndices || !this._spectralIndices.has(normId)) {
      return this._buildSpectralIndices(normId);
    }
    return this._spectralIndices.get(normId);
  }

  /**
   * Query spectral scans with high-efficiency indexing by plantNumber, plotId, and timestamp
   */
  getSpectralScans(filter = {}, farmId = this.currentFarmId) {
    const normId = this.normalizeFarmId(farmId);
    const indices = this._getSpectralIndices(normId);

    let results = [];
    if (filter.plantNumber) {
      const pk = String(filter.plantNumber).toUpperCase().trim();
      results = [...(indices.byPlantNumber.get(pk) || [])];
    } else if (filter.plotId) {
      const plk = String(filter.plotId).trim();
      results = [...(indices.byPlotId.get(plk) || [])];
    } else {
      results = [...indices.byTimestamp];
    }

    if (filter.plotId && filter.plantNumber) {
      results = results.filter(s => s.plotId === filter.plotId);
    }
    if (filter.crop) {
      const c = filter.crop.toLowerCase();
      results = results.filter(s => (s.crop || '').toLowerCase().includes(c));
    }
    if (filter.diseaseRisk) {
      results = results.filter(s => s.diseaseRisk === filter.diseaseRisk);
    }
    if (filter.startDate || filter.startTimestamp) {
      const start = new Date(filter.startDate || filter.startTimestamp).getTime();
      results = results.filter(s => new Date(s.timestamp || s.scannedAt || 0).getTime() >= start);
    }
    if (filter.endDate || filter.endTimestamp) {
      const end = new Date(filter.endDate || filter.endTimestamp).getTime();
      results = results.filter(s => new Date(s.timestamp || s.scannedAt || 0).getTime() <= end);
    }

    if (filter.limit && Number(filter.limit) > 0) {
      results = results.slice(0, Number(filter.limit));
    }

    return results;
  }

  getSpectralScanById(id, farmId = this.currentFarmId) {
    const normId = this.normalizeFarmId(farmId);
    const farm = this.getFarmData(normId);
    return (farm.spectralScans || []).find(s => s.id === id) || null;
  }

  getSpectralScansByPlant(plantNumber, farmId = this.currentFarmId) {
    return this.getSpectralScans({ plantNumber }, farmId);
  }

  getSpectralScansByPlot(plotId, farmId = this.currentFarmId) {
    return this.getSpectralScans({ plotId }, farmId);
  }

  /**
   * Ingest and persist a spectral scan according to the authoritative device schema
   */
  addSpectralScan(scan, farmId = this.currentFarmId) {
    const normId = this.normalizeFarmId(farmId);
    const farm = this.getFarmData(normId);

    const timestamp = scan.timestamp || scan.scannedAt || new Date().toISOString();
    const id = scan.id || `scan-${timestamp.slice(0, 10).replace(/-/g, '')}-${String(Math.floor(Math.random() * 900) + 100)}`;
    const plotId = scan.plotId || "plot-1";
    const plotNumber = Number(scan.plotNumber || (plotId.match(/\d+/) ? parseInt(plotId.match(/\d+/)[0], 10) : 1));
    const plantNumber = String(scan.plantNumber || `PLANT-${String(plotNumber).padStart(3, '0')}`);
    const portNumber = String(scan.portNumber || `PORT-0${plotNumber}`);
    const plantName = String(scan.plantName || scan.crop || "Specimen Plant");
    const crop = String(scan.crop || "crop");

    const calibrationRef = scan.calibrationRef || {
      darkCurrent: Number(scan.calibrationRef?.darkCurrent ?? 0.015),
      whiteReference: Number(scan.calibrationRef?.whiteReference ?? 0.985),
      calibratedAt: scan.calibrationRef?.calibratedAt || timestamp
    };

    const indices = {
      ndvi: Number(scan.indices?.ndvi ?? scan.ndvi ?? 0.75),
      ndre: Number(scan.indices?.ndre ?? scan.ndre ?? 0.32),
      wbi: Number(scan.indices?.wbi ?? scan.wbi ?? 0.92),
      cire: Number(scan.indices?.cire ?? scan.cire ?? 2.10),
      vitality: Number(scan.indices?.vitality ?? scan.vitalityScore ?? scan.vitality ?? 85),
      lwi: Number(scan.indices?.lwi ?? scan.indices?.leafWaterIndex ?? scan.leafWaterIndex ?? 0.92)
    };

    const rawReflectance = Array.isArray(scan.rawReflectance) && scan.rawReflectance.length === 76
      ? scan.rawReflectance.map(v => Number(Number(v).toFixed(4)))
      : (Array.isArray(scan.rawReflectance) && scan.rawReflectance.length > 0
          ? scan.rawReflectance.map(v => Number(Number(v).toFixed(4)))
          : (Array.isArray(scan.rawSpectrumPreview) && scan.rawSpectrumPreview.length === 76
              ? scan.rawSpectrumPreview.map(v => Number(Number(v).toFixed(4)))
              : generate76BandReflectance(indices.ndvi, indices.vitality)));

    const nitrogenPrescriptionKg = Number(scan.nitrogenPrescriptionKg ?? 0);
    const irrigationNeedHours = Number(scan.irrigationNeedHours ?? (indices.lwi < 0.82 ? 4 : (indices.lwi < 0.89 ? 18 : 36)));
    const diseaseRisk = typeof scan.diseaseRisk === 'string' ? scan.diseaseRisk : (scan.diseaseRisk?.pathogen || "HEALTHY_OPTIMAL");
    const hardwareLink = ["BLE_NUS", "USB_SERIAL", "SIMULATED"].includes(scan.hardwareLink) ? scan.hardwareLink : (scan.sourceMode || "SIMULATED");

    const doc = {
      id,
      plantNumber,
      portNumber,
      plantName,
      plotId,
      plotNumber,
      crop,
      calibrationRef,
      rawReflectance,
      indices,
      nitrogenPrescriptionKg,
      irrigationNeedHours,
      diseaseRisk,
      hardwareLink,
      timestamp,
      // Backward compatibility fields for legacy views and tests
      scannedAt: timestamp,
      vitalityScore: indices.vitality,
      leafWaterIndex: indices.lwi,
      rawSpectrumPreview: rawReflectance.slice(0, 30),
      gpsLocation: scan.gpsLocation || { latitude: 36.7783, longitude: -119.4179 }
    };

    if (!farm.spectralScans) farm.spectralScans = [];
    const existingIdx = farm.spectralScans.findIndex(s => s.id === id);
    if (existingIdx >= 0) {
      farm.spectralScans[existingIdx] = doc;
    } else {
      farm.spectralScans.push(doc);
    }

    // Mirror to legacy leafScans for seamless backward compatibility
    if (!farm.leafScans) farm.leafScans = [];
    const leafIdx = farm.leafScans.findIndex(l => l.id === id);
    if (leafIdx >= 0) {
      farm.leafScans[leafIdx] = doc;
    } else {
      farm.leafScans.push(doc);
    }

    if (this._spectralIndices) {
      this._spectralIndices.delete(normId);
    }

    this.saveData(normId);

    if (normId === this.normalizeFarmId(this.currentFarmId)) {
      this.notify('spectralScans');
      this.notify('leafScans');
    }

    this.evaluateClosedLoop(doc, normId);
    return id;
  }

  deleteSpectralScan(id, farmId = this.currentFarmId) {
    const normId = this.normalizeFarmId(farmId);
    const farm = this.getFarmData(normId);
    if (!farm.spectralScans) return { success: false, error: 'No spectral scans found.' };
    const initialLen = farm.spectralScans.length;
    farm.spectralScans = farm.spectralScans.filter(s => s.id !== id);
    if (farm.leafScans) {
      farm.leafScans = farm.leafScans.filter(l => l.id !== id);
    }
    if (farm.spectralScans.length === initialLen) {
      return { success: false, error: `Scan ${id} not found.` };
    }

    if (this._spectralIndices) {
      this._spectralIndices.delete(normId);
    }

    this.saveData(normId);
    if (normId === this.normalizeFarmId(this.currentFarmId)) {
      this.notify('spectralScans');
      this.notify('leafScans');
    }
    return { success: true, id };
  }

  addLeafScan(scan, farmId = this.currentFarmId) {
    return this.addSpectralScan(scan, farmId);
  }

  addIrrigationLog(log, farmId = this.currentFarmId) {
    const farm = this.getFarmData(farmId);
    const id = "log-" + Date.now();
    const doc = {
      id,
      ...log,
      timestamp: new Date().toISOString()
    };
    if (!farm.irrigationLogs) farm.irrigationLogs = [];
    farm.irrigationLogs.push(doc);
    this.saveData(farmId);
    if (this.normalizeFarmId(farmId) === this.normalizeFarmId(this.currentFarmId)) {
      this.notify('irrigationLogs');
    }
    return id;
  }

  addActionRecommendation(rec, farmId = this.currentFarmId) {
    const farm = this.getFarmData(farmId);
    const id = "rec-" + Date.now();
    const doc = {
      id,
      ...rec,
      status: 'PENDING',
      generatedAt: new Date().toISOString()
    };
    if (!farm.actionRecommendations) farm.actionRecommendations = [];
    farm.actionRecommendations.push(doc);
    this.saveData(farmId);
    if (this.normalizeFarmId(farmId) === this.normalizeFarmId(this.currentFarmId)) {
      this.notify('actionRecommendations');
    }
    return id;
  }

  updateActionRecommendation(recId, updates, farmId = this.currentFarmId) {
    const farm = this.getFarmData(farmId);
    if (!Array.isArray(farm.actionRecommendations)) return;
    const idx = farm.actionRecommendations.findIndex(r => r.id === recId);
    if (idx !== -1) {
      farm.actionRecommendations[idx] = {
        ...farm.actionRecommendations[idx],
        ...updates
      };
      this.saveData(farmId);
      if (this.normalizeFarmId(farmId) === this.normalizeFarmId(this.currentFarmId)) {
        this.notify('actionRecommendations');
      }
    }
  }

  evaluateClosedLoop(scan, farmId = this.currentFarmId) {
    const farm = this.getFarmData(farmId);
    const plot = farm.plots?.[scan.plotId];
    if (!plot) return;

    let avgVwc = 25;
    if (plot.soilSensors && plot.soilSensors.length > 0) {
      const sum = plot.soilSensors.reduce((a, b) => a + Number(b.vwc), 0);
      avgVwc = Number((sum / plot.soilSensors.length).toFixed(1));
    }

    const lwi = Number(scan.leafWaterIndex) || 1.0;
    const vitality = Number(scan.vitalityScore) || 100;
    const isWaterStressed = lwi < 0.88 || vitality < 60;
    const isSoilDeficit = avgVwc <= plot.targetVwcMin;

    if (isWaterStressed && isSoilDeficit && plot.valve?.state !== "OPEN") {
      this.addActionRecommendation({
        plotId: plot.id,
        plotNumber: plot.plotNumber,
        crop: plot.crop,
        gateId: plot.valve?.id || "G1",
        triggerReason: `Plot ${plot.plotNumber} leaf stress (LWI ${lwi.toFixed(2)}, Vitality ${vitality}%) confirmed by ${avgVwc}% FDR soil moisture (Target: >${plot.targetVwcMin}%).`,
        suggestedAction: "OPEN",
        suggestedDurationMinutes: 25,
        nitrogenPrescriptionKg: scan.nitrogenPrescriptionKg || 0,
        diseaseAlert: scan.diseaseRisk || null,
        leafScanId: scan.id
      }, farmId);
    }
  }

  // --- User Preferences Store ---

  getUserPreferences(userId = 'default') {
    const userKey = userId || 'default';
    let storedPrefs = null;
    try {
      if (typeof localStorage !== 'undefined') {
        const raw = localStorage.getItem(USER_PREFS_STORAGE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          storedPrefs = parsed[userKey] || parsed._lastActive || parsed;
        }
      }
    } catch (e) {
      // Ignore
    }

    const memoryPrefs = this.userPreferencesStore?.[userKey] || this.data?.userPreferences?.[userKey];
    return {
      ...DEFAULT_USER_PREFERENCES,
      ...(storedPrefs || {}),
      ...(memoryPrefs || {}),
      userId: userKey
    };
  }

  saveUserPreferences(userId = 'default', prefs = {}) {
    const userKey = userId || 'default';
    const current = this.getUserPreferences(userKey);
    const updated = {
      ...current,
      ...prefs,
      userId: userKey,
      updatedAt: new Date().toISOString()
    };

    if (!this.userPreferencesStore) {
      this.userPreferencesStore = {};
    }
    this.userPreferencesStore[userKey] = updated;

    if (this.currentFarmId && this.farmsData && this.farmsData[this.normalizeFarmId(this.currentFarmId)]) {
      const farm = this.farmsData[this.normalizeFarmId(this.currentFarmId)];
      if (!farm.userPreferences) farm.userPreferences = {};
      farm.userPreferences[userKey] = updated;
      this.saveData(this.currentFarmId);
    }

    try {
      if (typeof localStorage !== 'undefined') {
        let allPrefs = {};
        const raw = localStorage.getItem(USER_PREFS_STORAGE_KEY);
        if (raw) {
          try { allPrefs = JSON.parse(raw); } catch (e) {}
        }
        allPrefs[userKey] = updated;
        allPrefs._lastActive = updated;
        localStorage.setItem(USER_PREFS_STORAGE_KEY, JSON.stringify(allPrefs));
      }
    } catch (e) {
      console.warn("Could not persist agrispectra_user_prefs to localStorage:", e);
    }

    this.notify('userPreferences');
    return updated;
  }

  // --- Aggregated Usage Statistics ---

  getAggregatedStats(farmId = this.currentFarmId) {
    const farm = this.getFarmData(farmId);
    const now = Date.now();
    const oneDayMs = 24 * 60 * 60 * 1000;
    const logs = farm.irrigationLogs || [];
    const plots = Object.values(farm.plots || {});
    const leafScans = farm.leafScans || [];

    const todayLogs = logs.filter(l => {
      const ts = l.timestamp ? new Date(l.timestamp).getTime() : 0;
      return (now - ts) <= oneDayMs;
    });
    let totalLitersDeliveredToday = todayLogs.reduce((acc, l) => acc + (Number(l.litersDelivered) || 0), 0);
    let totalLitersDeliveredAllTime = logs.reduce((acc, l) => acc + (Number(l.litersDelivered) || 0), 0);
    const plotDeliveredSum = plots.reduce((acc, p) => acc + (Number(p.totalLitersDelivered) || 0), 0);
    totalLitersDeliveredAllTime = Math.max(totalLitersDeliveredAllTime, plotDeliveredSum);

    const valveCycleCountPerPlot = {};
    plots.forEach(p => {
      valveCycleCountPerPlot[p.id] = 0;
    });
    logs.forEach(l => {
      if (l.plotId) {
        valveCycleCountPerPlot[l.plotId] = (valveCycleCountPerPlot[l.plotId] || 0) + 1;
      }
    });

    const totalLeafScansConducted = leafScans.length;
    let averageCanopyVitality = 0;
    if (leafScans.length > 0) {
      const sum = leafScans.reduce((acc, s) => acc + (Number(s.vitalityScore) || 0), 0);
      averageCanopyVitality = Math.round((sum / leafScans.length) * 10) / 10;
    } else {
      averageCanopyVitality = 85.0;
    }

    return {
      farmId: farm.farmId || farmId,
      totalLitersDeliveredToday: Math.round(totalLitersDeliveredToday * 10) / 10,
      totalLitersDeliveredAllTime: Math.round(totalLitersDeliveredAllTime * 10) / 10,
      valveCycleCountPerPlot,
      totalLeafScansConducted,
      averageCanopyVitality,
      timestamp: new Date().toISOString()
    };
  }

  resetToDefault(farmId = null) {
    if (farmId) {
      const normId = this.normalizeFarmId(farmId);
      try {
        if (typeof localStorage !== 'undefined') {
          localStorage.removeItem(`agrispectra_offline_db_${normId}`);
        }
      } catch (e) {}
      this.farmsData[normId] = this.getSeedDataForFarm(normId);
      this.saveData(normId);
    } else {
      const demoFarmIds = ['farm-carlos-valley-1', 'farm-elena-research-2', 'farm-mateo-hydraulic-3', 'farm-guest-local-0'];
      demoFarmIds.forEach(id => {
        try {
          if (typeof localStorage !== 'undefined') {
            localStorage.removeItem(`agrispectra_offline_db_${id}`);
          }
        } catch (e) {}
        this.farmsData[id] = this.getSeedDataForFarm(id);
        this.saveData(id);
      });
      try {
        if (typeof localStorage !== 'undefined') {
          localStorage.removeItem(PRIMARY_STORAGE_KEY);
          localStorage.removeItem(LEGACY_STORAGE_KEY);
        }
      } catch (e) {}
      this.currentFarmId = 'farm-valley-1';
      this.saveData('farm-valley-1');
    }
    if (this._spectralIndices) {
      this._spectralIndices.clear();
    }
    this.notifyAll();
  }
}

export const mockFirestore = new ReactiveMockFirestore();
