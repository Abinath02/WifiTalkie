import type { EventSubscription } from 'expo-modules-core';

import WtEngineModule, {
  type CloseLinkParams,
  type ConnectLinkParams,
  type ConsoleEventPayload,
  type ConsoleInfo,
  type DevCryptoBenchmarks,
  type DevCryptoCaseResult,
  type DevCryptoCasesRequest,
  type DevCryptoCasesResponse,
  type DevCryptoEnvelopeCase,
  type DevCryptoMalformedSessionCase,
  type DevCryptoNegativeCase,
  type DevCryptoRecordCase,
  type DevPttDownParams,
  type DevPttUpParams,
  type PttParams,
  type PttFeedbackOptions,
  type VoiceOptions,
  type DevSendFloorTestParams,
  type DevSyntheticVoiceParams,
  type EngineAudioStats,
  type EngineConnectLinkResult,
  type EngineErrorEvent,
  type EngineEventPayload,
  type EngineFloorEvent,
  type EngineFloorStatus,
  type EngineLifecycleState,
  type EngineLinkClosedEvent,
  type EngineLinkEstablishedEvent,
  type EngineLinkHandshakeFrameEvent,
  type EngineLinkMessageEvent,
  type EngineLinkOpenedEvent,
  type EngineLinkRole,
  type EngineNetActionResult,
  type EngineNetSnapshot,
  type EngineNetStats,
  type EngineNetworkChangedEvent,
  type EngineSafetyEvent,
  type EngineBlackboxBurst,
  type EngineBlackboxList,
  type EngineBlackboxPlaybackState,
  type EngineMapFile,
  type EngineReminder,
  type EngineMapImportResult,
  type EngineMapPrefs,
  type EngineBlobImportResult,
  type EngineBlobItem,
  type EngineBlobStat,
  type EngineWifiInfo,
  type EnginePeerSnapshot,
  type EnginePeersEvent,
  type EnginePermissionsStatus,
  type EnginePingAckEvent,
  type EngineResourceSnapshot,
  type EngineRoomFloorSnapshot,
  type EngineStartFailureReason,
  type EngineStartOptions,
  type EngineStartResult,
  type EngineStateEvent,
  type EngineStatsEvent,
  type EngineStatus,
  type EngineStopResult,
  type EngineTcpLinkEvent,
  type EngineTcpStats,
  type EngineVoiceRxAccounting,
  type EngineVoiceRxSenderStats,
  type EngineVoiceTxStats,
  type RemoveRoomKeyParams,
  type SendHandshakeFrameParams,
  type SendMessageParams,
  type SetLocalIdentityParams,
  type SetPeerAuthenticatedParams,
  type SetRoomKeyParams,
  type SetSessionKeysParams,
} from '../../modules/wt-engine';
import { jsPasswordKdf, type PasswordKdf } from '../core/account';
import { createLogger } from '../core/logger';
import { bytesToHex, hexToBytes } from '../core/protocol';

export type {
  CloseLinkParams,
  ConnectLinkParams,
  ConsoleEventPayload,
  ConsoleInfo,
  DevCryptoBenchmarks,
  DevCryptoCaseResult,
  DevCryptoCasesRequest,
  DevCryptoCasesResponse,
  DevCryptoEnvelopeCase,
  DevCryptoMalformedSessionCase,
  DevCryptoNegativeCase,
  DevCryptoRecordCase,
  DevPttDownParams,
  DevPttUpParams,
  DevSendFloorTestParams,
  DevSyntheticVoiceParams,
  EngineAudioStats,
  EngineConnectLinkResult,
  EngineErrorEvent,
  EngineEventPayload,
  EngineFloorEvent,
  EngineFloorStatus,
  EngineLifecycleState,
  EngineLinkClosedEvent,
  EngineLinkEstablishedEvent,
  EngineLinkHandshakeFrameEvent,
  EngineLinkMessageEvent,
  EngineLinkOpenedEvent,
  EngineLinkRole,
  EngineNetActionResult,
  EngineNetSnapshot,
  EngineNetStats,
  EngineNetworkChangedEvent,
  EngineSafetyEvent,
  EngineBlackboxBurst,
  EngineBlackboxList,
  EngineBlackboxPlaybackState,
  EngineMapFile,
  EngineMapImportResult,
  EngineMapPrefs,
  EngineBlobImportResult,
  EngineBlobItem,
  EngineBlobStat,
  EngineWifiInfo,
  EnginePeerSnapshot,
  PttFeedbackOptions,
  VoiceOptions,
  EnginePeersEvent,
  EnginePermissionsStatus,
  EnginePingAckEvent,
  EngineResourceSnapshot,
  EngineRoomFloorSnapshot,
  EngineStartFailureReason,
  EngineStartOptions,
  EngineStartResult,
  EngineStateEvent,
  EngineStatsEvent,
  EngineStatus,
  EngineStopResult,
  EngineTcpLinkEvent,
  EngineTcpStats,
  EngineVoiceRxAccounting,
  EngineVoiceRxSenderStats,
  EngineVoiceTxStats,
  RemoveRoomKeyParams,
  SendHandshakeFrameParams,
  SendMessageParams,
  SetLocalIdentityParams,
  SetPeerAuthenticatedParams,
  SetRoomKeyParams,
  SetSessionKeysParams,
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
    nearbyWifiDevices: false,
    localNetwork: false,
  },
  batteryOptimizationIgnored: false,
  sdkInt: 0,
};

export const EMPTY_NET_STATS: EngineNetStats = {
  rxOk: 0,
  rxDropped: {},
  txVoicePackets: 0,
  txFloorPackets: 0,
  txDatagramsSent: 0,
  txSendErrors: 0,
  txNoKeyDrops: 0,
  addressMismatches: 0,
  sessionRotations: 0,
  peerCount: 0,
  replayTableSize: 0,
  subkeyCacheSize: 0,
};

