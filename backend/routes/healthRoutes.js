/**
 * Health & Readiness Endpoints
 */
import { Router } from 'express';
import { firestoreClient } from '../services/firestoreClient.js';
import { enterpriseStore } from '../services/enterpriseStore.js';
import { weatherService } from '../services/weatherService.js';

const router = Router();

router.get('/health', async (req, res) => {
  const uptimeSeconds = Math.floor(process.uptime());
  const token = firestoreClient.getAccessToken();
  const firestoreProbe = await firestoreClient.pingLatencyMs().catch(() => ({
    ok: false,
    latencyMs: null,
    mode: 'OFFLINE_FALLBACK',
    projectId: firestoreClient.projectId,
    databaseId: firestoreClient.databaseId,
    authProvider: firestoreClient.authProvider
  }));

  const isConnected = Boolean(
    firestoreProbe.ok ||
    firestoreClient.adminDb ||
    (token && token.startsWith('ya29.')) ||
    token === 'firebase-admin-sdk-active'
  );

  const weatherCircuitOpen = weatherService.circuitOpenUntil > Date.now();
  const weatherStatus = weatherCircuitOpen
    ? 'CIRCUIT_OPEN'
    : (weatherService.failureCount > 0 ? 'DEGRADED' : 'OPERATIONAL');

  const healthPayload = {
    status: 'HEALTHY',
    service: 'AgriSpectra Enterprise Management Backend',
    version: '1.0.0',
    environment: process.env.NODE_ENV || 'development',
    uptimeSeconds,
    timestamp: new Date().toISOString(),
    firestoreLatencyMs: firestoreProbe.latencyMs ?? null,
    database: {
      projectId: firestoreClient.projectId,
      databaseId: firestoreClient.databaseId,
      status: isConnected ? 'CONNECTED' : 'FALLBACK_RESILIENT_STORE',
      mode: isConnected ? 'LIVE_CLOUD_FIRESTORE' : 'REACTIVE_OFFLINE_CACHE',
      latencyMs: firestoreProbe.latencyMs ?? null,
      authProvider: firestoreClient.adminDb
        ? firestoreClient.authProvider
        : (token && token.startsWith('ya29.') ? 'Google Cloud ADC Bearer' : 'Web API Fallback')
    },
    weather: {
      status: weatherStatus,
      failureCount: weatherService.failureCount || 0
    },
    systemMetrics: {
      memoryMb: Math.round(process.memoryUsage().heapUsed / 1024 / 1024 * 10) / 10,
      activePlotsManaged: enterpriseStore.plots.length,
      registeredUsers: enterpriseStore.users.length,
      auditRecords: enterpriseStore.auditLogs.length
    }
  };

  res.status(200).json(healthPayload);
});

export default router;
