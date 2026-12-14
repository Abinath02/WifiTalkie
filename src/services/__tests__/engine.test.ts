import type {
  DevCryptoCasesRequest,
  DevCryptoCasesResponse,
  DevPttDownParams,
  DevPttUpParams,
  DevSendFloorTestParams,
  EngineEventPayload,
  EngineNetActionResult,
  EngineNetSnapshot,
  EngineStartOptions,
  EngineStartResult,
  EngineStatus,
  EngineStopResult,
  RemoveRoomKeyParams,
  SetLocalIdentityParams,
  SetRoomKeyParams,
} from '../../../modules/wt-engine';
import { resetLogSinks, setLogSinks, type LogEntry } from '../../core/logger';
import {
  createEmptyNetSnapshot,
  devEnginePttDown,
  devEnginePttUp,
  devEngineSendFloorTest,
  devRunNativeCryptoCases,
  getEngineNetSnapshot,
  getEngineStatus,
  getPttFeedbackOptions,
  getVoiceOptions,
  normalizeVoiceOptions,
  setVoiceOptions,
  isEngineAvailable,
  normalizePttFeedbackOptions,
  setPttFeedbackOptions,
  normalizeAudioStats,
  openBatterySettings,
  pingEngine,
  removeEngineRoomKey,
  setEngineLocalIdentity,
  setEngineRoomKey,
  startEngine,
  startEngineDiscovery,
  stopEngine,
  stopEngineDiscovery,
  subscribeToEngineEvents,
} from '../engine';
import { useEngineStore } from '../../state/useEngineStore';

