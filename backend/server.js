/**
 * AgriSpectra Enterprise Management Backend Server
 * High-performance Node.js / Express microservice for managing users,
 * real-time multi-tenant agricultural parcels, bi-stable latching solenoids,
 * edge IoT sensor telemetry, and executive entrepreneur dashboards.
 */

import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import healthRoutes from './routes/healthRoutes.js';
import adminRoutes from './routes/adminRoutes.js';
import telemetryRoutes from './routes/telemetryRoutes.js';
import irrigationRoutes from './routes/irrigationRoutes.js';
import soilRoutes, { soilTelemetryRouter } from './routes/soilRoutes.js';
import spectroRoutes from './routes/spectroRoutes.js';
import environmentRoutes from './routes/environmentRoutes.js';
import aiRoutes from './routes/aiRoutes.js';
import authRoutes from './routes/authRoutes.js';
import platformRoutes from './routes/platformRoutes.js';
import valveDeviceRoutes from './routes/valveDeviceRoutes.js';
import remoteConfigRoutes from './routes/remoteConfigRoutes.js';
import { remoteConfigService } from './services/remoteConfig/remoteConfigService.js';
import { adminCredentials } from './services/adminCredentials.js';
import { authLimiter, standardApiLimiter } from './middleware/rateLimiter.js';
import http from 'http';
import { firestoreClient } from './services/firestoreClient.js';
import { enterpriseStore } from './services/enterpriseStore.js';
import { centralStorage } from './services/centralStorage.js';
import { scheduleRunner } from './services/scheduleRunner.js';
import { schemaManager } from './services/schemaManager.js';
import { deviceWsManager } from './services/deviceWsManager.js';
import { adminConsoleService } from './services/adminConsoleService.js';
import { resolveAuthenticatedUser } from './middleware/authMiddleware.js';

// Load environment variables (.env in backend or root)
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({ path: path.resolve(__dirname, '.env') });
dotenv.config({ path: path.resolve(__dirname, '../.env') });

const app = express();
const PORT = parseInt(process.env.PORT || process.env.BACKEND_PORT || "5050", 10);

// OWASP A05:2021 Security Misconfiguration - standard hardened HTTP response
// headers (HSTS, X-Content-Type-Options, X-Frame-Options, CSP, no X-Powered-By).
// Keep Helmet's secure defaults (including CSP and frame protection) rather
// than disabling them - this is a JSON API so a default CSP is harmless, and
// disabling it is itself flagged as an insecure configuration.
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));

// Hardened Security & CORS Middleware
const allowedOrigins = process.env.CORS_ORIGIN
  ? process.env.CORS_ORIGIN.split(',').map(s => s.trim())
  : [
      'http://localhost',
      'https://localhost',
      'http://localhost:5173',
      'http://localhost:5050',
      'http://localhost:3000',
      'http://localhost:4173',
      'http://127.0.0.1',
      'http://127.0.0.1:5173',
      'http://127.0.0.1:5050',
      'http://192.168.0.116',
      'http://192.168.0.116:5173',
      'http://192.168.0.116:5050',
      'capacitor://localhost',
      'ionic://localhost'
    ];

app.use(cors({
  origin: (origin, callback) => {
    // Allow non-browser clients (native mobile WebView, server-to-server IoT gateways, curl, testing)
    if (!origin) return callback(null, true);
    
    const isProduction = process.env.NODE_ENV === 'production';
    
    // Strict CORS: Reject wildcard origins in production mode
    if (isProduction && (allowedOrigins.includes('*') || origin === '*')) {
      return callback(new Error(`Wildcard CORS origin is forbidden in production`), false);
    }

    let isAllowed = (!isProduction && allowedOrigins.includes('*')) || allowedOrigins.includes(origin);
    
    if (!isAllowed) {
      try {
        const originUrl = new URL(origin);
        const host = originUrl.hostname;

        // Allow mobile Capacitor / Ionic apps
        if (originUrl.protocol === 'capacitor:' || originUrl.protocol === 'ionic:') {
          isAllowed = true;
        }
        // Allow localhost and loopback on any port
        else if (host === 'localhost' || host === '127.0.0.1' || host === '10.0.2.2') {
          isAllowed = true;
        }
        // Allow local LAN Wi-Fi / subnet devices (192.168.x.x, 10.x.x.x, 172.16-31.x.x)
        else if (
          host.startsWith('192.168.') ||
          host.startsWith('10.') ||
          (host.startsWith('172.') && parseInt(host.split('.')[1], 10) >= 16 && parseInt(host.split('.')[1], 10) <= 31)
        ) {
          isAllowed = true;
        }
        // Allow this project's own Vercel & Render deployments only - not
        // every tenant on either platform (OWASP A05: a bare .vercel.app /
        // .onrender.com suffix match would trust any other app hosted
        // there too).
        else if (
          host === 'agricultural-equipment-water-irriga.vercel.app' ||
          host === 'agricultural-equipment-water-irrigation.onrender.com'
        ) {
          isAllowed = true;
        }
        // Vercel preview deployments for this project follow
        // agricultural-equipment-water-irriga-<hash>-<team>.vercel.app
        else if (/^agricultural-equipment-water-irriga-[a-z0-9-]+\.vercel\.app$/.test(host)) {
          isAllowed = true;
        }
        // Allow the Firebase-Hosted marketing website & admin dashboard
        else if (
          host.endsWith('.web.app') ||
          host.endsWith('.firebaseapp.com')
        ) {
          isAllowed = true;
        }
      } catch {
        // Invalid origin URL format
      }
    }

    if (isAllowed) {
      return callback(null, true);
    }
    console.warn(`[CORS] Blocked origin: ${origin}`);
    return callback(new Error(`Origin ${origin} not permitted by CORS policy`), false);
  },
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-Enterprise-Secret', 'X-Farm-Id', 'x-telemetry-api-key', 'X-Enrollment-Key', 'X-Device-Api-Key'],
  credentials: true,
  // Let browsers cache the CORS preflight for 10 minutes. Every admin API
  // call sends an Authorization header, so without this each request paid
  // an extra OPTIONS round trip to the backend before the real GET.
  maxAge: 600
}));

