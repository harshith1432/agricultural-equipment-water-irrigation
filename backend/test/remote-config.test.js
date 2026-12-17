/**
 * Remote App Configuration - service + HTTP API tests
 * Covers validation, targeting/rollout, publishing workflow (draft, testing,
 * scheduled, published, rollback, restore, feature rollback), monotonic
 * versions, integrity checks, ETag delivery, permissions, assets and
 * analytics. Uses an in-memory store so no Firestore is needed.
 */
process.env.NODE_ENV = 'test';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import crypto from 'crypto';

import {
  buildDefaultConfig,
  validateConfig,
  resolveForClient,
  evaluateFeature,
  rolloutBucket,
  checksum,
  diffConfigs
} from '../services/remoteConfig/schema.js';
import { RemoteConfigService, remoteConfigService } from '../services/remoteConfig/remoteConfigService.js';
import { MemoryRemoteConfigStore } from '../services/remoteConfig/store.js';

process.env.ENTERPRISE_API_SECRET = process.env.ENTERPRISE_API_SECRET || `test_${crypto.randomBytes(16).toString('hex')}`;

function makeService(opts = {}) {
  const audits = [];
  const notices = [];
  let clock = opts.now ?? Date.parse('2026-12-17T08:00:00Z');
  const service = new RemoteConfigService({
    store: opts.store || new MemoryRemoteConfigStore(),
    audit: async (e) => { audits.push(e); },
    notify: (event, payload) => notices.push({ event, payload }),
    now: () => clock
  });
  return { service, audits, notices, setNow: (t) => { clock = t; }, getNow: () => clock };
}

const ANDROID_USER = { uid: 'farmer-1', platform: 'android', appVersion: '1.2.0', deviceId: 'device-aaaa-0001' };

// ---------------------------------------------------------------------------
// Schema & targeting
// ---------------------------------------------------------------------------

test('default config is valid and reproduces the current app layout', () => {
  const result = validateConfig(buildDefaultConfig());
  assert.equal(result.valid, true, JSON.stringify(result.errors));
  const payload = resolveForClient(result.config, ANDROID_USER, { version: 0 });
  assert.deepEqual(payload.navigation.tabs.map(t => t.id), ['dashboard', 'irrigation', 'spectroscopy', 'soil', 'environment', 'synergy', 'settings']);
  assert.equal(payload.features.usage_analytics, false, 'hidden module stays hidden by default');
  assert.equal(payload.features.irrigation_control, true);
  assert.equal(payload.home[2].tiles.length, 6);
});

test('validation rejects unsafe text, unknown tabs, bad colours and disabling safety features', () => {
  const cfg = buildDefaultConfig();
  cfg.ui.layouts[0].tabs = [{ id: 'dashboard' }, { id: 'nope' }];
  cfg.ui.labels.default.nav_home = '<img src=x onerror=alert(1)>';
  cfg.theme.palette.primary = 'red;background:url(x)';
  cfg.features.emergency_stop.enabled = false;
  const result = validateConfig(cfg);
  assert.equal(result.valid, false);
  const paths = result.errors.map(e => e.path).join('|');
  assert.match(paths, /tabs\[1\]/);
  assert.match(paths, /ui\.layouts\[0\]\.tabs/, 'settings tab is required');
  assert.match(paths, /labels\.default\.nav_home/);
  assert.match(paths, /theme\.palette\.primary/);
  assert.match(paths, /features\.emergency_stop/);
});

test('validation rejects non-https links and unknown sections', () => {
  const cfg = buildDefaultConfig();
  cfg.content.announcements.push({ id: 'a1', title: 'Hi', imageUrl: 'javascript:alert(1)', ctaLabel: 'Go', ctaTarget: { type: 'url', value: 'http://example.com' } });
  cfg.surprise = {};
  const result = validateConfig(cfg);
  const paths = result.errors.map(e => e.path);
  assert.ok(paths.includes('content.announcements[0].imageUrl'));
  assert.ok(paths.includes('content.announcements[0].ctaTarget.value'));
  assert.ok(paths.includes('surprise'));
});

