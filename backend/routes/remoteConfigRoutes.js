/**
 * Remote App Configuration Routes
 *
 * App-facing (no admin rights needed, rate limited):
 *   GET  /api/app-config                resolved config for this install (ETag / 304)
 *   POST /api/app-config/report         apply result + feature usage from the app
 *   GET  /api/app-config/assets/:id     uploaded images referenced by the config
 *
 * Admin (authenticated admin + per-action permission, every mutation audited):
 *   /api/admin/app-config/...           draft, publish, rollback, history,
 *                                       compare, preview, assets, analytics
 */
import { Router } from 'express';
import { authenticate, requireAdmin, resolveAuthenticatedUser } from '../middleware/authMiddleware.js';
import { standardApiLimiter, MemoryRateLimiter } from '../middleware/rateLimiter.js';
import { remoteConfigService, hasRemoteConfigPermission } from '../services/remoteConfig/remoteConfigService.js';

const router = Router();

const reportLimiter = new MemoryRateLimiter({
  windowMs: 60 * 1000,
  max: 30,
  message: 'Too many configuration reports from this address.'
});

const asyncHandler = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (err) {
    const status = err.status || err.statusCode || 500;
    if (!res.headersSent) {
      const body = { ok: false, success: false, error: status >= 500 ? 'Remote configuration error.' : err.message };
      if (err.code) body.code = err.code;
      if (err.currentRevision) body.currentRevision = err.currentRevision;
      if (err.validation) {
        body.validation = { valid: false, errors: err.validation.errors, warnings: err.validation.warnings };
      }
      if (status >= 500) console.error('[RemoteConfig]', err);
      res.status(status).json(body);
    }
  }
};

function requirePermission(permission) {
  return (req, res, next) => {
    if (!hasRemoteConfigPermission(req.user?.role, permission)) {
      return res.status(403).json({
        ok: false,
        success: false,
        error: `Your role cannot ${permission} the app configuration.`
      });
    }
    return next();
  };
}

function getActor(req) {
  return req.user || 'admin';
}

/** Public base URL of this backend, used to turn asset:<id> into a link. */
function assetBaseUrl(req) {
  if (process.env.PUBLIC_BACKEND_URL) return process.env.PUBLIC_BACKEND_URL.replace(/\/+$/, '');
  const host = req.get('host');
  if (!host || !/^[A-Za-z0-9.:-]+$/.test(host)) return '';
  const proto = req.get('x-forwarded-proto') === 'https' || req.secure ? 'https' : req.protocol;
  return `${proto === 'https' ? 'https' : 'http'}://${host}`;
}

/**
 * Build the targeting context. Identity (uid/email/role/farm) comes from a
 * verified token when the app sends one; without a token only the
 * self-reported uid is used, and role-based targeting is skipped. Remote
 * config only shapes the UI - every API still enforces its own access
 * rules - so a spoofed uid can at most reveal a differently-arranged UI.
 */
async function buildClientContext(req, source) {
  const ctx = {
    uid: typeof source.uid === 'string' ? source.uid : '',
    platform: source.platform,
    appVersion: source.appVersion,
    deviceId: source.deviceId,
    locale: source.locale,
    farmId: typeof source.farmId === 'string' ? source.farmId : ''
  };
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) {
    const { user } = await resolveAuthenticatedUser({ token: auth.slice(7) }).catch(() => ({}));
    if (user) {
      if (user.uid && user.uid !== 'usr_exec_001') ctx.uid = user.uid;
      if (user.email) ctx.email = user.email;
      if (user.role) ctx.role = user.role;
      const farms = Array.isArray(user.assignedFarms) ? user.assignedFarms : [];
      if (ctx.farmId && !farms.includes('*') && !farms.includes(ctx.farmId)) ctx.farmId = farms[0] || '';
    }
  }
  return ctx;
}

// ===========================================================================
// App-facing endpoints
// ===========================================================================

