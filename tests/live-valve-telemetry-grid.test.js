/**
 * Live Valve Telemetry Grid Test Suite
 * Verifies the six-zone grid renders valve state and readings from plot data,
 * then updates in place from WebSocket bridge events (valve_ack,
 * device_event, device_telemetry) via the live telemetry store.
 */

import { describe, it, expect } from './framework.js';
import { setupHeadlessDOM } from './headless-dom.js';

setupHeadlessDOM();

import {
  createLiveValveTelemetryGrid,
  assignPlotsToZones,
  resolveZoneView,
  ZONE_COUNT
} from '../src/components/LiveValveTelemetryGrid.js';
import { LiveValveTelemetryStore, STREAM_STATUS } from '../src/services/liveValveTelemetryStore.js';
import { createIrrigationManagementView } from '../src/components/dashboards/IrrigationManagementView.js';

function makePlots() {
  return [1, 2, 3, 4, 5, 6].map(n => ({
    id: `plot-${n}`,
    plotNumber: n,
    crop: `Crop ${n}`,
    soilSensors: [{ depthCm: 10, vwc: 20 + n }, { depthCm: 20, vwc: 22 + n }],
    valve: { id: `G${n}`, state: n === 2 ? 'OPEN' : 'CLOSED', pressureBar: 1.8 }
  }));
}

function zoneCell(grid, zone) {
  return grid.querySelector(`[data-zone="${zone}"]`);
}