test('feature targeting: users, audiences, roles, platforms, schedule, versions and percentage', () => {
  const audiences = { beta: { name: 'Beta', users: ['farmer-9'], roles: [], farmIds: [], platforms: [] } };
  const now = Date.parse('2026-12-17T08:00:00Z');
  const base = { enabled: true, percentage: 0, audiences: [], users: [], roles: [], platforms: [], minAppVersion: '', startAt: null, endAt: null };

  assert.equal(evaluateFeature('usage_analytics', { ...base, users: ['farmer-1'] }, { uid: 'farmer-1' }, audiences, now).enabled, true);
  assert.equal(evaluateFeature('usage_analytics', { ...base, audiences: ['beta'] }, { uid: 'farmer-9' }, audiences, now).enabled, true);
  assert.equal(evaluateFeature('usage_analytics', { ...base, audiences: ['beta'] }, { uid: 'farmer-2' }, audiences, now).reason, 'not_in_rollout');
  assert.equal(evaluateFeature('usage_analytics', { ...base, roles: ['agronomist'] }, { uid: 'x', role: 'agronomist' }, audiences, now).enabled, true);
  assert.equal(evaluateFeature('usage_analytics', { ...base, percentage: 100, platforms: ['ios'] }, { platform: 'android' }, audiences, now).reason, 'platform');
  assert.equal(evaluateFeature('usage_analytics', { ...base, percentage: 100, startAt: '2026-12-18T00:00:00Z' }, {}, audiences, now).reason, 'scheduled');
  assert.equal(evaluateFeature('usage_analytics', { ...base, percentage: 100, endAt: '2026-12-01T00:00:00Z' }, {}, audiences, now).reason, 'expired');
  assert.equal(evaluateFeature('usage_analytics', { ...base, percentage: 100, minAppVersion: '1.3' }, { appVersion: '1.2.0' }, audiences, now).reason, 'app_update_required');
  // live_valve_grid needs app 1.2.0+
  assert.equal(evaluateFeature('live_valve_grid', { ...base, percentage: 100 }, { appVersion: '1.1' }, audiences, now).reason, 'app_update_required');
  assert.equal(evaluateFeature('emergency_stop', { ...base, enabled: false }, {}, audiences, now).enabled, true);
});

test('percentage rollout is deterministic and roughly proportional', () => {
  const def = { enabled: true, percentage: 30, audiences: [], users: [], roles: [], platforms: [], minAppVersion: '' };
  let on = 0;
  for (let i = 0; i < 2000; i++) {
    const r1 = evaluateFeature('usage_analytics', def, { uid: `u${i}` }, {}, Date.now()).enabled;
    const r2 = evaluateFeature('usage_analytics', def, { uid: `u${i}` }, {}, Date.now()).enabled;
    assert.equal(r1, r2);
    if (r1) on++;
  }
  assert.ok(on > 450 && on < 750, `expected ~600 of 2000, got ${on}`);
  assert.equal(rolloutBucket('a', 'b'), rolloutBucket('a', 'b'));
});