export const EMPTY_TCP_STATS: EngineTcpStats = {
  activeLinks: 0,
  handshakeLinks: 0,
  establishedLinks: 0,
  acceptedTotal: 0,
  outboundTotal: 0,
  rejectedLinkCap: 0,
  rejectedHandshakeCap: 0,
  duplicateLinksClosed: 0,
  closedFatal: 0,
  closedTimeout: 0,
  framesAssembled: 0,
  messagesSent: 0,
  messagesReceived: 0,
};

export function createEmptyNetSnapshot(): EngineNetSnapshot {
  return {
    running: false,
    discoveryActive: false,
    udpPort: 0,
    tcpPort: 0,
    boundAddress: null,
    instanceName: null,
    schedulerWakeups: 0,
    peers: [],
    floors: [],
    voiceRxStats: [],
    voiceTxStats: {
      framesSent: 0,
      intervalMeanMs: 0,
      intervalP95Ms: 0,
      intervalMaxMs: 0,
      lateCount: 0,
    },
    voiceRxAccounting: {
      framesReceived: 0,
      framesForwarded: 0,
      dropsByReason: {},
    },
    stats: { ...EMPTY_NET_STATS, rxDropped: {} },
    tcpStats: { ...EMPTY_TCP_STATS },
  };
}

export const EMPTY_RESOURCE_SNAPSHOT: EngineResourceSnapshot = {
  totalFds: 0,
  fdsByType: {},
  totalThreads: 0,
  threadsByPrefix: {},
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

function normalizeNetActionResult(raw: unknown): EngineNetActionResult {
  if (raw && typeof raw === 'object') {
    const rec = raw as { ok?: unknown; reason?: unknown };
    if (rec.ok === true) {
      return { ok: true };
    }
    if (typeof rec.reason === 'string' && rec.reason.length > 0) {
      return { ok: false, reason: rec.reason };
    }
  }
  return { ok: false, reason: 'BRIDGE_ERROR' };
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
        nearbyWifiDevices: Boolean(raw?.permissions?.nearbyWifiDevices),
        localNetwork: Boolean(raw?.permissions?.localNetwork),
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

/** Native audio stats are cumulative counters; anything malformed is treated as absent. */
export function normalizeAudioStats(raw: unknown): EngineAudioStats | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const rec = raw as Partial<EngineAudioStats>;
  if (!rec.tx || typeof rec.tx !== 'object' || !rec.rx || typeof rec.rx !== 'object') {
    return null;
  }
  return {
    supported: Boolean(rec.supported),
    lastError: typeof rec.lastError === 'string' ? rec.lastError : null,
    tx: { ...rec.tx },
    rx: { ...rec.rx },
  };
}

export function getEngineNetSnapshot(): EngineNetSnapshot {
  if (!WtEngineModule || typeof WtEngineModule.getNetSnapshot !== 'function') {
    return createEmptyNetSnapshot();
  }
  try {
    const raw = WtEngineModule.getNetSnapshot();
    if (!raw || typeof raw !== 'object') {
      return createEmptyNetSnapshot();
    }
    return {
      running: Boolean(raw.running),
      discoveryActive: Boolean(raw.discoveryActive),
      udpPort: typeof raw.udpPort === 'number' ? raw.udpPort : 0,
      tcpPort: typeof raw.tcpPort === 'number' ? raw.tcpPort : 0,
      boundAddress: typeof raw.boundAddress === 'string' ? raw.boundAddress : null,
      instanceName: typeof raw.instanceName === 'string' ? raw.instanceName : null,
      schedulerWakeups: typeof raw.schedulerWakeups === 'number' ? raw.schedulerWakeups : 0,
      peers: Array.isArray(raw.peers) ? raw.peers : [],
      floors: Array.isArray(raw.floors) ? raw.floors : [],
      voiceRxStats: Array.isArray(raw.voiceRxStats) ? raw.voiceRxStats : [],
      voiceTxStats: raw.voiceTxStats
        ? {
            framesSent:
              typeof raw.voiceTxStats.framesSent === 'number' ? raw.voiceTxStats.framesSent : 0,
            intervalMeanMs:
              typeof raw.voiceTxStats.intervalMeanMs === 'number'
                ? raw.voiceTxStats.intervalMeanMs
                : 0,
            intervalP95Ms:
              typeof raw.voiceTxStats.intervalP95Ms === 'number'
                ? raw.voiceTxStats.intervalP95Ms
                : 0,
            intervalMaxMs:
              typeof raw.voiceTxStats.intervalMaxMs === 'number'
                ? raw.voiceTxStats.intervalMaxMs
                : 0,
            lateCount:
              typeof raw.voiceTxStats.lateCount === 'number' ? raw.voiceTxStats.lateCount : 0,
          }
        : { framesSent: 0, intervalMeanMs: 0, intervalP95Ms: 0, intervalMaxMs: 0, lateCount: 0 },
      voiceRxAccounting: raw.voiceRxAccounting
        ? {
            framesReceived:
              typeof raw.voiceRxAccounting.framesReceived === 'number'
                ? raw.voiceRxAccounting.framesReceived
                : 0,
            framesForwarded:
              typeof raw.voiceRxAccounting.framesForwarded === 'number'
                ? raw.voiceRxAccounting.framesForwarded
                : 0,
            dropsByReason: raw.voiceRxAccounting.dropsByReason
              ? { ...raw.voiceRxAccounting.dropsByReason }
              : {},
          }
        : { framesReceived: 0, framesForwarded: 0, dropsByReason: {} },
      audio: normalizeAudioStats(raw.audio),
      stats: raw.stats
        ? {
            ...EMPTY_NET_STATS,
            ...raw.stats,
            rxDropped: raw.stats.rxDropped ? { ...raw.stats.rxDropped } : {},
          }
        : { ...EMPTY_NET_STATS, rxDropped: {} },
      tcpStats: raw.tcpStats ? { ...EMPTY_TCP_STATS, ...raw.tcpStats } : { ...EMPTY_TCP_STATS },
    };
  } catch (err) {
    log.error('Engine getNetSnapshot threw', {
      message: err instanceof Error ? err.message : String(err),
    });
    return createEmptyNetSnapshot();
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

export async function setEngineLocalIdentity(
  params: SetLocalIdentityParams
): Promise<EngineNetActionResult> {
  if (!WtEngineModule || typeof WtEngineModule.setLocalIdentity !== 'function') {
    return { ok: false, reason: 'BRIDGE_UNAVAILABLE' };
  }
  try {
    const raw = await WtEngineModule.setLocalIdentity(params);
    return normalizeNetActionResult(raw);
  } catch (err) {
    log.error('setLocalIdentity threw', {
      message: err instanceof Error ? err.message : String(err),
    });
    return { ok: false, reason: 'BRIDGE_ERROR' };
  }
}

export async function setEngineRoomKey(params: SetRoomKeyParams): Promise<EngineNetActionResult> {
  if (!WtEngineModule || typeof WtEngineModule.setRoomKey !== 'function') {
    return { ok: false, reason: 'BRIDGE_UNAVAILABLE' };
  }
  try {
    const raw = await WtEngineModule.setRoomKey(params);
    return normalizeNetActionResult(raw);
  } catch {
    // Never log error message here in case any native/JS wrapper includes input parameters.
    log.error('setRoomKey threw', { roomId: params.roomId, keyEpoch: params.keyEpoch });
    return { ok: false, reason: 'BRIDGE_ERROR' };
  }
}

export async function removeEngineRoomKey(params: RemoveRoomKeyParams): Promise<{ ok: true }> {
  if (!WtEngineModule || typeof WtEngineModule.removeRoomKey !== 'function') {
    return { ok: true };
  }
  try {
    await WtEngineModule.removeRoomKey(params);
    return { ok: true };
  } catch {
    log.error('removeRoomKey threw', { roomId: params.roomId });
    return { ok: true };
  }
}

export async function startEngineDiscovery(): Promise<EngineNetActionResult> {
  if (!WtEngineModule || typeof WtEngineModule.startDiscovery !== 'function') {
    return { ok: false, reason: 'BRIDGE_UNAVAILABLE' };
  }
  try {
    const raw = await WtEngineModule.startDiscovery();
    return normalizeNetActionResult(raw);
  } catch (err) {
    log.error('startDiscovery threw', {
      message: err instanceof Error ? err.message : String(err),
    });
    return { ok: false, reason: 'BRIDGE_ERROR' };
  }
}

export async function stopEngineDiscovery(): Promise<{ ok: true }> {
  if (!WtEngineModule || typeof WtEngineModule.stopDiscovery !== 'function') {
    return { ok: true };
  }
  try {
    await WtEngineModule.stopDiscovery();
    return { ok: true };
  } catch (err) {
    log.error('stopDiscovery threw', {
      message: err instanceof Error ? err.message : String(err),
    });
    return { ok: true };
  }
}

export async function connectEngineLink(
  params: ConnectLinkParams
): Promise<EngineConnectLinkResult> {
  if (!WtEngineModule || typeof WtEngineModule.connectLink !== 'function') {
    return { ok: false, reason: 'BRIDGE_UNAVAILABLE' };
  }
  try {
    const raw = await WtEngineModule.connectLink(params);
    if (raw && raw.ok === true && typeof raw.linkId === 'string') {
      return { ok: true, linkId: raw.linkId };
    }
    if (raw && raw.ok === false && typeof raw.reason === 'string') {
      return { ok: false, reason: raw.reason };
    }
    return { ok: false, reason: 'BRIDGE_ERROR' };
  } catch {
    log.error('connectLink threw');
    return { ok: false, reason: 'BRIDGE_ERROR' };
  }
}

/** Phone hub bridge (ADR-052): which hubs at other sites `connectLink` may dial. */
export async function setEngineStaticPeers(
  peers: { peerIdHex: string; host: string; port: number }[]
): Promise<boolean> {
  if (!WtEngineModule || typeof WtEngineModule.setStaticPeers !== 'function') return false;
  try {
    return (await WtEngineModule.setStaticPeers({ peers })).ok === true;
  } catch {
    log.error('setStaticPeers threw');
    return false;
  }
}

/** Phone hub bridge (ADR-052): links on which the native engine tunnels voice and floor. */
export async function setEngineHubLinks(linkIds: string[]): Promise<boolean> {
  if (!WtEngineModule || typeof WtEngineModule.setHubLinks !== 'function') return false;
  try {
    return (await WtEngineModule.setHubLinks({ linkIds })).ok === true;
  } catch {
    log.error('setHubLinks threw');
    return false;
  }
}

export async function getEngineHubRelayStats(): Promise<
  { linkId: string; udpIn: number; udpOut: number }[]
> {
  if (!WtEngineModule || typeof WtEngineModule.getHubRelayStats !== 'function') return [];
  try {
    const raw = await WtEngineModule.getHubRelayStats();
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

/** The native side of a phone-served web console (ADR-053). */
export interface ConsoleNative {
  start(port: number): Promise<{ ok: true; info: ConsoleInfo } | { ok: false; reason: string }>;
  stop(): Promise<void>;
  info(): ConsoleInfo | null;
  respond(id: number, status: number, body: string): void;
  notify(topic: string): void;
  setNames(names: Record<string, string>): void;
  subscribe(listener: (e: ConsoleEventPayload) => void): () => void;
}

export const consoleNative: ConsoleNative = {
  async start(port) {
    if (!WtEngineModule || typeof WtEngineModule.startConsole !== 'function') {
      return { ok: false, reason: 'UNAVAILABLE' };
    }
    try {
      const r = await WtEngineModule.startConsole({ port });
      if (!r.ok) return { ok: false, reason: r.reason };
      return {
        ok: true,
        info: {
          ip: r.ip,
          httpPort: r.httpPort,
          httpsPort: r.httpsPort ?? null,
          pin: r.pin,
          fingerprint: r.fingerprint ?? null,
        },
      };
    } catch {
      return { ok: false, reason: 'START_FAILED' };
    }
  },
  async stop() {
    try {
      await WtEngineModule?.stopConsole?.();
    } catch {
      log.warn('stopConsole threw');
    }
  },
  info() {
    try {
      return WtEngineModule?.getConsoleInfo?.() ?? null;
    } catch {
      return null;
    }
  },
  respond(id, status, body) {
    try {
      WtEngineModule?.consoleRespond?.({ id, status, body });
    } catch {
      log.warn('consoleRespond threw');
    }
  },
  notify(topic) {
    try {
      WtEngineModule?.consoleNotify?.({ topic });
    } catch {
      // the console just misses one refresh hint
    }
  },
  setNames(names) {
    try {
      WtEngineModule?.setConsoleNames?.({ names });
    } catch {
      // busy notices fall back to short ids
    }
  },
  subscribe(listener) {
    if (!WtEngineModule) return () => undefined;
    try {
      const sub = WtEngineModule.addListener('onConsoleEvent', listener);
      return () => sub.remove();
    } catch {
      return () => undefined;
    }
  },
};

export async function sendEngineHandshakeFrame(
  params: SendHandshakeFrameParams
): Promise<EngineNetActionResult> {
  if (!WtEngineModule || typeof WtEngineModule.sendHandshakeFrame !== 'function') {
    return { ok: false, reason: 'BRIDGE_UNAVAILABLE' };
  }
  try {
    const raw = await WtEngineModule.sendHandshakeFrame(params);
    return normalizeNetActionResult(raw);
  } catch {
    log.error('sendHandshakeFrame threw', { linkId: params.linkId });
    return { ok: false, reason: 'BRIDGE_ERROR' };
  }
}

export async function setEngineSessionKeys(
  params: SetSessionKeysParams
): Promise<EngineNetActionResult> {
  if (!WtEngineModule || typeof WtEngineModule.setSessionKeys !== 'function') {
    return { ok: false, reason: 'BRIDGE_UNAVAILABLE' };
  }
  try {
    const raw = await WtEngineModule.setSessionKeys(params);
    return normalizeNetActionResult(raw);
  } catch {
    // Never log exception message or params (contain session keys).
    log.error('setSessionKeys threw', { linkId: params.linkId, role: params.role });
    return { ok: false, reason: 'BRIDGE_ERROR' };
  }
}

export async function sendEngineMessage(params: SendMessageParams): Promise<EngineNetActionResult> {
  if (!WtEngineModule || typeof WtEngineModule.sendMessage !== 'function') {
    return { ok: false, reason: 'BRIDGE_UNAVAILABLE' };
  }
  try {
    const raw = await WtEngineModule.sendMessage(params);
    return normalizeNetActionResult(raw);
  } catch {
    log.error('sendMessage threw', { linkId: params.linkId });
    return { ok: false, reason: 'BRIDGE_ERROR' };
  }
}

export async function closeEngineLink(params: CloseLinkParams): Promise<{ ok: true }> {
  if (!WtEngineModule || typeof WtEngineModule.closeLink !== 'function') {
    return { ok: true };
  }
  try {
    await WtEngineModule.closeLink(params);
    return { ok: true };
  } catch {
    log.error('closeLink threw', { linkId: params.linkId });
    return { ok: true };
  }
}

export async function setEnginePeerAuthenticated(
  params: SetPeerAuthenticatedParams
): Promise<EngineNetActionResult> {
  if (!WtEngineModule || typeof WtEngineModule.setPeerAuthenticated !== 'function') {
    return { ok: false, reason: 'BRIDGE_UNAVAILABLE' };
  }
  try {
    const raw = await WtEngineModule.setPeerAuthenticated(params);
    return normalizeNetActionResult(raw);
  } catch {
    log.error('setPeerAuthenticated threw');
    return { ok: false, reason: 'BRIDGE_ERROR' };
  }
}

export async function devStartEngineSyntheticVoice(
  params: DevSyntheticVoiceParams
): Promise<EngineNetActionResult> {
  if (!__DEV__) {
    return { ok: false, reason: 'DEV_ONLY' };
  }
  if (!WtEngineModule || typeof WtEngineModule.devStartSyntheticVoice !== 'function') {
    return { ok: false, reason: 'BRIDGE_UNAVAILABLE' };
  }
  try {
    const raw = await WtEngineModule.devStartSyntheticVoice(params);
    return normalizeNetActionResult(raw);
  } catch {
    log.error('devStartSyntheticVoice threw', { roomId: params.roomId });
    return { ok: false, reason: 'BRIDGE_ERROR' };
  }
}

export async function devStopEngineSyntheticVoice(
  params: DevSyntheticVoiceParams
): Promise<{ ok: true }> {
  if (!__DEV__) {
    return { ok: true };
  }
  if (!WtEngineModule || typeof WtEngineModule.devStopSyntheticVoice !== 'function') {
    return { ok: true };
  }
  try {
    await WtEngineModule.devStopSyntheticVoice(params);
    return { ok: true };
  } catch {
    log.error('devStopSyntheticVoice threw', { roomId: params.roomId });
    return { ok: true };
  }
}

export async function devResetEngineVoiceRxStats(): Promise<{ ok: true }> {
  if (!__DEV__) {
    return { ok: true };
  }
  if (!WtEngineModule || typeof WtEngineModule.devResetVoiceRxStats !== 'function') {
    return { ok: true };
  }
  try {
    await WtEngineModule.devResetVoiceRxStats();
    return { ok: true };
  } catch {
    log.error('devResetVoiceRxStats threw');
    return { ok: true };
  }
}

export async function devEnginePttDown(params: DevPttDownParams): Promise<EngineNetActionResult> {
  if (!__DEV__) {
    return { ok: false, reason: 'DEV_ONLY' };
  }
  if (!WtEngineModule || typeof WtEngineModule.devPttDown !== 'function') {
    return { ok: false, reason: 'BRIDGE_UNAVAILABLE' };
  }
  try {
    const raw = await WtEngineModule.devPttDown(params);
    return normalizeNetActionResult(raw);
  } catch (err) {
    log.error('devPttDown threw', {
      message: err instanceof Error ? err.message : String(err),
    });
    return { ok: false, reason: 'BRIDGE_ERROR' };
  }
}

export async function devEnginePttUp(params: DevPttUpParams): Promise<EngineNetActionResult> {
  if (!__DEV__) {
    return { ok: false, reason: 'DEV_ONLY' };
  }
  if (!WtEngineModule || typeof WtEngineModule.devPttUp !== 'function') {
    return { ok: false, reason: 'BRIDGE_UNAVAILABLE' };
  }
  try {
    const raw = await WtEngineModule.devPttUp(params);
    return normalizeNetActionResult(raw);
  } catch (err) {
    log.error('devPttUp threw', {
      message: err instanceof Error ? err.message : String(err),
    });
    return { ok: false, reason: 'BRIDGE_ERROR' };
  }
}

export const DEFAULT_PTT_FEEDBACK_OPTIONS: PttFeedbackOptions = {
  tones: true,
  haptics: true,
  overBeep: true,
};

/** Coerces a bridge value to options; anything missing or malformed falls back to `fallback`. */
export function normalizePttFeedbackOptions(
  raw: unknown,
  fallback: PttFeedbackOptions = DEFAULT_PTT_FEEDBACK_OPTIONS
): PttFeedbackOptions {
  const r = (raw !== null && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const pick = (k: keyof PttFeedbackOptions) =>
    typeof r[k] === 'boolean' ? (r[k] as boolean) : fallback[k];
  return { tones: pick('tones'), haptics: pick('haptics'), overBeep: pick('overBeep') };
}

/** Current PTT cue switches (defaults when the native module is missing). */
export function getPttFeedbackOptions(): PttFeedbackOptions {
  if (!WtEngineModule || typeof WtEngineModule.getPttFeedbackOptions !== 'function') {
    return { ...DEFAULT_PTT_FEEDBACK_OPTIONS };
  }
  try {
    return normalizePttFeedbackOptions(WtEngineModule.getPttFeedbackOptions());
  } catch (err) {
    log.error('getPttFeedbackOptions threw', {
      message: err instanceof Error ? err.message : String(err),
    });
    return { ...DEFAULT_PTT_FEEDBACK_OPTIONS };
  }
}

/** Saves changed PTT cue switches; resolves to the stored options, or null on failure. */
export async function setPttFeedbackOptions(
  patch: Partial<PttFeedbackOptions>
): Promise<PttFeedbackOptions | null> {
  if (!WtEngineModule || typeof WtEngineModule.setPttFeedbackOptions !== 'function') {
    return null;
  }
  try {
    return normalizePttFeedbackOptions(await WtEngineModule.setPttFeedbackOptions(patch));
  } catch (err) {
    log.error('setPttFeedbackOptions threw', {
      message: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

export const DEFAULT_VOICE_OPTIONS: VoiceOptions = {
  noiseSuppression: true,
  silenceTrim: true,
  vox: false,
  mlAvailable: false,
};

/** Coerces a bridge value to voice options; missing or malformed fields use `fallback`. */
export function normalizeVoiceOptions(
  raw: unknown,
  fallback: VoiceOptions = DEFAULT_VOICE_OPTIONS
): VoiceOptions {
  const r = (raw !== null && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const pick = (k: keyof VoiceOptions) =>
    typeof r[k] === 'boolean' ? (r[k] as boolean) : fallback[k];
  return {
    noiseSuppression: pick('noiseSuppression'),
    silenceTrim: pick('silenceTrim'),
    vox: pick('vox'),
    mlAvailable: pick('mlAvailable'),
  };
}

/** Current voice processing switches (ADR-047); defaults when the native module is missing. */
export function getVoiceOptions(): VoiceOptions {
  if (!WtEngineModule || typeof WtEngineModule.getVoiceOptions !== 'function') {
    return { ...DEFAULT_VOICE_OPTIONS };
  }
  try {
    return normalizeVoiceOptions(WtEngineModule.getVoiceOptions());
  } catch (err) {
    log.error('getVoiceOptions threw', {
      message: err instanceof Error ? err.message : String(err),
    });
    return { ...DEFAULT_VOICE_OPTIONS };
  }
}

/** Saves changed voice switches (applied at once when online); null on failure. */
export async function setVoiceOptions(
  patch: Partial<Omit<VoiceOptions, 'mlAvailable'>>
): Promise<VoiceOptions | null> {
  if (!WtEngineModule || typeof WtEngineModule.setVoiceOptions !== 'function') {
    return null;
  }
  try {
    return normalizeVoiceOptions(await WtEngineModule.setVoiceOptions(patch));
  } catch (err) {
    log.error('setVoiceOptions threw', {
      message: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/** Native blob store (ADR-044). Every wrapper resolves; failures read as missing / false. */
export const nativeBlobs = {
  available(): boolean {
    return !!WtEngineModule && typeof WtEngineModule.blobStat === 'function';
  },
  async stat(hash: string): Promise<EngineBlobStat> {
    if (!nativeBlobs.available()) return { state: 'missing', size: 0, uri: null };
    try {
      return await WtEngineModule!.blobStat(hash);
    } catch {
      return { state: 'missing', size: 0, uri: null };
    }
  },
  async read(hash: string, offset: number, length: number): Promise<string | null> {
    if (!nativeBlobs.available()) return null;
    try {
      const res = await WtEngineModule!.blobRead({ hash, offset, length });
      return res.ok && typeof res.hex === 'string' ? res.hex : null;
    } catch {
      return null;
    }
  },
  async begin(hash: string, size: number): Promise<boolean> {
    if (!nativeBlobs.available()) return false;
    try {
      return (await WtEngineModule!.blobBegin({ hash, size })) === true;
    } catch {
      return false;
    }
  },
  async write(hash: string, offset: number, hex: string): Promise<boolean> {
    if (!nativeBlobs.available()) return false;
    try {
      return (await WtEngineModule!.blobWrite({ hash, offset, hex })) === true;
    } catch {
      return false;
    }
  },
  async finish(hash: string): Promise<boolean> {
    if (!nativeBlobs.available()) return false;
    try {
      return (await WtEngineModule!.blobFinish(hash)) === true;
    } catch {
      return false;
    }
  },
  /** Everything stored (ADR-068); null when it cannot be read. */
  async list(): Promise<EngineBlobItem[] | null> {
    if (typeof WtEngineModule?.blobList !== 'function') return null;
    try {
      return await WtEngineModule.blobList();
    } catch {
      return null;
    }
  },
  async remove(hash: string): Promise<boolean> {
    if (typeof WtEngineModule?.blobRemove !== 'function') return false;
    try {
      return (await WtEngineModule.blobRemove(hash)) === true;
    } catch {
      return false;
    }
  },
  /** Deletes all files. Resolves to the number deleted. */
  async clear(): Promise<number> {
    if (typeof WtEngineModule?.blobClear !== 'function') return 0;
    try {
      return await WtEngineModule.blobClear();
    } catch {
      return 0;
    }
  },
  async importImage(uri: string, maxEdge = 1600, quality = 80): Promise<EngineBlobImportResult> {
    if (!nativeBlobs.available()) return { ok: false, reason: 'UNAVAILABLE' };
    try {
      return await WtEngineModule!.blobImportImage({ uri, maxEdge, quality });
    } catch {
      return { ok: false, reason: 'IMPORT_FAILED' };
    }
  },
  async importFile(uri: string): Promise<EngineBlobImportResult> {
    if (!nativeBlobs.available()) return { ok: false, reason: 'UNAVAILABLE' };
    try {
      return await WtEngineModule!.blobImportFile({ uri });
    } catch {
      return { ok: false, reason: 'IMPORT_FAILED' };
    }
  },
  async share(hash: string, mime: string, name: string): Promise<EngineNetActionResult> {
    if (!nativeBlobs.available()) return { ok: false, reason: 'UNAVAILABLE' };
    try {
      return await WtEngineModule!.blobShare({ hash, mime, name });
    } catch {
      return { ok: false, reason: 'SHARE_FAILED' };
    }
  },
};

/** This phone's Wi-Fi link for the HUD (ADR-043). Never throws. */ export function getWifiInfo(): EngineWifiInfo {
  if (!WtEngineModule || typeof WtEngineModule.getWifiInfo !== 'function') {
    return { connected: false };
  }
  try {
    return WtEngineModule.getWifiInfo();
  } catch {
    log.error('getWifiInfo threw');
    return { connected: false };
  }
}

/** Man-down alarm switch (ADR-042). */
export function getManDownEnabled(): boolean {
  if (!WtEngineModule || typeof WtEngineModule.getManDownEnabled !== 'function') {
    return false;
  }
  try {
    return WtEngineModule.getManDownEnabled() === true;
  } catch {
    log.error('getManDownEnabled threw');
    return false;
  }
}

export async function setManDownEnabled(enabled: boolean): Promise<EngineNetActionResult> {
  if (!WtEngineModule || typeof WtEngineModule.setManDownEnabled !== 'function') {
    return { ok: false, reason: 'MODULE_UNAVAILABLE' };
  }
  try {
    return await WtEngineModule.setManDownEnabled({ enabled });
  } catch {
    log.error('setManDownEnabled threw');
    return { ok: false, reason: 'SET_MAN_DOWN_FAILED' };
  }
}

/** "I'm OK": cancels a running man-down countdown (ADR-042). */
export function safetyImOk(): void {
  if (!WtEngineModule || typeof WtEngineModule.safetyImOk !== 'function') return;
  try {
    WtEngineModule.safetyImOk();
  } catch {
    log.error('safetyImOk threw');
  }
}

/** Loud alarm for a teammate's SOS (ADR-042). */
export async function postSosAlarm(params: {
  key: number;
  title: string;
  text: string;
}): Promise<EngineNetActionResult> {
  if (!WtEngineModule || typeof WtEngineModule.postSosAlarm !== 'function') {
    return { ok: false, reason: 'MODULE_UNAVAILABLE' };
  }
  try {
    return await WtEngineModule.postSosAlarm(params);
  } catch {
    log.error('postSosAlarm threw');
    return { ok: false, reason: 'NOTIFY_FAILED' };
  }
}

/** "Everybody out" (ADR-071): sounds again and again until it is cancelled. */
export async function postEvacuationAlarm(params: {
  title: string;
  text: string;
}): Promise<EngineNetActionResult> {
  if (!WtEngineModule || typeof WtEngineModule.postEvacuationAlarm !== 'function') {
    return { ok: false, reason: 'MODULE_UNAVAILABLE' };
  }
  try {
    return await WtEngineModule.postEvacuationAlarm(params);
  } catch {
    log.error('postEvacuationAlarm threw');
    return { ok: false, reason: 'NOTIFY_FAILED' };
  }
}

export function cancelEvacuationAlarm(): void {
  if (!WtEngineModule || typeof WtEngineModule.cancelEvacuationAlarm !== 'function') return;
  try {
    WtEngineModule.cancelEvacuationAlarm();
  } catch {
    log.error('cancelEvacuationAlarm threw');
  }
}

export function cancelSosAlarm(key: number): void {
  if (!WtEngineModule || typeof WtEngineModule.cancelSosAlarm !== 'function') return;
  try {
    WtEngineModule.cancelSosAlarm(key);
  } catch {
    log.error('cancelSosAlarm threw');
  }
}

/** Battery saver (ADR-041): true = the low-latency Wi-Fi lock is not held. */
export function getPowerSaver(): boolean {
  if (!WtEngineModule || typeof WtEngineModule.getPowerSaver !== 'function') {
    return false;
  }
  try {
    return WtEngineModule.getPowerSaver() === true;
  } catch (err) {
    log.error('getPowerSaver threw', {
      message: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

/**
 * scrypt for the login (ADR-062). JavaScript needs over 10 s for it on a phone; it is only the
 * fallback when the native module is missing. Its input and output are secret: never logged.
 */
export const nativePasswordKdf: PasswordKdf = async (password, salt, params) => {
  if (!WtEngineModule || typeof WtEngineModule.derivePasswordKey !== 'function') {
    return jsPasswordKdf(password, salt, params);
  }
  let hex: string | null;
  try {
    hex = await WtEngineModule.derivePasswordKey({
      passwordHex: bytesToHex(password),
      saltHex: bytesToHex(salt),
      ...params,
    });
  } catch {
    hex = null;
  }
  if (hex === null || !/^[0-9a-f]{64}$/.test(hex)) throw new Error('Password check failed');
  return hexToBytes(hex);
};

/** Stores battery saver natively; applies at once while online (ADR-041). */
export async function setPowerSaver(enabled: boolean): Promise<EngineNetActionResult> {
  if (!WtEngineModule || typeof WtEngineModule.setPowerSaver !== 'function') {
    return { ok: false, reason: 'MODULE_UNAVAILABLE' };
  }
  try {
    return await WtEngineModule.setPowerSaver({ enabled });
  } catch (err) {
    log.error('setPowerSaver threw', {
      message: err instanceof Error ? err.message : String(err),
    });
    return { ok: false, reason: 'SET_POWER_SAVER_FAILED' };
  }
}

/** Posts or replaces the background chat alert for key (ADR-041). Content is never logged. */
export async function postMessageNotification(params: {
  key: number;
  title: string;
  text: string;
}): Promise<EngineNetActionResult> {
  if (!WtEngineModule || typeof WtEngineModule.postMessageNotification !== 'function') {
    return { ok: false, reason: 'MODULE_UNAVAILABLE' };
  }
  try {
    return await WtEngineModule.postMessageNotification(params);
  } catch {
    log.error('postMessageNotification threw');
    return { ok: false, reason: 'NOTIFY_FAILED' };
  }
}

let lastReminders: string | null = null;

/** Replaces the planned notifications (ADR-063). Called on every message, so equal lists stop here. */
export async function setReminders(items: EngineReminder[]): Promise<EngineNetActionResult> {
  if (!WtEngineModule || typeof WtEngineModule.setReminders !== 'function') {
    return { ok: false, reason: 'MODULE_UNAVAILABLE' };
  }
  const key = JSON.stringify(items);
  if (key === lastReminders) return { ok: true };
  lastReminders = key;
  try {
    return await WtEngineModule.setReminders({ items });
  } catch {
    lastReminders = null;
    log.error('setReminders threw');
    return { ok: false, reason: 'NOTIFY_FAILED' };
  }
}

/** Clears every background chat alert (ADR-041). */
export function cancelMessageNotifications(): void {
  if (!WtEngineModule || typeof WtEngineModule.cancelMessageNotifications !== 'function') {
    return;
  }
  try {
    WtEngineModule.cancelMessageNotifications();
  } catch {
    log.error('cancelMessageNotifications threw');
  }
}

/** Channel this phone listens to and talks on (ADR-038); null = not chosen yet. */
export function getListenRoom(): number | null {
  if (!WtEngineModule || typeof WtEngineModule.getListenRoom !== 'function') {
    return null;
  }
  try {
    const v: unknown = WtEngineModule.getListenRoom();
    return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null;
  } catch (err) {
    log.error('getListenRoom threw', {
      message: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/** Stores the listen/talk channel natively; the engine plays only that room (ADR-038). */
export async function setListenRoom(roomId: number | null): Promise<EngineNetActionResult> {
  if (!WtEngineModule || typeof WtEngineModule.setListenRoom !== 'function') {
    return { ok: false, reason: 'MODULE_UNAVAILABLE' };
  }
  try {
    return await WtEngineModule.setListenRoom({ roomId });
  } catch (err) {
    log.error('setListenRoom threw', {
      message: err instanceof Error ? err.message : String(err),
    });
    return { ok: false, reason: 'SET_LISTEN_ROOM_FAILED' };
  }
}

/** User PTT press for `roomId`. Fails with `NO_ROOM_KEY` if the engine holds no key for it. */
export async function enginePttDown(params: PttParams): Promise<EngineNetActionResult> {
  if (!WtEngineModule || typeof WtEngineModule.pttDown !== 'function') {
    return { ok: false, reason: 'BRIDGE_UNAVAILABLE' };
  }
  try {
    const raw = await WtEngineModule.pttDown(params);
    return normalizeNetActionResult(raw);
  } catch (err) {
    log.error('pttDown threw', {
      message: err instanceof Error ? err.message : String(err),
    });
    return { ok: false, reason: 'BRIDGE_ERROR' };
  }
}

/** User PTT release for `roomId`. */
export async function enginePttUp(params: PttParams): Promise<EngineNetActionResult> {
  if (!WtEngineModule || typeof WtEngineModule.pttUp !== 'function') {
    return { ok: false, reason: 'BRIDGE_UNAVAILABLE' };
  }
  try {
    const raw = await WtEngineModule.pttUp({ roomId: params.roomId });
    return normalizeNetActionResult(raw);
  } catch (err) {
    log.error('pttUp threw', {
      message: err instanceof Error ? err.message : String(err),
    });
    return { ok: false, reason: 'BRIDGE_ERROR' };
  }
}

export async function devEngineSendFloorTest(
  params: DevSendFloorTestParams
): Promise<EngineNetActionResult> {
  if (!__DEV__) {
    return { ok: false, reason: 'DEV_ONLY' };
  }
  if (!WtEngineModule || typeof WtEngineModule.devSendFloorTest !== 'function') {
    return { ok: false, reason: 'BRIDGE_UNAVAILABLE' };
  }
  try {
    const raw = await WtEngineModule.devSendFloorTest(params);
    return normalizeNetActionResult(raw);
  } catch (err) {
    log.error('devSendFloorTest threw', {
      message: err instanceof Error ? err.message : String(err),
    });
    return { ok: false, reason: 'BRIDGE_ERROR' };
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

export async function devGetEngineResourceSnapshot(): Promise<EngineResourceSnapshot> {
  if (!__DEV__) {
    return { ...EMPTY_RESOURCE_SNAPSHOT, fdsByType: {}, threadsByPrefix: {} };
  }
  if (!WtEngineModule || typeof WtEngineModule.devResourceSnapshot !== 'function') {
    return { ...EMPTY_RESOURCE_SNAPSHOT, fdsByType: {}, threadsByPrefix: {} };
  }
  try {
    return await WtEngineModule.devResourceSnapshot();
  } catch (err) {
    log.warn('devResourceSnapshot threw', {
      message: err instanceof Error ? err.message : String(err),
    });
    return { ...EMPTY_RESOURCE_SNAPSHOT, fdsByType: {}, threadsByPrefix: {} };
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
        } else if (payload.type === 'error') {
          log.debug('Received onEngineEvent', {
            type: payload.type,
            code: payload.code,
            tsMs: payload.tsMs,
          });
        } else if (payload.type === 'floor') {
          log.debug('Received onEngineEvent', {
            type: payload.type,
            roomId: payload.roomId,
            status: payload.status,
            tsMs: payload.tsMs,
          });
        } else if (payload.type === 'tcp_link') {
          log.debug('Received onEngineEvent', {
            type: payload.type,
            action: payload.action,
            reason: payload.reason ?? null,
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

/** Blackbox recording (ADR-045). Every wrapper resolves or returns; failures read as off/empty. */
export const nativeBlackbox = {
  getEnabled(): boolean {
    try {
      return WtEngineModule?.getBlackboxEnabled?.() === true;
    } catch {
      log.error('getBlackboxEnabled threw');
      return false;
    }
  },
  async setEnabled(enabled: boolean): Promise<EngineNetActionResult> {
    if (typeof WtEngineModule?.setBlackboxEnabled !== 'function') {
      return { ok: false, reason: 'MODULE_UNAVAILABLE' };
    }
    try {
      return await WtEngineModule.setBlackboxEnabled({ enabled });
    } catch {
      log.error('setBlackboxEnabled threw');
      return { ok: false, reason: 'SET_BLACKBOX_FAILED' };
    }
  },
  async list(): Promise<EngineBlackboxList> {
    if (typeof WtEngineModule?.blackboxList !== 'function') {
      return { ok: false, reason: 'MODULE_UNAVAILABLE' };
    }
    try {
      return await WtEngineModule.blackboxList();
    } catch {
      log.error('blackboxList threw');
      return { ok: false, reason: 'LIST_FAILED' };
    }
  },
  async play(id: string): Promise<EngineNetActionResult> {
    if (typeof WtEngineModule?.blackboxPlay !== 'function') {
      return { ok: false, reason: 'MODULE_UNAVAILABLE' };
    }
    try {
      return await WtEngineModule.blackboxPlay({ id });
    } catch {
      log.error('blackboxPlay threw');
      return { ok: false, reason: 'PLAY_FAILED' };
    }
  },
  /** Joins recordings in this order into one Ogg Opus file and opens the share sheet (ADR-075). */
  async share(
    parts: { id: string; label: string }[],
    name: string
  ): Promise<EngineNetActionResult> {
    if (typeof WtEngineModule?.blackboxShare !== 'function') {
      return { ok: false, reason: 'MODULE_UNAVAILABLE' };
    }
    try {
      return await WtEngineModule.blackboxShare({ parts, name });
    } catch {
      log.error('blackboxShare threw');
      return { ok: false, reason: 'SHARE_FAILED' };
    }
  },
  stop(): void {
    try {
      WtEngineModule?.blackboxStop?.();
    } catch {
      log.error('blackboxStop threw');
    }
  },
  playbackState(): EngineBlackboxPlaybackState {
    try {
      const s = WtEngineModule?.blackboxPlaybackState?.();
      if (s) return s;
    } catch {
      log.error('blackboxPlaybackState threw');
    }
    return { playingId: null, positionMs: 0, durationMs: 0 };
  },
  /** One recording, or all of them when `id` is omitted. Resolves to the number deleted. */
  async remove(id?: string): Promise<number> {
    if (typeof WtEngineModule?.blackboxDelete !== 'function') return 0;
    try {
      const res = await WtEngineModule.blackboxDelete(id === undefined ? {} : { id });
      return res.ok ? (res.deleted ?? 0) : 0;
    } catch {
      log.error('blackboxDelete threw');
      return 0;
    }
  },
};

/** Offline map files and choices (ADR-046). Never throws. */
export const nativeMap = {
  /** Caps MapLibre's HTTP client (4 requests per host). Call before showing a map. */
  init(): boolean {
    try {
      return WtEngineModule?.mapInit?.() === true;
    } catch {
      log.error('mapInit threw');
      return false;
    }
  },
  /** The phone's Location setting; true when it cannot be read (do not block on unknowns). */
  isLocationEnabled(): boolean {
    try {
      const v = WtEngineModule?.isLocationEnabled?.();
      return v === undefined ? true : v === true;
    } catch {
      log.error('isLocationEnabled threw');
      return true;
    }
  },
  getPrefs(): EngineMapPrefs {
    try {
      const p = WtEngineModule?.getMapPrefs?.();
      if (p) return p;
    } catch {
      log.error('getMapPrefs threw');
    }
    return { shareLocation: false, baseMap: 'online' };
  },
  setPrefs(prefs: Partial<EngineMapPrefs>): boolean {
    try {
      return WtEngineModule?.setMapPrefs?.(prefs) === true;
    } catch {
      log.error('setMapPrefs threw');
      return false;
    }
  },
  async importFile(uri: string): Promise<EngineMapImportResult> {
    if (typeof WtEngineModule?.mapImportFile !== 'function') {
      return { ok: false, reason: 'MODULE_UNAVAILABLE' };
    }
    try {
      return await WtEngineModule.mapImportFile({ uri });
    } catch {
      log.error('mapImportFile threw');
      return { ok: false, reason: 'IMPORT_FAILED' };
    }
  },
  async listFiles(): Promise<EngineMapFile[]> {
    if (typeof WtEngineModule?.mapListFiles !== 'function') return [];
    try {
      const res = await WtEngineModule.mapListFiles();
      return res.ok ? res.files : [];
    } catch {
      log.error('mapListFiles threw');
      return [];
    }
  },
  async deleteFile(id: string): Promise<boolean> {
    if (typeof WtEngineModule?.mapDeleteFile !== 'function') return false;
    try {
      return (await WtEngineModule.mapDeleteFile({ id })).ok;
    } catch {
      log.error('mapDeleteFile threw');
      return false;
    }
  },
};
