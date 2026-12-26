import { NativeModule, requireOptionalNativeModule } from 'expo-modules-core';

import type {
  CloseLinkParams,
  ConnectLinkParams,
  ConsoleInfo,
  DevCryptoCasesRequest,
  DevCryptoCasesResponse,
  DevPttDownParams,
  PttParams,
  PttFeedbackOptions,
  VoiceOptions,
  DevPttUpParams,
  DevSendFloorTestParams,
  DevSyntheticVoiceParams,
  EngineConnectLinkResult,
  EngineNetActionResult,
  EngineNetSnapshot,
  EngineResourceSnapshot,
  EngineStartOptions,
  EngineStartResult,
  EngineStatus,
  EngineStopResult,
  RemoveRoomKeyParams,
  SendHandshakeFrameParams,
  SendMessageParams,
  SetLocalIdentityParams,
  SetPeerAuthenticatedParams,
  SetRoomKeyParams,
  SetSessionKeysParams,
  EngineBlackboxList,
  EngineBlackboxPlaybackState,
  EngineMapFile,
  EngineReminder,
  EngineMapImportResult,
  EngineMapPrefs,
  EngineBlobImportResult,
  EngineBlobItem,
  EngineBlobStat,
  EngineWifiInfo,
  WtEngineModuleEvents,
} from './WtEngine.types';

