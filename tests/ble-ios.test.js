/**
 * iOS (CoreBluetooth) connection regression tests for the spectroscope.
 *
 * The mock below behaves like the iOS build of @capacitor-community/bluetooth-le:
 *  - every initialize() creates a new CBCentralManager ("generation"); a
 *    peripheral found by an older manager can no longer be connected;
 *  - connect() only works for peripherals the plugin learnt about in this app
 *    session through a scan or getDevices([uuid]);
 *  - device ids are UUIDs, never MAC addresses;
 *  - requestMtu / requestConnectionPriority / Android-only calls are unavailable.
 */

import { describe, it, expect } from './framework.js';
import { LeafClipBluetoothDevice, BLE_SERVICES } from '../src/hardware/webBluetoothLeafClip.js';
import { resetBleInit } from '../src/hardware/bleInitializer.js';
import { isIosDeviceId, looksLikeSpectroscope } from '../src/hardware/blePlatform.js';
import { getInitialBlePresets } from '../src/components/BluetoothDevicePickerModal.js';

const IPHONE_PERIPHERAL_ID = '5A1C7F0E-3B2D-4E6A-9C11-0D2E8B4F6A90';

function unavailable(name) {
  return async () => { throw new Error(`${name} is not available on iOS.`); };
}

function createIosBleMock({ advertisedName = 'AgriSpectra_475', uuids = [BLE_SERVICES.BLUENRG_SERVICE] } = {}) {
  const state = { generation: 0, known: new Map(), initializeCalls: 0, connectedId: null, getDevicesCalls: [] };
  const mock = {
    state,
    initialize: async () => { state.initializeCalls++; state.generation++; },
    isEnabled: async () => true,
    requestEnable: unavailable('requestEnable'),
    isLocationEnabled: unavailable('isLocationEnabled'),
    openLocationSettings: unavailable('openLocationSettings'),
    getBondedDevices: unavailable('getBondedDevices'),
    requestConnectionPriority: unavailable('requestConnectionPriority'),
    requestMtu: unavailable('requestMtu'),
    getConnectedDevices: async () => ({ devices: [] }),
    getDevices: async (ids) => {
      state.getDevicesCalls.push(ids);
      return ids.map((id) => {
        state.known.set(id, state.generation);
        return { deviceId: id, name: advertisedName };
      });
    },
    requestLEScan: async (_opts, cb) => {
      state.known.set(IPHONE_PERIPHERAL_ID, state.generation);
      setTimeout(() => cb({
        device: { deviceId: IPHONE_PERIPHERAL_ID, name: advertisedName },
        localName: advertisedName,
        rssi: -52,
        uuids
      }), 10);
    },
    stopLEScan: async () => {},
    connect: async (id) => {
      if (!state.known.has(id)) {
        throw new Error("Device not found. Call 'requestDevice', 'requestLEScan' or 'getDevices' first.");
      }
      if (state.known.get(id) !== state.generation) {
        throw new Error('Connection timeout.');
      }
      state.connectedId = id;
    },
    getServices: async () => ([{
      uuid: BLE_SERVICES.BLUENRG_SERVICE,
      characteristics: [
        { uuid: BLE_SERVICES.BLUENRG_TX_CHAR, properties: { notify: true } },
        { uuid: BLE_SERVICES.BLUENRG_RX_CHAR, properties: { write: true, writeWithoutResponse: true } }
      ]
    }]),
    startNotifications: async () => {},
    read: async () => new DataView(new Uint8Array([90]).buffer),
    disconnect: async () => { state.connectedId = null; }
  };
  return mock;
}

async function withIosPlatform(mock, fn) {
  const originalWindow = globalThis.window;
  globalThis.window = {
    ...(originalWindow || {}),
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => 'ios',
      Plugins: { BleClient: mock }
    }
  };
  resetBleInit();
  try {
    return await fn();
  } finally {
    resetBleInit();
    if (originalWindow) {
      globalThis.window = originalWindow;
      if (originalWindow.Capacitor) delete globalThis.window.Capacitor;
    } else {
      delete globalThis.window;
    }
  }
}