// HTTP Defense Security Headers (OWASP MASVS-NETWORK / OWASP Top 10)
app.use((req, res, next) => {
  // Content Security Policy
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self' capacitor: https: http:; script-src 'self' 'unsafe-inline' https://apis.google.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: https: http: blob:; connect-src 'self' https://firestore.googleapis.com https://identitytoolkit.googleapis.com http://localhost:* ws://localhost:* wss://localhost:* http://127.0.0.1:* ws://127.0.0.1:* http://192.168.*:* http://10.0.2.2:* capacitor://* https://*.vercel.app wss://*.vercel.app https://*.onrender.com wss://*.onrender.com; object-src 'none'; frame-ancestors 'none'; base-uri 'self';"
  );
  // Strict Transport Security (HSTS)
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');
  // Content Type Sniffing Prevention
  res.setHeader('X-Content-Type-Options', 'nosniff');
  // Clickjacking Prevention
  res.setHeader('X-Frame-Options', 'DENY');
  // Legacy XSS Filter
  res.setHeader('X-XSS-Protection', '1; mode=block');
  // Referrer Policy
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  // Hardware Feature & Sensor Permissions Policy
  res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=(self)');
  // Cross-Origin Isolation & Popups for OAuth
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  next();
});

// Enforce 500kb request payload limit to defend against memory exhaustion DoS attacks
app.use(express.json({ limit: '500kb' }));

// Public APK download. The APK now lives on the Vercel marketing site
// (website/downloads/). Old links to this backend still get the latest build.
const PUBLIC_APK_URL = 'https://agricultural-equipment-water-irriga.vercel.app/downloads/agrispectra-flow-and-field.apk';
app.get('/downloads/agrispectra-flow-and-field.apk', (_req, res) => {
  res.redirect(302, PUBLIC_APK_URL);
});

// Optional static serving for local Super Admin Portal (/landing/admin.html + ES modules)
const websiteLandingDir = path.resolve(__dirname, '../website/landing');
const websiteIconsDir = path.resolve(__dirname, '../website/icons');
if (fs.existsSync(websiteLandingDir)) {
  app.get(['/landing/admin', '/landing/admin/'], standardApiLimiter, (_req, res) => {
    res.sendFile(path.join(websiteLandingDir, 'admin.html'));
  });
  app.use('/landing', express.static(websiteLandingDir, { extensions: ['html'], redirect: false }));
}
if (fs.existsSync(websiteIconsDir)) {
  app.use('/icons', express.static(websiteIconsDir));
}

// Request Logging Middleware
app.use((req, res, next) => {
  const start = Date.now();
  res.on('finish', () => {
    const duration = Date.now() - start;
    if (process.env.NODE_ENV !== 'test') {
      console.log(`[${new Date().toISOString()}] ${req.method} ${req.originalUrl} - ${res.statusCode} (${duration}ms)`);
    }
  });
  next();
});

// Root / Welcome Route
app.get('/', (req, res) => {
  res.status(200).json({
    name: "AgriSpectra Enterprise Backend Server",
    status: "ONLINE",
    version: "1.0.0",
    docs: "/api/health",
    portal: "/api/admin/metrics",
    architecture: "Enterprise Microservice / Cloud Firestore Reactive Sync"
  });
});

// Mount Routes
app.use('/api', healthRoutes);
app.use('/api/auth', authLimiter, authRoutes);
app.use('/api', adminRoutes);
app.use('/api', telemetryRoutes);
app.use('/api/irrigation', irrigationRoutes);
app.use('/api/soil', soilRoutes);
app.use('/api/telemetry/soil', soilTelemetryRouter);
app.use('/api/spectroscopy', spectroRoutes);
app.use('/api/spectral', spectroRoutes);
app.use('/api/environment', environmentRoutes);
app.use('/api/analytics', aiRoutes);
app.use('/api/ai', aiRoutes);
app.use('/api', platformRoutes);
app.use('/api', valveDeviceRoutes);
app.use('/api', remoteConfigRoutes);

