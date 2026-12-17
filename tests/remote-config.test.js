/**
 * Remote App Configuration - app-side tests
 * Payload validation, checksum integrity, version monotonicity, ETag/304,
 * offline cache, live change events, remote navigation tabs, server pages,
 * home layout and theme CSS generation.
 */
import crypto from 'crypto';
import { describe, it, expect } from './framework.js';
import { setupHeadlessDOM } from './headless-dom.js';

setupHeadlessDOM();

import {
  buildBuiltInConfig,
  sanitizeResolvedConfig,
  stableStringify,
  verifyChecksum
} from '../src/remote-config/configSchema.js';
import { RemoteConfigClient } from '../src/remote-config/remoteConfigClient.js';
import { buildThemeCss, resolveEffectiveTheme } from '../src/remote-config/themeApplier.js';
import { buildTabsFromConfig } from '../src/components/BottomNavBar.js';
import { createDynamicPage, createAnnouncementList } from '../src/remote-config/RemoteContentViews.js';

function sign(payload) {
  const { checksum, ...rest } = payload;
  return { ...rest, checksum: crypto.createHash('sha256').update(stableStringify(rest)).digest('hex') };
}

function serverPayload(version, overrides = {}) {
  const base = buildBuiltInConfig();
  delete base.checksum;
  return sign({ ...base, version, channel: 'published', ...overrides });
}

function fakeFetch(responses) {
  const calls = [];
  const fn = async (url, opts = {}) => {
    calls.push({ url, opts });
    if (url.includes('/report')) return { ok: true, status: 202, json: async () => ({ ok: true }) };
    const next = responses.length > 1 ? responses.shift() : responses[0];
    if (next instanceof Error) throw next;
    return {
      ok: next.status >= 200 && next.status < 300,
      status: next.status,
      headers: { get: (h) => (h.toLowerCase() === 'etag' ? next.etag || null : null) },
      json: async () => next.body
    };
  };
  fn.calls = calls;
  return fn;
}

function freshClient(fetchImpl) {
  localStorage.removeItem('agrispectra_remote_config_v1');
  localStorage.removeItem('agrispectra_remote_config_reports_v1');
  return new RemoteConfigClient({ backendUrl: 'https://api.test', fetchImpl });
}