function stubPostConnectSync(device) {
  // Skip the firmware status/SD sync after connect; it waits on replies the mock never sends.
  device.readDeviceStatus = async () => ({});
  device.getSdCardStatus = async () => ({});
  device.listSdCardFiles = async () => [];
}

export function registerBleIosTests() {
  describe('Spectroscope BLE on iPhone (CoreBluetooth)', () => {
    it('recognises the spectroscope by name or chat-service UUID, and iOS UUID ids', () => {
      expect(looksLikeSpectroscope({ name: 'AgriSpectra_475' })).toBe(true);
      expect(looksLikeSpectroscope({ name: '', uuids: [BLE_SERVICES.BLUENRG_SERVICE] })).toBe(true);
      expect(looksLikeSpectroscope({ name: 'JBL Flip 5', uuids: [] })).toBe(false);
      expect(isIosDeviceId(IPHONE_PERIPHERAL_ID)).toBe(true);
      expect(isIosDeviceId('02:80:E1:00:00:AA')).toBe(false);
    });

    it('scans then connects without re-initialising the central manager in between', async () => {
      const mock = createIosBleMock();
      await withIosPlatform(mock, async () => {
        const device = new LeafClipBluetoothDevice();
        stubPostConnectSync(device);
        const found = await device.scanForDevices(60);
        const spectro = found.find((d) => d.deviceId === IPHONE_PERIPHERAL_ID);
        expect(Boolean(spectro)).toBe(true);
        expect(spectro.isBlueNrg).toBe(true);
        expect(spectro.recommended).toBe(true);

        const res = await device.connectToDevice(spectro);
        expect(res.success).toBe(true);
        expect(device.isSimulated).toBe(false);
        expect(mock.state.connectedId).toBe(IPHONE_PERIPHERAL_ID);
        expect(mock.state.initializeCalls).toBe(1);
        expect(device.activeServiceUuid).toBe(BLE_SERVICES.BLUENRG_SERVICE);
        expect(device.negotiatedMtu).toBe(23);
        await device.disconnect();
      });
    });

    it('turns the Android MAC preset into the real iPhone peripheral id by scanning', async () => {
      const mock = createIosBleMock();
      await withIosPlatform(mock, async () => {
        const device = new LeafClipBluetoothDevice();
        stubPostConnectSync(device);
        const res = await device.connectToDevice({ deviceId: '02:80:E1:00:00:AA', name: 'BlueNRG_Chat' });
        expect(res.success).toBe(true);
        expect(mock.state.connectedId).toBe(IPHONE_PERIPHERAL_ID);
        expect(device.device.deviceId).toBe(IPHONE_PERIPHERAL_ID);
        await device.disconnect();
      });
    });

    it('reconnects to a spectroscope remembered from an earlier app session', async () => {
      const mock = createIosBleMock();
      await withIosPlatform(mock, async () => {
        const device = new LeafClipBluetoothDevice();
        stubPostConnectSync(device);
        const res = await device.connectToDevice(IPHONE_PERIPHERAL_ID);
        expect(res.success).toBe(true);
        expect(mock.state.getDevicesCalls.length).toBe(1);
        expect(mock.state.connectedId).toBe(IPHONE_PERIPHERAL_ID);
        await device.disconnect();
      });
    });

    it('does not offer the MAC-address preset in the device picker on iPhone', async () => {
      const mock = createIosBleMock();
      await withIosPlatform(mock, async () => {
        localStorage.removeItem('agri_last_spectro_device');
        const presets = getInitialBlePresets();
        expect(presets.some((p) => p.deviceId === '02:80:E1:00:00:AA')).toBe(false);
      });
    });
  });
}