// 404 Handler
app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: `Endpoint not found: ${req.method} ${req.originalUrl}`
  });
});

// Global Error Handler
app.use((err, req, res, next) => {
  console.error('[Enterprise Server Error]:', err.stack || err);
  const status = err.status || err.statusCode || 500;
  res.status(status).json({
    ok: false,
    success: false,
    error: err.message || 'Internal Server Error'
  });
});

// Start Server if run directly
let serverInstance = null;
export function attachWebSockets(httpServer) {
  if (!httpServer) return;
  httpServer.keepAliveTimeout = 65000;
  httpServer.headersTimeout = 66000;
  deviceWsManager.init(httpServer, {
    verifyClientToken: resolveAuthenticatedUser
  });
  adminConsoleService.initDeviceWsBridge();
}

const isMainModule = process.argv[1] && (
  process.argv[1] === __filename ||
  process.argv[1].endsWith('server.js')
);

if (isMainModule || process.env.START_SERVER === 'true') {
  (async () => {
    // 1. Verify Database and Auto-Create Missing Tables / Collections on Startup
    await schemaManager.ensureSchemaAndCollections();

    // 2. Sync ADMIN_USERNAME/ADMIN_PASSWORD into Firestore on every boot, so
    // changing them in Render's dashboard takes effect on the very next
    // redeploy rather than waiting for someone to attempt a login first.
    await adminCredentials.syncFromEnv().catch((err) => {
      console.warn(`[AdminCredentials] Startup sync failed: ${err.message}`);
    });

    // 3. Attach persistent WebSocket servers (/ws/device & /ws/client) directly to
    // the Express HTTP server - eliminates ESP32 HTTP polling without MQTT.
    const httpServer = http.createServer(app);
    attachWebSockets(httpServer);

    // 4. Start the irrigation schedule executor - polls Firestore every 30s
    // and fires real VALVE_COMMAND open/close actuations at configured times.
    scheduleRunner.start();

    // 5. Remote app configuration: promote scheduled config versions when
    // due and flush delivery/usage counters to Firestore once a minute.
    remoteConfigService.startBackgroundJobs();

    serverInstance = httpServer.listen(PORT, '0.0.0.0', () => {
      // Pre-compute the default Command Overview in the background so the
      // first admin page load after a cold start is served from cache.
      setTimeout(() => {
        adminConsoleService.getOverview({ window: '24h' }).catch((err) => {
          console.warn(`[AdminConsole] Overview pre-warm skipped: ${err.message}`);
        });
      }, 1000).unref?.();
      const token = firestoreClient.getAccessToken();
      const isLiveDb = Boolean(firestoreClient.adminDb || (token && token.startsWith('ya29.')) || token === 'firebase-admin-sdk-active');
      console.log("====================================================================");
      console.log("   AGRISPECTRA FLOW & FIELD - ENTERPRISE BACKEND SERVER            ");
      console.log("====================================================================");
      console.log(` > Server Listening Port:  http://0.0.0.0:${PORT}`);
      console.log(` > Health Endpoint:        /api/health`);
      console.log(` > Admin Metrics:          /api/admin/metrics`);
      console.log(` > User Authentication:    /api/auth/login | /api/auth/register`);
      console.log(` > Irrigation Control:     /api/irrigation/valves`);
      console.log(` > Soil 8-in-1 Telemetry:  /api/soil/scans`);
      console.log(` > NIR Spectroscopy:       /api/spectroscopy/scans`);
      console.log(` > Environment & Weather:  /api/environment/latest`);
      console.log(` > AI Closed-Loop Engine:  /api/ai/recommendations`);
      console.log(` > Emergency Killswitch:   /api/irrigation/emergency-stop`);
      console.log(` > Audit Trail:            /api/admin/audit-logs`);
      console.log(` > Telemetry Sync:         /api/telemetry/sync`);
      console.log(` > Schedule Executor:      active (irrigation_schedules checked every 30s)`);
      console.log(` > ESP32 Fleet Transport:  WSS /ws/device (${deviceWsManager.getConnectedDeviceIds().length} connected${deviceWsManager.redisEnabled ? ', Redis Pub/Sub active' : ''})`);
      console.log(` > Cloud Firestore DB:     ${firestoreClient.projectId} (${isLiveDb ? `LIVE CLOUD LINK - ${firestoreClient.authProvider}` : 'OFFLINE STORE'})`);
      console.log(` > Verified Tables:        farms, users, telemetry_logs, irrigation_logs, soil_scans, audit_logs`);
      console.log(` > Active Parcels:         ${centralStorage.getValves().length} Zones Managed`);
      console.log(` > Registered Users:       ${enterpriseStore.users.length} Enterprise Operators`);
      console.log("====================================================================");
    });
  })();
}

export { app, serverInstance };
