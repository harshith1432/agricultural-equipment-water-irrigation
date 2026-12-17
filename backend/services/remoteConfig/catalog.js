/**
 * Remote App Configuration - Capability Catalog
 *
 * Everything an administrator can change remotely must map to something the
 * installed app already knows how to render or switch. This file is the
 * single list of those capabilities. Anything NOT listed here (a new native
 * plugin, a new screen, new business logic) needs a new app release; the
 * admin dashboard shows this distinction from `requiresAppRelease` below.
 *
 * `introducedIn` is the first app version whose binary contains the code a
 * capability needs. Clients older than that never receive it as enabled,
 * and the dashboard's compatibility view counts how many devices are below it.
 */

export const SCHEMA_VERSION = 1;

/** First app release that ships the remote-config client at all. */
export const REMOTE_CONFIG_CLIENT_SINCE = '1.2.0';

/**
 * Features that exist in the app today and can be gated remotely.
 * `surfaces` lists where the app hides/shows something for the flag.
 * `safetyCritical` features may never be disabled remotely: a farmer must
 * always be able to stop water flow, whatever the published config says.
 */
export const FEATURE_CATALOG = {
  irrigation_control: {
    name: 'Irrigation & valve control',
    description: 'Drip tab: open/close latching valves, schedules and pressure readouts.',
    surfaces: ['tab:irrigation', 'home_tile:water'],
    defaultEnabled: true,
    introducedIn: '1.0.0'
  },
  live_valve_grid: {
    name: 'Live six-zone valve telemetry grid',
    description: 'Real-time WebSocket grid of valve state, flow and moisture on the Drip tab.',
    surfaces: ['irrigation:live_grid'],
    defaultEnabled: true,
    introducedIn: '1.2.0'
  },
  spectroscopy: {
    name: 'Leaf spectroscopy',
    description: 'Spectro tab: BLE leaf-clip scans, chemometrics and decisions.',
    surfaces: ['tab:spectroscopy', 'home_tile:leaf'],
    defaultEnabled: true,
    introducedIn: '1.0.0'
  },
  soil_analysis: {
    name: 'Soil analysis',
    description: 'Soil tab: LABART 8-in-1 probe readings and nutrient analysis.',
    surfaces: ['tab:soil', 'home_tile:soil'],
    defaultEnabled: true,
    introducedIn: '1.0.0'
  },
  environment_monitor: {
    name: 'Weather & environment',
    description: 'Weather tab: temperature, humidity and forecast.',
    surfaces: ['tab:environment', 'home_tile:weather'],
    defaultEnabled: true,
    introducedIn: '1.0.0'
  },
  ai_advice: {
    name: 'Smart advice (AI)',
    description: 'AI tab: closed-loop leaf-to-valve recommendations.',
    surfaces: ['tab:synergy', 'home_tile:ai'],
    defaultEnabled: true,
    introducedIn: '1.0.0'
  },
  usage_analytics: {
    name: 'Water usage analytics',
    description: 'Usage screen: litres per zone, valve cycles and CSV export. Built into the app but hidden from navigation until enabled.',
    surfaces: ['tab:usage', 'home_tile:usage'],
    defaultEnabled: false,
    introducedIn: '1.0.0'
  },
  crop_zone_manager: {
    name: 'Crops & field zones manager',
    description: 'Menu entry that opens the crop and plot manager.',
    surfaces: ['menu:crop_zone_manager'],
    defaultEnabled: true,
    introducedIn: '1.0.0'
  },
  calibration_wizard: {
    name: 'Sensor calibration wizard',
    description: 'Menu entry for white PTFE and dark-current calibration.',
    surfaces: ['menu:calibration'],
    defaultEnabled: true,
    introducedIn: '1.0.0'
  },
  ble_scanner_menu: {
    name: 'Bluetooth scanner menu entry',
    description: 'Menu entry that opens the in-app BLE spectroscope scanner.',
    surfaces: ['menu:ble_scanner'],
    defaultEnabled: true,
    introducedIn: '1.0.0'
  },
  announcements: {
    name: 'Announcements & banners',
    description: 'Server-managed banners, home cards and popups.',
    surfaces: ['home:announcements', 'popup'],
    defaultEnabled: true,
    introducedIn: '1.2.0'
  },
  dynamic_pages: {
    name: 'Server-defined pages',
    description: 'Pages built from supported blocks (text, image, callout, buttons) that can be linked from navigation or home cards.',
    surfaces: ['tab:page', 'home:custom_card'],
    defaultEnabled: true,
    introducedIn: '1.2.0'
  },
  emergency_stop: {
    name: 'Emergency hydraulic stop',
    description: 'Menu button that latches every valve closed. Safety critical: cannot be disabled remotely.',
    surfaces: ['menu:emergency_stop'],
    defaultEnabled: true,
    safetyCritical: true,
    introducedIn: '1.0.0'
  }
};

/** Bottom navigation tabs the app can render, and the feature each needs. */
export const TAB_CATALOG = {
  dashboard: { label: 'Home', icon: 'home', feature: null, required: false },
  irrigation: { label: 'Drip', icon: 'droplet', feature: 'irrigation_control' },
  spectroscopy: { label: 'Spectro', icon: 'spectroscopy', feature: 'spectroscopy' },
  soil: { label: 'Soil', icon: 'soil', feature: 'soil_analysis' },
  environment: { label: 'Weather', icon: 'thermometer', feature: 'environment_monitor' },
  synergy: { label: 'AI', icon: 'synergy', feature: 'ai_advice' },
  usage: { label: 'Usage', icon: 'barChart', feature: 'usage_analytics' },
  // Settings must always stay reachable so a user can sign out / change
  // language even under a broken layout.
  settings: { label: 'Settings', icon: 'settings', feature: null, required: true }
};

