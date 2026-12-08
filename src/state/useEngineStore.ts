import { create } from 'zustand';

import {
  getEngineStatus,
  openBatterySettings as openNativeBatterySettings,
  startEngine,
  stopEngine,
  type EngineEventPayload,
  type EngineLifecycleState,
  type EnginePermissionsStatus,
  type EngineStartFailureReason,
  type EngineStartOptions,
  type EngineStartResult,
} from '../services/engine';
import {
  requestPostNotificationsPermission,
  requestRecordAudioPermission,
  type PermissionRequestOutcome,
} from '../services/permissions';

const MAX_RECENT_EVENTS = 20;

interface PublicEngineStoreState {
  state: EngineLifecycleState;
  sinceMs: number;
  permissions: EnginePermissionsStatus;
  batteryOptimizationIgnored: boolean;
  sdkInt: number;
  events: EngineEventPayload[];
  lastPingResult: string | null;
  lastEvent: EngineEventPayload | null;
  lastError: string | null;
  lastStartReason: EngineStartFailureReason | null;
  busy: boolean;
  setPingResult: (result: string) => void;
  setLastEvent: (event: EngineEventPayload) => void;
  setLastError: (error: string | null) => void;
  handleEngineEvent: (event: EngineEventPayload) => void;
  refreshStatus: () => void;
  start: (options?: EngineStartOptions) => Promise<EngineStartResult>;
  stop: () => Promise<void>;
  requestRecordAudio: () => Promise<PermissionRequestOutcome>;
  requestPostNotifications: () => Promise<PermissionRequestOutcome>;
  openBatterySettings: () => boolean;
  reset: () => void;
}

const INITIAL_DATA = {
  state: 'STOPPED' as EngineLifecycleState,
  sinceMs: 0,
  permissions: {
    recordAudio: false,
    postNotifications: false,
  },
  batteryOptimizationIgnored: false,
  sdkInt: 0,
  events: [] as EngineEventPayload[],
  lastPingResult: null as string | null,
  lastEvent: null as EngineEventPayload | null,
  lastError: null as string | null,
  lastStartReason: null as EngineStartFailureReason | null,
  busy: false,
};

export const useEngineStore = create<PublicEngineStoreState>((set, get) => ({
  ...INITIAL_DATA,

  setPingResult: (result) => set({ lastPingResult: result, lastError: null }),

  setLastEvent: (event) => get().handleEngineEvent(event),

  setLastError: (error) => set({ lastError: error }),

  handleEngineEvent: (event) =>
    set((prev) => {
      const nextEvents = [event, ...prev.events].slice(0, MAX_RECENT_EVENTS);
      if (event.type === 'state') {
        return {
          ...prev,
          state: event.state,
          sinceMs: event.tsMs,
          lastEvent: event,
          events: nextEvents,
        };
      }
      if (event.type === 'error') {
        return {
          ...prev,
          lastEvent: event,
          lastError: `${event.code}: ${event.message}`,
          events: nextEvents,
        };
      }
      return {
        ...prev,
        lastEvent: event,
        events: nextEvents,
      };
    }),

  refreshStatus: () => {
    const status = getEngineStatus();
    set({
      state: status.state,
      sinceMs: status.sinceMs,
      permissions: { ...status.permissions },
      batteryOptimizationIgnored: status.batteryOptimizationIgnored,
      sdkInt: status.sdkInt,
    });
  },

  start: async (options) => {
    set({ busy: true });
    const result = await startEngine(options);
    const status = getEngineStatus();
    if (result.ok) {
      set({
        busy: false,
        state: status.state,
        sinceMs: status.sinceMs,
        permissions: { ...status.permissions },
        batteryOptimizationIgnored: status.batteryOptimizationIgnored,
        sdkInt: status.sdkInt,
        lastStartReason: null,
        lastError: null,
      });
    } else {
      set({
        busy: false,
        state: status.state,
        sinceMs: status.sinceMs,
        permissions: { ...status.permissions },
        batteryOptimizationIgnored: status.batteryOptimizationIgnored,
        sdkInt: status.sdkInt,
        lastStartReason: result.reason,
        lastError: result.reason,
      });
    }
    return result;
  },

  stop: async () => {
    set({ busy: true });
    await stopEngine();
    const status = getEngineStatus();
    set({
      busy: false,
      state: status.state,
      sinceMs: status.sinceMs,
      permissions: { ...status.permissions },
      batteryOptimizationIgnored: status.batteryOptimizationIgnored,
      sdkInt: status.sdkInt,
    });
  },

  requestRecordAudio: async () => {
    const outcome = await requestRecordAudioPermission();
    get().refreshStatus();
    return outcome;
  },

  requestPostNotifications: async () => {
    const outcome = await requestPostNotificationsPermission();
    get().refreshStatus();
    return outcome;
  },

  openBatterySettings: () => openNativeBatterySettings(),

  reset: () =>
    set({
      ...INITIAL_DATA,
      permissions: { ...INITIAL_DATA.permissions },
      events: [],
    }),
}));
