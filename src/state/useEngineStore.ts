import { AppState } from 'react-native';
import { create } from 'zustand';

import { FloorPriority } from '../core/protocol';

import {
  createEmptyNetSnapshot,
  devEnginePttDown,
  devEnginePttUp,
  devEngineSendFloorTest,
  devGetEngineResourceSnapshot,
  devResetEngineVoiceRxStats,
  devStartEngineSyntheticVoice,
  devStopEngineSyntheticVoice,
  getEngineNetSnapshot,
  enginePttDown,
  enginePttUp,
  getEngineStatus,
  normalizeAudioStats,
  openBatterySettings as openNativeBatterySettings,
  startEngine,
  startEngineDiscovery,
  stopEngine,
  stopEngineDiscovery,
  subscribeToEngineEvents,
  type EngineConnectLinkResult,
  type EngineEventPayload,
  type EngineLifecycleState,
  type EngineNetActionResult,
  type EngineNetSnapshot,
  type EnginePermissionsStatus,
  type EngineResourceSnapshot,
  type EngineStartFailureReason,
  type EngineStartOptions,
  type EngineStartResult,
} from '../services/engine';
import { linkService, type PublicLinkServiceState } from '../services/link';
import {
  requestLocalNetworkPermission,
  requestNearbyWifiDevicesPermission,
  requestPostNotificationsPermission,
  requestRecordAudioPermission,
  type PermissionRequestOutcome,
} from '../services/permissions';

import { useSosStore } from './useSosStore';

const MAX_RECENT_EVENTS = 20;

export interface PublicDevIdentityInfo {
  peerIdHex: string;
  shortIdHex: string;
  teamIdHex: string;
}

/** Short-lived floor outcome for the PTT UI (press refused, or floor taken by a higher priority). */
export interface FloorNotice {
  roomId: number;
  kind: 'busy' | 'floor_lost';
  atMs: number;
}

export interface PublicDevKeyInfo {
  label: string;
  fingerprintHex: string;
}

interface PublicEngineStoreState {
  state: EngineLifecycleState;
  sinceMs: number;
  permissions: EnginePermissionsStatus;
  batteryOptimizationIgnored: boolean;
  sdkInt: number;
  events: EngineEventPayload[];
  netSnapshot: EngineNetSnapshot;
  linkState: PublicLinkServiceState;
  resourceSnapshot: EngineResourceSnapshot | null;
  floorLostCount: number;
  floorNotice: FloorNotice | null;
  discoveryStartedAtMs: number | null;
  firstPeerLatencyMs: number | null;
  devIdentity: PublicDevIdentityInfo | null;
  devKeyInfo: PublicDevKeyInfo | null;
  lastPingResult: string | null;
  lastEvent: EngineEventPayload | null;
  lastError: string | null;
  lastStartReason: EngineStartFailureReason | null;
  lastNetReason: string | null;
  busy: boolean;
  setPingResult: (result: string) => void;
  setLastEvent: (event: EngineEventPayload) => void;
  setLastError: (error: string | null) => void;
  setDevIdentity: (identity: PublicDevIdentityInfo | null) => void;
  setDevKeyInfo: (info: PublicDevKeyInfo | null) => void;
  setLinkState: (linkState: PublicLinkServiceState) => void;
  handleEngineEvent: (event: EngineEventPayload) => void;
  refreshStatus: () => void;
  refreshNetSnapshot: () => void;
  refreshResourceSnapshot: () => Promise<EngineResourceSnapshot>;
  start: (options?: EngineStartOptions) => Promise<EngineStartResult>;
  stop: () => Promise<void>;
  syncRealIdentity: () => Promise<EngineNetActionResult>;
  startDiscovery: () => Promise<EngineNetActionResult>;
  stopDiscovery: () => Promise<void>;
  connectPeer: (peerIdHex: string) => Promise<EngineConnectLinkResult>;
  disconnectLink: (linkId: string) => Promise<void>;
  sendHello: (linkId: string) => Promise<EngineNetActionResult>;
  sendTestBatch: (
    linkId: string,
    helloCount?: number
  ) => Promise<{ ok: boolean; sent: number; failedAt?: number; reason?: string }>;
  devPttDown: (
    roomId: number,
    priority?: number,
    timed?: { delayMs: number; holdMs: number }
  ) => Promise<EngineNetActionResult>;
  devPttUp: (roomId: number) => Promise<EngineNetActionResult>;
  pttDown: (roomId: number) => Promise<EngineNetActionResult>;
  pttUp: (roomId: number) => Promise<EngineNetActionResult>;
  devStartSyntheticVoice: (roomId: number) => Promise<EngineNetActionResult>;
  devStopSyntheticVoice: (roomId: number) => Promise<void>;
  devResetVoiceRxStats: () => Promise<void>;
  devSendFloorTest: (
    roomId: number,
    priority?: number,
    holdMs?: number
  ) => Promise<EngineNetActionResult>;
  requestRecordAudio: () => Promise<PermissionRequestOutcome>;
  requestPostNotifications: () => Promise<PermissionRequestOutcome>;
  requestNearbyWifiDevices: () => Promise<PermissionRequestOutcome>;
  requestLocalNetwork: () => Promise<PermissionRequestOutcome>;
  openBatterySettings: () => boolean;
  reset: () => void;
}

