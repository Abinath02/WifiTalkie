import { IdentityService } from '../core/identity';
import { systemClock } from './clock';
import { expoRandomSource } from './random';
import { expoSecureStore } from './secureStore';

/**
 * Singleton IdentityService wired to device OS SecureStore, CSPRNG, and wall clock.
 */
export const identityService = new IdentityService({
  store: expoSecureStore,
  rng: expoRandomSource,
  clock: systemClock,
});