export const MAX_VISIBLE_TABS = 7;

/** Home screen tiles inside the "direct_controls" component. */
export const HOME_TILE_CATALOG = {
  water: { label: 'Water Control', sublabel: 'Open or close valves', icon: 'droplet', tab: 'irrigation', feature: 'irrigation_control' },
  soil: { label: 'Soil Check', sublabel: 'Moisture & nutrients', icon: 'soil', tab: 'soil', feature: 'soil_analysis' },
  leaf: { label: 'Leaf Scan', sublabel: 'Check crop health', icon: 'spectroscopy', tab: 'spectroscopy', feature: 'spectroscopy' },
  weather: { label: 'Weather', sublabel: 'Humidity & climate', icon: 'sun', tab: 'environment', feature: 'environment_monitor' },
  ai: { label: 'Smart Advice', sublabel: 'Farm tips & alerts', icon: 'synergy', tab: 'synergy', feature: 'ai_advice' },
  settings: { label: 'Settings', sublabel: 'Language & password', icon: 'settings', tab: 'settings', feature: null },
  usage: { label: 'Water Usage', sublabel: 'Litres per zone', icon: 'barChart', tab: 'usage', feature: 'usage_analytics' }
};

/** Home screen component types the app can render. */
export const HOME_COMPONENT_TYPES = {
  announcements: { name: 'Announcement banners', feature: 'announcements' },
  weather_hero: { name: 'Temperature & location card', feature: null },
  direct_controls: { name: 'Direct control tiles', feature: null },
  custom_card: { name: 'Custom card (title, text, image, button)', feature: 'dynamic_pages' }
};

/** Blocks a server-defined page may contain. */
export const PAGE_BLOCK_TYPES = ['heading', 'text', 'image', 'callout', 'button', 'divider', 'list'];

/** Menu entries in the header overflow menu that can be shown/hidden/disabled. */
export const MENU_ITEM_CATALOG = {
  ble_scanner: { label: 'Bluetooth Leaf Scanner', feature: 'ble_scanner_menu' },
  crop_zone_manager: { label: 'Crops & Field Zones Manager', feature: 'crop_zone_manager' },
  calibration: { label: 'Sensor Calibration', feature: 'calibration_wizard' },
  emergency_stop: { label: 'Emergency Stop', feature: 'emergency_stop', locked: true }
};

/** Built-in app themes (CSS already shipped in the app). */
export const THEME_IDS = ['creamy-agri', 'aero-field', 'lush-emerald', 'sunlight', 'dark-soil', 'official-enterprise'];
export const BUTTON_STYLES = ['rounded', 'pill', 'square'];
export const CARD_STYLES = ['elevated', 'flat', 'outlined'];
export const FONT_FAMILIES = ['system', 'inter', 'serif', 'mono'];

/** Icons the app bundles (subset of src/utils/icons.js). */
export const ICON_NAMES = [
  'home', 'droplet', 'spectroscopy', 'microscope', 'synergy', 'usage', 'barChart', 'activity',
  'thermometer', 'sun', 'cloud', 'soil', 'sprout', 'leaf', 'zap', 'sparkles', 'settings',
  'fileText', 'bluetooth', 'wifi', 'power', 'refresh', 'download', 'history', 'check', 'alert',
  'shield', 'shieldCheck', 'gauge', 'clock', 'calendar', 'bell', 'arrowRight', 'chevronRight',
  'globe', 'user', 'sliders', 'helpCircle', 'layers', 'mapPin', 'wind', 'rain', 'satellite'
];

/**
 * Predefined behaviour options: typed, ranged values the app reads through
 * remoteConfig.getSetting(). This is how workflows change without new code.
 */
export const SETTINGS_CATALOG = {
  config_poll_interval_sec: { type: 'int', min: 60, max: 86400, default: 900, description: 'How often the app checks for a new configuration while open.' },
  confirm_before_valve_open: { type: 'bool', default: false, description: 'Ask the farmer to confirm before opening a valve manually.' },
  max_manual_valve_minutes: { type: 'int', min: 1, max: 240, default: 60, description: 'Upper limit offered for a manual valve run.' },
  support_phone: { type: 'string', maxLength: 32, default: '', description: 'Support phone number shown on server-defined pages and banners.' },
  show_offline_banner: { type: 'bool', default: true, description: 'Show the network connectivity banner when offline.' }
};

/** Audience reserved for internal QA: receives "testing" config versions. */
export const INTERNAL_AUDIENCE_ID = 'internal_testers';

/** Roles that exist in the platform (mirrors enterpriseStore VALID_ROLES). */
export const KNOWN_ROLES = ['superadmin', 'admin', 'farm_owner', 'agronomist', 'field_operator'];
export const KNOWN_PLATFORMS = ['android', 'ios', 'web'];

/**
 * Examples the dashboard lists so administrators can see what still
 * needs a store/APK release.
 */
export const REQUIRES_APP_RELEASE = [
  'A brand-new screen or tab whose UI is not one of the supported page blocks',
  'New hardware integrations (new BLE/USB sensor protocols, new ESP32 commands)',
  'New native capabilities or Capacitor plugins (camera, NFC, push notifications)',
  'New business logic or calculations (chemometrics models, irrigation algorithms)',
  'New home component types, page block types, icons or themes not in this catalog',
  'Any feature flag whose key the installed app code never checks'
];
