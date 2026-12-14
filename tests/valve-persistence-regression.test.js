/**
 * Regression Tests: Mobile Valve Persistence, Reopen Cold-Boot Recovery & Phantom Data Elimination
 */
import { setupHeadlessDOM } from './headless-dom.js';
import { describe, it, expect } from './framework.js';
import { createIrrigationManagementView } from '../src/components/dashboards/IrrigationManagementView.js';
import { createAuthScreen } from '../src/components/AuthScreen.js';
import { createFieldOverviewDashboard } from '../src/components/dashboards/FieldOverviewDashboard.js';
import { createAIIntelligenceView } from '../src/components/dashboards/AIIntelligenceView.js';
import { createUsageAnalyticsView } from '../src/components/UsageAnalyticsView.js';
import { createNativeMobileAppView } from '../src/components/NativeMobileAppView.js';
import { irrigationControllerAdapter, VALVE_STATES } from '../src/hardware/irrigationControllerAdapter.js';
import { firestoreService } from '../src/firebase/firestoreService.js';
import { mockFirestore } from '../src/firebase/mockFirestore.js';
import { authService } from '../src/firebase/authService.js';

function flushMicrotasks(ms = 20) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function registerValvePersistenceRegressionTests() {
  describe('Mobile Valve Persistence & Wrong/Phantom Data Regression Suite', () => {
    it('creates a single-ID valve in IrrigationManagementView and keeps it visible across a cold app restart', async () => {
      setupHeadlessDOM();
      const prevFarm = firestoreService.currentFarmId;
      const prevUseLive = firestoreService.useLive;
      const testFarm = 'farm-regression-cold-boot';

      try {
        firestoreService.useLive = false;
        firestoreService.currentFarmId = testFarm;
        mockFirestore.setActiveFarm(testFarm);
        mockFirestore.farmsData[testFarm] = { plots: {}, crops: {}, telemetry: {}, irrigationLogs: [], alerts: {} };
        mockFirestore.saveData(testFarm);
        irrigationControllerAdapter.clearValves();
        irrigationControllerAdapter.setMinOpenValves(0);

        const view = createIrrigationManagementView({ plots: [], onActuateValve: () => {} });
        document.body.appendChild(view);

        view.querySelector('#btn-add-valve')?.click();
        const nameInput = view.querySelector('#new-valve-name');
        const gateInput = view.querySelector('#new-valve-gate');
        const flowInput = view.querySelector('#new-valve-flow');

        expect(nameInput).toBeTruthy();
        nameInput.value = 'Mango Orchard Drip';
        gateInput.value = 'G9';
        flowInput.value = '620';

        view.querySelector('#confirm-add-valve')?.click();
        await flushMicrotasks(30);

        const adapterValves = irrigationControllerAdapter.getAllValves();
        expect(adapterValves.length).toBe(1);
        expect(adapterValves[0].name).toBe('Mango Orchard Drip');
        expect(adapterValves[0].gateIdentifier).toBe('G9');
        expect(adapterValves[0].nominalFlowRateLph).toBe(620);
        expect(adapterValves[0].state).toBe(VALVE_STATES.CLOSED);

        const storedPlots = mockFirestore.getPlots(testFarm);
        expect(storedPlots.length).toBe(1);
        expect(storedPlots[0].id).toBe(adapterValves[0].id);
        expect(storedPlots[0].crop).toBe(null);
        expect(storedPlots[0].stage).toBe(null);
        expect(Array.isArray(storedPlots[0].soilSensors)).toBe(true);
        expect(storedPlots[0].soilSensors.length).toBe(0);
        expect(storedPlots[0].valve.name).toBe('Mango Orchard Drip');

        // Simulate app process termination & cold restart (wipe RAM caches, preserve localStorage)
        mockFirestore.farmsData = {};
        irrigationControllerAdapter.clearValves();

        const reloadedPlots = mockFirestore.getPlots(testFarm);
        expect(reloadedPlots.length).toBe(1);
        expect(reloadedPlots[0].name).toBe('Mango Orchard Drip');

        irrigationControllerAdapter.reconcileValvesFromPlots(reloadedPlots);
        const reopenedView = createIrrigationManagementView({ plots: reloadedPlots, onActuateValve: () => {} });
        const renderedText = reopenedView.textContent;

        expect(renderedText.includes('Mango Orchard Drip')).toBe(true);
        expect(renderedText.includes('G9')).toBe(true);
        expect(renderedText.includes('Potato Crop')).toBe(false);
        expect(renderedText.includes('null')).toBe(false);
      } finally {
        localStorage.removeItem(`agrispectra_offline_db_${testFarm}`);
        localStorage.removeItem(`agrispectra_offline_plot_queue_${testFarm}`);
        delete mockFirestore.farmsData[testFarm];
        irrigationControllerAdapter.clearValves();
        firestoreService.useLive = prevUseLive;
        firestoreService.currentFarmId = prevFarm;
        mockFirestore.setActiveFarm(prevFarm || 'farm-valley-1');
      }
    });

    it('protects unsynced offline created valves from empty remote snapshots and prevents resurrecting deleted valves', () => {
      const prevFarm = firestoreService.currentFarmId;
      const testFarm = 'farm-regression-outbox';

      try {
        firestoreService.currentFarmId = testFarm;
        mockFirestore.setActiveFarm(testFarm);
        mockFirestore.farmsData[testFarm] = { plots: {}, crops: {}, telemetry: {}, irrigationLogs: [], alerts: {} };

        const created = mockFirestore.createPlot({
          id: 'plot-unsynced-1',
          name: 'East Ridge Valve',
          plotNumber: 1,
          crop: null,
          stage: null,
          soilSensors: [],
          valve: { id: 'G1', name: 'East Ridge Valve', state: 'CLOSED', flowRate: 500, timerEnd: null }
        }, testFarm);

        // Queue CREATE mutation so empty remote snapshot cannot wipe the newly created valve
        firestoreService._enqueuePendingPlotMutation(testFarm, 'CREATE', created.id, created);
        const afterEmptySnapWithOutbox = firestoreService._reconcileRemoteAndLocalPlots(testFarm, {});
        expect(afterEmptySnapWithOutbox.length).toBe(1);
        expect(afterEmptySnapWithOutbox[0].id).toBe('plot-unsynced-1');

        // Once synced (removed from CREATE outbox), remote deletion (empty snapshot) deletes cleanly
        firestoreService._clearPendingPlotMutation(testFarm, created.id);
        const afterRemoteDelete = firestoreService._reconcileRemoteAndLocalPlots(testFarm, {});
        expect(afterRemoteDelete.length).toBe(0);

        // Queue DELETE mutation so a stale remote snapshot never resurrects the deleted valve
        firestoreService._enqueuePendingPlotMutation(testFarm, 'DELETE', 'plot-deleted-1', null);
        const withStaleRemote = firestoreService._reconcileRemoteAndLocalPlots(testFarm, {
          'plot-deleted-1': { id: 'plot-deleted-1', plotNumber: 2, name: 'Ghost Valve', valve: { id: 'G2', state: 'CLOSED', flowRate: 450 } },
          'plot-valid-2': { id: 'plot-valid-2', plotNumber: 3, name: 'Real Valve', valve: { id: 'G3', state: 'CLOSED', flowRate: 450 } }
        });
        expect(withStaleRemote.length).toBe(1);
        expect(withStaleRemote[0].id).toBe('plot-valid-2');
      } finally {
        localStorage.removeItem(`agrispectra_offline_db_${testFarm}`);
        localStorage.removeItem(`agrispectra_offline_plot_queue_${testFarm}`);
        delete mockFirestore.farmsData[testFarm];
        firestoreService.currentFarmId = prevFarm;
        mockFirestore.setActiveFarm(prevFarm || 'farm-valley-1');
      }
    });

    it('updates cached NativeMobileAppView screens via updateData and renders valve-only zones without wrong crop/sensor strings', () => {
      setupHeadlessDOM();
      irrigationControllerAdapter.clearValves();
      irrigationControllerAdapter.setMinOpenValves(0);

      const appView = createNativeMobileAppView({
        plots: [],
        initialTab: 'irrigation',
        currentUser: { uid: 'test-farmer-1', role: 'Farm Owner', farmId: 'farm-regression-ui' }
      });

      const createdPlot = {
        id: 'plot-ui-1',
        name: 'Citrus Block A Valve',
        plotNumber: 1,
        crop: null,
        stage: null,
        soilSensors: [],
        targetVwcMin: 20,
        targetVwcMax: 35,
        totalLitersDelivered: 0,
        valve: { id: 'G4', name: 'Citrus Block A Valve', state: 'CLOSED', flowRate: 510, timerEnd: null }
      };

      irrigationControllerAdapter.reconcileValvesFromPlots([createdPlot]);
      appView.updateData({ plots: [createdPlot], selectedPlotId: 'plot-ui-1' });

      const irrigationText = appView.textContent;
      expect(irrigationText.includes('Citrus Block A Valve')).toBe(true);
      expect(irrigationText.includes('G4')).toBe(true);
      expect(irrigationText.includes('null')).toBe(false);
      expect(irrigationText.includes('Potato Crop')).toBe(false);

      const overview = createFieldOverviewDashboard({
        plots: [createdPlot],
        selectedPlotId: 'plot-ui-1',
        telemetryMetrics: { mainlinePressureBar: 0, activeFlowLph: 0, consumedLitersToday: 0 }
      });
      const overviewText = overview.textContent;
      expect(Boolean(overview.querySelector('#home-temperature-card'))).toBe(true);
      expect(Boolean(overview.querySelector('#home-direct-controls'))).toBe(true);
      expect(overviewText.includes('null')).toBe(false);
      expect(overviewText.includes('Potato Crop')).toBe(false);
      expect(overviewText.includes('VALVE ON')).toBe(false);

      const aiView = createAIIntelligenceView({ plots: [createdPlot], latestScanAnalysis: null });
      const aiText = aiView.textContent;
      expect(aiText.includes('42.2%')).toBe(false);
      expect(aiText.includes('84 / 100')).toBe(false);
      expect(aiText.includes('1,845 L')).toBe(false);
      expect(aiText.includes('Zone 2 Tomato')).toBe(false);
      expect(aiText.includes('null')).toBe(false);

      const usageView = createUsageAnalyticsView({ plots: [createdPlot], telemetryMetrics: {} });
      const usageText = usageView.textContent;
      expect(usageText.includes('Citrus Block A Valve')).toBe(true);
      expect(usageText.includes('6 Sub-Parcels')).toBe(false);
      expect(usageText.includes('null')).toBe(false);

      irrigationControllerAdapter.clearValves();
    });

    it('deletes a valve cleanly from both IrrigationManagementView hardware state and persistent farm storage', async () => {
      setupHeadlessDOM();
      const prevConfirm = globalThis.confirm;
      const prevFarm = firestoreService.currentFarmId;
      const prevUseLive = firestoreService.useLive;
      const testFarm = 'farm-regression-delete';

      try {
        globalThis.confirm = () => true;
        firestoreService.useLive = false;
        firestoreService.currentFarmId = testFarm;
        mockFirestore.setActiveFarm(testFarm);
        mockFirestore.farmsData[testFarm] = { plots: {}, crops: {}, telemetry: {}, irrigationLogs: [], alerts: {} };

        const created = await firestoreService.createPlot({
          id: 'plot-to-delete-1',
          name: 'Temp Valve',
          plotNumber: 1,
          crop: null,
          stage: null,
          soilSensors: [],
          valve: { id: 'G7', name: 'Temp Valve', state: 'CLOSED', flowRate: 450, timerEnd: null }
        }, testFarm);

        irrigationControllerAdapter.reconcileValvesFromPlots([created]);
        expect(irrigationControllerAdapter.getAllValves().length).toBe(1);

        const view = createIrrigationManagementView({ plots: [created], onActuateValve: () => {} });
        const deleteBtn = view.querySelector('[data-delete-valve-id="plot-to-delete-1"]');
        expect(deleteBtn).toBeTruthy();
        deleteBtn.click();
        await flushMicrotasks(20);

        expect(irrigationControllerAdapter.getAllValves().length).toBe(0);
        expect(mockFirestore.getPlots(testFarm).length).toBe(0);
      } finally {
        globalThis.confirm = prevConfirm;
        localStorage.removeItem(`agrispectra_offline_db_${testFarm}`);
        localStorage.removeItem(`agrispectra_offline_plot_queue_${testFarm}`);
        delete mockFirestore.farmsData[testFarm];
        irrigationControllerAdapter.clearValves();
        firestoreService.useLive = prevUseLive;
        firestoreService.currentFarmId = prevFarm;
        mockFirestore.setActiveFarm(prevFarm || 'farm-valley-1');
      }
    });

    it('preserves offline/native fallback session metadata without marking Firebase Web Auth active', () => {
      const prevUser = authService.currentUser;
      const prevOffline = authService.isOfflineSession;
      const prevRaw = typeof localStorage !== 'undefined' ? localStorage.getItem('agrispectra_auth_session') : null;

      try {
        const offlineUser = {
          uid: 'farmer-offline-99',
          email: 'farmer99@agrispectra.local',
          displayName: 'Field Operator',
          role: 'Farm Owner',
          farmId: 'farm-farmer-99',
          isOffline: true,
          hasFirebaseAuth: false
        };
        authService._saveCachedSession(offlineUser);
        authService.currentUser = null;
        authService.isOfflineSession = false;

        authService._loadCachedSession();
        expect(authService.currentUser).toBeTruthy();
        expect(authService.currentUser.farmId).toBe('farm-farmer-99');
        expect(authService.currentUser.hasFirebaseAuth).toBe(false);
        expect(authService.isOfflineSession).toBe(true);
      } finally {
        if (prevRaw !== null) {
          localStorage.setItem('agrispectra_auth_session', prevRaw);
        } else {
          localStorage.removeItem('agrispectra_auth_session');
        }
        authService.currentUser = prevUser;
        authService.isOfflineSession = prevOffline;
      }
    });

    it('persists SettingsView profile & farm edits without reverting UI state and propagates to header', async () => {
      setupHeadlessDOM();
      const prevUser = authService.currentUser;
      const prevProfile = authService.currentUserProfile;
      const prevUseLive = firestoreService.useLive;
      const prevFarm = firestoreService.currentFarmId;
      const initialUser = {
        uid: 'u-settings-1',
        email: 'farmer1@testfarm.org',
        displayName: 'Old Farmer',
        role: 'Farmer',
        farmId: 'farm_u-settings-1',
        farmName: 'Old Farm Name'
      };

      try {
        firestoreService.useLive = false;
        authService.currentUser = { ...initialUser };
        authService.currentUserProfile = { ...initialUser };
        mockFirestore.farmsData['farm_u-settings-1'] = { plots: {}, crops: {}, telemetry: {}, irrigationLogs: [], alerts: {} };

        const appView = createNativeMobileAppView({
          initialTab: 'settings',
          currentUser: { ...initialUser },
          plots: []
        });
        document.body.appendChild(appView);

        const nameInput = appView.querySelector('#profile-name-input');
        const farmInput = appView.querySelector('#profile-farm-input');
        expect(nameInput.value).toBe('Old Farmer');
        expect(farmInput.value).toBe('Old Farm Name');

        nameInput.value = 'Ramesh Kumar';
        farmInput.value = 'Kaveri Drip Block';
        appView.querySelector('#save-profile-btn')?.click();
        await flushMicrotasks(30);

        expect(appView.querySelector('#profile-name-input')?.value).toBe('Ramesh Kumar');
        expect(appView.querySelector('#profile-farm-input')?.value).toBe('Kaveri Drip Block');
        expect(authService.getCurrentUser()?.displayName).toBe('Ramesh Kumar');
        expect(authService.getCurrentUser()?.farmName).toBe('Kaveri Drip Block');

        appView.updateData({ currentUser: authService.getCurrentUser() });
        expect(appView.textContent.includes('Ramesh Kumar')).toBe(true);
      } finally {
        localStorage.removeItem('agrispectra_auth_user');
        localStorage.removeItem('agrispectra_offline_profile');
        localStorage.removeItem('agrispectra_offline_db_farm_u-settings-1');
        delete mockFirestore.farmsData['farm_u-settings-1'];
        authService.currentUser = prevUser;
        authService.currentUserProfile = prevProfile;
        firestoreService.useLive = prevUseLive;
        firestoreService.currentFarmId = prevFarm;
      }
    });

    it('renames an existing valve cleanly in IrrigationManagementView and tags plots with farmId', async () => {
      setupHeadlessDOM();
      const prevFarm = firestoreService.currentFarmId;
      const prevUseLive = firestoreService.useLive;
      const testFarm = 'farm-regression-rename';

      try {
        firestoreService.useLive = false;
        firestoreService.currentFarmId = testFarm;
        mockFirestore.setActiveFarm(testFarm);
        mockFirestore.farmsData[testFarm] = { plots: {}, crops: {}, telemetry: {}, irrigationLogs: [], alerts: {} };
        irrigationControllerAdapter.clearValves();

        const created = await firestoreService.createPlot({
          id: 'plot-rename-1',
          name: 'Original Valve',
          plotNumber: 1,
          crop: null,
          stage: null,
          soilSensors: [],
          valve: { id: 'G5', name: 'Original Valve', state: 'CLOSED', flowRate: 450, timerEnd: null }
        }, testFarm);

        expect(created.farmId).toBe(testFarm);
        irrigationControllerAdapter.reconcileValvesFromPlots([created]);

        const view = createIrrigationManagementView({ plots: [created], onActuateValve: () => {} });
        document.body.appendChild(view);

        view.querySelector('[data-edit-valve-id="plot-rename-1"]')?.click();
        const editName = view.querySelector('#edit-valve-name');
        const editGate = view.querySelector('#edit-valve-gate');
        const editFlow = view.querySelector('#edit-valve-flow');
        expect(editName).toBeTruthy();

        editName.value = 'North Drip Gate';
        editGate.value = 'G12';
        editFlow.value = '720';
        view.querySelector('#confirm-edit-valve')?.click();
        await flushMicrotasks(30);

        const stored = mockFirestore.getPlots(testFarm);
        expect(stored.length).toBe(1);
        expect(stored[0].farmId).toBe(testFarm);
        expect(stored[0].name).toBe('North Drip Gate');
        expect(stored[0].valve.id).toBe('G12');
        expect(stored[0].valve.name).toBe('North Drip Gate');
        expect(stored[0].valve.flowRate).toBe(720);
        expect(view.textContent.includes('North Drip Gate')).toBe(true);
      } finally {
        localStorage.removeItem(`agrispectra_offline_db_${testFarm}`);
        localStorage.removeItem(`agrispectra_offline_plot_queue_${testFarm}`);
        delete mockFirestore.farmsData[testFarm];
        irrigationControllerAdapter.clearValves();
        firestoreService.useLive = prevUseLive;
        firestoreService.currentFarmId = prevFarm;
        mockFirestore.setActiveFarm(prevFarm || 'farm-valley-1');
      }
    });

    it('recovers AuthScreen UI from Authorizing state cleanly if Google Sign-In fails or cancels', async () => {
      setupHeadlessDOM();
      const origSignInWithGoogle = authService.signInWithGoogle.bind(authService);

      try {
        authService.signInWithGoogle = async () => {
          throw new Error('Google Sign-In was cancelled.');
        };

        const screen = createAuthScreen({ onAuthSuccess: () => {} });
        document.body.appendChild(screen);

        screen.querySelector('#btn-google-auth')?.click();
        await flushMicrotasks(20);

        const submitBtn = screen.querySelector('#portal-submit-btn');
        expect(submitBtn?.textContent?.includes('Authorizing...')).toBe(false);
        expect(screen.textContent.includes('Google Sign-In was cancelled.')).toBe(true);
      } finally {
        authService.signInWithGoogle = origSignInWithGoogle;
      }
    });
  });
}
