import * as SecureStore from 'expo-secure-store';

import { base64UrlDecode, base64UrlEncode } from '../core/crypto';
import type { SecretStore } from '../core/identity';

export const SECURE_STORE_KEY_PREFIX = 'wt1.';

function fullKey(key: string): string {
  return `${SECURE_STORE_KEY_PREFIX}${key}`;
}

/**
 * iOS: the app works in the background with the screen locked, where the default class cannot be
 * read. The keys stay on this phone and out of backups. Android ignores this.
 */
const OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

/**
 * SecretStore implementation over expo-secure-store.
 * Stores raw binary blobs as unpadded base64url strings under key prefix "wt1.".
 * No biometric gating in v1 (see docs/DECISIONS.md ADR-012).
 */
export const expoSecureStore: SecretStore = {
  async get(key: string): Promise<Uint8Array | null> {
    const encoded = await SecureStore.getItemAsync(fullKey(key));
    if (encoded === null) {
      return null;
    }
    const decoded = base64UrlDecode(encoded);
    if (decoded === null) {
      // Throw without echoing stored content so IdentityService marks the entry STORAGE_CORRUPTED.
      throw new Error(`Invalid base64url encoding in SecureStore for key "${key}"`);
    }
    return decoded;
  },

  async set(key: string, value: Uint8Array): Promise<void> {
    await SecureStore.setItemAsync(fullKey(key), base64UrlEncode(value), OPTIONS);
  },

  async delete(key: string): Promise<void> {
    await SecureStore.deleteItemAsync(fullKey(key));
  },
};