function makeInitialData() {
  return {
    state: 'STOPPED' as EngineLifecycleState,
    sinceMs: 0,
    permissions: {
      recordAudio: false,
      postNotifications: false,
      nearbyWifiDevices: false,
      localNetwork: false,
    },
    batteryOptimizationIgnored: false,
    sdkInt: 0,
    events: [] as EngineEventPayload[],
    netSnapshot: createEmptyNetSnapshot(),
    linkState: linkService.getPublicState(),
    resourceSnapshot: null as EngineResourceSnapshot | null,
    floorLostCount: 0,
    floorNotice: null,
    discoveryStartedAtMs: null as number | null,
    firstPeerLatencyMs: null as number | null,
    devIdentity: null as PublicDevIdentityInfo | null,
    devKeyInfo: null as PublicDevKeyInfo | null,
    lastPingResult: null as string | null,
    lastEvent: null as EngineEventPayload | null,
    lastError: null as string | null,
    lastStartReason: null as EngineStartFailureReason | null,
    lastNetReason: null as string | null,
    busy: false,
  };
}

export const useEngineStore = create<PublicEngineStoreState>((set, get) => ({
  ...makeInitialData(),

  setPingResult: (result) => set({ lastPingResult: result, lastError: null }),

  setLastEvent: (event) => get().handleEngineEvent(event),

  setLastError: (error) => set({ lastError: error }),

  setDevIdentity: (identity) => set({ devIdentity: identity }),

  setDevKeyInfo: (info) => set({ devKeyInfo: info }),

  setLinkState: (linkState) => set({ linkState }),

  handleEngineEvent: (event) => {
    linkService.handleEngineEvent(event);
    if (event.type === 'linkMessage') {
      // High-rate app traffic (sync / live / ctrl): never re-render the store per message.
      // Link counters reach the UI through LinkService's coalesced state subscription.
      return;
    }
    if (event.type === 'stats') {
      // Periodic telemetry: touch ONLY the stats fields so that subscribers of linkState,
      // events, peers or floors do not re-render. Rebuilding linkState / the events list per
      // stats tick re-rendered the whole DEV ChannelsScreen and stalled the JS thread
      // (~350 ms per tick on the A21s), delaying link messages and SQLite awaits.
      set((prev) => ({
        netSnapshot: {
          ...prev.netSnapshot,
          stats: event.stats,
          tcpStats: event.tcpStats,
          voiceRxStats: event.voiceRxStats ?? prev.netSnapshot.voiceRxStats ?? [],
          voiceTxStats: event.voiceTxStats ?? prev.netSnapshot.voiceTxStats,
          voiceRxAccounting: event.voiceRxAccounting ?? prev.netSnapshot.voiceRxAccounting,
          audio:
            event.audio !== undefined ? normalizeAudioStats(event.audio) : prev.netSnapshot.audio,
          schedulerWakeups: event.schedulerWakeups,
        },
      }));
      return;
    }
    const nextLinkState = linkService.getPublicState();
    set((prev) => {
      const nextEvents = [event, ...prev.events].slice(0, MAX_RECENT_EVENTS);
      if (event.type === 'state') {
        return {
          ...prev,
          state: event.state,
          sinceMs: event.tsMs,
          linkState: nextLinkState,
          lastEvent: event,
          events: nextEvents,
        };
      }
      if (event.type === 'error') {
        return {
          ...prev,
          linkState: nextLinkState,
          lastEvent: event,
          lastError: `${event.code}: ${event.message}`,
          events: nextEvents,
        };
      }
      if (event.type === 'peers') {
        const firstPeerLatencyMs =
          prev.firstPeerLatencyMs === null &&
          prev.discoveryStartedAtMs !== null &&
          event.peers.length > 0
            ? Math.max(0, Date.now() - prev.discoveryStartedAtMs)
            : prev.firstPeerLatencyMs;
        return {
          ...prev,
          linkState: nextLinkState,
          firstPeerLatencyMs,
          lastEvent: event,
          events: nextEvents,
          netSnapshot: {
            ...prev.netSnapshot,
            peers: event.peers,
          },
        };
      }
      if (event.type === 'floor') {
        const others = prev.netSnapshot.floors.filter((f) => f.roomId !== event.roomId);
        const updated = [
          ...others,
          {
            roomId: event.roomId,
            status: event.status,
            holderShortIdHex: event.holderShortIdHex,
            priority: event.priority,
          },
        ].sort((a, b) => a.roomId - b.roomId);
        return {
          ...prev,
          linkState: nextLinkState,
          floorLostCount:
            event.event === 'floor_lost' ? prev.floorLostCount + 1 : prev.floorLostCount,
          floorNotice:
            event.event === 'busy' || event.event === 'floor_lost'
              ? { roomId: event.roomId, kind: event.event, atMs: Date.now() }
              : prev.floorNotice,
          lastEvent: event,
          events: nextEvents,
          netSnapshot: {
            ...prev.netSnapshot,
            floors: updated,
          },
        };
      }
      return {
        ...prev,
        linkState: nextLinkState,
        lastEvent: event,
        events: nextEvents,
      };
    });
  },

  refreshStatus: () => {
    const status = getEngineStatus();
    const netSnapshot = getEngineNetSnapshot();
    set({
      state: status.state,
      sinceMs: status.sinceMs,
      permissions: { ...status.permissions },
      batteryOptimizationIgnored: status.batteryOptimizationIgnored,
      sdkInt: status.sdkInt,
      netSnapshot,
    });
  },

  refreshNetSnapshot: () => {
    const netSnapshot = getEngineNetSnapshot();
    set({ netSnapshot });
  },

  refreshResourceSnapshot: async () => {
    const snap = await devGetEngineResourceSnapshot();
    set({ resourceSnapshot: snap });
    return snap;
  },

  start: async (options) => {
    set({ busy: true });
    const result = await startEngine(options);
    if (result.ok) {
      // Automatically push real IdentityService team identity & room keys if present
      await linkService.syncIdentityToEngine(true);
    }
    const status = getEngineStatus();
    const netSnapshot = getEngineNetSnapshot();
    const linkState = linkService.getPublicState();
    if (result.ok) {
      set({
        busy: false,
        state: status.state,
        sinceMs: status.sinceMs,
        permissions: { ...status.permissions },
        batteryOptimizationIgnored: status.batteryOptimizationIgnored,
        sdkInt: status.sdkInt,
        netSnapshot,
        linkState,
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
        netSnapshot,
        linkState,
        lastStartReason: result.reason,
        lastError: result.reason,
      });
    }
    return result;
  },

  stop: async () => {
    set({ busy: true });
    await stopEngine();
    linkService.resetRuntimeLinks();
    const status = getEngineStatus();
    const netSnapshot = getEngineNetSnapshot();
    set({
      busy: false,
      state: status.state,
      sinceMs: status.sinceMs,
      permissions: { ...status.permissions },
      batteryOptimizationIgnored: status.batteryOptimizationIgnored,
      sdkInt: status.sdkInt,
      netSnapshot,
      linkState: linkService.getPublicState(),
      discoveryStartedAtMs: null,
      firstPeerLatencyMs: null,
      devKeyInfo: null,
    });
  },

  syncRealIdentity: async () => {
    const running = getEngineStatus().state === 'RUNNING';
    const res = await linkService.syncIdentityToEngine(running);
    set({
      netSnapshot: getEngineNetSnapshot(),
      linkState: linkService.getPublicState(),
      lastNetReason: res.ok ? null : res.reason,
      lastError: res.ok ? null : `syncIdentity: ${res.reason}`,
    });
    return res;
  },

  startDiscovery: async () => {
    const startedAt = Date.now();
    const res = await startEngineDiscovery();
    const netSnapshot = getEngineNetSnapshot();
    if (res.ok && netSnapshot.peers.length > 0) {
      linkService.handlePeersUpdated(netSnapshot.peers);
    }
    set({
      netSnapshot,
      linkState: linkService.getPublicState(),
      discoveryStartedAtMs: res.ok ? startedAt : null,
      firstPeerLatencyMs:
        res.ok && netSnapshot.peers.length > 0 ? Math.max(0, Date.now() - startedAt) : null,
      lastNetReason: res.ok ? null : res.reason,
      lastError: res.ok ? get().lastError : res.reason,
    });
    return res;
  },

  stopDiscovery: async () => {
    await stopEngineDiscovery();
    set({
      netSnapshot: getEngineNetSnapshot(),
      discoveryStartedAtMs: null,
      firstPeerLatencyMs: null,
      lastNetReason: null,
    });
  },

  connectPeer: async (peerIdHex) => {
    const res = await linkService.connectPeer(peerIdHex);
    set({
      linkState: linkService.getPublicState(),
      netSnapshot: getEngineNetSnapshot(),
      lastNetReason: res.ok ? null : res.reason,
    });
    return res;
  },

  disconnectLink: async (linkId) => {
    await linkService.disconnectLink(linkId);
    set({
      linkState: linkService.getPublicState(),
      netSnapshot: getEngineNetSnapshot(),
    });
  },

  sendHello: async (linkId) => {
    const res = await linkService.sendHello(linkId);
    set({
      linkState: linkService.getPublicState(),
      netSnapshot: getEngineNetSnapshot(),
      lastNetReason: res.ok ? null : res.reason,
    });
    return res;
  },

  sendTestBatch: async (linkId, helloCount = 100) => {
    const res = await linkService.sendTestBatch(linkId, helloCount);
    set({
      linkState: linkService.getPublicState(),
      netSnapshot: getEngineNetSnapshot(),
      lastNetReason: res.ok ? null : (res.reason ?? 'BATCH_FAILED'),
    });
    return res;
  },

  devPttDown: async (roomId, priority, timed) => {
    const res = await devEnginePttDown({ roomId, priority, ...timed });
    set({
      netSnapshot: getEngineNetSnapshot(),
      lastNetReason: res.ok ? null : res.reason,
    });
    return res;
  },

  pttDown: async (roomId) => {
    // While this phone's SOS is active, talk preempts everyone (ADR-042).
    const priority = useSosStore.getState().own !== null ? FloorPriority.EMERGENCY : undefined;
    const res = await enginePttDown(priority === undefined ? { roomId } : { roomId, priority });
    if (!res.ok) {
      set({ lastNetReason: res.reason });
    }
    return res;
  },

  pttUp: async (roomId) => {
    return enginePttUp({ roomId });
  },

  devPttUp: async (roomId) => {
    const res = await devEnginePttUp({ roomId });
    set({
      netSnapshot: getEngineNetSnapshot(),
      lastNetReason: res.ok ? null : res.reason,
    });
    return res;
  },

  devStartSyntheticVoice: async (roomId) => {
    const res = await devStartEngineSyntheticVoice({ roomId });
    set({
      netSnapshot: getEngineNetSnapshot(),
      lastNetReason: res.ok ? null : res.reason,
    });
    return res;
  },

  devStopSyntheticVoice: async (roomId) => {
    await devStopEngineSyntheticVoice({ roomId });
    set({ netSnapshot: getEngineNetSnapshot() });
  },

  devResetVoiceRxStats: async () => {
    await devResetEngineVoiceRxStats();
    set({ netSnapshot: getEngineNetSnapshot(), floorLostCount: 0 });
  },

  devSendFloorTest: async (roomId, priority, holdMs) => {
    const res = await devEngineSendFloorTest({ roomId, priority, holdMs });
    set({
      netSnapshot: getEngineNetSnapshot(),
      lastNetReason: res.ok ? null : res.reason,
    });
    return res;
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

  requestNearbyWifiDevices: async () => {
    const outcome = await requestNearbyWifiDevicesPermission();
    get().refreshStatus();
    return outcome;
  },

  requestLocalNetwork: async () => {
    const outcome = await requestLocalNetworkPermission();
    get().refreshStatus();
    return outcome;
  },

  openBatterySettings: () => openNativeBatterySettings(),

  reset: () => set(makeInitialData()),
}));

/**
 * Feeds native events to the links and to this store. It runs for the whole app: without it no
 * link is made, so an SOS from the login page would go nowhere. Returns a function that stops it.
 */
export function startEngineEvents(): () => void {
  const { refreshStatus, setLinkState, handleEngineEvent } = useEngineStore.getState();
  refreshStatus();
  const unsubLink = linkService.subscribeState(setLinkState);
  const subscription = subscribeToEngineEvents(handleEngineEvent);
  const appStateSub = AppState.addEventListener('change', (next) => {
    if (next === 'active') refreshStatus();
  });
  return () => {
    unsubLink();
    subscription.remove();
    appStateSub.remove();
  };
}
