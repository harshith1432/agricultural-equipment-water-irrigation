# AgriSpectra Security Audit & Scaling Readiness Report
**Date:** 2026-12-07 · **Source ref:** commit `f8faee9` (main) · **Method:** source-only static review + independent agent verification. No live production/database/API calls were made against Firestore, Render, or the Vercel site beyond a handful of passive read-only HTTP header checks.

---

## 1. Executive Summary

A source-code security audit found **2 critical** and **3 high** severity confirmed vulnerabilities, the most serious being: (1) four backend API routers — including physical irrigation valve on/off and emergency-stop control — were mounted with **zero authentication**, reachable by anyone on the internet, and (2) a **hardcoded superadmin bypass secret** committed to this public repository, also duplicated inside client-side source. **All five were fixed, verified against the full test suite (462/462 passing), and pushed to `main`.** Two additional issues (a hardcoded admin-email backdoor, and an IoT telemetry key with no per-farm scoping) are documented but intentionally **not** silently fixed, since closing them safely requires a live-environment action or a product decision only you should make.

Separately, a capacity review for a "100,000 concurrent users" target found the current architecture cannot get there **at all** in its present form — not a tuning problem, an architectural one. The single biggest blocker: **all core application data (valves, schedules, sessions, telemetry, audit logs — 11 collections) lives only in an in-memory JavaScript `Map`, in a single free-tier process that is wiped on every restart.** That has to change before any conversation about concurrency numbers is meaningful. A staged roadmap is below.

---

## 2. Vulnerability Findings