test('per-audience layouts, page tabs, hidden-module activation and content scheduling', () => {
  const cfg = buildDefaultConfig();
  cfg.audiences.agronomists = { name: 'Agronomists', users: [], roles: ['agronomist'], farmIds: [], platforms: [] };
  cfg.features.usage_analytics.enabled = true;
  cfg.content.pages.push({ id: 'subsidy', title: 'Subsidy help', blocks: [{ type: 'heading', text: 'Drip subsidy' }, { type: 'text', text: 'Apply by March.' }] });
  cfg.ui.layouts.push({
    id: 'agro',
    name: 'Agronomist layout',
    audiences: ['agronomists'],
    home: [{ type: 'direct_controls', id: 'direct_controls', tiles: [{ id: 'leaf' }, { id: 'usage', label: 'Water used' }] }],
    tabs: [{ id: 'spectroscopy' }, { id: 'usage' }, { id: 'page:subsidy' }, { id: 'settings' }]
  });
  cfg.content.announcements.push(
    { id: 'now', title: 'Rain expected', startAt: '2026-12-01T00:00:00Z', endAt: '2026-12-31T00:00:00Z' },
    { id: 'later', title: 'Future', startAt: '2027-01-05T00:00:00Z' }
  );
  const checked = validateConfig(cfg);
  assert.equal(checked.valid, true, JSON.stringify(checked.errors));
  const now = Date.parse('2026-12-17T08:00:00Z');
  const farmer = resolveForClient(checked.config, { uid: 'f', role: 'farm_owner' }, { now });
  const agro = resolveForClient(checked.config, { uid: 'a', role: 'agronomist' }, { now });
  assert.equal(farmer.layoutId, 'default');
  assert.equal(agro.layoutId, 'agro');
  assert.deepEqual(agro.navigation.tabs.map(t => t.id), ['spectroscopy', 'usage', 'page:subsidy', 'settings']);
  assert.equal(agro.navigation.tabs[2].label, 'Subsidy help');
  assert.equal(agro.home[0].tiles[1].label, 'Water used');
  assert.deepEqual(farmer.content.announcements.map(a => a.id), ['now']);
  assert.equal(farmer.nextChangeAt, '2026-12-31T00:00:00.000Z');
  assert.ok(agro.content.pages.subsidy);
});

test('payload checksum is stable and covers content', () => {
  const cfg = validateConfig(buildDefaultConfig()).config;
  const a = resolveForClient(cfg, ANDROID_USER, { version: 3, now: 1 });
  const b = resolveForClient(cfg, ANDROID_USER, { version: 3, now: 1 });
  assert.equal(a.checksum, b.checksum);
  const { checksum: c, ...rest } = a;
  assert.equal(checksum(rest), c);
  assert.equal(diffConfigs(cfg, cfg).length, 0);
});

// ---------------------------------------------------------------------------
// Publishing workflow
// ---------------------------------------------------------------------------

test('publish, monotonic versions, rollback and restore', async () => {
  const { service, audits, notices } = makeService();
  const actor = { email: 'admin@example.com', role: 'superadmin' };
  let state = await service.getState();
  assert.equal(state.activeVersion, null);

  const features = state.draft.features;
  features.usage_analytics.enabled = true;
  await service.updateDraftSection('features', features, { actor, baseRevision: state.draftRevision });
  const v1 = await service.publishDraft({ actor, note: 'Show usage' });
  assert.equal(v1.version, 1);
  assert.equal(v1.status, 'published');
  assert.deepEqual(v1.changedSections, ['features']);

  const p1 = await service.resolveClientConfig(ANDROID_USER);
  assert.equal(p1.version, 1);
  assert.equal(p1.features.usage_analytics, true);

  state = await service.getState();
  const theme = state.draft.theme;
  theme.palette.primary = '#123456';
  await service.updateDraftSection('theme', theme, { actor, baseRevision: state.draftRevision });
  const v2 = await service.publishDraft({ actor });
  assert.equal(v2.version, 2);

  // Stale revision is refused
  await assert.rejects(() => service.updateDraftSection('theme', theme, { actor, baseRevision: 1 }), /changed by someone else/);

  const v3 = await service.rollback({ actor, reason: 'bad colour' });
  assert.equal(v3.version, 3, 'rollback publishes a NEW higher version');
  assert.equal(v3.source, 'rollback');
  assert.equal(v3.basedOn, 1);
  const p3 = await service.resolveClientConfig(ANDROID_USER);
  assert.equal(p3.version, 3);
  assert.equal(p3.theme.palette.primary, '');
  const versions = await service.listVersions();
  assert.equal(versions.find(v => v.version === 2).status, 'rolled_back');

  const restored = await service.restoreVersion(2, { actor, publish: true });
  assert.equal(restored.version, 4);
  assert.equal((await service.resolveClientConfig(ANDROID_USER)).theme.palette.primary, '#123456');

  assert.ok(audits.some(a => a.action === 'REMOTE_CONFIG_PUBLISHED'));
  assert.ok(audits.some(a => a.action === 'REMOTE_CONFIG_ROLLED_BACK'));
  assert.ok(audits.every(a => a.category === 'REMOTE_CONFIG'));
  assert.ok(notices.filter(n => n.event === 'app_config_published').length >= 3);
});

