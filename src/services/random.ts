import * as Crypto from 'expo-crypto';

import type { RandomSource } from '../core/crypto';

/**
 * Cryptographically secure RandomSource backed by expo-crypto getRandomBytes.
 */
export const expoRandomSource: RandomSource = {
  bytes(n: number): Uint8Array {
    if (!Number.isInteger(n) || n < 0) {
      throw new RangeError(`Random byte count must be a non-negative integer, got ${n}`);
    }
    if (n === 0) {
      return new Uint8Array(0);
    }
    return Crypto.getRandomBytes(n);
  },
};