router.get('/app-config', standardApiLimiter, asyncHandler(async (req, res) => {
  let payload;
  try {
    const ctx = await buildClientContext(req, req.query || {});
    payload = await remoteConfigService.resolveClientConfig(ctx, { assetBaseUrl: assetBaseUrl(req) });
  } catch (err) {
    remoteConfigService.recordFetch('error');
    throw err;
  }
  const etag = `"rc-${payload.version}-${payload.checksum.slice(0, 32)}"`;
  res.setHeader('ETag', etag);
  res.setHeader('Cache-Control', 'private, no-cache');
  res.setHeader('Vary', 'Authorization');
  const inm = req.headers['if-none-match'];
  if (inm && inm.split(',').map(s => s.trim()).includes(etag)) {
    remoteConfigService.recordFetch('not_modified');
    return res.status(304).end();
  }
  remoteConfigService.recordFetch('ok');
  return res.status(200).json({ ok: true, config: payload });
}));

router.post('/app-config/report', standardApiLimiter, reportLimiter.middleware(), asyncHandler(async (req, res) => {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const ctx = await buildClientContext(req, body);
  await remoteConfigService.recordClientReport(ctx, body);
  res.status(202).json({ ok: true });
}));

router.get('/app-config/assets/:id', standardApiLimiter, asyncHandler(async (req, res) => {
  const asset = await remoteConfigService.getAsset(req.params.id);
  if (!asset) return res.status(404).json({ ok: false, error: 'Image not found.' });
  const bytes = Buffer.from(asset.dataBase64, 'base64');
  res.setHeader('Content-Type', asset.contentType);
  res.setHeader('Content-Length', String(bytes.length));
  res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  return res.status(200).end(bytes);
}));

// ===========================================================================
// Admin endpoints
// ===========================================================================

const admin = Router();
admin.use(standardApiLimiter, authenticate, requireAdmin);

admin.get('/catalog', requirePermission('view'), (req, res) => {
  res.json({ ok: true, catalog: remoteConfigService.getCatalog(), permissions: {
    role: req.user?.role,
    canEdit: hasRemoteConfigPermission(req.user?.role, 'edit'),
    canPublish: hasRemoteConfigPermission(req.user?.role, 'publish'),
    canRollback: hasRemoteConfigPermission(req.user?.role, 'rollback'),
    canTest: hasRemoteConfigPermission(req.user?.role, 'test'),
    canUpload: hasRemoteConfigPermission(req.user?.role, 'upload')
  } });
});

admin.get('/state', requirePermission('view'), asyncHandler(async (req, res) => {
  res.json({ ok: true, ...(await remoteConfigService.getState()) });
}));

admin.put('/draft/:section', requirePermission('edit'), asyncHandler(async (req, res) => {
  const result = await remoteConfigService.updateDraftSection(req.params.section, req.body?.value, {
    actor: getActor(req),
    baseRevision: req.body?.baseRevision
  });
  res.json({ ok: true, ...result });
}));

admin.post('/draft/discard', requirePermission('edit'), asyncHandler(async (req, res) => {
  res.json({ ok: true, ...(await remoteConfigService.discardDraft({ actor: getActor(req), baseRevision: req.body?.baseRevision })) });
}));

admin.post('/draft/validate', requirePermission('view'), asyncHandler(async (req, res) => {
  await remoteConfigService.ensureLoaded();
  const result = remoteConfigService.validateDraft();
  res.json({ ok: true, valid: result.valid, errors: result.errors, warnings: result.warnings });
}));

admin.post('/preview', requirePermission('view'), asyncHandler(async (req, res) => {
  const source = req.body?.source === undefined ? 'draft' : String(req.body.source);
  res.json({ ok: true, ...(await remoteConfigService.preview(req.body?.context || {}, { source, assetBaseUrl: assetBaseUrl(req) })) });
}));