test('publishing is blocked while the draft has validation errors', async () => {
  const { service } = makeService();
  const state = await service.getState();
  const ui = state.draft.ui;
  ui.layouts[0].tabs = [{ id: 'dashboard' }];
  const saved = await service.updateDraftSection('ui', ui, { baseRevision: state.draftRevision });
  assert.equal(saved.validation.valid, false);
  await assert.rejects(() => service.publishDraft({}), (err) => err.status === 422 && err.validation.errors.length > 0);
});

test('testing channel reaches internal testers only, then promotes', async () => {
  const { service } = makeService();
  let state = await service.getState();
  const audiences = state.draft.audiences;
  audiences.internal_testers.users = ['qa-1'];
  await service.updateDraftSection('audiences', audiences, { baseRevision: state.draftRevision });
  await service.publishDraft({});
  state = await service.getState();
  const features = state.draft.features;
  features.usage_analytics.enabled = true;
  await service.updateDraftSection('features', features, { baseRevision: state.draftRevision });
  const testing = await service.publishDraft({ mode: 'testing' });
  assert.equal(testing.status, 'testing');

  const qa = await service.resolveClientConfig({ uid: 'qa-1', appVersion: '1.2.0' });
  const farmer = await service.resolveClientConfig({ uid: 'farmer-1', appVersion: '1.2.0' });
  assert.equal(qa.channel, 'testing');
  assert.equal(qa.features.usage_analytics, true);
  assert.equal(farmer.channel, 'published');
  assert.equal(farmer.features.usage_analytics, false);

  await service.promoteVersion(testing.version, {});
  const after = await service.resolveClientConfig({ uid: 'farmer-1', appVersion: '1.2.0' });
  assert.equal(after.version, testing.version);
  assert.equal(after.features.usage_analytics, true);
});

test('scheduled versions go live when due and announce the change time', async () => {
  const { service, setNow, getNow } = makeService();
  await service.publishDraft({});
  const state = await service.getState();
  const features = state.draft.features;
  features.usage_analytics.enabled = true;
  await service.updateDraftSection('features', features, { baseRevision: state.draftRevision });
  const at = new Date(getNow() + 3600 * 1000).toISOString();
  const scheduled = await service.publishDraft({ mode: 'scheduled', publishAt: at });
  assert.equal(scheduled.status, 'scheduled');
  const before = await service.resolveClientConfig(ANDROID_USER);
  assert.equal(before.features.usage_analytics, false);
  assert.equal(before.nextChangeAt, at);
  assert.equal(await service.processScheduled(), 0);
  setNow(getNow() + 3601 * 1000);
  assert.equal(await service.processScheduled(), 1);
  const after = await service.resolveClientConfig(ANDROID_USER);
  assert.equal(after.features.usage_analytics, true);
  assert.equal(after.version, scheduled.version);
});