export function registerRemoteConfigTests() {
  describe('Remote Config - Payload Validation', () => {
    it('accepts a well-formed payload and keeps the built-in config shape', () => {
      const r = sanitizeResolvedConfig(serverPayload(3));
      expect(r.ok).toBe(true);
      expect(r.config.version).toBe(3);
      expect(r.config.navigation.tabs.map(t => t.id)).toContain('settings');
    });

    it('rejects payloads with a broken core shape or unknown schema', () => {
      expect(sanitizeResolvedConfig(null).ok).toBe(false);
      expect(sanitizeResolvedConfig({ ...serverPayload(1), schemaVersion: 99 }).ok).toBe(false);
      expect(sanitizeResolvedConfig({ ...serverPayload(1), navigation: null }).ok).toBe(false);
      expect(sanitizeResolvedConfig({ ...serverPayload(1), version: -2 }).ok).toBe(false);
    });

    it('strips markup, unknown tabs, bad links and never disables the emergency stop', () => {
      const p = serverPayload(2, {
        features: { emergency_stop: false, usage_analytics: true },
        navigation: { tabs: [{ id: 'dashboard', label: '<b>Home</b>' }, { id: 'hacker' }, { id: 'usage' }] },
        content: {
          pages: {},
          announcements: [{ id: 'a1', title: 'Hi "there"', imageUrl: 'javascript:alert(1)', ctaLabel: 'x', ctaTarget: { type: 'url', value: 'http://evil.test' } }]
        }
      });
      const r = sanitizeResolvedConfig(p);
      expect(r.ok).toBe(true);
      expect(r.config.features.emergency_stop).toBe(true);
      expect(r.config.features.usage_analytics).toBe(true);
      expect(r.config.navigation.tabs.map(t => t.id).join(',')).toBe('dashboard,usage,settings');
      expect(r.config.navigation.tabs[0].label).toBe('bHome/b');
      expect(r.config.content.announcements[0].title).toBe('Hi there');
      expect(r.config.content.announcements[0].imageUrl).toBe('');
      expect(r.config.content.announcements[0].ctaTarget).toBe(null);
    });

    it('verifies the SHA-256 checksum', async () => {
      const good = serverPayload(5);
      expect(await verifyChecksum(good)).toBe(true);
      expect(await verifyChecksum({ ...good, version: 6 })).toBe(false);
    });
  });

  describe('Remote Config - Delivery, Caching & Versioning', () => {
    it('applies a new config, emits a change and caches it with its ETag', async () => {
      const fetchImpl = fakeFetch([{ status: 200, etag: '"rc-1"', body: { ok: true, config: serverPayload(1, { features: { ...buildBuiltInConfig().features, usage_analytics: true } }) } }]);
      const client = freshClient(fetchImpl);
      let changes = 0;
      client.onChange(() => { changes++; });
      expect(client.isFeatureEnabled('usage_analytics')).toBe(false);
      const res = await client.refresh({ force: true });
      expect(res.changed).toBe(true);
      expect(changes).toBe(1);
      expect(client.isFeatureEnabled('usage_analytics')).toBe(true);
      // A new client instance boots from cache, offline.
      const offline = new RemoteConfigClient({ backendUrl: 'https://api.test', fetchImpl: fakeFetch([new Error('offline')]) });
      expect(offline.getVersion()).toBe(1);
      expect(offline.isFeatureEnabled('usage_analytics')).toBe(true);
      expect(offline.getStatus().source).toBe('cache');
    });

    it('sends If-None-Match and treats 304 as up to date', async () => {
      const fetchImpl = fakeFetch([
        { status: 200, etag: '"rc-2"', body: { ok: true, config: serverPayload(2) } },
        { status: 304 }
      ]);
      const client = freshClient(fetchImpl);
      await client.refresh({ force: true });
      const res = await client.refresh({ force: true });
      expect(res.changed).toBe(false);
      const configCalls = fetchImpl.calls.filter(c => c.url.includes('/api/app-config?'));
      expect(configCalls[1].opts.headers['If-None-Match']).toBe('"rc-2"');
      expect(configCalls[0].url).toContain('appVersion=');
      expect(configCalls[0].url).toContain('deviceId=');
    });

    it('refuses older versions, tampered payloads and keeps the last valid config', async () => {
      const tampered = serverPayload(9);
      tampered.features = { ...tampered.features, irrigation_control: false };
      const fetchImpl = fakeFetch([
        { status: 200, body: { ok: true, config: serverPayload(4) } },
        { status: 200, body: { ok: true, config: serverPayload(3) } },
        { status: 200, body: { ok: true, config: tampered } },
        { status: 500, body: {} }
      ]);
      const client = freshClient(fetchImpl);
      await client.refresh({ force: true });
      expect(client.getVersion()).toBe(4);
      const older = await client.refresh({ force: true });
      expect(String(older.error)).toContain('outdated');
      const bad = await client.refresh({ force: true });
      expect(String(bad.error)).toContain('checksum');
      await client.refresh({ force: true });
      expect(client.getVersion()).toBe(4);
      expect(client.isFeatureEnabled('irrigation_control')).toBe(true);
    });

    it('accepts a lower version when moving from the testing to the public channel', async () => {
      const fetchImpl = fakeFetch([
        { status: 200, body: { ok: true, config: serverPayload(7, { channel: 'testing' }) } },
        { status: 200, body: { ok: true, config: serverPayload(6, { channel: 'published' }) } }
      ]);
      const client = freshClient(fetchImpl);
      await client.refresh({ force: true });
      await client.refresh({ force: true });
      expect(client.getVersion()).toBe(6);
    });

    it('skips repeat checks within 30 seconds unless forced', async () => {
      const fetchImpl = fakeFetch([{ status: 304 }]);
      const client = freshClient(fetchImpl);
      await client.refresh({ force: true });
      const res = await client.refresh();
      expect(res.skipped).toBe(true);
    });

    it('works out mandatory and optional updates from the app version', () => {
      const client = freshClient(fakeFetch([{ status: 304 }]));
      client.config = sanitizeResolvedConfig(serverPayload(1, { app: { ...buildBuiltInConfig().app, minSupportedVersion: '9.0', latestVersion: '9.1' } })).config;
      expect(client.getUpdateRequirement().required).toBe(true);
      client.config = sanitizeResolvedConfig(serverPayload(1, { app: { ...buildBuiltInConfig().app, latestVersion: '9.1' } })).config;
      const req = client.getUpdateRequirement();
      expect(req.required).toBe(false);
      expect(req.available).toBe(true);
    });
  });

  describe('Remote Config - Dynamic UI', () => {
    it('builds bottom navigation from remote entries, including hidden screens and pages', () => {
      const tabs = buildTabsFromConfig([{ id: 'dashboard' }, { id: 'usage', label: 'Water' }, { id: 'page:help', label: 'Help' }, { id: 'nope' }, { id: 'settings' }]);
      expect(tabs.map(t => t.id).join(',')).toBe('dashboard,usage,page:help,settings');
      expect(tabs[1].remoteLabel).toBe('Water');
    });

    it('renders server pages with text only, never as HTML', () => {
      const page = createDynamicPage({
        id: 'help',
        title: 'Help <script>',
        blocks: [{ type: 'heading', text: 'Steps' }, { type: 'list', items: ['One', 'Two'] }, { type: 'callout', tone: 'warning', text: 'Careful' }]
      });
      expect(page.getAttribute('data-page-id')).toBe('help');
      expect(page.textContent).toContain('Steps');
      expect(page.textContent).toContain('Careful');
      expect(page.querySelector('script')).toBe(null);
    });

    it('hides dismissed announcements', () => {
      localStorage.setItem('agrispectra_rc_dismissed', JSON.stringify(['old']));
      const list = createAnnouncementList([
        { id: 'old', title: 'Old', dismissible: true, tone: 'info' },
        { id: 'new', title: 'New', dismissible: true, tone: 'success' }
      ]);
      expect(list.textContent).toContain('New');
      expect(list.textContent.includes('Old')).toBe(false);
    });

    it('generates theme CSS only from validated values', () => {
      const css = buildThemeCss({ palette: { primary: '#123456', accent: 'red;}body{display:none' }, buttonStyle: 'pill', fontScale: 1.1 });
      expect(css).toContain('--rc-primary:#123456');
      expect(css.includes('display:none')).toBe(false);
      expect(css).toContain('9999px');
      expect(css).toContain('font-size:110%');
      expect(buildThemeCss({})).toBe('');
    });

    it('respects forced, allowed and default themes', () => {
      expect(resolveEffectiveTheme({ forceTheme: 'dark-soil' }, 'creamy-agri')).toBe('dark-soil');
      expect(resolveEffectiveTheme({ allowedThemes: ['creamy-agri'], defaultTheme: 'creamy-agri' }, 'sunlight')).toBe('creamy-agri');
      expect(resolveEffectiveTheme({ allowedThemes: ['creamy-agri', 'sunlight'], defaultTheme: 'creamy-agri' }, 'sunlight')).toBe('sunlight');
      expect(resolveEffectiveTheme({ defaultTheme: 'lush-emerald' }, null)).toBe('lush-emerald');
    });
  });
}
