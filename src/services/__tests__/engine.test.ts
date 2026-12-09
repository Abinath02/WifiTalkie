import type {
  DevCryptoCasesRequest,
  DevCryptoCasesResponse,
  EngineEventPayload,
  EngineStartOptions,
  EngineStartResult,
  EngineStatus,
  EngineStopResult,
} from '../../../modules/wt-engine';
import {
  devRunNativeCryptoCases,
  getEngineStatus,
  isEngineAvailable,
  openBatterySettings,
  pingEngine,
  startEngine,
  stopEngine,
  subscribeToEngineEvents,
} from '../engine';
import { useEngineStore } from '../../state/useEngineStore';

interface MockNativeModule {
  ping: jest.Mock<string, []>;
  getStatus: jest.Mock<EngineStatus, []>;
  start: jest.Mock<Promise<EngineStartResult>, [EngineStartOptions | null]>;
  stop: jest.Mock<Promise<EngineStopResult>, []>;
  openBatterySettings: jest.Mock<boolean, []>;
  devRunCryptoCases: jest.Mock<Promise<DevCryptoCasesResponse>, [DevCryptoCasesRequest]>;
  addListener: jest.Mock<{ remove: () => void }, [string, (payload: EngineEventPayload) => void]>;
}

let mockNativeModule: MockNativeModule | null = null;
let capturedListener: ((payload: EngineEventPayload) => void) | null = null;

jest.mock('../../../modules/wt-engine', () => ({
  __esModule: true,
  get default() {
    return mockNativeModule;
  },
}));

function createMockNativeModule(overrides?: Partial<MockNativeModule>): MockNativeModule {
  return {
    ping: jest.fn(() => 'pong'),
    getStatus: jest.fn(() => ({
      state: 'STOPPED',
      sinceMs: 1234,
      permissions: { recordAudio: true, postNotifications: true },
      batteryOptimizationIgnored: false,
      sdkInt: 35,
    })),
    start: jest.fn(async (_options: EngineStartOptions | null): Promise<EngineStartResult> => ({
      ok: true,
    })),
    stop: jest.fn(async () => ({ ok: true as const })),
    openBatterySettings: jest.fn(() => true),
    devRunCryptoCases: jest.fn(
      async (_req: DevCryptoCasesRequest): Promise<DevCryptoCasesResponse> => ({
        sdkInt: 36,
        providers: ['AndroidOpenSSL 1.0'],
        aesGcmProvider: 'AndroidOpenSSL 1.0',
        hmacSha256Provider: 'AndroidOpenSSL 1.0',
        envelopeResults: [],
        negativeResults: [],
        recordResults: [],
        malformedResults: [],
      })
    ),
    addListener: jest.fn((_name: string, listener: (payload: EngineEventPayload) => void) => {
      capturedListener = listener;
      return {
        remove: () => {
          capturedListener = null;
        },
      };
    }),
    ...overrides,
  };
}