test('feature rollback only reverts that feature and keeps other drafts', async () => {
  const { service } = makeService();
  let state = await service.getState();
  let features = state.draft.features;
  features.usage_analytics.enabled = true;
  features.usage_analytics.percentage = 50;
  await service.updateDraftSection('features', features, { baseRevision: state.draftRevision });
  await service.publishDraft({});
  state = await service.getState();
  features = state.draft.features;
  features.usage_analytics.percentage = 100;
  await service.updateDraftSection('features', features, { baseRevision: state.draftRevision });
  await service.publishDraft({});
  state = await service.getState();
  const theme = state.draft.theme;
  theme.fontScale = 1.1;
  await service.updateDraftSection('theme', theme, { baseRevision: state.draftRevision });

  const rb = await service.rollbackFeature('usage_analytics', { reason: 'too many errors' });
  assert.equal(rb.source, 'feature_rollback');
  const live = await service.getVersion(rb.version);
  assert.equal(live.config.features.usage_analytics.percentage, 50);
  assert.equal(live.config.theme.fontScale, 1, 'unpublished theme edit not shipped');
  const after = await service.getState();
  assert.equal(after.draft.theme.fontScale, 1.1, 'draft edit kept');
  assert.equal(after.draft.features.usage_analytics.percentage, 50, 'draft mirrors rollback');
  const history = service.getFeatureHistory('usage_analytics');
  assert.equal(history.length, 3);
});

test('tampered stored versions are not served', async () => {
  const store = new MemoryRemoteConfigStore();
  const first = makeService({ store });
  let state = await first.service.getState();
  await first.service.publishDraft({});
  state = await first.service.getState();
  const features = state.draft.features;
  features.usage_analytics.enabled = true;
  await first.service.updateDraftSection('features', features, { baseRevision: state.draftRevision });
  await first.service.publishDraft({});
  // Corrupt v2 in storage
  const v2 = store.versions.get(2);
  v2.config.features.usage_analytics.percentage = 1;
  const second = makeService({ store });
  const payload = await second.service.resolveClientConfig(ANDROID_USER);
  assert.equal(payload.version, 1, 'falls back to the newest intact version');
});

test('analytics aggregates client reports', async () => {
  const { service } = makeService();
  await service.publishDraft({});
  await service.resolveClientConfig(ANDROID_USER);
  service.recordFetch('ok');
  service.recordFetch('not_modified');
  await service.recordClientReport(ANDROID_USER, { status: 'applied', configVersion: 1, enabledFeatures: ['irrigation_control'], featureUsage: { irrigation_control: 3 } });
  await service.recordClientReport({ ...ANDROID_USER, deviceId: 'device-bbbb-0002', appVersion: '1.1' }, { status: 'rejected', error: 'checksum mismatch', configVersion: 0 });
  const a = await service.getAnalytics();
  assert.equal(a.devices.week, 2);
  assert.equal(a.onLatestConfig, 1);
  assert.equal(a.delivery.applied, 1);
  assert.equal(a.delivery.rejected, 1);
  assert.equal(a.delivery.successRate, 50);
  assert.equal(a.featureUsage.irrigation_control, 3);
  assert.equal(a.featureAdoption.irrigation_control.devices, 1);
  assert.equal(a.compatibility.features.live_valve_grid.unsupportedDevices, 1);
  assert.equal(a.recentFailures[0].error, 'checksum mismatch');
  await assert.rejects(() => service.recordClientReport({ deviceId: 'x' }, {}), /deviceId/);
});

test('asset upload checks type, magic bytes and size', async () => {
  const { service } = makeService();
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64');
  const asset = await service.uploadAsset({ name: 'banner.png', contentType: 'image/png', dataBase64: png });
  assert.match(asset.ref, /^asset:img_[a-f0-9]{16}$/);
  assert.ok(await service.getAsset(asset.id));
  await assert.rejects(() => service.uploadAsset({ contentType: 'image/svg+xml', dataBase64: png }), /Only PNG/);
  await assert.rejects(() => service.uploadAsset({ contentType: 'constructor', dataBase64: png }), /Only PNG/);
  await assert.rejects(() => service.uploadAsset({ contentType: '__proto__', dataBase64: png }), /Only PNG/);
  await assert.rejects(() => service.uploadAsset({ contentType: 'image/jpeg', dataBase64: png }), /does not match/);
  const big = Buffer.alloc(300 * 1024, 1);
  big[0] = 0x89; big[1] = 0x50; big[2] = 0x4e; big[3] = 0x47;
  await assert.rejects(() => service.uploadAsset({ contentType: 'image/png', dataBase64: big.toString('base64') }), /at most/);
});

