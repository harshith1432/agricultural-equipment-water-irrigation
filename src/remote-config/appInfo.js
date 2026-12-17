/**
 * Remote config - identity of this installed app.
 *
 * APP_VERSION must match android/app/build.gradle versionName (and the iOS
 * marketing version) of the build being released. The server compares it
 * against each feature's `introducedIn` / `minAppVersion` and the app's
 * minimum supported version, so features needing newer code are never
 * switched on for builds that do not contain that code.
 */
import { Capacitor } from '@capacitor/core';

export const APP_VERSION = '1.2.0';

const DEVICE_ID_KEY = 'agrispectra_device_install_id';

export function getPlatform() {
  try {
    if (typeof Capacitor !== 'undefined' && typeof Capacitor.getPlatform === 'function') {
      const p = Capacitor.getPlatform();
      if (p === 'android' || p === 'ios') return p;
    }
  } catch {}
  return 'web';
}

/** Random, per-install id used for rollout bucketing and analytics. */
export function getDeviceId() {
  try {
    let id = localStorage.getItem(DEVICE_ID_KEY);
    if (id && /^[A-Za-z0-9_-]{8,128}$/.test(id)) return id;
    const bytes = new Uint8Array(12);
    if (globalThis.crypto?.getRandomValues) {
      globalThis.crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    id = `dev_${Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('')}`;
    localStorage.setItem(DEVICE_ID_KEY, id);
    return id;
  } catch {
    return 'dev_unpersisted_install';
  }
}

/** Coarse OS version and device model from the user agent, for compatibility stats. */
export function getDeviceInfo() {
  const ua = typeof navigator !== 'undefined' ? String(navigator.userAgent || '') : '';
  let osVersion = null;
  let deviceModel = null;
  const android = ua.match(/Android\s([\d.]+);\s*([^;)]+)/);
  if (android) {
    osVersion = `Android ${android[1]}`;
    deviceModel = android[2].replace(/\sBuild\/.*/, '').trim().slice(0, 60) || null;
  } else {
    const ios = ua.match(/(iPhone|iPad).*?OS\s([\d_]+)/);
    if (ios) {
      osVersion = `iOS ${ios[2].replace(/_/g, '.')}`;
      deviceModel = ios[1];
    }
  }
  return { osVersion, deviceModel };
}
