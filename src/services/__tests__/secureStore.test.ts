import * as SecureStore from 'expo-secure-store';

import { expoSecureStore } from '../secureStore';

jest.mock('expo-secure-store', () => {
  const kept = new Map<string, string>();
  return {
    AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 'after-first-unlock-this-device',
    getItemAsync: jest.fn(async (k: string) => kept.get(k) ?? null),
    setItemAsync: jest.fn(async (k: string, v: string) => void kept.set(k, v)),
    deleteItemAsync: jest.fn(async (k: string) => void kept.delete(k)),
  };
});

describe('expoSecureStore', () => {
  it('keeps keys readable on a locked iPhone and off other devices', async () => {
    await expoSecureStore.set('device.seed', new Uint8Array([1, 2, 250]));
    expect(SecureStore.setItemAsync).toHaveBeenCalledWith('wt1.device.seed', expect.any(String), {
      keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
    });
    expect(await expoSecureStore.get('device.seed')).toEqual(new Uint8Array([1, 2, 250]));
    await expoSecureStore.delete('device.seed');
    expect(await expoSecureStore.get('device.seed')).toBeNull();
  });
});
