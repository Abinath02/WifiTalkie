import { PermissionsAndroid, Platform } from 'react-native';

import { createLogger } from '../core/logger';

const log = createLogger('services/permissions');

export type PermissionRequestOutcome = 'granted' | 'denied' | 'never_ask_again' | 'unavailable';

export function getAndroidApiLevel(): number {
  if (Platform.OS !== 'android') {
    return 0;
  }
  return typeof Platform.Version === 'number' ? Platform.Version : Number(Platform.Version) || 0;
}

function normalizeAndroidResult(result: string): PermissionRequestOutcome {
  if (result === PermissionsAndroid.RESULTS.GRANTED) {
    return 'granted';
  }
  if (result === PermissionsAndroid.RESULTS.NEVER_ASK_AGAIN) {
    return 'never_ask_again';
  }
  return 'denied';
}

export async function requestRecordAudioPermission(): Promise<PermissionRequestOutcome> {
  if (Platform.OS !== 'android') {
    return 'unavailable';
  }
  try {
    const result = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO, {
      title: 'Microphone Permission',
      message:
        'WifiTalkie needs microphone permission to run the background voice engine and transmit push-to-talk audio.',
      buttonPositive: 'Allow',
      buttonNegative: 'Deny',
    });
    return normalizeAndroidResult(result);
  } catch (err) {
    log.error('RECORD_AUDIO permission request failed', {
      message: err instanceof Error ? err.message : String(err),
    });
    return 'denied';
  }
}

export async function requestPostNotificationsPermission(): Promise<PermissionRequestOutcome> {
  if (Platform.OS !== 'android') {
    return 'unavailable';
  }
  if (getAndroidApiLevel() < 33) {
    return 'granted';
  }
  try {
    const result = await PermissionsAndroid.request(
      PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS,
      {
        title: 'Notification Permission',
        message:
          'WifiTalkie shows an ongoing notification while the background voice engine is running.',
        buttonPositive: 'Allow',
        buttonNegative: 'Deny',
      }
    );
    return normalizeAndroidResult(result);
  } catch (err) {
    log.error('POST_NOTIFICATIONS permission request failed', {
      message: err instanceof Error ? err.message : String(err),
    });
    return 'denied';
  }
}

export async function requestNearbyWifiDevicesPermission(): Promise<PermissionRequestOutcome> {
  if (Platform.OS !== 'android') {
    return 'unavailable';
  }
  if (getAndroidApiLevel() < 33) {
    return 'granted';
  }
  try {
    const result = await PermissionsAndroid.request(
      PermissionsAndroid.PERMISSIONS.NEARBY_WIFI_DEVICES,
      {
        title: 'Nearby Wi-Fi Devices Permission',
        message:
          'WifiTalkie uses local Wi-Fi service discovery to find teammates on the same Wi-Fi network without accessing your location.',
        buttonPositive: 'Allow',
        buttonNegative: 'Deny',
      }
    );
    return normalizeAndroidResult(result);
  } catch (err) {
    log.error('NEARBY_WIFI_DEVICES permission request failed', {
      message: err instanceof Error ? err.message : String(err),
    });
    return 'denied';
  }
}

export async function requestLocalNetworkPermission(): Promise<PermissionRequestOutcome> {
  if (Platform.OS !== 'android') {
    return 'unavailable';
  }
  if (getAndroidApiLevel() < 37) {
    return 'granted';
  }
  try {
    const result = await PermissionsAndroid.request(
      PermissionsAndroid.PERMISSIONS.ACCESS_LOCAL_NETWORK,
      {
        title: 'Local Network Permission',
        message:
          'WifiTalkie needs local network access on Android 17+ to communicate with peers over local Wi-Fi.',
        buttonPositive: 'Allow',
        buttonNegative: 'Deny',
      }
    );
    return normalizeAndroidResult(result);
  } catch (err) {
    log.error('ACCESS_LOCAL_NETWORK permission request failed', {
      message: err instanceof Error ? err.message : String(err),
    });
    return 'denied';
  }
}
