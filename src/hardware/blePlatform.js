/**
 * Platform helpers for the native BLE path (Capacitor bluetooth-le).
 *
 * iOS (CoreBluetooth) differs from Android in ways the spectroscope code has
 * to respect:
 *  - Device ids are per-phone UUIDs (e.g. "5A1C...-..."), never the board's
 *    MAC address 02:80:E1:00:00:AA, so MAC-based detection and MAC presets
 *    cannot work there.
 *  - BleClient.initialize() builds a brand-new CBCentralManager. Peripherals
 *    found by a scan belong to the manager that scanned them, so calling
 *    initialize() again between scan and connect makes CoreBluetooth refuse
 *    the connect (it just times out).
 *  - The plugin only knows a peripheral after a scan, requestDevice or
 *    getDevices([id]) in the current app session.
 */

export const SPECTROSCOPE_NAME_PATTERN = /agrispectra|bluenrg|leafclip|b-l475e|chat/i;
const SPECTROSCOPE_SERVICE_PATTERN = /d973f2e0|6e400001/i;
const UUID_DEVICE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function getNativePlatform() {
  if (typeof window === 'undefined') return 'web';
  try {
    return window.Capacitor?.getPlatform?.() || 'web';
  } catch (_) {
    return 'web';
  }
}

export function isIosPlatform() {
  return getNativePlatform() === 'ios';
}

/** True for a CoreBluetooth peripheral identifier (the only id iOS can connect to). */
export function isIosDeviceId(deviceId) {
  return UUID_DEVICE_ID.test(String(deviceId || '').trim());
}

/** Recognise the spectroscope from its advertised name or service UUIDs. */
export function looksLikeSpectroscope({ name = '', localName = '', uuids = [] } = {}) {
  if (SPECTROSCOPE_NAME_PATTERN.test(name || '') || SPECTROSCOPE_NAME_PATTERN.test(localName || '')) {
    return true;
  }
  return (uuids || []).some((u) => SPECTROSCOPE_SERVICE_PATTERN.test(String(u)));
}
