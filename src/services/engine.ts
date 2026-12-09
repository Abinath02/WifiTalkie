import type { EventSubscription } from 'expo-modules-core';

import WtEngineModule, {
  type DevCryptoBenchmarks,
  type DevCryptoCaseResult,
  type DevCryptoCasesRequest,
  type DevCryptoCasesResponse,
  type DevCryptoEnvelopeCase,
  type DevCryptoMalformedSessionCase,
  type DevCryptoNegativeCase,
  type DevCryptoRecordCase,
  type EngineErrorEvent,
  type EngineEventPayload,
  type EngineLifecycleState,
  type EnginePermissionsStatus,
  type EnginePingAckEvent,
  type EngineStartFailureReason,
  type EngineStartOptions,
  type EngineStartResult,
  type EngineStateEvent,
  type EngineStatus,
  type EngineStopResult,
} from '../../modules/wt-engine';
import { createLogger } from '../core/logger';

export type {
  DevCryptoBenchmarks,
  DevCryptoCaseResult,
  DevCryptoCasesRequest,
  DevCryptoCasesResponse,
  DevCryptoEnvelopeCase,
  DevCryptoMalformedSessionCase,
  DevCryptoNegativeCase,
  DevCryptoRecordCase,
  EngineErrorEvent,
  EngineEventPayload,
  EngineLifecycleState,
  EnginePermissionsStatus,
  EnginePingAckEvent,
  EngineStartFailureReason,
  EngineStartOptions,
  EngineStartResult,
  EngineStateEvent,
  EngineStatus,
  EngineStopResult,
};

export interface EngineSubscription {
  remove: () => void;
}

const log = createLogger('services/engine');

const FALLBACK_STATUS: EngineStatus = {
  state: 'STOPPED',
  sinceMs: 0,
  permissions: {
    recordAudio: false,
    postNotifications: false,
  },
  batteryOptimizationIgnored: false,
  sdkInt: 0,
};

function isValidLifecycleState(value: unknown): value is EngineLifecycleState {
  return value === 'STOPPED' || value === 'STARTING' || value === 'RUNNING' || value === 'STOPPING';
}

function normalizeFailureReason(value: unknown): EngineStartFailureReason {
  if (
    value === 'PERMISSION_RECORD_AUDIO_DENIED' ||
    value === 'START_NOT_ALLOWED' ||
    value === 'SERVICE_START_FAILED' ||
    value === 'BRIDGE_UNAVAILABLE' ||
    value === 'BRIDGE_ERROR'
  ) {
    return value;
  }
  return 'SERVICE_START_FAILED';
}

export function isEngineAvailable(): boolean {
  return WtEngineModule !== null;
}

export function pingEngine(): string | null {
  if (!WtEngineModule) {
    log.error(
      'WtEngine native module is not available. Build and run with a development build on Android.'
    );
    return null;
  }

  try {
    const response = WtEngineModule.ping();
    log.info('Engine ping response received', { response });
    return response;
  } catch (err) {
    log.error('Engine ping threw', {
      message: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export function getEngineStatus(): EngineStatus {
  if (!WtEngineModule) {
    return {
      ...FALLBACK_STATUS,
      permissions: { ...FALLBACK_STATUS.permissions },
    };
  }

  try {
    const raw = WtEngineModule.getStatus();
    return {
      state: isValidLifecycleState(raw?.state) ? raw.state : 'STOPPED',
      sinceMs: typeof raw?.sinceMs === 'number' ? raw.sinceMs : 0,
      permissions: {
        recordAudio: Boolean(raw?.permissions?.recordAudio),
        postNotifications: Boolean(raw?.permissions?.postNotifications),
      },
      batteryOptimizationIgnored: Boolean(raw?.batteryOptimizationIgnored),
      sdkInt: typeof raw?.sdkInt === 'number' ? raw.sdkInt : 0,
    };
  } catch (err) {
    log.error('Engine getStatus threw', {
      message: err instanceof Error ? err.message : String(err),
    });
    return {
      ...FALLBACK_STATUS,
      permissions: { ...FALLBACK_STATUS.permissions },
    };
  }
}

export async function startEngine(options?: EngineStartOptions): Promise<EngineStartResult> {
  if (!WtEngineModule) {
    return { ok: false, reason: 'BRIDGE_UNAVAILABLE' };
  }

  try {
    const raw = await WtEngineModule.start(options ?? null);
    if (raw && raw.ok === true) {
      return { ok: true };
    }
    const reason =
      raw && raw.ok === false ? normalizeFailureReason(raw.reason) : 'SERVICE_START_FAILED';
    return { ok: false, reason };
  } catch (err) {
    log.error('Engine start threw', {
      message: err instanceof Error ? err.message : String(err),
    });
    return { ok: false, reason: 'BRIDGE_ERROR' };
  }
}

export async function stopEngine(): Promise<EngineStopResult> {
  if (!WtEngineModule) {
    return { ok: true };
  }

  try {
    await WtEngineModule.stop();
    return { ok: true };
  } catch (err) {
    log.error('Engine stop threw', {
      message: err instanceof Error ? err.message : String(err),
    });
    return { ok: true };
  }
}

export function openBatterySettings(): boolean {
  if (!WtEngineModule) {
    return false;
  }

  try {
    return Boolean(WtEngineModule.openBatterySettings());
  } catch (err) {
    log.error('openBatterySettings threw', {
      message: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

export type DevCryptoRunResult =
  { ok: true; response: DevCryptoCasesResponse } | { ok: false; error: string };

export async function devRunNativeCryptoCases(
  request: DevCryptoCasesRequest
): Promise<DevCryptoRunResult> {
  if (!__DEV__) {
    return { ok: false, error: 'DEV_ONLY' };
  }
  if (!WtEngineModule || typeof WtEngineModule.devRunCryptoCases !== 'function') {
    return { ok: false, error: 'BRIDGE_UNAVAILABLE' };
  }
  try {
    const response = await WtEngineModule.devRunCryptoCases(request);
    return { ok: true, response };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.error('devRunCryptoCases threw', { message });
    return { ok: false, error: message };
  }
}

export function subscribeToEngineEvents(
  listener: (event: EngineEventPayload) => void
): EngineSubscription {
  if (!WtEngineModule) {
    log.warn('Cannot subscribe to onEngineEvent: WtEngine native module is unavailable');
    return { remove: () => undefined };
  }

  try {
    const subscription: EventSubscription = WtEngineModule.addListener(
      'onEngineEvent',
      (payload) => {
        if (payload.type === 'ping_ack') {
          log.debug('Received onEngineEvent', {
            type: payload.type,
            platform: payload.platform,
            timestampMs: payload.timestampMs,
          });
        } else if (payload.type === 'state') {
          log.debug('Received onEngineEvent', {
            type: payload.type,
            state: payload.state,
            reason: payload.reason ?? null,
            tsMs: payload.tsMs,
          });
        } else {
          log.debug('Received onEngineEvent', {
            type: payload.type,
            code: payload.code,
            tsMs: payload.tsMs,
          });
        }
        listener(payload);
      }
    );

    return {
      remove: () => {
        try {
          subscription.remove();
        } catch (err) {
          log.warn('Failed to remove onEngineEvent subscription', {
            message: err instanceof Error ? err.message : String(err),
          });
        }
      },
    };
  } catch (err) {
    log.error('Failed to subscribe to onEngineEvent', {
      message: err instanceof Error ? err.message : String(err),
    });
    return { remove: () => undefined };
  }
}
