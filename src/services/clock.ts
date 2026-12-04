import type { Clock } from '../core/identity';

/**
 * Wall-clock time source in Unix epoch seconds.
 */
export const systemClock: Clock = {
  nowSec(): number {
    return Math.floor(Date.now() / 1000);
  },
};