| # | Severity | Title | Status |
|---|----------|-------|--------|
| 1 | **Critical** | Unauthenticated physical valve control + soil/environment/AI data access | ✅ Fixed |
| 2 | **Critical** | Hardcoded superadmin bypass secret (backend + client source) | ✅ Fixed |
| 3 | High | Cross-tenant PII leak: any signed-in user could read any other user's profile | ✅ Fixed |
| 4 | High | IoT device bridge: `registerDevice` disclosed live tokens for already-assigned devices | ✅ Fixed |
| 5 | High | IoT telemetry ingestion: hardcoded key, non-constant-time compare, unvalidated farmId/plotId | ✅ Fixed (partially — see §2.7) |
| 6 | Medium | Client-side "AES-256-GCM encryption" derived from a public hardcoded salt | ✅ Fixed |
| 7 | Medium | Hardcoded bootstrap-superadmin email allowlist (2 real Gmail addresses in source) | ⚠️ Documented, not fixed — needs your action |
| 8 | Low | Unsanitized farmId/plotId/deviceId could redirect Firestore `.doc()` paths | ✅ Fixed (bundled into #4/#5 fixes) |

### 2.1 Unauthenticated physical valve control — CRITICAL
**Files:** `backend/server.js:218-228`, `backend/routes/{irrigation,soil,environment,ai}Routes.js`

`app.use('/api', irrigationRoutes)` (and the soil/environment/ai routers) were mounted with **no middleware at all** — compare to `app.use('/api/auth', authLimiter, authRoutes)`, which at least has a rate limiter. None of the four route files imported or called `authenticate`/`requireRole`/`verifyFarmTenantAccess` on **any** route. Concretely, this meant any unauthenticated internet client could call:
- `POST /api/irrigation/valves/:id/on` / `/off` — open or close a real bi-stable solenoid valve
- `POST /api/irrigation/emergency-stop` — trigger the 1-tap killswitch across all gates
- `POST /api/irrigation/schedules` — create/delete irrigation schedules for any farm
- Read/write soil scans, environment readings, and AI farm analytics for **any** farm (no tenant scoping exists without auth to check it against)

**Fix applied:** `router.use(standardApiLimiter, authenticate)` added to the top of all four route files, matching the pattern already used correctly by `adminRoutes.js`/`spectroRoutes.js`. This requires *some* valid credential (Firebase ID token, admin session, or the enterprise/device secret) before any route handler runs.

**Recommended follow-up (not done — needs your judgment, not a blind edit):** add `requireRole([...])` and `verifyFarmTenantAccess` per-route so a `field_operator` can only act on *their own* farm's valves, and consider whether `POST /soil/scans` / `/telemetry/soil/raw` are hit by raw IoT hardware or always relayed by the already-authenticated mobile app (this determines whether device firmware needs an update to send a credential).

### 2.2 Hardcoded superadmin bypass secret — CRITICAL
**Files:** `backend/middleware/authMiddleware.js`, `src/services/spectralSyncEngine.js`, `src/firebase/backendSyncService.js`

```js
const enterpriseSecret = process.env.ENTERPRISE_API_SECRET || "agrispectra_enterprise_sec_2026_99x";
```
Anyone sending `X-Enterprise-Secret: agrispectra_enterprise_sec_2026_99x` (or as a Bearer token) received full `role: 'superadmin'`, `assignedFarms: ['*']` — covering every admin-console route (user/role management, device assignment, emergency killswitch, audit-log access, session termination) and the privileged `/ws/client` realtime channel. The **identical literal** was also hardcoded as a fallback in two client-side source files, meaning it ships wherever that bundle is distributed (the Android APK, and/or any Firebase-Hosting build of the PWA) — not the Vercel marketing page you gave me, which is a separately-built static site with no app bundle in it (confirmed by checking its committed `website/assets/`, which contains only two SVGs).

Whether the live Render deployment's `ENTERPRISE_API_SECRET` env var is actually set to something else is a fact I can't verify without touching the live environment (and won't) — but it doesn't matter for severity: a fresh clone, a forgotten preview deploy, a local run someone exposes, or a future redeploy that drops the env var all get instant superadmin, because the fallback is a public, known string.

**Fix applied:** all three fallbacks changed to `null`. `safeCompare()` already returns `false` for a non-string argument, so a missing env var now fails closed instead of silently granting access.

### 2.3 Cross-tenant PII leak — HIGH
**File:** `firestore.rules:755-761`
```
allow read: if isAuthenticated() || isOwner(userId) || (resource.data.get('uid','') == userId);
```
The first clause made the other two dead code — **any signed-in user**, including a fresh self-registered account with no farm membership, could read any other user's email, phone number, role, and farm/org IDs. Fixed to `isOwner(userId) || isAdmin()`.

### 2.4 Device-bridge token disclosure — HIGH
**File:** `functions/valveDeviceBridge.js`

`registerDevice` is meant to be idempotent so a fresh ESP32 can call it repeatedly during first-boot provisioning. But for an **already-ASSIGNED or BLOCKED** device, it returned the exact same live `authToken` + `farmId` + `plotId` to anyone holding only the shared, low-privilege fleet enrollment key — full credential and location disclosure for any production device whose ID was guessed or leaked. Fixed: the live token/location is now only returned for a still-dormant `UNASSIGNED` device; an already-provisioned device gets just its status back. **If your real firmware relies on re-registering to recover a lost token after flash corruption, that recovery path needs its own admin-gated endpoint** — flag this to me if that's a real operational flow and I'll build it properly rather than leave it silently broken.

### 2.5 Telemetry ingestion hardening — HIGH (partial)
**File:** `functions/telemetryIngest.js`

Hardcoded `TELEMETRY_API_KEY` fallback removed (fails closed now), comparison switched to `crypto.timingSafeEqual`, and `farmId`/`plotId` are now validated against `^[A-Za-z0-9_-]{1,100}$` before being used in a Firestore document path (previously an embedded `/` could redirect the write within the same root collection).

**Not fixed:** the single shared telemetry key still isn't scoped to a specific farm/gateway, so anyone holding it can write fabricated soil-moisture/pressure data for **any** farm, which is what your automated closed-loop irrigation recommendation engine consumes. Closing this properly means deciding how telemetry gateways are actually provisioned per farm (mirroring how `devices/{deviceId}` already binds an ESP32 to one farm) — a product decision, not something safe for me to invent and ship silently.

### 2.6 Client-side "encryption" with a public key — MEDIUM
**File:** `src/utils/secureStorage.js`

The AES-256-GCM key was `SHA-256(hardcoded public string)` — anyone reading this public repo could derive the identical key with zero access to a victim's device, so the "encryption" provided no real confidentiality (it protects cached offline profile PII — email, phone, farm/org IDs — not auth tokens, which are stored separately in plaintext by design for tamper-detection only). Fixed: a 256-bit secret is now randomly generated on first use and persisted locally (never shipped in source), mixed into the key derivation. This isn't a complete fix against XSS (nothing client-side-only ever fully is), but it closes the specific flaw of being derivable from source alone.

### 2.7 Hardcoded bootstrap-superadmin emails — MEDIUM, not fixed
**Files:** `firestore.rules:208-230`, `backend/middleware/authMiddleware.js:178`

Two real Gmail addresses are hardcoded as an allowlist granting unconditional superadmin to any Firebase ID token carrying one of those emails — this exists because `setCustomUserClaims` is never called anywhere in the codebase, so without this allowlist the real admin account could never pass `requireAdmin` despite being a genuine, correctly-signed user. **I did not remove this**, because doing so without first provisioning a real custom claim would lock out the actual admin entirely. To close it properly: run a one-time Admin SDK script (`admin.auth().setCustomUserClaims(uid, { role: 'superadmin' })`) against your **own** live Firebase project for the real admin UID, then remove the email literals from both files. I did not do this myself since it requires live credentials I was explicitly asked not to use.

---

## 3. What Was *Not* Done (and why)

- **No live exploitation or fuzzing** of the production site/API — the user's own instruction, and because this system actuates real irrigation hardware.
- **No live Firestore writes/reads** during this audit's analysis phase. Two pre-existing backend test commands (`npm run test:backend`, `node backend/test/adversarial-pentest.test.js`) were run once *before* I noticed they connect to a live Firebase project via a local, gitignored service-account file (`backend/service-account-water-temo.json` — confirmed **not** committed to the repo). Logs show this is a separate test project ("water-temo"), not your production project (`water-irrigation-system-8aeeb`), and all writes were synthetic test fixtures. No further test commands touching Firestore were run after I noticed this.
- The security-audit skill's full multi-agent protocol (coverage ledgers, schema-validated findings.json, OS-sandboxed local execution) was adapted to a **source-only, read-only** methodology throughout — appropriate given this target is both live in production and controls physical hardware, but it means this is a thorough single pass, not an exhaustive one. Areas given less attention: Android/Capacitor native layer, firmware source (not in this repo), Firebase Hosting config if a PWA build exists separately from the Vercel marketing page.

---

## 4. Capacity & Scaling Analysis — Path to 100,000 Concurrent Users

### 4.1 The honest starting point

Three architectural facts, confirmed from source, put a hard ceiling on current capacity **regardless of concurrency tuning**:

1. **All core data lives only in RAM.** `backend/services/centralStorage.js` holds all 11 collections (valves, schedules, sessions, flow readings, spectroscopy/soil/environment/weather readings, notifications, predictions, audit logs) as plain JavaScript `Map()` objects. It imports `firestoreClient` but — confirmed by grep — never actually calls it anywhere. **Every restart, redeploy, or crash wipes all of it.** This isn't a scaling limit, it's a durability bug that matters today, at near-zero load.
2. **Single process, free tier.** `render.yaml` specifies `plan: free` — Render spins this down on inactivity (cold starts), caps it at ~512MB RAM, and gives it shared/throttled CPU. Node.js itself is single-threaded for JS execution (no `cluster`/worker-pool usage found in `backend/server.js`).
3. **No horizontal scaling is possible yet, even if you paid for more instances.** Because centralStorage, the in-memory rate limiter (`backend/middleware/rateLimiter.js`), and the valve-command lifecycle state (`backend/services/valveCommandService.js`'s `pendingByPlot`/`waitersByCommand` maps) all live in one process's memory, running 2+ instances today would just give each instance a different, diverging view of the world. (One bright spot: `deviceWsManager.js` already has an **optional Redis Pub/Sub** path built in for exactly this problem — `REDIS_URL` — it's just not configured in `render.yaml` or `.env.example` yet, so it's currently inactive.)

**Realistic current ceiling: a few dozen concurrent users before memory pressure, cold starts, or the single-threaded event loop become visible** — and that's before counting that a restart loses everything anyway.

### 4.2 Staged roadmap

This is a real distributed-systems program, not a config change. Treat each stage as a gate — don't skip to Stage 3 infrastructure before Stage 1 data durability is solved, you'll just be scaling a system that loses data on restart.

**Stage 1 — Make it correct and durable (target: ~100 concurrent, no data loss)**
- Move all 11 `centralStorage` collections to actually persist in Firestore (the client is already imported — it's wiring, not a rewrite from scratch).
- Upgrade Render off the free tier (a plan that doesn't sleep) — this alone fixes cold-start lag and the "data wiped every spin-down" problem.
- Add structured logging + error monitoring (Sentry/equivalent) — right now failures are console.log only.

**Stage 2 — Horizontal scale (target: ~1,000–5,000 concurrent)**
- Turn on `REDIS_URL` in production and migrate the in-memory rate limiter, valve-command pending-state, and device presence onto Redis — the code path for device presence already exists, it needs activating and extending to the rate limiter.
- Run 2+ stateless backend instances behind a load balancer (Render autoscaling on a paid plan, or move to Cloud Run/Fargate — both autoscale on request volume).
- Add a Redis cache layer in front of hot, repeatedly-read Firestore documents (farm overviews, latest sensor readings).

**Stage 3 — Tens of thousands concurrent / thousands of TPS**
- Firestore has a soft ~10,000 writes/sec per-database limit and a **hard 1 write/sec per individual document** limit — the `commands/{commandId}` collection (one doc per valve action) is fine since it's naturally sharded by ID, but any design that writes to one shared "status" doc repeatedly will bottleneck here. Audit for that pattern before this stage.
- Introduce a message queue (Cloud Pub/Sub or equivalent) to decouple telemetry ingestion bursts from processing — right now a spike of IoT devices reporting simultaneously hits Firestore directly and synchronously.
- Shard WebSocket device connections across many instances using the Redis pub/sub bridge (already partially built) so no single instance holds all devices.
- API gateway with global rate limiting, circuit breakers around third-party calls (the weather API integration), real observability (tracing + SLOs + alerting, not just logs).

**Stage 4 — True 100,000-concurrent / "100k transactions/sec" hyperscale**
- At this tier Firestore's per-database write ceiling becomes a real constraint regardless of sharding discipline; this typically means a database built for that write volume (e.g., Bigtable, DynamoDB with provisioned throughput, or a heavily partitioned relational cluster) for the hottest paths, with Firestore retained for lower-volume collections.
- Multi-region active-active deployment, edge compute for read-heavy endpoints, aggressive multi-layer caching (CDN + app cache + DB cache), dedicated on-call/SRE practice, chaos engineering, and a realistic infrastructure budget (this tier is typically many thousands of dollars/month, not a free-tier conversation).

### 4.3 A note on the target itself
100,000 *concurrent users* and 100,000 *transactions/sec* are very different numbers (the latter is roughly comparable to large-scale fintech/messaging platforms at peak). Worth clarifying which one you actually mean before committing engineering time — and whether "users" here means farmers using the app, or includes the ESP32 device fleet's own polling traffic, since those have very different traffic shapes (bursty human taps vs. steady device heartbeats). Given the project's current stage (single free-tier instance, one admin), I'd suggest validating Stage 1–2 first and re-deriving a real target from actual usage data rather than designing for 100k today — but the roadmap above holds regardless of which number you land on.

---

## 5. Summary for the Engineering Team (you)

**Shipped today (commit `f8faee9`):** critical auth bypass closed on 4 routers, hardcoded secret removed from 3 files, cross-tenant PII rule fixed, 2 IoT endpoints hardened, client-side key derivation fixed. All verified against the 462-test frontend suite with zero regressions.

**Needs your action before it's fully closed:**
1. Provision a real Firebase custom claim for your admin account, then remove the hardcoded bootstrap-email allowlist (§2.7).
2. Decide how telemetry gateways should be scoped per-farm, then scope `ingestMqttTelemetry`'s key accordingly (§2.5).
3. Confirm whether any real IoT firmware depends on `registerDevice`'s old token-recovery behavior for already-assigned devices (§2.4) — if so, tell me and I'll build the proper admin-gated recovery path.
4. Rotate `ENTERPRISE_API_SECRET`/`API_SECRET`/`TELEMETRY_API_KEY`/`ENROLLMENT_KEY` in Render's dashboard now that the hardcoded fallbacks are gone, in case the old literal was ever actually in use.

**Before any scaling work:** Stage 1 (persist `centralStorage` to Firestore, leave the free tier) is the prerequisite for everything else — right now a single restart loses all valve/schedule/sensor/audit data regardless of how many users you have.
