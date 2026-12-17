/**
 * Remote config - app singleton.
 *
 * import { remoteConfig } from '../remote-config/index.js';
 *   remoteConfig.isFeatureEnabled('usage_analytics')
 *   remoteConfig.getTabs() / getHomeLayout() / getAnnouncements('popup')
 *   remoteConfig.getSetting('confirm_before_valve_open', false)
 *   remoteConfig.onChange((config) => ...)   // applied live, no restart
 */
import { RemoteConfigClient } from './remoteConfigClient.js';
import { backendSyncService } from '../firebase/backendSyncService.js';
import { setRemoteLabelResolver, refreshTranslations, getLocale } from '../utils/i18n.js';
import { applyThemeOverrides } from './themeApplier.js';

let contextProvider = () => ({});

export const remoteConfig = new RemoteConfigClient({
  backendUrl: backendSyncService.backendUrl,
  getContext: () => ({ locale: getLocale(), ...(contextProvider() || {}) }),
  getAuthHeaders: () => backendSyncService._buildAuthHeaders({ includeContentType: false })
});

/** main.js supplies who is signed in (uid, farmId) for targeting. */
export function setRemoteConfigContextProvider(fn) {
  contextProvider = typeof fn === 'function' ? fn : () => ({});
}

setRemoteLabelResolver((key, locale) => remoteConfig.getLabel(key, locale));
applyThemeOverrides(remoteConfig.getTheme());

remoteConfig.onChange((next, { previous }) => {
  applyThemeOverrides(next.theme);
  if (JSON.stringify(next.labels) !== JSON.stringify(previous?.labels)) {
    refreshTranslations();
  }
});

export { RemoteConfigClient };
