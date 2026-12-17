/**
 * Remote config - client-side schema guard.
 *
 * The server resolves targeting and validates on publish, but the app
 * never trusts the network blindly: every payload is checked here before
 * it is applied or cached. Anything malformed is dropped field by field;
 * a payload whose core shape is broken is rejected as a whole and the app
 * keeps running on its last valid (or built-in) configuration.
 */

export const CLIENT_SCHEMA_VERSION = 1;

export const KNOWN_TABS = ['dashboard', 'irrigation', 'spectroscopy', 'soil', 'environment', 'synergy', 'usage', 'settings'];
export const KNOWN_TILES = ['water', 'soil', 'leaf', 'weather', 'ai', 'settings', 'usage'];
export const KNOWN_HOME_COMPONENTS = ['announcements', 'weather_hero', 'direct_controls', 'custom_card'];
export const KNOWN_MENU_ITEMS = ['ble_scanner', 'crop_zone_manager', 'calibration', 'emergency_stop'];
export const KNOWN_THEMES = ['creamy-agri', 'aero-field', 'lush-emerald', 'sunlight', 'dark-soil', 'official-enterprise'];
const PAGE_BLOCKS = ['heading', 'text', 'image', 'callout', 'button', 'divider', 'list'];
const TONES = ['info', 'success', 'warning', 'critical'];
const PLACEMENTS = ['home_banner', 'top_banner', 'popup'];
const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const FEATURE_RE = /^[a-z][a-z0-9_]{1,63}$/;
const HEX_RE = /^#[0-9a-fA-F]{6}$/;
const VERSION_RE = /^\d{1,4}(\.\d{1,4}){0,2}$/;

/** Features that must keep working whatever a payload says. */
export const LOCKED_FEATURES = ['emergency_stop'];

/**
 * The configuration the app uses before it has ever reached the server.
 * It reproduces the app exactly as it shipped, so an offline first launch
 * looks and behaves the same as before remote config existed.
 */
export function buildBuiltInConfig() {
  return {
    schemaVersion: CLIENT_SCHEMA_VERSION,
    version: 0,
    channel: 'built-in',
    publishedAt: null,
    layoutId: 'default',
    nextChangeAt: null,
    features: {
      irrigation_control: true,
      live_valve_grid: true,
      spectroscopy: true,
      soil_analysis: true,
      environment_monitor: true,
      ai_advice: true,
      usage_analytics: false,
      crop_zone_manager: true,
      calibration_wizard: true,
      ble_scanner_menu: true,
      announcements: true,
      dynamic_pages: true,
      emergency_stop: true
    },
    navigation: {
      tabs: ['dashboard', 'irrigation', 'spectroscopy', 'soil', 'environment', 'synergy', 'settings'].map(id => ({ id, label: '', icon: '' }))
    },
    home: [
      { type: 'announcements', id: 'announcements' },
      { type: 'weather_hero', id: 'weather_hero' },
      { type: 'direct_controls', id: 'direct_controls', title: '', tiles: ['water', 'soil', 'leaf', 'weather', 'ai', 'settings'].map(id => ({ id })) }
    ],
    menu: Object.fromEntries(KNOWN_MENU_ITEMS.map(id => [id, { visible: true, enabled: true }])),
    labels: { default: {} },
    theme: {
      defaultTheme: 'creamy-agri',
      allowedThemes: [...KNOWN_THEMES],
      forceTheme: '',
      palette: { primary: '', accent: '' },
      buttonStyle: 'rounded',
      cardStyle: 'elevated',
      fontFamily: 'system',
      fontScale: 1
    },
    content: { announcements: [], pages: {} },
    settings: {
      config_poll_interval_sec: 900,
      confirm_before_valve_open: false,
      max_manual_valve_minutes: 60,
      support_phone: '',
      show_offline_banner: true
    },
    app: {
      minSupportedVersion: '',
      latestVersion: '',
      updateUrl: 'https://agricultural-equipment-water-irriga.vercel.app/downloads/agrispectra-flow-and-field.apk',
      updateMessage: '',
      updateRequired: false,
      updateAvailable: false
    },
    checksum: ''
  };
}