declare class WtEngineNativeModule extends NativeModule<WtEngineModuleEvents> {
  ping(): string;
  getStatus(): EngineStatus;
  getNetSnapshot(): EngineNetSnapshot;
  start(options: EngineStartOptions | null): Promise<EngineStartResult>;
  stop(): Promise<EngineStopResult>;
  setLocalIdentity(params: SetLocalIdentityParams): Promise<EngineNetActionResult>;
  setRoomKey(params: SetRoomKeyParams): Promise<EngineNetActionResult>;
  removeRoomKey(params: RemoveRoomKeyParams): Promise<{ ok: true }>;
  startDiscovery(): Promise<EngineNetActionResult>;
  stopDiscovery(): Promise<{ ok: true }>;
  connectLink(params: ConnectLinkParams): Promise<EngineConnectLinkResult>;
  /** Phone hub bridge (ADR-052): hubs at other sites this phone may dial. */
  setStaticPeers(params: {
    peers: { peerIdHex: string; host: string; port: number }[];
  }): Promise<{ ok: boolean; count?: number }>;
  /** Links that said hello on the hub channel; native tunnels voice/floor on these. */
  setHubLinks(params: { linkIds: string[] }): Promise<{ ok: boolean }>;
  getHubRelayStats(): Promise<{ linkId: string; udpIn: number; udpOut: number }[]>;
  /** Phone-served web console (ADR-053). */
  startConsole(params: {
    port: number;
  }): Promise<({ ok: true } & ConsoleInfo) | { ok: false; reason: string }>;
  stopConsole(): Promise<{ ok: true }>;
  getConsoleInfo(): ConsoleInfo | null;
  consoleRespond(params: { id: number; status: number; body: string }): boolean;
  consoleNotify(params: { topic: string }): boolean;
  setConsoleNames(params: { names: Record<string, string> }): boolean;
  sendHandshakeFrame(params: SendHandshakeFrameParams): Promise<EngineNetActionResult>;
  setSessionKeys(params: SetSessionKeysParams): Promise<EngineNetActionResult>;
  sendMessage(params: SendMessageParams): Promise<EngineNetActionResult>;
  closeLink(params: CloseLinkParams): Promise<{ ok: true }>;
  setPeerAuthenticated(params: SetPeerAuthenticatedParams): Promise<EngineNetActionResult>;
  getPttFeedbackOptions(): PttFeedbackOptions;
  setPttFeedbackOptions(params: Partial<PttFeedbackOptions>): Promise<PttFeedbackOptions>;
  getVoiceOptions(): VoiceOptions;
  setVoiceOptions(params: Partial<Omit<VoiceOptions, 'mlAvailable'>>): Promise<VoiceOptions>;
  getWifiInfo(): EngineWifiInfo;
  blobStat(hash: string): Promise<EngineBlobStat>;
  blobRead(params: {
    hash: string;
    offset: number;
    length: number;
  }): Promise<{ ok: boolean; hex?: string }>;
  blobBegin(params: { hash: string; size: number }): Promise<boolean>;
  blobWrite(params: { hash: string; offset: number; hex: string }): Promise<boolean>;
  blobFinish(hash: string): Promise<boolean>;
  blobList(): Promise<EngineBlobItem[] | null>;
  blobRemove(hash: string): Promise<boolean>;
  blobClear(): Promise<number>;
  blobImportImage(params: {
    uri: string;
    maxEdge: number;
    quality: number;
  }): Promise<EngineBlobImportResult>;
  blobImportFile(params: { uri: string }): Promise<EngineBlobImportResult>;
  blobShare(params: { hash: string; mime: string; name: string }): Promise<EngineNetActionResult>;
  getBlackboxEnabled(): boolean;
  setBlackboxEnabled(params: { enabled: boolean }): Promise<EngineNetActionResult>;
  blackboxList(): Promise<EngineBlackboxList>;
  blackboxPlay(params: { id: string }): Promise<EngineNetActionResult>;
  blackboxStop(): boolean;
  blackboxPlaybackState(): EngineBlackboxPlaybackState;
  blackboxShare(params: {
    parts: { id: string; label: string }[];
    name: string;
  }): Promise<EngineNetActionResult>;
  blackboxDelete(params: {
    id?: string;
  }): Promise<{ ok: boolean; deleted?: number; reason?: string }>;
  mapInit(): boolean;
  isLocationEnabled(): boolean;
  getMapPrefs(): EngineMapPrefs;
  setMapPrefs(params: Partial<EngineMapPrefs>): boolean;
  mapImportFile(params: { uri: string }): Promise<EngineMapImportResult>;
  mapListFiles(): Promise<{ ok: true; files: EngineMapFile[] } | { ok: false; reason: string }>;
  mapDeleteFile(params: { id: string }): Promise<{ ok: boolean; reason?: string }>;
  getManDownEnabled(): boolean;
  setManDownEnabled(params: { enabled: boolean }): Promise<EngineNetActionResult>;
  safetyImOk(): boolean;
  postSosAlarm(params: {
    key: number;
    title: string;
    text: string;
  }): Promise<EngineNetActionResult>;
  cancelSosAlarm(key: number): boolean;
  /** "Everybody out" (ADR-071): sounds until cancelled, ten minutes at most. */
  postEvacuationAlarm(params: { title: string; text: string }): Promise<EngineNetActionResult>;
  cancelEvacuationAlarm(): boolean;
  /**
   * scrypt (ADR-062): seconds in JavaScript, well under one natively. The parameters and the
   * result are SECRET. Resolves null for parameters out of range.
   */
  derivePasswordKey(params: {
    passwordHex: string;
    saltHex: string;
    log2N: number;
    r: number;
    p: number;
  }): Promise<string | null>;
  getPowerSaver(): boolean;
  setPowerSaver(params: {
    enabled: boolean;
  }): Promise<EngineNetActionResult & { wifiLockHeld?: boolean }>;
  postMessageNotification(params: {
    key: number;
    title: string;
    text: string;
  }): Promise<EngineNetActionResult>;
  cancelMessageNotifications(): boolean;
  /** Notifications to show later (ADR-063). Replaces the whole list; each is shown once. */
  setReminders(params: { items: EngineReminder[] }): Promise<EngineNetActionResult>;
  getListenRoom(): number | null;
  setListenRoom(params: { roomId: number | null }): Promise<EngineNetActionResult>;
  pttDown(params: PttParams): Promise<EngineNetActionResult>;
  pttUp(params: PttParams): Promise<EngineNetActionResult>;
  devPttDown(params: DevPttDownParams): Promise<EngineNetActionResult>;
  devPttUp(params: DevPttUpParams): Promise<EngineNetActionResult>;
  devSendFloorTest(params: DevSendFloorTestParams): Promise<EngineNetActionResult>;
  devStartSyntheticVoice(params: DevSyntheticVoiceParams): Promise<EngineNetActionResult>;
  devStopSyntheticVoice(params: DevSyntheticVoiceParams): Promise<{ ok: true }>;
  devResetVoiceRxStats(): Promise<{ ok: true }>;
  devResourceSnapshot(): Promise<EngineResourceSnapshot>;
  openBatterySettings(): boolean;
  devRunCryptoCases(request: DevCryptoCasesRequest): Promise<DevCryptoCasesResponse>;
}

export default requireOptionalNativeModule<WtEngineNativeModule>('WtEngine');