export function registerLiveValveTelemetryGridTests() {
  describe('Live Valve Telemetry Grid - Six-Zone Layout', () => {
    it('always lays out six zone slots, placing plots by plotNumber', () => {
      const slots = assignPlotsToZones([
        { id: 'a', plotNumber: 4 },
        { id: 'b', plotNumber: 1 },
        { id: 'c' }
      ]);
      expect(slots.length).toBe(ZONE_COUNT);
      expect(slots[0].id).toBe('b');
      expect(slots[3].id).toBe('a');
      expect(slots[1].id).toBe('c');
      expect(slots[5]).toBeNull();
    });

    it('renders six cells with valve state and baseline readings from plots', () => {
      const store = new LiveValveTelemetryStore();
      const grid = createLiveValveTelemetryGrid({ plots: makePlots(), store });
      for (let z = 1; z <= 6; z++) {
        expect(Boolean(zoneCell(grid, z))).toBe(true);
      }
      expect(zoneCell(grid, 2).getAttribute('data-zone-state')).toBe('open');
      expect(zoneCell(grid, 1).getAttribute('data-zone-state')).toBe('closed');
      // Average of 21 and 23
      expect(zoneCell(grid, 1).textContent).toContain('22.0');
      expect(grid.textContent).toContain('1 of 6 valves open');
    });

    it('marks unconfigured zones when fewer than six plots exist', () => {
      const store = new LiveValveTelemetryStore();
      const grid = createLiveValveTelemetryGrid({ plots: makePlots().slice(0, 4), store });
      expect(zoneCell(grid, 5).getAttribute('data-zone-state')).toBe('unassigned');
      expect(zoneCell(grid, 6).getAttribute('data-zone-state')).toBe('unassigned');
    });
  });

  describe('Live Valve Telemetry Grid - WebSocket Bridge Updates', () => {
    it('applies device_telemetry readings to the matching zone', () => {
      const store = new LiveValveTelemetryStore();
      const grid = createLiveValveTelemetryGrid({ plots: makePlots(), store });
      store.ingest('device_telemetry', {
        deviceId: 'ESP32_003',
        plotId: 'plot-3',
        telemetry: { flowLph: 432, pressureBar: 2.05, soilMoisture: 27.5, batteryV: 12.4, rssi: -71 },
        ts: new Date().toISOString()
      });
      const text = zoneCell(grid, 3).textContent;
      expect(text).toContain('432');
      expect(text).toContain('2.05');
      expect(text).toContain('27.5');
      expect(text).toContain('12.4');
      expect(text).toContain('-71');
      expect(text).toContain('Online');
    });

    it('shows Opening while a command is pending, then Open once confirmed', () => {
      const store = new LiveValveTelemetryStore();
      const grid = createLiveValveTelemetryGrid({ plots: makePlots(), store });
      store.ingest('valve_ack', { plotId: 'plot-1', state: 'CLOSED', desiredState: 'OPEN', executionStatus: 'PENDING' });
      expect(zoneCell(grid, 1).getAttribute('data-zone-state')).toBe('opening');
      store.ingest('valve_ack', { plotId: 'plot-1', state: 'OPEN', desiredState: 'OPEN', executionStatus: 'CONFIRMED' });
      expect(zoneCell(grid, 1).getAttribute('data-zone-state')).toBe('open');
      expect(grid.textContent).toContain('2 of 6 valves open');
    });

    it('shows a fault with the error on ACK timeout', () => {
      const store = new LiveValveTelemetryStore();
      const grid = createLiveValveTelemetryGrid({ plots: makePlots(), store });
      store.ingest('valve_ack', { plotId: 'plot-4', state: 'CLOSED', desiredState: 'OPEN', executionStatus: 'TIMEOUT', error: 'ESP32 WebSocket ACK timed out' });
      expect(zoneCell(grid, 4).getAttribute('data-zone-state')).toBe('fault');
      expect(zoneCell(grid, 4).textContent).toContain('ACK timed out');
    });

    it('flags overpressure above 3.2 bar', () => {
      const store = new LiveValveTelemetryStore();
      const grid = createLiveValveTelemetryGrid({ plots: makePlots(), store });
      store.ingest('device_telemetry', { plotId: 'plot-5', telemetry: { pressureBar: 3.4 } });
      expect(zoneCell(grid, 5).textContent).toContain('Line pressure above 3.2 bar');
      expect(resolveZoneView(makePlots()[4], store.getZone('plot-5')).overpressure).toBe(true);
    });

    it('reflects controller offline events', () => {
      const store = new LiveValveTelemetryStore();
      const grid = createLiveValveTelemetryGrid({ plots: makePlots(), store });
      store.ingest('device_event', { plotId: 'plot-6', deviceId: 'ESP32_006', online: false, action: 'OFFLINE' });
      expect(zoneCell(grid, 6).textContent).toContain('Offline');
    });

    it('ignores events for plots outside the grid and events without a plotId', () => {
      const store = new LiveValveTelemetryStore();
      expect(store.ingest('device_telemetry', { telemetry: { flowLph: 10 } })).toBe(false);
      expect(store.ingest('audit_event', { plotId: 'plot-1' })).toBe(false);
      const grid = createLiveValveTelemetryGrid({ plots: makePlots(), store });
      store.ingest('device_telemetry', { plotId: 'plot-99', telemetry: { flowLph: 999 } });
      expect(grid.textContent.includes('999')).toBe(false);
    });

    it('shows the live feed connection status', () => {
      const store = new LiveValveTelemetryStore();
      const grid = createLiveValveTelemetryGrid({ plots: makePlots(), store });
      expect(grid.textContent).toContain('Not connected');
      store.setStreamStatus(STREAM_STATUS.LIVE);
      expect(grid.querySelector('[data-stream-status]').getAttribute('data-stream-status')).toBe('live');
      store.setStreamStatus(STREAM_STATUS.RECONNECTING);
      expect(grid.textContent).toContain('Reconnecting');
    });

    it('stops updating after destroy()', () => {
      const store = new LiveValveTelemetryStore();
      const grid = createLiveValveTelemetryGrid({ plots: makePlots(), store });
      grid.destroy();
      store.ingest('device_telemetry', { plotId: 'plot-1', telemetry: { flowLph: 777 } });
      expect(grid.textContent.includes('777')).toBe(false);
    });
  });

  describe('Live Valve Telemetry Grid - Irrigation Screen Integration', () => {
    it('is mounted on the irrigation screen and survives a re-render', () => {
      const view = createIrrigationManagementView({ plots: makePlots() });
      expect(Boolean(view.querySelector('[data-testid="live-valve-telemetry-grid"]'))).toBe(true);
      view.updatePlots(makePlots().slice(0, 5));
      const grid = view.querySelector('[data-testid="live-valve-telemetry-grid"]');
      expect(Boolean(grid)).toBe(true);
      expect(grid.querySelector('[data-zone="6"]').getAttribute('data-zone-state')).toBe('unassigned');
      view.destroy();
    });
  });
}