describe('services/engine & state/useEngineStore', () => {
  beforeEach(() => {
    capturedListener = null;
    mockNativeModule = createMockNativeModule();
    useEngineStore.getState().reset();
  });

  it('updates useEngineStore when native state and error events arrive and caps recent events at 20', () => {
    const sub = subscribeToEngineEvents((ev) => {
      useEngineStore.getState().handleEngineEvent(ev);
    });

    expect(capturedListener).not.toBeNull();

    capturedListener?.({ type: 'state', state: 'STARTING', tsMs: 2000 });
    expect(useEngineStore.getState().state).toBe('STARTING');
    expect(useEngineStore.getState().sinceMs).toBe(2000);

    capturedListener?.({ type: 'state', state: 'RUNNING', tsMs: 2050 });
    expect(useEngineStore.getState().state).toBe('RUNNING');
    expect(useEngineStore.getState().sinceMs).toBe(2050);

    capturedListener?.({
      type: 'error',
      code: 'START_NOT_ALLOWED',
      message: 'Blocked in background',
      tsMs: 2100,
    });
    expect(useEngineStore.getState().lastError).toBe('START_NOT_ALLOWED: Blocked in background');

    // Emit 25 more events and verify the ring buffer caps at 20
    for (let i = 0; i < 25; i++) {
      capturedListener?.({ type: 'state', state: 'STOPPED', reason: `r${i}`, tsMs: 3000 + i });
    }
    expect(useEngineStore.getState().events).toHaveLength(20);
    expect(useEngineStore.getState().state).toBe('STOPPED');

    sub.remove();
    expect(capturedListener).toBeNull();
  });

  it('surfaces ok:false failure reasons in both wrapper and useEngineStore', async () => {
    mockNativeModule = createMockNativeModule({
      start: jest.fn(async (_options: EngineStartOptions | null): Promise<EngineStartResult> => ({
        ok: false,
        reason: 'PERMISSION_RECORD_AUDIO_DENIED',
      })),
    });

    const res = await useEngineStore.getState().start({ notificationTitle: 'Test' });
    expect(res).toEqual({ ok: false, reason: 'PERMISSION_RECORD_AUDIO_DENIED' });
    expect(useEngineStore.getState().lastStartReason).toBe('PERMISSION_RECORD_AUDIO_DENIED');
    expect(useEngineStore.getState().lastError).toBe('PERMISSION_RECORD_AUDIO_DENIED');
    expect(useEngineStore.getState().state).toBe('STOPPED');
  });

  it('forwards devRunNativeCryptoCases request to the native module and returns ok:true response', async () => {
    const req: DevCryptoCasesRequest = {
      envelopeCases: [],
      negativeCases: [],
      recordCases: [],
      malformedSessionFrames: [],
      runBenchmarks: true,
    };
    const res = await devRunNativeCryptoCases(req);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.response.sdkInt).toBe(36);
      expect(res.response.aesGcmProvider).toBe('AndroidOpenSSL 1.0');
    }
    expect(mockNativeModule?.devRunCryptoCases).toHaveBeenCalledWith(req);
  });

  it('never throws when native module is null', async () => {
    mockNativeModule = null;

    expect(isEngineAvailable()).toBe(false);
    expect(pingEngine()).toBeNull();
    expect(getEngineStatus()).toEqual({
      state: 'STOPPED',
      sinceMs: 0,
      permissions: { recordAudio: false, postNotifications: false },
      batteryOptimizationIgnored: false,
      sdkInt: 0,
    });
    expect(await startEngine()).toEqual({ ok: false, reason: 'BRIDGE_UNAVAILABLE' });
    expect(await stopEngine()).toEqual({ ok: true });
    expect(openBatterySettings()).toBe(false);
    expect(
      await devRunNativeCryptoCases({
        envelopeCases: [],
        negativeCases: [],
        recordCases: [],
        malformedSessionFrames: [],
        runBenchmarks: false,
      })
    ).toEqual({ ok: false, error: 'BRIDGE_UNAVAILABLE' });

    const sub = subscribeToEngineEvents(() => undefined);
    expect(() => sub.remove()).not.toThrow();
  });

  it('never throws when native module methods throw or reject', async () => {
    mockNativeModule = createMockNativeModule({
      ping: jest.fn(() => {
        throw new Error('ping boom');
      }),
      getStatus: jest.fn(() => {
        throw new Error('status boom');
      }),
      start: jest.fn(async (_options: EngineStartOptions | null): Promise<EngineStartResult> => {
        throw new Error('start boom');
      }),
      stop: jest.fn(async (): Promise<EngineStopResult> => {
        throw new Error('stop boom');
      }),
      openBatterySettings: jest.fn((): boolean => {
        throw new Error('settings boom');
      }),
      devRunCryptoCases: jest.fn(
        async (_req: DevCryptoCasesRequest): Promise<DevCryptoCasesResponse> => {
          throw new Error('crypto boom');
        }
      ),
      addListener: jest.fn(
        (
          _name: string,
          _listener: (payload: EngineEventPayload) => void
        ): { remove: () => void } => {
          throw new Error('listener boom');
        }
      ),
    });

    expect(pingEngine()).toBeNull();
    expect(getEngineStatus().state).toBe('STOPPED');
    expect(await startEngine()).toEqual({ ok: false, reason: 'BRIDGE_ERROR' });
    expect(await stopEngine()).toEqual({ ok: true });
    expect(openBatterySettings()).toBe(false);
    expect(
      await devRunNativeCryptoCases({
        envelopeCases: [],
        negativeCases: [],
        recordCases: [],
        malformedSessionFrames: [],
        runBenchmarks: false,
      })
    ).toEqual({ ok: false, error: 'crypto boom' });

    const sub = subscribeToEngineEvents(() => undefined);
    expect(() => sub.remove()).not.toThrow();
  });
});
