/**
 * Remote App Configuration - Schema, Validation & Targeting
 *
 * Pure functions (no I/O) shared by the remote config service, the admin
 * preview endpoint and the tests:
 *   - buildDefaultConfig(): the configuration that reproduces today's app
 *   - validateConfig(): normalizes + validates a full config, section by section
 *   - resolveForClient(): turns a stored config into the small, per-user
 *     payload one installed app receives (targeting, rollout, schedules,
 *     layouts, version gates are all evaluated here, server-side)
 *   - diffConfigs(): structural diff for "compare versions"
 *   - stableStringify()/checksum(): canonical JSON + SHA-256 for integrity
 */
import crypto from 'crypto';
import {
  SCHEMA_VERSION,
  FEATURE_CATALOG,
  TAB_CATALOG,
  MAX_VISIBLE_TABS,
  HOME_TILE_CATALOG,
  HOME_COMPONENT_TYPES,
  PAGE_BLOCK_TYPES,
  MENU_ITEM_CATALOG,
  THEME_IDS,
  BUTTON_STYLES,
  CARD_STYLES,
  FONT_FAMILIES,
  ICON_NAMES,
  SETTINGS_CATALOG,
  INTERNAL_AUDIENCE_ID,
  KNOWN_ROLES,
  KNOWN_PLATFORMS
} from './catalog.js';

export const CONFIG_SECTIONS = ['features', 'audiences', 'ui', 'theme', 'content', 'settings', 'app'];
export const MAX_CONFIG_BYTES = 256 * 1024;
export const DEFAULT_UPDATE_URL = 'https://agricultural-equipment-water-irriga.vercel.app/downloads/agrispectra-flow-and-field.apk';

const ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const FEATURE_KEY_RE = /^[a-z][a-z0-9_]{1,63}$/;
const LABEL_KEY_RE = /^[A-Za-z0-9_.-]{1,80}$/;
const LOCALE_RE = /^(default|[a-z]{2,3}(-[A-Za-z]{2,4})?)$/;
const VERSION_RE = /^\d{1,4}(\.\d{1,4}){0,2}$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
// Remote text ends up inside the app's HTML templates, so characters that
// can open a tag or break out of an attribute are refused outright.
const UNSAFE_TEXT_RE = /[<>"`]/;
const ANNOUNCEMENT_PLACEMENTS = ['home_banner', 'top_banner', 'popup'];
const TONES = ['info', 'success', 'warning', 'critical'];
const CTA_TYPES = ['tab', 'page', 'url'];
const POPUP_FREQUENCIES = ['once', 'every_launch'];

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

export function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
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

function maxVersion(a, b) {
  if (!a) return b || '';
  if (!b) return a;
  return compareVersions(a, b) >= 0 ? a : b;
}

/** Canonical JSON: object keys sorted recursively, so checksums are stable. */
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

export function checksum(value) {
  return crypto.createHash('sha256').update(stableStringify(value)).digest('hex');
}

/** Deterministic 0-99.99 rollout bucket for a (feature, subject) pair. */
export function rolloutBucket(featureKey, subjectId) {
  const digest = crypto.createHash('sha256').update(`${featureKey}:${subjectId}`).digest();
  return (digest.readUInt32BE(0) / 0x100000000) * 100;
}

function parseTime(v) {
  if (v === null || v === undefined || v === '') return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? NaN : t;
}

// ---------------------------------------------------------------------------
// Defaults - identical to how the app behaves without any remote config
// ---------------------------------------------------------------------------

export function defaultFeatureDefinition(key) {
  const entry = FEATURE_CATALOG[key] || {};
  return {
    enabled: entry.defaultEnabled !== false,
    percentage: 100,
    audiences: [],
    users: [],
    roles: [],
    platforms: [],
    minAppVersion: '',
    startAt: null,
    endAt: null,
    note: ''
  };
}

export function defaultLayout() {
  return {
    id: 'default',
    name: 'Default layout',
    audiences: [],
    home: [
      { type: 'announcements', id: 'announcements' },
      { type: 'weather_hero', id: 'weather_hero' },
      {
        type: 'direct_controls',
        id: 'direct_controls',
        title: '',
        tiles: ['water', 'soil', 'leaf', 'weather', 'ai', 'settings'].map(id => ({ id }))
      }
    ],
    tabs: ['dashboard', 'irrigation', 'spectroscopy', 'soil', 'environment', 'synergy', 'settings'].map(id => ({ id }))
  };
}

export function buildDefaultConfig() {
  const features = {};
  for (const key of Object.keys(FEATURE_CATALOG)) {
    features[key] = defaultFeatureDefinition(key);
  }
  const menu = {};
  for (const id of Object.keys(MENU_ITEM_CATALOG)) {
    menu[id] = { visible: true, enabled: true };
  }
  const settings = {};
  for (const [key, def] of Object.entries(SETTINGS_CATALOG)) {
    settings[key] = def.default;
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    features,
    audiences: {
      [INTERNAL_AUDIENCE_ID]: {
        name: 'Internal testers',
        description: 'Receive testing configuration versions before everyone else.',
        users: [],
        roles: ['superadmin'],
        farmIds: [],
        platforms: []
      }
    },
    ui: {
      layouts: [defaultLayout()],
      labels: { default: {} },
      menu
    },
    theme: {
      defaultTheme: 'creamy-agri',
      allowedThemes: [...THEME_IDS],
      forceTheme: '',
      palette: { primary: '', accent: '' },
      buttonStyle: 'rounded',
      cardStyle: 'elevated',
      fontFamily: 'system',
      fontScale: 1
    },
    content: {
      announcements: [],
      pages: []
    },
    settings,
    app: {
      minSupportedVersion: '',
      latestVersion: '',
      updateUrl: DEFAULT_UPDATE_URL,
      updateMessage: ''
    }
  };
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

class Validator {
  constructor() {
    this.errors = [];
    this.warnings = [];
  }

  error(path, message) {
    this.errors.push({ path, message });
  }

  warn(path, message) {
    this.warnings.push({ path, message });
  }

  text(path, value, { max = 200, required = false } = {}) {
    if (value === undefined || value === null || value === '') {
      if (required) this.error(path, 'Required.');
      return '';
    }
    if (typeof value !== 'string') {
      this.error(path, 'Must be text.');
      return '';
    }
    const trimmed = value.trim();
    if (trimmed.length > max) this.error(path, `Must be at most ${max} characters.`);
    if (UNSAFE_TEXT_RE.test(trimmed)) this.error(path, 'Must not contain < > " or ` characters.');
    if (required && !trimmed) this.error(path, 'Required.');
    return trimmed;
  }

  bool(path, value, fallback) {
    if (value === undefined || value === null) return fallback;
    if (typeof value !== 'boolean') {
      this.error(path, 'Must be true or false.');
      return fallback;
    }
    return value;
  }

  int(path, value, { min, max, fallback }) {
    if (value === undefined || value === null || value === '') return fallback;
    const n = Number(value);
    if (!Number.isInteger(n) || n < min || n > max) {
      this.error(path, `Must be a whole number from ${min} to ${max}.`);
      return fallback;
    }
    return n;
  }

  number(path, value, { min, max, fallback }) {
    if (value === undefined || value === null || value === '') return fallback;
    const n = Number(value);
    if (!Number.isFinite(n) || n < min || n > max) {
      this.error(path, `Must be a number from ${min} to ${max}.`);
      return fallback;
    }
    return n;
  }

  oneOf(path, value, allowed, fallback) {
    if (value === undefined || value === null || value === '') return fallback;
    if (!allowed.includes(value)) {
      this.error(path, `Must be one of: ${allowed.join(', ')}.`);
      return fallback;
    }
    return value;
  }

  id(path, value, re = ID_RE) {
    if (typeof value !== 'string' || !re.test(value)) {
      this.error(path, 'Must be a lowercase id (letters, digits, _ or -, max 64).');
      return null;
    }
    return value;
  }

  version(path, value) {
    if (value === undefined || value === null || value === '') return '';
    if (typeof value !== 'string' || !VERSION_RE.test(value.trim())) {
      this.error(path, 'Must be a version like 1.2 or 1.2.0.');
      return '';
    }
    return value.trim();
  }

  time(path, value) {
    if (value === undefined || value === null || value === '') return null;
    const t = parseTime(value);
    if (Number.isNaN(t)) {
      this.error(path, 'Must be a valid date/time.');
      return null;
    }
    return new Date(t).toISOString();
  }

  window(path, startAt, endAt) {
    const s = this.time(`${path}.startAt`, startAt);
    const e = this.time(`${path}.endAt`, endAt);
    if (s && e && Date.parse(e) <= Date.parse(s)) {
      this.error(`${path}.endAt`, 'Must be after the start time.');
    }
    return { startAt: s, endAt: e };
  }

  url(path, value, { allowAsset = true, required = false } = {}) {
    if (value === undefined || value === null || value === '') {
      if (required) this.error(path, 'Required.');
      return '';
    }
    if (typeof value !== 'string' || value.length > 500) {
      this.error(path, 'Must be a URL of at most 500 characters.');
      return '';
    }
    const v = value.trim();
    if (allowAsset && /^asset:[a-z0-9_-]{1,64}$/.test(v)) return v;
    try {
      const u = new URL(v);
      if (u.protocol !== 'https:' || u.username || u.password || UNSAFE_TEXT_RE.test(v)) {
        this.error(path, 'Must be an https:// link (or an uploaded image).');
        return '';
      }
      return u.href;
    } catch {
      this.error(path, 'Must be an https:// link (or an uploaded image).');
      return '';
    }
  }

  stringList(path, value, { max = 500, itemRe = null, allowed = null, lower = false } = {}) {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) {
      this.error(path, 'Must be a list.');
      return [];
    }
    if (value.length > max) this.error(path, `At most ${max} entries.`);
    const out = [];
    value.slice(0, max).forEach((item, i) => {
      if (typeof item !== 'string' || !item.trim()) {
        this.error(`${path}[${i}]`, 'Must be non-empty text.');
        return;
      }
      let v = item.trim();
      if (lower) v = v.toLowerCase();
      if (v.length > 128 || UNSAFE_TEXT_RE.test(v)) {
        this.error(`${path}[${i}]`, 'Invalid value.');
        return;
      }
      if (itemRe && !itemRe.test(v)) {
        this.error(`${path}[${i}]`, 'Invalid id.');
        return;
      }
      if (allowed && !allowed.includes(v)) {
        this.error(`${path}[${i}]`, `Must be one of: ${allowed.join(', ')}.`);
        return;
      }
      if (!out.includes(v)) out.push(v);
    });
    return out;
  }

  cta(path, value) {
    if (!value) return null;
    if (!isPlainObject(value)) {
      this.error(path, 'Invalid button target.');
      return null;
    }
    const type = this.oneOf(`${path}.type`, value.type, CTA_TYPES, null);
    if (!type) {
      this.error(`${path}.type`, 'Choose tab, page or url.');
      return null;
    }
    if (type === 'url') {
      const url = this.url(`${path}.value`, value.value, { allowAsset: false, required: true });
      return url ? { type, value: url } : null;
    }
    const target = this.id(`${path}.value`, value.value);
    return target ? { type, value: target } : null;
  }
}

function validateFeatures(v, input, audienceIds) {
  const out = {};
  const src = isPlainObject(input) ? input : {};
  if (!isPlainObject(input)) v.error('features', 'Must be an object.');
  const keys = new Set([...Object.keys(FEATURE_CATALOG), ...Object.keys(src)]);
  for (const key of keys) {
    const path = `features.${key}`;
    if (!FEATURE_KEY_RE.test(key)) {
      v.error(path, 'Feature keys must be lowercase snake_case.');
      continue;
    }
    const raw = isPlainObject(src[key]) ? src[key] : (src[key] === undefined ? defaultFeatureDefinition(key) : null);
    if (!raw) {
      v.error(path, 'Must be an object.');
      continue;
    }
    const base = defaultFeatureDefinition(key);
    const catalogEntry = FEATURE_CATALOG[key];
    const def = {
      enabled: v.bool(`${path}.enabled`, raw.enabled, base.enabled),
      percentage: v.int(`${path}.percentage`, raw.percentage, { min: 0, max: 100, fallback: 100 }),
      audiences: v.stringList(`${path}.audiences`, raw.audiences, { max: 50, itemRe: ID_RE }),
      users: v.stringList(`${path}.users`, raw.users, { max: 500, lower: false }),
      roles: v.stringList(`${path}.roles`, raw.roles, { max: 10, allowed: KNOWN_ROLES }),
      platforms: v.stringList(`${path}.platforms`, raw.platforms, { max: 3, allowed: KNOWN_PLATFORMS }),
      minAppVersion: v.version(`${path}.minAppVersion`, raw.minAppVersion),
      ...v.window(path, raw.startAt, raw.endAt),
      note: v.text(`${path}.note`, raw.note, { max: 300 })
    };
    if (!catalogEntry) {
      def.name = v.text(`${path}.name`, raw.name, { max: 80, required: true });
      def.description = v.text(`${path}.description`, raw.description, { max: 300 });
      v.warn(path, 'Custom flag: it only has an effect once an app release checks this key.');
    }
    for (const a of def.audiences) {
      if (!audienceIds.has(a)) v.error(`${path}.audiences`, `Unknown audience "${a}".`);
    }
    if (catalogEntry?.safetyCritical && (!def.enabled || def.percentage < 100 || def.endAt || def.startAt || def.platforms.length || def.minAppVersion)) {
      v.error(path, `${catalogEntry.name} is safety critical and must stay enabled for everyone.`);
    }
    out[key] = def;
  }
  return out;
}

function validateAudiences(v, input) {
  const out = {};
  if (!isPlainObject(input)) {
    v.error('audiences', 'Must be an object.');
    return out;
  }
  const entries = Object.entries(input);
  if (entries.length > 100) v.error('audiences', 'At most 100 audiences.');
  for (const [id, raw] of entries.slice(0, 100)) {
    const path = `audiences.${id}`;
    if (!ID_RE.test(id)) {
      v.error(path, 'Audience ids must be lowercase letters, digits, _ or -.');
      continue;
    }
    if (!isPlainObject(raw)) {
      v.error(path, 'Must be an object.');
      continue;
    }
    const aud = {
      name: v.text(`${path}.name`, raw.name, { max: 80, required: true }),
      description: v.text(`${path}.description`, raw.description, { max: 300 }),
      users: v.stringList(`${path}.users`, raw.users, { max: 2000 }),
      roles: v.stringList(`${path}.roles`, raw.roles, { max: 10, allowed: KNOWN_ROLES }),
      farmIds: v.stringList(`${path}.farmIds`, raw.farmIds, { max: 500 }),
      platforms: v.stringList(`${path}.platforms`, raw.platforms, { max: 3, allowed: KNOWN_PLATFORMS })
    };
    if (!aud.users.length && !aud.roles.length && !aud.farmIds.length && !aud.platforms.length) {
      v.warn(path, 'This audience has no criteria, so it matches nobody.');
    }
    out[id] = aud;
  }
  if (!out[INTERNAL_AUDIENCE_ID]) {
    out[INTERNAL_AUDIENCE_ID] = buildDefaultConfig().audiences[INTERNAL_AUDIENCE_ID];
  }
  return out;
}

function validateHomeComponent(v, path, raw, pageIds) {
  if (!isPlainObject(raw)) {
    v.error(path, 'Must be an object.');
    return null;
  }
  const type = v.oneOf(`${path}.type`, raw.type, Object.keys(HOME_COMPONENT_TYPES), null);
  if (!type) {
    if (!raw.type) v.error(`${path}.type`, 'Required.');
    return null;
  }
  const comp = { type, id: v.id(`${path}.id`, raw.id || type) || type };
  if (type === 'direct_controls') {
    comp.title = v.text(`${path}.title`, raw.title, { max: 60 });
    const tiles = Array.isArray(raw.tiles) ? raw.tiles : [];
    if (!Array.isArray(raw.tiles)) v.error(`${path}.tiles`, 'Must be a list.');
    comp.tiles = [];
    const seen = new Set();
    tiles.slice(0, 12).forEach((t, i) => {
      const tPath = `${path}.tiles[${i}]`;
      const tid = isPlainObject(t) ? t.id : t;
      if (!HOME_TILE_CATALOG[tid]) {
        v.error(tPath, `Unknown tile "${tid}".`);
        return;
      }
      if (seen.has(tid)) {
        v.error(tPath, `Tile "${tid}" is listed twice.`);
        return;
      }
      seen.add(tid);
      const tile = { id: tid };
      if (isPlainObject(t)) {
        const label = v.text(`${tPath}.label`, t.label, { max: 40 });
        const sublabel = v.text(`${tPath}.sublabel`, t.sublabel, { max: 60 });
        const icon = v.oneOf(`${tPath}.icon`, t.icon, ICON_NAMES, '');
        if (label) tile.label = label;
        if (sublabel) tile.sublabel = sublabel;
        if (icon) tile.icon = icon;
      }
      comp.tiles.push(tile);
    });
  } else if (type === 'custom_card') {
    comp.title = v.text(`${path}.title`, raw.title, { max: 80, required: true });
    comp.body = v.text(`${path}.body`, raw.body, { max: 600 });
    comp.imageUrl = v.url(`${path}.imageUrl`, raw.imageUrl);
    comp.tone = v.oneOf(`${path}.tone`, raw.tone, TONES, 'info');
    comp.ctaLabel = v.text(`${path}.ctaLabel`, raw.ctaLabel, { max: 40 });
    comp.ctaTarget = v.cta(`${path}.ctaTarget`, raw.ctaTarget);
    if (comp.ctaTarget?.type === 'page' && !pageIds.has(comp.ctaTarget.value)) {
      v.error(`${path}.ctaTarget`, `Unknown page "${comp.ctaTarget.value}".`);
    }
    if (comp.ctaLabel && !comp.ctaTarget) v.error(`${path}.ctaTarget`, 'A button label needs a target.');
    comp.audiences = v.stringList(`${path}.audiences`, raw.audiences, { max: 20, itemRe: ID_RE });
  }
  return comp;
}

function validateTabs(v, path, input, pageIds) {
  if (!Array.isArray(input)) {
    v.error(path, 'Must be a list.');
    return defaultLayout().tabs;
  }
  const out = [];
  const seen = new Set();
  input.forEach((t, i) => {
    const tPath = `${path}[${i}]`;
    const tid = isPlainObject(t) ? t.id : t;
    if (typeof tid !== 'string') {
      v.error(tPath, 'Tab id required.');
      return;
    }
    const isPage = tid.startsWith('page:');
    if (!isPage && !TAB_CATALOG[tid]) {
      v.error(tPath, `Unknown tab "${tid}".`);
      return;
    }
    if (isPage && !pageIds.has(tid.slice(5))) {
      v.error(tPath, `Unknown page "${tid.slice(5)}".`);
      return;
    }
    if (seen.has(tid)) {
      v.error(tPath, `Tab "${tid}" is listed twice.`);
      return;
    }
    seen.add(tid);
    const tab = { id: tid };
    if (isPlainObject(t)) {
      const label = v.text(`${tPath}.label`, t.label, { max: 14 });
      const icon = v.oneOf(`${tPath}.icon`, t.icon, ICON_NAMES, '');
      if (label) tab.label = label;
      if (icon) tab.icon = icon;
    }
    out.push(tab);
  });
  if (!seen.has('settings')) v.error(path, 'The Settings tab must stay in the navigation.');
  if (out.length > MAX_VISIBLE_TABS) v.error(path, `At most ${MAX_VISIBLE_TABS} tabs fit in the bottom bar.`);
  if (out.length < 2) v.error(path, 'Navigation needs at least 2 tabs.');
  return out;
}

function validateUi(v, input, pageIds, audienceIds) {
  const src = isPlainObject(input) ? input : {};
  if (!isPlainObject(input)) v.error('ui', 'Must be an object.');
  const defaults = buildDefaultConfig().ui;

  const layoutsIn = Array.isArray(src.layouts) ? src.layouts : defaults.layouts;
  if (src.layouts !== undefined && !Array.isArray(src.layouts)) v.error('ui.layouts', 'Must be a list.');
  if (layoutsIn.length > 20) v.error('ui.layouts', 'At most 20 layouts.');
  const layouts = [];
  const layoutIds = new Set();
  layoutsIn.slice(0, 20).forEach((raw, i) => {
    const path = `ui.layouts[${i}]`;
    if (!isPlainObject(raw)) {
      v.error(path, 'Must be an object.');
      return;
    }
    const id = v.id(`${path}.id`, raw.id);
    if (id && layoutIds.has(id)) v.error(`${path}.id`, `Duplicate layout id "${id}".`);
    if (id) layoutIds.add(id);
    const audiences = v.stringList(`${path}.audiences`, raw.audiences, { max: 20, itemRe: ID_RE });
    for (const a of audiences) {
      if (!audienceIds.has(a)) v.error(`${path}.audiences`, `Unknown audience "${a}".`);
    }
    const homeIn = Array.isArray(raw.home) ? raw.home : [];
    if (!Array.isArray(raw.home)) v.error(`${path}.home`, 'Must be a list.');
    if (homeIn.length > 20) v.error(`${path}.home`, 'At most 20 home components.');
    const compIds = new Set();
    const home = [];
    homeIn.slice(0, 20).forEach((c, j) => {
      const comp = validateHomeComponent(v, `${path}.home[${j}]`, c, pageIds);
      if (!comp) return;
      if (compIds.has(comp.id)) {
        v.error(`${path}.home[${j}].id`, `Duplicate component id "${comp.id}".`);
        return;
      }
      compIds.add(comp.id);
      home.push(comp);
    });
    layouts.push({
      id: id || `layout_${i}`,
      name: v.text(`${path}.name`, raw.name, { max: 80, required: true }),
      audiences,
      home,
      tabs: validateTabs(v, `${path}.tabs`, raw.tabs, pageIds)
    });
  });
  if (!layouts.some(l => l.audiences.length === 0)) {
    v.error('ui.layouts', 'One layout must have no audience so it applies to everyone else.');
  }

  const labels = {};
  const labelsIn = src.labels === undefined ? defaults.labels : src.labels;
  if (!isPlainObject(labelsIn)) {
    v.error('ui.labels', 'Must be an object of locale -> { key: text }.');
  } else {
    let total = 0;
    for (const [locale, map] of Object.entries(labelsIn)) {
      const lPath = `ui.labels.${locale}`;
      if (!LOCALE_RE.test(locale)) {
        v.error(lPath, 'Locale must be "default" or a language code like hi or kn.');
        continue;
      }
      if (!isPlainObject(map)) {
        v.error(lPath, 'Must be an object of key -> text.');
        continue;
      }
      labels[locale] = {};
      for (const [key, text] of Object.entries(map)) {
        total++;
        if (!LABEL_KEY_RE.test(key)) {
          v.error(`${lPath}.${key}`, 'Invalid label key.');
          continue;
        }
        const t = v.text(`${lPath}.${key}`, text, { max: 300, required: true });
        if (t) labels[locale][key] = t;
      }
    }
    if (total > 2000) v.error('ui.labels', 'At most 2000 label overrides.');
  }
  if (!labels.default) labels.default = {};

  const menu = {};
  const menuIn = isPlainObject(src.menu) ? src.menu : {};
  for (const [id, entry] of Object.entries(MENU_ITEM_CATALOG)) {
    const raw = isPlainObject(menuIn[id]) ? menuIn[id] : {};
    const item = {
      visible: v.bool(`ui.menu.${id}.visible`, raw.visible, true),
      enabled: v.bool(`ui.menu.${id}.enabled`, raw.enabled, true)
    };
    if (entry.locked && (!item.visible || !item.enabled)) {
      v.error(`ui.menu.${id}`, `${entry.label} is safety critical and cannot be hidden or disabled.`);
      item.visible = true;
      item.enabled = true;
    }
    menu[id] = item;
  }
  for (const id of Object.keys(menuIn)) {
    if (!MENU_ITEM_CATALOG[id]) v.error(`ui.menu.${id}`, `Unknown menu item "${id}".`);
  }
  return { layouts, labels, menu };
}

function validateTheme(v, input) {
  const src = isPlainObject(input) ? input : {};
  if (!isPlainObject(input)) v.error('theme', 'Must be an object.');
  const d = buildDefaultConfig().theme;
  const allowedThemes = src.allowedThemes === undefined
    ? d.allowedThemes
    : v.stringList('theme.allowedThemes', src.allowedThemes, { max: THEME_IDS.length, allowed: THEME_IDS });
  if (!allowedThemes.length) v.error('theme.allowedThemes', 'Allow at least one theme.');
  const theme = {
    defaultTheme: v.oneOf('theme.defaultTheme', src.defaultTheme, THEME_IDS, d.defaultTheme),
    allowedThemes,
    forceTheme: v.oneOf('theme.forceTheme', src.forceTheme, THEME_IDS, ''),
    palette: { primary: '', accent: '' },
    buttonStyle: v.oneOf('theme.buttonStyle', src.buttonStyle, BUTTON_STYLES, d.buttonStyle),
    cardStyle: v.oneOf('theme.cardStyle', src.cardStyle, CARD_STYLES, d.cardStyle),
    fontFamily: v.oneOf('theme.fontFamily', src.fontFamily, FONT_FAMILIES, d.fontFamily),
    fontScale: v.number('theme.fontScale', src.fontScale, { min: 0.85, max: 1.3, fallback: 1 })
  };
  const palette = isPlainObject(src.palette) ? src.palette : {};
  for (const key of ['primary', 'accent']) {
    const val = palette[key];
    if (val === undefined || val === null || val === '') continue;
    if (typeof val !== 'string' || !HEX_COLOR_RE.test(val)) {
      v.error(`theme.palette.${key}`, 'Must be a colour like #0E5431.');
    } else {
      theme.palette[key] = val.toUpperCase();
    }
  }
  if (!allowedThemes.includes(theme.defaultTheme)) v.error('theme.defaultTheme', 'Default theme must be one of the allowed themes.');
  if (theme.forceTheme && !allowedThemes.includes(theme.forceTheme)) v.error('theme.forceTheme', 'Forced theme must be one of the allowed themes.');
  return theme;
}

function validatePageBlock(v, path, raw, pageIds) {
  if (!isPlainObject(raw)) {
    v.error(path, 'Must be an object.');
    return null;
  }
  const type = v.oneOf(`${path}.type`, raw.type, PAGE_BLOCK_TYPES, null);
  if (!type) {
    if (!raw.type) v.error(`${path}.type`, 'Required.');
    return null;
  }
  const block = { type };
  switch (type) {
    case 'heading':
      block.text = v.text(`${path}.text`, raw.text, { max: 120, required: true });
      break;
    case 'text':
      block.text = v.text(`${path}.text`, raw.text, { max: 2000, required: true });
      break;
    case 'image':
      block.url = v.url(`${path}.url`, raw.url, { required: true });
      block.alt = v.text(`${path}.alt`, raw.alt, { max: 120 });
      break;
    case 'callout':
      block.tone = v.oneOf(`${path}.tone`, raw.tone, TONES, 'info');
      block.title = v.text(`${path}.title`, raw.title, { max: 120 });
      block.text = v.text(`${path}.text`, raw.text, { max: 600, required: true });
      break;
    case 'button':
      block.label = v.text(`${path}.label`, raw.label, { max: 40, required: true });
      block.target = v.cta(`${path}.target`, raw.target);
      if (!block.target) v.error(`${path}.target`, 'A button needs a target.');
      if (block.target?.type === 'page' && !pageIds.has(block.target.value)) {
        v.error(`${path}.target`, `Unknown page "${block.target.value}".`);
      }
      break;
    case 'list':
      block.items = Array.isArray(raw.items)
        ? raw.items.slice(0, 30).map((it, i) => v.text(`${path}.items[${i}]`, it, { max: 200, required: true })).filter(Boolean)
        : [];
      if (!block.items.length) v.error(`${path}.items`, 'Add at least one item.');
      break;
    default:
      break;
  }
  return block;
}

function validateContent(v, input, audienceIds) {
  const src = isPlainObject(input) ? input : {};
  if (!isPlainObject(input)) v.error('content', 'Must be an object.');

  const pageIds = new Set(
    (Array.isArray(src.pages) ? src.pages : [])
      .map(p => (isPlainObject(p) ? p.id : null))
      .filter(id => typeof id === 'string' && ID_RE.test(id))
  );

  const pages = [];
  const seenPages = new Set();
  const pagesIn = Array.isArray(src.pages) ? src.pages : [];
  if (src.pages !== undefined && !Array.isArray(src.pages)) v.error('content.pages', 'Must be a list.');
  if (pagesIn.length > 30) v.error('content.pages', 'At most 30 pages.');
  pagesIn.slice(0, 30).forEach((raw, i) => {
    const path = `content.pages[${i}]`;
    if (!isPlainObject(raw)) {
      v.error(path, 'Must be an object.');
      return;
    }
    const id = v.id(`${path}.id`, raw.id);
    if (!id) return;
    if (seenPages.has(id)) {
      v.error(`${path}.id`, `Duplicate page id "${id}".`);
      return;
    }
    seenPages.add(id);
    const blocksIn = Array.isArray(raw.blocks) ? raw.blocks : [];
    if (blocksIn.length > 50) v.error(`${path}.blocks`, 'At most 50 blocks per page.');
    const audiences = v.stringList(`${path}.audiences`, raw.audiences, { max: 20, itemRe: ID_RE });
    for (const a of audiences) {
      if (!audienceIds.has(a)) v.error(`${path}.audiences`, `Unknown audience "${a}".`);
    }
    pages.push({
      id,
      title: v.text(`${path}.title`, raw.title, { max: 80, required: true }),
      icon: v.oneOf(`${path}.icon`, raw.icon, ICON_NAMES, 'fileText'),
      audiences,
      blocks: blocksIn.slice(0, 50).map((b, j) => validatePageBlock(v, `${path}.blocks[${j}]`, b, pageIds)).filter(Boolean)
    });
  });

  const announcements = [];
  const seenAnn = new Set();
  const annIn = Array.isArray(src.announcements) ? src.announcements : [];
  if (src.announcements !== undefined && !Array.isArray(src.announcements)) v.error('content.announcements', 'Must be a list.');
  if (annIn.length > 50) v.error('content.announcements', 'At most 50 announcements.');
  annIn.slice(0, 50).forEach((raw, i) => {
    const path = `content.announcements[${i}]`;
    if (!isPlainObject(raw)) {
      v.error(path, 'Must be an object.');
      return;
    }
    const id = v.id(`${path}.id`, raw.id);
    if (!id) return;
    if (seenAnn.has(id)) {
      v.error(`${path}.id`, `Duplicate announcement id "${id}".`);
      return;
    }
    seenAnn.add(id);
    const ann = {
      id,
      enabled: v.bool(`${path}.enabled`, raw.enabled, true),
      placement: v.oneOf(`${path}.placement`, raw.placement, ANNOUNCEMENT_PLACEMENTS, 'home_banner'),
      tone: v.oneOf(`${path}.tone`, raw.tone, TONES, 'info'),
      title: v.text(`${path}.title`, raw.title, { max: 100, required: true }),
      body: v.text(`${path}.body`, raw.body, { max: 600 }),
      imageUrl: v.url(`${path}.imageUrl`, raw.imageUrl),
      icon: v.oneOf(`${path}.icon`, raw.icon, ICON_NAMES, 'bell'),
      ctaLabel: v.text(`${path}.ctaLabel`, raw.ctaLabel, { max: 40 }),
      ctaTarget: v.cta(`${path}.ctaTarget`, raw.ctaTarget),
      dismissible: v.bool(`${path}.dismissible`, raw.dismissible, true),
      frequency: v.oneOf(`${path}.frequency`, raw.frequency, POPUP_FREQUENCIES, 'once'),
      priority: v.int(`${path}.priority`, raw.priority, { min: 0, max: 100, fallback: 50 }),
      audiences: v.stringList(`${path}.audiences`, raw.audiences, { max: 20, itemRe: ID_RE }),
      ...v.window(path, raw.startAt, raw.endAt)
    };
    for (const a of ann.audiences) {
      if (!audienceIds.has(a)) v.error(`${path}.audiences`, `Unknown audience "${a}".`);
    }
    if (ann.ctaTarget?.type === 'page' && !pageIds.has(ann.ctaTarget.value)) {
      v.error(`${path}.ctaTarget`, `Unknown page "${ann.ctaTarget.value}".`);
    }
    if (ann.ctaLabel && !ann.ctaTarget) v.error(`${path}.ctaTarget`, 'A button label needs a target.');
    announcements.push(ann);
  });

  return { content: { announcements, pages }, pageIds: seenPages };
}

function validateSettings(v, input) {
  const src = isPlainObject(input) ? input : {};
  if (!isPlainObject(input)) v.error('settings', 'Must be an object.');
  const out = {};
  for (const [key, def] of Object.entries(SETTINGS_CATALOG)) {
    const path = `settings.${key}`;
    if (def.type === 'int') out[key] = v.int(path, src[key], { min: def.min, max: def.max, fallback: def.default });
    else if (def.type === 'bool') out[key] = v.bool(path, src[key], def.default);
    else out[key] = v.text(path, src[key], { max: def.maxLength || 200 }) || def.default;
  }
  for (const key of Object.keys(src)) {
    if (!SETTINGS_CATALOG[key]) v.error(`settings.${key}`, 'Unknown setting: new behaviour options need an app release.');
  }
  return out;
}

function validateApp(v, input) {
  const src = isPlainObject(input) ? input : {};
  if (!isPlainObject(input)) v.error('app', 'Must be an object.');
  const app = {
    minSupportedVersion: v.version('app.minSupportedVersion', src.minSupportedVersion),
    latestVersion: v.version('app.latestVersion', src.latestVersion),
    updateUrl: v.url('app.updateUrl', src.updateUrl || DEFAULT_UPDATE_URL, { allowAsset: false }) || DEFAULT_UPDATE_URL,
    updateMessage: v.text('app.updateMessage', src.updateMessage, { max: 300 })
  };
  if (app.minSupportedVersion && app.latestVersion && compareVersions(app.minSupportedVersion, app.latestVersion) > 0) {
    v.error('app.minSupportedVersion', 'Cannot be newer than the latest version.');
  }
  if (app.minSupportedVersion) {
    v.warn('app.minSupportedVersion', 'Devices below this version will be blocked until they update.');
  }
  return app;
}

/**
 * Validate a full configuration. Returns the normalized config (missing
 * sections/fields filled from defaults) plus errors and warnings. A config
 * with any error must never be published.
 */
export function validateConfig(input) {
  const v = new Validator();
  const src = isPlainObject(input) ? input : {};
  if (!isPlainObject(input)) v.error('', 'Configuration must be an object.');
  const defaults = buildDefaultConfig();

  for (const key of Object.keys(src)) {
    if (key !== 'schemaVersion' && !CONFIG_SECTIONS.includes(key)) {
      v.error(key, `Unknown section "${key}".`);
    }
  }
  if (src.schemaVersion !== undefined && src.schemaVersion !== SCHEMA_VERSION) {
    v.error('schemaVersion', `Only schema version ${SCHEMA_VERSION} is supported.`);
  }

  const audiences = validateAudiences(v, src.audiences === undefined ? defaults.audiences : src.audiences);
  const audienceIds = new Set(Object.keys(audiences));
  const { content, pageIds } = validateContent(v, src.content === undefined ? defaults.content : src.content, audienceIds);
  const normalized = {
    schemaVersion: SCHEMA_VERSION,
    features: validateFeatures(v, src.features === undefined ? defaults.features : src.features, audienceIds),
    audiences,
    ui: validateUi(v, src.ui === undefined ? defaults.ui : src.ui, pageIds, audienceIds),
    theme: validateTheme(v, src.theme === undefined ? defaults.theme : src.theme),
    content,
    settings: validateSettings(v, src.settings === undefined ? defaults.settings : src.settings),
    app: validateApp(v, src.app === undefined ? defaults.app : src.app)
  };

  // Cross-section checks: things that will silently not show.
  for (const layout of normalized.ui.layouts) {
    for (const tab of layout.tabs) {
      const feature = tab.id.startsWith('page:') ? 'dynamic_pages' : TAB_CATALOG[tab.id]?.feature;
      if (feature && normalized.features[feature] && !normalized.features[feature].enabled) {
        v.warn(`ui.layouts.${layout.id}.tabs`, `Tab "${tab.id}" is in the layout but its feature "${feature}" is off, so it stays hidden.`);
      }
    }
  }

  const size = Buffer.byteLength(stableStringify(normalized), 'utf8');
  if (size > MAX_CONFIG_BYTES) {
    v.error('', `Configuration is ${Math.round(size / 1024)} KB; the limit is ${MAX_CONFIG_BYTES / 1024} KB.`);
  }

  return { valid: v.errors.length === 0, errors: v.errors, warnings: v.warnings, config: normalized };
}

// ---------------------------------------------------------------------------
// Targeting & per-client resolution
// ---------------------------------------------------------------------------

export function normalizeContext(ctx = {}) {
  const lower = (s) => (typeof s === 'string' ? s.trim().toLowerCase() : '');
  const platform = lower(ctx.platform);
  return {
    uid: typeof ctx.uid === 'string' ? ctx.uid.trim().slice(0, 128) : '',
    email: lower(ctx.email).slice(0, 254),
    role: lower(ctx.role),
    farmId: typeof ctx.farmId === 'string' ? ctx.farmId.trim().slice(0, 128) : '',
    platform: KNOWN_PLATFORMS.includes(platform) ? platform : '',
    appVersion: typeof ctx.appVersion === 'string' && VERSION_RE.test(ctx.appVersion.trim()) ? ctx.appVersion.trim() : '',
    deviceId: typeof ctx.deviceId === 'string' ? ctx.deviceId.trim().slice(0, 128) : '',
    locale: lower(ctx.locale).slice(0, 10)
  };
}

function listHasUser(list, ctx) {
  if (!Array.isArray(list) || list.length === 0) return false;
  return list.some(entry => {
    const e = String(entry).trim();
    return (ctx.uid && e === ctx.uid) || (ctx.email && e.toLowerCase() === ctx.email);
  });
}

/**
 * An audience matches a named user directly, or when every other criterion
 * it defines (roles, farms, platforms) matches: AND across criteria, OR
 * within one criterion's values.
 */
export function audienceMatches(audience, ctx) {
  if (!audience) return false;
  if (listHasUser(audience.users, ctx)) return true;
  const criteria = [];
  if (audience.roles?.length) criteria.push(Boolean(ctx.role) && audience.roles.includes(ctx.role));
  if (audience.farmIds?.length) criteria.push(Boolean(ctx.farmId) && audience.farmIds.includes(ctx.farmId));
  if (audience.platforms?.length) criteria.push(Boolean(ctx.platform) && audience.platforms.includes(ctx.platform));
  return criteria.length > 0 && criteria.every(Boolean);
}

function anyAudience(ids, audiences, ctx) {
  return (ids || []).some(id => audienceMatches(audiences[id], ctx));
}

/** Only audience-restricted items check membership; an empty list means everyone. */
function visibleToAudience(ids, audiences, ctx) {
  return !ids || ids.length === 0 || anyAudience(ids, audiences, ctx);
}

/**
 * Evaluate one feature for one client. Returns { enabled, reason }.
 * Reasons: safety_locked, disabled, scheduled, expired, app_update_required,
 * platform, targeted, rollout, not_in_rollout.
 */
export function evaluateFeature(key, def, ctx, audiences, now = Date.now()) {
  const entry = FEATURE_CATALOG[key];
  if (entry?.safetyCritical) return { enabled: true, reason: 'safety_locked' };
  if (!def || !def.enabled) return { enabled: false, reason: 'disabled' };
  const start = parseTime(def.startAt);
  const end = parseTime(def.endAt);
  if (start && now < start) return { enabled: false, reason: 'scheduled' };
  if (end && now >= end) return { enabled: false, reason: 'expired' };
  const minVersion = maxVersion(def.minAppVersion, entry?.introducedIn);
  if (minVersion && ctx.appVersion && compareVersions(ctx.appVersion, minVersion) < 0) {
    return { enabled: false, reason: 'app_update_required', minVersion };
  }
  if (def.platforms?.length && !def.platforms.includes(ctx.platform)) {
    return { enabled: false, reason: 'platform' };
  }
  if (listHasUser(def.users, ctx) || (ctx.role && def.roles?.includes(ctx.role)) || anyAudience(def.audiences, audiences, ctx)) {
    return { enabled: true, reason: 'targeted' };
  }
  const pct = Number.isFinite(def.percentage) ? def.percentage : 100;
  if (pct >= 100) return { enabled: true, reason: 'rollout' };
  if (pct <= 0) return { enabled: false, reason: 'not_in_rollout' };
  const subject = ctx.uid || ctx.deviceId || ctx.email || 'anonymous';
  return rolloutBucket(key, subject) < pct
    ? { enabled: true, reason: 'rollout' }
    : { enabled: false, reason: 'not_in_rollout' };
}

function resolveImage(url, assetBaseUrl) {
  if (!url) return '';
  if (url.startsWith('asset:')) {
    const id = url.slice(6);
    return assetBaseUrl ? `${assetBaseUrl}/api/app-config/assets/${encodeURIComponent(id)}` : '';
  }
  return url;
}

function resolveCta(target, pagesById, tabsVisible) {
  if (!target) return null;
  if (target.type === 'page') return pagesById.has(target.value) ? target : null;
  if (target.type === 'tab') return tabsVisible.has(target.value) ? target : null;
  return target;
}

/**
 * Build the payload one installed app receives. Everything that depends on
 * who/what the client is gets decided here so the app only renders.
 */
export function resolveForClient(config, rawCtx = {}, { version = 0, channel = 'published', publishedAt = null, now = Date.now(), assetBaseUrl = '', includeReasons = false } = {}) {
  const ctx = normalizeContext(rawCtx);
  const audiences = config.audiences || {};
  const boundaries = [];
  const noteBoundary = (iso) => {
    const t = parseTime(iso);
    if (t && t > now) boundaries.push(t);
  };

  // Features
  const features = {};
  const reasons = {};
  for (const [key, def] of Object.entries(config.features || {})) {
    const result = evaluateFeature(key, def, ctx, audiences, now);
    features[key] = result.enabled;
    if (includeReasons) reasons[key] = result;
    noteBoundary(def.startAt);
    noteBoundary(def.endAt);
  }
  const on = (key) => key === null || key === undefined || features[key] !== false;

  // Pages (audience filtered) - needed before tabs/cards can link to them
  const pagesById = new Map();
  if (on('dynamic_pages')) {
    for (const page of config.content?.pages || []) {
      if (!visibleToAudience(page.audiences, audiences, ctx)) continue;
      pagesById.set(page.id, {
        id: page.id,
        title: page.title,
        icon: page.icon,
        blocks: page.blocks.map(b => (b.type === 'image' ? { ...b, url: resolveImage(b.url, assetBaseUrl) } : { ...b }))
      });
    }
  }

  // Layout: first audience-specific layout that matches, else the default one
  const layouts = config.ui?.layouts || [];
  const layout = layouts.find(l => l.audiences.length > 0 && anyAudience(l.audiences, audiences, ctx))
    || layouts.find(l => l.audiences.length === 0)
    || defaultLayout();

  const tabs = [];
  for (const tab of layout.tabs) {
    if (tab.id.startsWith('page:')) {
      const page = pagesById.get(tab.id.slice(5));
      if (!page) continue;
      tabs.push({ id: tab.id, label: tab.label || page.title.slice(0, 14), icon: tab.icon || page.icon });
      continue;
    }
    const entry = TAB_CATALOG[tab.id];
    if (!entry || !on(entry.feature)) continue;
    tabs.push({ id: tab.id, label: tab.label || '', icon: tab.icon || '' });
  }
  if (!tabs.some(t => t.id === 'settings')) tabs.push({ id: 'settings', label: '', icon: '' });
  const tabsVisible = new Set(tabs.map(t => t.id));

  const home = [];
  for (const comp of layout.home) {
    if (comp.type === 'announcements' && !on('announcements')) continue;
    if (comp.type === 'direct_controls') {
      const tiles = comp.tiles
        .filter(t => on(HOME_TILE_CATALOG[t.id]?.feature) && tabsVisible.has(HOME_TILE_CATALOG[t.id]?.tab))
        .map(t => ({ ...t }));
      home.push({ type: comp.type, id: comp.id, title: comp.title || '', tiles });
      continue;
    }
    if (comp.type === 'custom_card') {
      if (!on('dynamic_pages') || !visibleToAudience(comp.audiences, audiences, ctx)) continue;
      home.push({
        type: comp.type,
        id: comp.id,
        title: comp.title,
        body: comp.body,
        tone: comp.tone,
        imageUrl: resolveImage(comp.imageUrl, assetBaseUrl),
        ctaLabel: comp.ctaLabel,
        ctaTarget: resolveCta(comp.ctaTarget, pagesById, tabsVisible)
      });
      continue;
    }
    home.push({ type: comp.type, id: comp.id });
  }

  const menu = {};
  for (const [id, entry] of Object.entries(MENU_ITEM_CATALOG)) {
    const item = config.ui?.menu?.[id] || { visible: true, enabled: true };
    const featureOn = on(entry.feature);
    menu[id] = entry.locked
      ? { visible: true, enabled: true }
      : { visible: Boolean(item.visible && featureOn), enabled: Boolean(item.enabled && featureOn) };
  }

  const announcements = [];
  if (on('announcements')) {
    for (const a of config.content?.announcements || []) {
      noteBoundary(a.startAt);
      noteBoundary(a.endAt);
      if (!a.enabled) continue;
      const s = parseTime(a.startAt);
      const e = parseTime(a.endAt);
      if ((s && now < s) || (e && now >= e)) continue;
      if (!visibleToAudience(a.audiences, audiences, ctx)) continue;
      announcements.push({
        id: a.id,
        placement: a.placement,
        tone: a.tone,
        title: a.title,
        body: a.body,
        icon: a.icon,
        imageUrl: resolveImage(a.imageUrl, assetBaseUrl),
        ctaLabel: a.ctaLabel,
        ctaTarget: resolveCta(a.ctaTarget, pagesById, tabsVisible),
        dismissible: a.dismissible,
        frequency: a.frequency,
        priority: a.priority,
        endAt: a.endAt
      });
    }
    announcements.sort((x, y) => y.priority - x.priority);
  }

  const app = config.app || {};
  const updateRequired = Boolean(ctx.appVersion && app.minSupportedVersion && compareVersions(ctx.appVersion, app.minSupportedVersion) < 0);
  const updateAvailable = Boolean(ctx.appVersion && app.latestVersion && compareVersions(ctx.appVersion, app.latestVersion) < 0);

  const payload = {
    schemaVersion: SCHEMA_VERSION,
    version,
    channel,
    publishedAt,
    layoutId: layout.id,
    nextChangeAt: boundaries.length ? new Date(Math.min(...boundaries)).toISOString() : null,
    features,
    navigation: { tabs },
    home,
    menu,
    labels: clone(config.ui?.labels || { default: {} }),
    theme: clone(config.theme || {}),
    content: {
      announcements,
      pages: Object.fromEntries(pagesById)
    },
    settings: clone(config.settings || {}),
    app: {
      minSupportedVersion: app.minSupportedVersion || '',
      latestVersion: app.latestVersion || '',
      updateUrl: app.updateUrl || DEFAULT_UPDATE_URL,
      updateMessage: app.updateMessage || '',
      updateRequired,
      updateAvailable
    }
  };
  payload.checksum = checksum(payload);
  if (includeReasons) {
    return { payload, reasons, context: ctx };
  }
  return payload;
}

// ---------------------------------------------------------------------------
// Diff
// ---------------------------------------------------------------------------

/** Flat list of changed leaf paths between two configs. */
export function diffConfigs(before, after, basePath = '') {
  const changes = [];
  const walk = (a, b, path) => {
    if (stableStringify(a) === stableStringify(b)) return;
    const aObj = isPlainObject(a);
    const bObj = isPlainObject(b);
    if (aObj && bObj) {
      const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
      for (const k of [...keys].sort()) walk(a[k], b[k], path ? `${path}.${k}` : k);
      return;
    }
    const kind = a === undefined ? 'added' : (b === undefined ? 'removed' : 'changed');
    changes.push({ path, kind, before: a === undefined ? null : a, after: b === undefined ? null : b });
  };
  walk(before, after, basePath);
  return changes;
}