admin.post('/publish', asyncHandler(async (req, res) => {
  const mode = req.body?.mode || 'now';
  const permission = mode === 'testing' ? 'test' : 'publish';
  if (!hasRemoteConfigPermission(req.user?.role, permission)) {
    return res.status(403).json({ ok: false, success: false, error: mode === 'testing' ? 'Your role cannot publish to testers.' : 'Only super admins can publish app-wide changes.' });
  }
  const version = await remoteConfigService.publishDraft({
    actor: getActor(req),
    mode,
    publishAt: req.body?.publishAt || null,
    note: typeof req.body?.note === 'string' ? req.body.note : '',
    baseRevision: req.body?.baseRevision
  });
  return res.json({ ok: true, version });
}));

admin.post('/versions/:version/promote', requirePermission('publish'), asyncHandler(async (req, res) => {
  res.json({ ok: true, version: await remoteConfigService.promoteVersion(req.params.version, { actor: getActor(req), note: req.body?.note || '' }) });
}));

admin.post('/versions/:version/cancel', requirePermission('publish'), asyncHandler(async (req, res) => {
  res.json({ ok: true, version: await remoteConfigService.cancelScheduled(req.params.version, { actor: getActor(req) }) });
}));

admin.post('/versions/:version/restore', requirePermission('edit'), asyncHandler(async (req, res) => {
  const publish = req.body?.publish === true;
  if (publish && !hasRemoteConfigPermission(req.user?.role, 'publish')) {
    return res.status(403).json({ ok: false, error: 'Only super admins can publish app-wide changes.' });
  }
  return res.json({ ok: true, result: await remoteConfigService.restoreVersion(req.params.version, { actor: getActor(req), publish, note: req.body?.note || '' }) });
}));

admin.post('/rollback', requirePermission('rollback'), asyncHandler(async (req, res) => {
  res.json({ ok: true, version: await remoteConfigService.rollback({ actor: getActor(req), reason: req.body?.reason || '' }) });
}));

admin.get('/versions', requirePermission('view'), asyncHandler(async (req, res) => {
  res.json({ ok: true, versions: await remoteConfigService.listVersions({ limit: req.query.limit }) });
}));

admin.get('/versions/:version', requirePermission('view'), asyncHandler(async (req, res) => {
  res.json({ ok: true, version: await remoteConfigService.getVersion(req.params.version) });
}));

admin.get('/compare', requirePermission('view'), asyncHandler(async (req, res) => {
  res.json({ ok: true, ...(await remoteConfigService.compare(String(req.query.from || 'live'), String(req.query.to || 'draft'))) });
}));

admin.get('/features', requirePermission('view'), asyncHandler(async (req, res) => {
  res.json({ ok: true, features: await remoteConfigService.listFeatures() });
}));

admin.get('/features/:key/history', requirePermission('view'), asyncHandler(async (req, res) => {
  await remoteConfigService.ensureLoaded();
  res.json({ ok: true, history: remoteConfigService.getFeatureHistory(req.params.key) });
}));

admin.post('/features/:key/rollback', requirePermission('rollback'), asyncHandler(async (req, res) => {
  res.json({ ok: true, version: await remoteConfigService.rollbackFeature(req.params.key, { actor: getActor(req), reason: req.body?.reason || '' }) });
}));

admin.get('/assets', requirePermission('view'), asyncHandler(async (req, res) => {
  res.json({ ok: true, assets: await remoteConfigService.listAssets() });
}));

admin.post('/assets', requirePermission('upload'), asyncHandler(async (req, res) => {
  const asset = await remoteConfigService.uploadAsset(req.body || {}, { actor: getActor(req) });
  res.status(201).json({ ok: true, asset });
}));

admin.get('/analytics', requirePermission('view'), asyncHandler(async (req, res) => {
  res.json({ ok: true, analytics: await remoteConfigService.getAnalytics({ days: req.query.days }) });
}));

router.use('/admin/app-config', admin);

export default router;
