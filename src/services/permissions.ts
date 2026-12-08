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
