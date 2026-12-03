import type { EventSubscription } from 'expo-modules-core';

import WtEngineModule, { type EngineEventPayload } from '../../modules/wt-engine';
import { createLogger } from '../core/logger';

export type { EngineEventPayload };

export interface EngineSubscription {
  remove: () => void;
}

const log = createLogger('services/engine');

export function isEngineAvailable(): boolean {
  return WtEngineModule !== null;
}

export function pingEngine(): string {
  if (!WtEngineModule) {
    const message =
      'WtEngine native module is not available. Build and run with a development build on Android.';
    log.error(message);
    throw new Error(message);
  }

  const response = WtEngineModule.ping();
  log.info('Engine ping response received', { response });
  return response;
}

export function subscribeToEngineEvents(
  listener: (event: EngineEventPayload) => void
): EngineSubscription {
  if (!WtEngineModule) {
    log.warn('Cannot subscribe to onEngineEvent: WtEngine native module is unavailable');
    return { remove: () => undefined };
  }

  const subscription: EventSubscription = WtEngineModule.addListener('onEngineEvent', (payload) => {
    log.debug('Received onEngineEvent', {
      type: payload.type,
      platform: payload.platform,
      timestampMs: payload.timestampMs,
    });
    listener(payload);
  });

  return {
    remove: () => subscription.remove(),
  };
}