// ---------------------------------------------------------------------------
// HTTP API
// ---------------------------------------------------------------------------

test('HTTP: delivery with ETag/304, reports, admin auth and permissions', async () => {
  remoteConfigService.store = new MemoryRemoteConfigStore();
  remoteConfigService.auditFn = async () => {};
  remoteConfigService.notifyFn = () => {};
  const { app } = await import('../server.js');
  const server = http.createServer(app);
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, path, { body, headers = {} } = {}) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {}
    return { status: res.status, json, headers: res.headers };
  };
  const adminH = { Authorization: 'Bearer superadmin-token' };
  try {
    const first = await call('GET', '/api/app-config?platform=android&appVersion=1.2.0&deviceId=device-http-0001');
    assert.equal(first.status, 200);
    assert.equal(first.json.config.version, 0);
    const etag = first.headers.get('etag');
    assert.ok(etag);
    const second = await call('GET', '/api/app-config?platform=android&appVersion=1.2.0&deviceId=device-http-0001', { headers: { 'If-None-Match': etag } });
    assert.equal(second.status, 304);

    assert.equal((await call('GET', '/api/admin/app-config/state')).status, 401);
    assert.equal((await call('POST', '/api/admin/app-config/publish', { headers: { Authorization: 'Bearer farmer-token' }, body: {} })).status, 403);

    const state = await call('GET', '/api/admin/app-config/state', { headers: adminH });
    assert.equal(state.status, 200);
    const features = state.json.draft.features;
    features.usage_analytics.enabled = true;
    const put = await call('PUT', '/api/admin/app-config/draft/features', { headers: adminH, body: { value: features, baseRevision: state.json.draftRevision } });
    assert.equal(put.status, 200, JSON.stringify(put.json));
    const conflict = await call('PUT', '/api/admin/app-config/draft/features', { headers: adminH, body: { value: features, baseRevision: state.json.draftRevision } });
    assert.equal(conflict.status, 409);
    const preview = await call('POST', '/api/admin/app-config/preview', { headers: adminH, body: { context: { uid: 'x', appVersion: '1.2.0' } } });
    assert.equal(preview.json.payload.features.usage_analytics, true);
    assert.equal(preview.json.reasons.usage_analytics.reason, 'rollout');
    const pub = await call('POST', '/api/admin/app-config/publish', { headers: adminH, body: { mode: 'now', note: 'go', baseRevision: put.json.draftRevision } });
    assert.equal(pub.status, 200, JSON.stringify(pub.json));
    assert.equal(pub.json.version.version, 1);

    const third = await call('GET', '/api/app-config?platform=android&appVersion=1.2.0&deviceId=device-http-0001', { headers: { 'If-None-Match': etag } });
    assert.equal(third.status, 200, 'new version invalidates ETag');
    assert.equal(third.json.config.features.usage_analytics, true);

    const report = await call('POST', '/api/app-config/report', { body: { deviceId: 'device-http-0001', platform: 'android', appVersion: '1.2.0', status: 'applied', configVersion: 1 } });
    assert.equal(report.status, 202);
    const analytics = await call('GET', '/api/admin/app-config/analytics', { headers: adminH });
    assert.equal(analytics.json.analytics.devices.week, 1);

    const cmp = await call('GET', '/api/admin/app-config/compare?from=0&to=1', { headers: adminH });
    assert.ok(cmp.json.changes.some(c => c.path === 'features.usage_analytics.enabled'));

    const missing = await call('GET', '/api/app-config/assets/img_0000000000000000');
    assert.equal(missing.status, 404);
  } finally {
    await new Promise(r => server.close(r));
  }
});

test('re-publishing an unchanged draft is refused once a version is live', async () => {
  const { service } = makeService();
  const first = await service.publishDraft({});
  assert.equal(first.version, 1);
  await assert.rejects(() => service.publishDraft({}), (err) => err.status === 409 && err.code === 'NO_CHANGES');
});
