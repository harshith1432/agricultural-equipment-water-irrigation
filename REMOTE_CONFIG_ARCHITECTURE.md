# Remote App Configuration, Dynamic UI & Feature Management

Super admins change the installed AgriSpectra app from the admin portal
(**Remote App Management**, `website/landing/admin.html`) without shipping a new
build. Every change goes through a draft, is validated, published as an
immutable, checksummed version and can be rolled back.

## Pieces

| Layer | Files |
| --- | --- |
| Catalog (what the app supports) | `backend/services/remoteConfig/catalog.js` |
| Schema, validation, targeting, resolution | `backend/services/remoteConfig/schema.js` |
| Versioning, publishing, scheduling, rollback, analytics | `backend/services/remoteConfig/remoteConfigService.js` |
| Storage (Firestore + in-memory for tests) | `backend/services/remoteConfig/store.js` |
| HTTP API | `backend/routes/remoteConfigRoutes.js` |
| App client (cache, offline, ETag, checksum) | `src/remote-config/*` |
| Admin dashboard | `website/landing/admin/sections/remoteconfig*.js` |

Firestore: `platformConfig/remoteAppConfig` (draft + pointers),
`remote_config_versions`, `remote_config_assets`, `remote_config_clients`,
`remote_config_metrics`. Clients never read these directly (rules deny
writes; reads are admin-only); the backend resolves config per user.

## API

- `GET /api/app-config` — resolved config for the caller (optional Bearer token
  for user/role/farm targeting). Supports `If-None-Match` → `304`.
- `POST /api/app-config/report` — app reports applied/rejected version, app
  version, platform, usage counters (rate limited).
- `GET /api/app-config/assets/:id` — uploaded images (PNG/JPEG/WebP/GIF ≤ 200 KB).
- `/api/admin/app-config/*` — catalog, state, draft sections, validate, preview,
  publish (now / testers / scheduled), promote, cancel, rollback, restore,
  versions, compare, per-feature history and rollback, assets, analytics.

Permissions: `superadmin` can view, edit, test, publish, roll back and upload;
`admin` can do everything except publish to everyone and roll back. Every
mutation is written to Audit Logs under category `REMOTE_CONFIG`.

## Delivery guarantees

- The app checks on start, on resume, when it comes back online, on a timer
  (`config_poll_interval_sec`, default 15 min), at the next scheduled change, and
  immediately when the backend pushes `app_config_published` over `/ws/client`.
- Requests are throttled (30 s minimum gap) and use ETags, so an unchanged
  config costs a `304`.
- The last good config is cached on the device; offline the app uses it, and
  with no cache it uses the built-in defaults (identical to the server defaults).
- A payload whose SHA-256 checksum does not match, whose schema is newer than
  the app understands, or whose version is older than the cached one (unless
  the user moved between the testers and everyone channels) is rejected and
  reported.
- Versions only go up: rollback and restore publish a new version number.
- Stored versions are integrity-checked; a tampered version is never served.
- Safety-critical controls (`emergency_stop`) cannot be hidden or disabled.
- Remote text is plain text only and theme colours are validated hex values.

## What needs a new app release

Remote config can only switch, arrange, restyle and fill what the installed
app already knows (listed in the catalog and on the admin "Behaviour & updates"
tab). A new release is still needed for: new screens beyond the supported page
blocks, new hardware protocols, new native capabilities or plugins, new
business logic, new component/block types, icons or themes, and flags the app
code never checks.

## Releasing the app

`src/remote-config/appInfo.js` `APP_VERSION` must match the Android
`versionName` (and iOS `MARKETING_VERSION`). Features with a `minAppVersion`
only turn on for apps at or above it; "Minimum supported version" in
Behaviour & updates shows a blocking update screen only when an app is truly
too old, and "Latest version" shows a dismissible banner.