interface MockNativeModule {
  ping: jest.Mock<string, []>;
  getStatus: jest.Mock<EngineStatus, []>;
  getNetSnapshot: jest.Mock<EngineNetSnapshot, []>;
  start: jest.Mock<Promise<EngineStartResult>, [EngineStartOptions | null]>;
  stop: jest.Mock<Promise<EngineStopResult>, []>;
  setLocalIdentity: jest.Mock<Promise<EngineNetActionResult>, [SetLocalIdentityParams]>;
  setRoomKey: jest.Mock<Promise<EngineNetActionResult>, [SetRoomKeyParams]>;
  removeRoomKey: jest.Mock<Promise<{ ok: true }>, [RemoveRoomKeyParams]>;
  startDiscovery: jest.Mock<Promise<EngineNetActionResult>, []>;
  stopDiscovery: jest.Mock<Promise<{ ok: true }>, []>;
  devPttDown: jest.Mock<Promise<EngineNetActionResult>, [DevPttDownParams]>;
  devPttUp: jest.Mock<Promise<EngineNetActionResult>, [DevPttUpParams]>;
  devSendFloorTest: jest.Mock<Promise<EngineNetActionResult>, [DevSendFloorTestParams]>;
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
      permissions: {
        recordAudio: true,
        postNotifications: true,
        nearbyWifiDevices: true,
        localNetwork: true,
      },
      batteryOptimizationIgnored: false,
      sdkInt: 36,
    })),
    getNetSnapshot: jest.fn(() => createEmptyNetSnapshot()),
    start: jest.fn(async (_options: EngineStartOptions | null): Promise<EngineStartResult> => ({
      ok: true,
    })),
    stop: jest.fn(async () => ({ ok: true as const })),
    setLocalIdentity: jest.fn(
      async (_params: SetLocalIdentityParams): Promise<EngineNetActionResult> => ({ ok: true })
    ),
    setRoomKey: jest.fn(async (_params: SetRoomKeyParams): Promise<EngineNetActionResult> => ({
      ok: true,
    })),
    removeRoomKey: jest.fn(async (_params: RemoveRoomKeyParams) => ({ ok: true as const })),
    startDiscovery: jest.fn(async (): Promise<EngineNetActionResult> => ({ ok: true })),
    stopDiscovery: jest.fn(async () => ({ ok: true as const })),
    devPttDown: jest.fn(async (_params: DevPttDownParams): Promise<EngineNetActionResult> => ({
      ok: true,
    })),
    devPttUp: jest.fn(async (_params: DevPttUpParams): Promise<EngineNetActionResult> => ({
      ok: true,
    })),
    devSendFloorTest: jest.fn(
      async (_params: DevSendFloorTestParams): Promise<EngineNetActionResult> => ({ ok: true })
    ),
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
    resetLogSinks();
  });

  afterEach(() => {
    resetLogSinks();
  });

  it('updates useEngineStore when native state, error, peers, floor, and stats events arrive and caps recent events at 20', () => {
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
      type: 'peers',
      peers: [
        {
          peerIdHex: '11'.repeat(32),
          shortIdHex: '11'.repeat(8),
          ip: '172.20.10.9',
          udpPort: 50005,
          tcpPort: 50015,
          authenticated: false,
          shortIdCollision: false,
          lastSeenMs: 2060,
        },
      ],
      tsMs: 2060,
    });
    expect(useEngineStore.getState().netSnapshot.peers).toHaveLength(1);

    capturedListener?.({
      type: 'floor',
      roomId: 1,
      status: 'RECEIVING',
      holderShortIdHex: '11'.repeat(8),
      priority: 0,
      tsMs: 2070,
    });
    expect(useEngineStore.getState().netSnapshot.floors).toEqual([
      { roomId: 1, status: 'RECEIVING', holderShortIdHex: '11'.repeat(8), priority: 0 },
    ]);

    capturedListener?.({
      type: 'stats',
      stats: { ...createEmptyNetSnapshot().stats, rxOk: 20 },
      tcpStats: { ...createEmptyNetSnapshot().tcpStats, acceptedTotal: 4 },
      schedulerWakeups: 2,
      tsMs: 2080,
    });
    expect(useEngineStore.getState().netSnapshot.stats.rxOk).toBe(20);
    expect(useEngineStore.getState().netSnapshot.tcpStats.acceptedTotal).toBe(4);
    expect(useEngineStore.getState().netSnapshot.schedulerWakeups).toBe(2);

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

  it('surfaces ok:false failure reasons for start and startDiscovery in both wrapper and store', async () => {
    mockNativeModule = createMockNativeModule({
      start: jest.fn(async (_options: EngineStartOptions | null): Promise<EngineStartResult> => ({
        ok: false,
        reason: 'PERMISSION_RECORD_AUDIO_DENIED',
      })),
      startDiscovery: jest.fn(async (): Promise<EngineNetActionResult> => ({
        ok: false,
        reason: 'PERMISSION_NEARBY_WIFI_DENIED',
      })),
    });

    const res = await useEngineStore.getState().start({ notificationTitle: 'Test' });
    expect(res).toEqual({ ok: false, reason: 'PERMISSION_RECORD_AUDIO_DENIED' });
    expect(useEngineStore.getState().lastStartReason).toBe('PERMISSION_RECORD_AUDIO_DENIED');
    expect(useEngineStore.getState().lastError).toBe('PERMISSION_RECORD_AUDIO_DENIED');
    expect(useEngineStore.getState().state).toBe('STOPPED');

    const discRes = await useEngineStore.getState().startDiscovery();
    expect(discRes).toEqual({ ok: false, reason: 'PERMISSION_NEARBY_WIFI_DENIED' });
    expect(useEngineStore.getState().lastNetReason).toBe('PERMISSION_NEARBY_WIFI_DENIED');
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

  it('never leaks room key hex into store, logs, or events even on bridge error', async () => {
    const secretKeyHex = 'deadbeefcafebabe0123456789abcdef102030405060708090a0b0c0d0e0f001';
    const capturedLogs: LogEntry[] = [];
    setLogSinks([(entry: LogEntry) => capturedLogs.push(entry)]);

    mockNativeModule = createMockNativeModule({
      setRoomKey: jest.fn(async (_params: SetRoomKeyParams): Promise<EngineNetActionResult> => {
        throw new Error(`native boom with secret ${secretKeyHex}`);
      }),
    });

    const errRes = await setEngineRoomKey({ roomId: 7, keyEpoch: 1, keyHex: secretKeyHex });
    expect(errRes).toEqual({ ok: false, reason: 'BRIDGE_ERROR' });

    // Also test happy path
    mockNativeModule = createMockNativeModule();
    const okRes = await setEngineRoomKey({ roomId: 7, keyEpoch: 1, keyHex: secretKeyHex });
    expect(okRes).toEqual({ ok: true });

    const serializedLogs = JSON.stringify(capturedLogs).toLowerCase();
    const serializedStore = JSON.stringify(useEngineStore.getState()).toLowerCase();
    expect(serializedLogs).not.toContain('deadbeefcafebabe');
    expect(serializedLogs).not.toContain(secretKeyHex);
    expect(serializedStore).not.toContain('deadbeefcafebabe');
    expect(serializedStore).not.toContain(secretKeyHex);
  });

  it('never throws when native module is null', async () => {
    mockNativeModule = null;

    expect(isEngineAvailable()).toBe(false);
    expect(pingEngine()).toBeNull();
    expect(getEngineStatus()).toEqual({
      state: 'STOPPED',
      sinceMs: 0,
      permissions: {
        recordAudio: false,
        postNotifications: false,
        nearbyWifiDevices: false,
        localNetwork: false,
      },
      batteryOptimizationIgnored: false,
      sdkInt: 0,
    });
    expect(getEngineNetSnapshot().running).toBe(false);
    expect(await startEngine()).toEqual({ ok: false, reason: 'BRIDGE_UNAVAILABLE' });
    expect(await stopEngine()).toEqual({ ok: true });
    expect(
      await setEngineLocalIdentity({
        peerIdHex: '00'.repeat(32),
        shortIdHex: '00'.repeat(8),
        teamIdHex: '00'.repeat(32),
        defaultPriority: 0,
      })
    ).toEqual({ ok: false, reason: 'BRIDGE_UNAVAILABLE' });
    expect(await setEngineRoomKey({ roomId: 1, keyEpoch: 0, keyHex: '11'.repeat(32) })).toEqual({
      ok: false,
      reason: 'BRIDGE_UNAVAILABLE',
    });
    expect(await removeEngineRoomKey({ roomId: 1 })).toEqual({ ok: true });
    expect(await startEngineDiscovery()).toEqual({ ok: false, reason: 'BRIDGE_UNAVAILABLE' });
    expect(await stopEngineDiscovery()).toEqual({ ok: true });
    expect(await devEnginePttDown({ roomId: 1 })).toEqual({
      ok: false,
      reason: 'BRIDGE_UNAVAILABLE',
    });
    expect(await devEnginePttUp({ roomId: 1 })).toEqual({
      ok: false,
      reason: 'BRIDGE_UNAVAILABLE',
    });
    expect(await devEngineSendFloorTest({ roomId: 1 })).toEqual({
      ok: false,
      reason: 'BRIDGE_UNAVAILABLE',
    });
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
      getNetSnapshot: jest.fn(() => {
        throw new Error('snap boom');
      }),
      start: jest.fn(async (_options: EngineStartOptions | null): Promise<EngineStartResult> => {
        throw new Error('start boom');
      }),
      stop: jest.fn(async (): Promise<EngineStopResult> => {
        throw new Error('stop boom');
      }),
      setLocalIdentity: jest.fn(
        async (_params: SetLocalIdentityParams): Promise<EngineNetActionResult> => {
          throw new Error('id boom');
        }
      ),
      setRoomKey: jest.fn(async (_params: SetRoomKeyParams): Promise<EngineNetActionResult> => {
        throw new Error('key boom');
      }),
      removeRoomKey: jest.fn(async (_params: RemoveRoomKeyParams): Promise<{ ok: true }> => {
        throw new Error('rmkey boom');
      }),
      startDiscovery: jest.fn(async (): Promise<EngineNetActionResult> => {
        throw new Error('disc boom');
      }),
      stopDiscovery: jest.fn(async (): Promise<{ ok: true }> => {
        throw new Error('stopdisc boom');
      }),
      devPttDown: jest.fn(async (_params: DevPttDownParams): Promise<EngineNetActionResult> => {
        throw new Error('ptt boom');
      }),
      devPttUp: jest.fn(async (_params: DevPttUpParams): Promise<EngineNetActionResult> => {
        throw new Error('pttup boom');
      }),
      devSendFloorTest: jest.fn(
        async (_params: DevSendFloorTestParams): Promise<EngineNetActionResult> => {
          throw new Error('floor boom');
        }
      ),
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
    expect(getEngineNetSnapshot().running).toBe(false);
    expect(await startEngine()).toEqual({ ok: false, reason: 'BRIDGE_ERROR' });
    expect(await stopEngine()).toEqual({ ok: true });
    expect(
      await setEngineLocalIdentity({
        peerIdHex: '00'.repeat(32),
        shortIdHex: '00'.repeat(8),
        teamIdHex: '00'.repeat(32),
        defaultPriority: 0,
      })
    ).toEqual({ ok: false, reason: 'BRIDGE_ERROR' });
    expect(await setEngineRoomKey({ roomId: 1, keyEpoch: 0, keyHex: '11'.repeat(32) })).toEqual({
      ok: false,
      reason: 'BRIDGE_ERROR',
    });
    expect(await removeEngineRoomKey({ roomId: 1 })).toEqual({ ok: true });
    expect(await startEngineDiscovery()).toEqual({ ok: false, reason: 'BRIDGE_ERROR' });
    expect(await stopEngineDiscovery()).toEqual({ ok: true });
    expect(await devEnginePttDown({ roomId: 1 })).toEqual({ ok: false, reason: 'BRIDGE_ERROR' });
    expect(await devEnginePttUp({ roomId: 1 })).toEqual({ ok: false, reason: 'BRIDGE_ERROR' });
    expect(await devEngineSendFloorTest({ roomId: 1 })).toEqual({
      ok: false,
      reason: 'BRIDGE_ERROR',
    });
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

describe('normalizeAudioStats', () => {
  it('returns null for missing or malformed native audio stats', () => {
    expect(normalizeAudioStats(undefined)).toBeNull();
    expect(normalizeAudioStats(null)).toBeNull();
    expect(normalizeAudioStats({ supported: true })).toBeNull();
    expect(normalizeAudioStats({ supported: true, tx: {}, rx: 3 })).toBeNull();
  });

  it('keeps tx/rx counters and normalizes lastError', () => {
    const out = normalizeAudioStats({
      supported: 1,
      lastError: 42,
      tx: { active: true, frames: 10, packets: 9 },
      rx: { active: false, received: 8, played: 7 },
    });
    expect(out).not.toBeNull();
    expect(out?.supported).toBe(true);
    expect(out?.lastError).toBeNull();
    expect(out?.tx.packets).toBe(9);
    expect(out?.rx.played).toBe(7);
  });
});

describe('PTT feedback options', () => {
  afterEach(() => {
    mockNativeModule = null;
  });

  it('normalizes bridge values and keeps the fallback for bad fields', () => {
    expect(normalizePttFeedbackOptions({ tones: false, haptics: 'no', overBeep: false })).toEqual({
      tones: false,
      haptics: true,
      overBeep: false,
    });
    expect(normalizePttFeedbackOptions(null)).toEqual({
      tones: true,
      haptics: true,
      overBeep: true,
    });
  });

  it('uses defaults and reports failure without the native module', async () => {
    mockNativeModule = null;
    expect(getPttFeedbackOptions()).toEqual({ tones: true, haptics: true, overBeep: true });
    await expect(setPttFeedbackOptions({ tones: false })).resolves.toBeNull();
  });

  it('passes a partial patch to the bridge and returns the stored options', async () => {
    const setFn = jest.fn(async (patch: Record<string, boolean>) => ({
      tones: true,
      haptics: true,
      overBeep: true,
      ...patch,
    }));
    mockNativeModule = {
      ...createMockNativeModule(),
      getPttFeedbackOptions: jest.fn(() => ({ tones: true, haptics: false, overBeep: true })),
      setPttFeedbackOptions: setFn,
    } as unknown as MockNativeModule;
    expect(getPttFeedbackOptions().haptics).toBe(false);
    await expect(setPttFeedbackOptions({ overBeep: false })).resolves.toEqual({
      tones: true,
      haptics: true,
      overBeep: false,
    });
    expect(setFn).toHaveBeenCalledWith({ overBeep: false });
  });
});

describe('voice options', () => {
  afterEach(() => {
    mockNativeModule = null;
  });

  it('normalizes bridge values with safe defaults', () => {
    expect(
      normalizeVoiceOptions({ noiseSuppression: false, vox: 'yes', mlAvailable: true })
    ).toEqual({
      noiseSuppression: false,
      silenceTrim: true,
      vox: false,
      mlAvailable: true,
    });
    expect(normalizeVoiceOptions(undefined)).toEqual({
      noiseSuppression: true,
      silenceTrim: true,
      vox: false,
      mlAvailable: false,
    });
  });

  it('uses defaults and reports failure without the native module', async () => {
    mockNativeModule = null;
    expect(getVoiceOptions().vox).toBe(false);
    await expect(setVoiceOptions({ vox: true })).resolves.toBeNull();
  });

  it('passes a partial patch to the bridge and returns the stored options', async () => {
    const setFn = jest.fn(async (patch: Record<string, boolean>) => ({
      noiseSuppression: true,
      silenceTrim: true,
      vox: false,
      mlAvailable: true,
      ...patch,
    }));
    mockNativeModule = {
      ...createMockNativeModule(),
      getVoiceOptions: jest.fn(() => ({
        noiseSuppression: true,
        silenceTrim: false,
        vox: false,
        mlAvailable: true,
      })),
      setVoiceOptions: setFn,
    } as unknown as MockNativeModule;
    expect(getVoiceOptions().silenceTrim).toBe(false);
    await expect(setVoiceOptions({ vox: true })).resolves.toMatchObject({ vox: true });
    expect(setFn).toHaveBeenCalledWith({ vox: true });
  });

  it('returns null when the bridge throws', async () => {
    mockNativeModule = {
      ...createMockNativeModule(),
      setVoiceOptions: jest.fn(async () => {
        throw new Error('boom');
      }),
    } as unknown as MockNativeModule;
    await expect(setVoiceOptions({ silenceTrim: false })).resolves.toBeNull();
  });
});