/** Same canonical JSON as the server (sorted keys) so checksums match. */
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value === undefined ? null : value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(v => stableStringify(v)).join(',')}]`;
  }
  const keys = Object.keys(value).filter(k => value[k] !== undefined).sort();
  return `{${keys.map(k => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

export async function sha256Hex(text) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof TextEncoder === 'undefined') return null;
  const digest = await subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Integrity check: recompute the payload checksum. Returns true/false, or
 * null when this WebView has no WebCrypto (then the HTTPS transport is
 * the only protection, and the structural checks below still apply).
 */
export async function verifyChecksum(payload) {
  if (!payload || typeof payload.checksum !== 'string') return false;
  const { checksum, ...rest } = payload;
  const actual = await sha256Hex(stableStringify(rest));
  if (actual === null) return null;
  return actual === checksum;
}

function isObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Strip anything that could open a tag or escape an HTML attribute. */
export function safeText(v, max = 600) {
  if (typeof v !== 'string') return '';
  return v.replace(/[<>"`]/g, '').trim().slice(0, max);
}

export function safeUrl(v, { allowHttpHosts = [] } = {}) {
  if (typeof v !== 'string' || !v || v.length > 600) return '';
  try {
    const u = new URL(v);
    if (u.username || u.password || /[<>"`\s]/.test(v)) return '';
    if (u.protocol === 'https:') return u.href;
    if (u.protocol === 'http:' && allowHttpHosts.includes(u.host)) return u.href;
  } catch {}
  return '';
}

function safeCta(t, pageIds, tabIds) {
  if (!isObj(t)) return null;
  if (t.type === 'url') {
    const value = safeUrl(t.value);
    return value ? { type: 'url', value } : null;
  }
  if (t.type === 'page' && typeof t.value === 'string' && pageIds.has(t.value)) return { type: 'page', value: t.value };
  if (t.type === 'tab' && typeof t.value === 'string' && tabIds.has(t.value)) return { type: 'tab', value: t.value };
  return null;
}

/**
 * Validate and normalize a resolved payload from the server.
 * Returns { ok: true, config, warnings } or { ok: false, error }.
 */
export function sanitizeResolvedConfig(raw, { allowHttpHosts = [] } = {}) {
  if (!isObj(raw)) return { ok: false, error: 'payload is not an object' };
  if (!Number.isInteger(raw.version) || raw.version < 0) return { ok: false, error: 'missing or invalid version' };
  if (raw.schemaVersion !== CLIENT_SCHEMA_VERSION) {
    return { ok: false, error: `unsupported schema version ${raw.schemaVersion}` };
  }
  if (!isObj(raw.features) || !isObj(raw.navigation) || !Array.isArray(raw.navigation.tabs) || !Array.isArray(raw.home)) {
    return { ok: false, error: 'missing required sections' };
  }
  const warnings = [];
  const base = buildBuiltInConfig();
  const urlOpts = { allowHttpHosts };

  const features = { ...base.features };
  for (const [k, v] of Object.entries(raw.features)) {
    if (FEATURE_RE.test(k) && typeof v === 'boolean') features[k] = v;
  }
  for (const k of LOCKED_FEATURES) features[k] = true;

  const pages = {};
  const pagesIn = isObj(raw.content?.pages) ? raw.content.pages : {};
  const pageIds = new Set(Object.keys(pagesIn).filter(id => ID_RE.test(id)));

  const tabs = [];
  const seenTabs = new Set();
  for (const t of raw.navigation.tabs.slice(0, 7)) {
    if (!isObj(t) || typeof t.id !== 'string' || seenTabs.has(t.id)) continue;
    const isPage = t.id.startsWith('page:') && pageIds.has(t.id.slice(5));
    if (!isPage && !KNOWN_TABS.includes(t.id)) {
      warnings.push(`unknown tab ${t.id} ignored`);
      continue;
    }
    seenTabs.add(t.id);
    tabs.push({ id: t.id, label: safeText(t.label, 14), icon: typeof t.icon === 'string' && /^[a-zA-Z]{1,32}$/.test(t.icon) ? t.icon : '' });
  }
  if (!seenTabs.has('settings')) {
    tabs.push({ id: 'settings', label: '', icon: '' });
    seenTabs.add('settings');
  }
  if (tabs.length < 2) return { ok: false, error: 'navigation has too few tabs' };

  for (const id of pageIds) {
    const p = pagesIn[id];
    if (!isObj(p)) continue;
    const blocks = [];
    for (const b of (Array.isArray(p.blocks) ? p.blocks : []).slice(0, 50)) {
      if (!isObj(b) || !PAGE_BLOCKS.includes(b.type)) continue;
      if (b.type === 'heading') blocks.push({ type: 'heading', text: safeText(b.text, 120) });
      else if (b.type === 'text') blocks.push({ type: 'text', text: safeText(b.text, 2000) });
      else if (b.type === 'image') {
        const url = safeUrl(b.url, urlOpts);
        if (url) blocks.push({ type: 'image', url, alt: safeText(b.alt, 120) });
      } else if (b.type === 'callout') blocks.push({ type: 'callout', tone: TONES.includes(b.tone) ? b.tone : 'info', title: safeText(b.title, 120), text: safeText(b.text, 600) });
      else if (b.type === 'button') {
        const target = safeCta(b.target, pageIds, seenTabs);
        if (target) blocks.push({ type: 'button', label: safeText(b.label, 40), target });
      } else if (b.type === 'list') blocks.push({ type: 'list', items: (Array.isArray(b.items) ? b.items : []).slice(0, 30).map(it => safeText(it, 200)).filter(Boolean) });
      else blocks.push({ type: 'divider' });
    }
    pages[id] = { id, title: safeText(p.title, 80) || id, icon: typeof p.icon === 'string' ? p.icon : 'fileText', blocks };
  }

  const home = [];
  for (const c of raw.home.slice(0, 20)) {
    if (!isObj(c) || !KNOWN_HOME_COMPONENTS.includes(c.type)) continue;
    const id = typeof c.id === 'string' && ID_RE.test(c.id) ? c.id : c.type;
    if (c.type === 'direct_controls') {
      const tiles = (Array.isArray(c.tiles) ? c.tiles : [])
        .filter(t => isObj(t) && KNOWN_TILES.includes(t.id))
        .slice(0, 12)
        .map(t => ({
          id: t.id,
          ...(safeText(t.label, 40) ? { label: safeText(t.label, 40) } : {}),
          ...(safeText(t.sublabel, 60) ? { sublabel: safeText(t.sublabel, 60) } : {}),
          ...(typeof t.icon === 'string' && /^[a-zA-Z]{1,32}$/.test(t.icon) ? { icon: t.icon } : {})
        }));
      home.push({ type: c.type, id, title: safeText(c.title, 60), tiles });
    } else if (c.type === 'custom_card') {
      home.push({
        type: c.type,
        id,
        title: safeText(c.title, 80),
        body: safeText(c.body, 600),
        tone: TONES.includes(c.tone) ? c.tone : 'info',
        imageUrl: safeUrl(c.imageUrl, urlOpts),
        ctaLabel: safeText(c.ctaLabel, 40),
        ctaTarget: safeCta(c.ctaTarget, pageIds, seenTabs)
      });
    } else {
      home.push({ type: c.type, id });
    }
  }

  const menu = { ...base.menu };
  if (isObj(raw.menu)) {
    for (const id of KNOWN_MENU_ITEMS) {
      const m = raw.menu[id];
      if (isObj(m)) menu[id] = { visible: m.visible !== false, enabled: m.enabled !== false };
    }
  }
  menu.emergency_stop = { visible: true, enabled: true };

  const labels = {};
  if (isObj(raw.labels)) {
    for (const [locale, map] of Object.entries(raw.labels)) {
      if (!/^(default|[a-z]{2,3}(-[a-z]{2,4})?)$/i.test(locale) || !isObj(map)) continue;
      labels[locale] = {};
      for (const [k, v] of Object.entries(map)) {
        if (/^[A-Za-z0-9_.-]{1,80}$/.test(k) && safeText(v, 300)) labels[locale][k] = safeText(v, 300);
      }
    }
  }
  if (!labels.default) labels.default = {};

  const t = isObj(raw.theme) ? raw.theme : {};
  const allowedThemes = Array.isArray(t.allowedThemes) ? t.allowedThemes.filter(x => KNOWN_THEMES.includes(x)) : [...KNOWN_THEMES];
  const theme = {
    defaultTheme: KNOWN_THEMES.includes(t.defaultTheme) ? t.defaultTheme : base.theme.defaultTheme,
    allowedThemes: allowedThemes.length ? allowedThemes : [...KNOWN_THEMES],
    forceTheme: KNOWN_THEMES.includes(t.forceTheme) ? t.forceTheme : '',
    palette: {
      primary: HEX_RE.test(t.palette?.primary || '') ? t.palette.primary : '',
      accent: HEX_RE.test(t.palette?.accent || '') ? t.palette.accent : ''
    },
    buttonStyle: ['rounded', 'pill', 'square'].includes(t.buttonStyle) ? t.buttonStyle : 'rounded',
    cardStyle: ['elevated', 'flat', 'outlined'].includes(t.cardStyle) ? t.cardStyle : 'elevated',
    fontFamily: ['system', 'inter', 'serif', 'mono'].includes(t.fontFamily) ? t.fontFamily : 'system',
    fontScale: Number.isFinite(Number(t.fontScale)) ? Math.min(Math.max(Number(t.fontScale), 0.85), 1.3) : 1
  };

  const announcements = [];
  for (const a of (Array.isArray(raw.content?.announcements) ? raw.content.announcements : []).slice(0, 50)) {
    if (!isObj(a) || typeof a.id !== 'string' || !ID_RE.test(a.id)) continue;
    const title = safeText(a.title, 100);
    if (!title) continue;
    announcements.push({
      id: a.id,
      placement: PLACEMENTS.includes(a.placement) ? a.placement : 'home_banner',
      tone: TONES.includes(a.tone) ? a.tone : 'info',
      title,
      body: safeText(a.body, 600),
      icon: typeof a.icon === 'string' && /^[a-zA-Z]{1,32}$/.test(a.icon) ? a.icon : 'bell',
      imageUrl: safeUrl(a.imageUrl, urlOpts),
      ctaLabel: safeText(a.ctaLabel, 40),
      ctaTarget: safeCta(a.ctaTarget, pageIds, seenTabs),
      dismissible: a.dismissible !== false,
      frequency: a.frequency === 'every_launch' ? 'every_launch' : 'once',
      priority: Number.isInteger(a.priority) ? a.priority : 50,
      endAt: typeof a.endAt === 'string' ? a.endAt : null
    });
  }

  const settings = { ...base.settings };
  if (isObj(raw.settings)) {
    for (const [k, def] of Object.entries(base.settings)) {
      const v = raw.settings[k];
      if (typeof def === 'number' && Number.isFinite(Number(v))) settings[k] = Number(v);
      else if (typeof def === 'boolean' && typeof v === 'boolean') settings[k] = v;
      else if (typeof def === 'string' && typeof v === 'string') settings[k] = safeText(v, 200);
    }
  }
  settings.config_poll_interval_sec = Math.min(Math.max(settings.config_poll_interval_sec, 60), 86400);

  const appIn = isObj(raw.app) ? raw.app : {};
  const app = {
    minSupportedVersion: VERSION_RE.test(appIn.minSupportedVersion || '') ? appIn.minSupportedVersion : '',
    latestVersion: VERSION_RE.test(appIn.latestVersion || '') ? appIn.latestVersion : '',
    updateUrl: safeUrl(appIn.updateUrl) || base.app.updateUrl,
    updateMessage: safeText(appIn.updateMessage, 300),
    updateRequired: appIn.updateRequired === true,
    updateAvailable: appIn.updateAvailable === true
  };

  return {
    ok: true,
    warnings,
    config: {
      schemaVersion: CLIENT_SCHEMA_VERSION,
      version: raw.version,
      channel: typeof raw.channel === 'string' ? raw.channel.slice(0, 20) : 'published',
      publishedAt: typeof raw.publishedAt === 'string' ? raw.publishedAt : null,
      layoutId: typeof raw.layoutId === 'string' ? raw.layoutId.slice(0, 64) : 'default',
      nextChangeAt: typeof raw.nextChangeAt === 'string' && !Number.isNaN(Date.parse(raw.nextChangeAt)) ? raw.nextChangeAt : null,
      features,
      navigation: { tabs },
      home,
      menu,
      labels,
      theme,
      content: { announcements, pages },
      settings,
      app,
      checksum: typeof raw.checksum === 'string' ? raw.checksum : ''
    }
  };
}

export function compareVersions(a, b) {
  const pa = String(a || '0').split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b || '0').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}
