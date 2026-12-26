export type EngineLifecycleState = 'STOPPED' | 'STARTING' | 'RUNNING' | 'STOPPING';

export type EngineStartFailureReason =
  | 'PERMISSION_RECORD_AUDIO_DENIED'
  | 'START_NOT_ALLOWED'
  | 'SERVICE_START_FAILED'
  | 'BRIDGE_UNAVAILABLE'
  | 'BRIDGE_ERROR';

export interface EnginePermissionsStatus {
  recordAudio: boolean;
  postNotifications: boolean;
  nearbyWifiDevices: boolean;
  localNetwork: boolean;
}

export interface EngineStatus {
  state: EngineLifecycleState;
  sinceMs: number;
  permissions: EnginePermissionsStatus;
  batteryOptimizationIgnored: boolean;
  sdkInt: number;
}

export interface EngineStartOptions {
  notificationTitle?: string;
  notificationText?: string;
}

export type EngineStartResult = { ok: true } | { ok: false; reason: EngineStartFailureReason };

export interface EngineStopResult {
  ok: true;
}

export type EngineNetActionResult = { ok: true } | { ok: false; reason: string };

export type EngineConnectLinkResult = { ok: true; linkId: string } | { ok: false; reason: string };

export type EngineLinkRole = 'initiator' | 'responder';

export interface SetLocalIdentityParams {
  peerIdHex: string;
  shortIdHex?: string;
  teamIdHex: string;
  defaultPriority: number;
}

export interface ConnectLinkParams {
  peerIdHex: string;
}

export interface SendHandshakeFrameParams {
  linkId: string;
  frameHex: string;
}

export interface SetSessionKeysParams {
  linkId: string;
  role: EngineLinkRole;
  sendKeyHex: string;
  recvKeyHex: string;
  peerIdHex?: string;
}

export interface SendMessageParams {
  linkId: string;
  messageHex: string;
}

export interface CloseLinkParams {
  linkId: string;
  reason?: string;
}

export interface SetPeerAuthenticatedParams {
  peerIdHex: string;
  authenticated: boolean;
}

export interface DevSyntheticVoiceParams {
  roomId: number;
}

export interface SetRoomKeyParams {
  roomId: number;
  keyEpoch: number;
  keyHex: string;
}

export interface RemoveRoomKeyParams {
  roomId: number;
  keyEpoch?: number;
}

/** PTT cue switches (ADR-033), stored natively. */
export interface PttFeedbackOptions {
  /** Talk-permit / end / busy / floor-lost tones. */
  tones: boolean;
  /** Haptics for permit / busy / floor-lost. */
  haptics: boolean;
  /** Listener "over" beep when a received burst has played out. */
  overBeep: boolean;
}

/** Voice processing switches (ADR-047), stored natively. */
export interface VoiceOptions {
  /** RNNoise (neural network) noise suppression on the microphone. */
  noiseSuppression: boolean;
  /** Do not send silence while the talk button is held. */
  silenceTrim: boolean;
  /** Hands-free talk: speaking takes the channel, silence releases it. */
  vox: boolean;
  /** The RNNoise model is loaded (false until the engine has started once). */
  mlAvailable: boolean;
}

/** User PTT press/release. `priority` is ignored by `pttUp`; omit it to use the role default. */
export interface PttParams {
  roomId: number;
  priority?: number;
}

export interface DevPttDownParams {
  roomId: number;
  priority?: number;
  /** DEV: schedule the press natively after this delay (works with the screen off). */
  delayMs?: number;
  /** DEV: release natively after holding this long. */
  holdMs?: number;
}

export interface DevPttUpParams {
  roomId: number;
}

export interface DevSendFloorTestParams {
  roomId: number;
  priority?: number;
  holdMs?: number;
}

export interface EnginePeerSnapshot {
  peerIdHex: string;
  shortIdHex: string;
  ip: string;
  udpPort: number;
  tcpPort: number;
  authenticated: boolean;
  nsdPresent?: boolean;
  linkOpen?: boolean;
  shortIdCollision: boolean;
  lastSeenMs: number;
}

export type EngineFloorStatus = 'IDLE' | 'TALKING' | 'RECEIVING';

export interface EngineRoomFloorSnapshot {
  roomId: number;
  status: EngineFloorStatus;
  holderShortIdHex: string | null;
  priority: number | null;
}

export interface EngineVoiceRxSenderStats {
  roomId: number;
  senderShortIdHex: string;
  framesReceived: number;
  seqGaps: number;
  interArrivalMeanMs: number;
  interArrivalP95Ms: number;
  interArrivalMaxMs: number;
}

export interface EngineVoiceTxStats {
  framesSent: number;
  intervalMeanMs: number;
  intervalP95Ms: number;
  intervalMaxMs: number;
  lateCount: number;
}

export interface EngineVoiceRxAccounting {
  framesReceived: number;
  framesForwarded: number;
  dropsByReason: Record<string, number>;
}

/** Step 5d native audio pipeline counters (cumulative since engine start / last reset). */
export interface EngineAudioStats {
  supported: boolean;
  lastError: string | null;
  tx: {
    active: boolean;
    bursts: number;
    frames: number;
    packets: number;
    avgPacketBytes: number;
    readErrors: number;
    peakDbfs: number;
  };
  rx: {
    active: boolean;
    bursts: number;
    received: number;
    played: number;
    concealed: number;
    lateDropped: number;
    duplicateDropped: number;
    overflowDropped: number;
    rebuffers: number;
    decoded: number;
    silenceBlocks: number;
    decodeErrors: number;
    trimmed?: number;
    depth: number;
    sampleRate: number;
    peakDbfs: number;
  };
}

export interface EngineResourceSnapshot {
  totalFds: number;
  fdsByType: Record<string, number>;
  totalThreads: number;
  threadsByPrefix: Record<string, number>;
}

export interface EngineNetStats {
  rxOk: number;
  rxDropped: Record<string, number>;
  txVoicePackets: number;
  txFloorPackets: number;
  txDatagramsSent: number;
  txSendErrors: number;
  txNoKeyDrops: number;
  addressMismatches: number;
  sessionRotations: number;
  peerCount: number;
  replayTableSize: number;
  subkeyCacheSize: number;
}

export interface EngineTcpStats {
  activeLinks: number;
  handshakeLinks: number;
  establishedLinks?: number;
  acceptedTotal: number;
  outboundTotal?: number;
  rejectedLinkCap: number;
  rejectedHandshakeCap: number;
  duplicateLinksClosed?: number;
  closedFatal: number;
  closedTimeout: number;
  framesAssembled: number;
  messagesSent?: number;
  messagesReceived?: number;
}

export interface EngineNetSnapshot {
  running: boolean;
  discoveryActive: boolean;
  udpPort: number;
  tcpPort: number;
  boundAddress: string | null;
  instanceName: string | null;
  schedulerWakeups: number;
  peers: EnginePeerSnapshot[];
  floors: EngineRoomFloorSnapshot[];
  voiceRxStats?: EngineVoiceRxSenderStats[];
  voiceTxStats?: EngineVoiceTxStats;
  voiceRxAccounting?: EngineVoiceRxAccounting;
  audio?: EngineAudioStats | null;
  stats: EngineNetStats;
  tcpStats: EngineTcpStats;
}

export interface EnginePingAckEvent {
  type: 'ping_ack';
  message: string;
  platform: string;
  timestampMs: number;
}

export interface EngineStateEvent {
  type: 'state';
  state: EngineLifecycleState;
  reason?: string;
  tsMs: number;
}

export interface EngineErrorEvent {
  type: 'error';
  code: string;
  message: string;
  tsMs: number;
}

export interface EnginePeersEvent {
  type: 'peers';
  peers: EnginePeerSnapshot[];
  tsMs: number;
}

export interface EngineFloorEvent {
  type: 'floor';
  roomId: number;
  status: EngineFloorStatus;
  holderShortIdHex: string | null;
  priority: number | null;
  event?: 'floor_lost' | 'busy' | 'idle' | 'state';
  tsMs: number;
}

export interface EngineStatsEvent {
  type: 'stats';
  stats: EngineNetStats;
  tcpStats: EngineTcpStats;
  voiceRxStats?: EngineVoiceRxSenderStats[];
  voiceTxStats?: EngineVoiceTxStats;
  voiceRxAccounting?: EngineVoiceRxAccounting;
  audio?: EngineAudioStats | null;
  schedulerWakeups: number;
  tsMs: number;
}

/** Man-down monitor state (ADR-042). deadlineMs is wall-clock ms when the SOS is sent. */
export interface EngineSafetyEvent {
  type: 'safety';
  state: 'prealarm' | 'trigger' | 'ok';
  reason: 'mandown' | 'fall';
  deadlineMs: number;
  tsMs: number;
}

/** Native blob store (ADR-044). */
export interface EngineBlobStat {
  state: 'complete' | 'partial' | 'missing';
  size: number;
  /** file:// URI of a complete file. */
  uri: string | null;
}

/** A file in the blob store (ADR-068). */
export interface EngineBlobItem {
  hash: string;
  size: number;
  /** When it came to this phone. */
  atMs: number;
  /** False for a download that is not finished. */
  complete: boolean;
}

/** One recorded talk burst (ADR-045). */
export interface EngineBlackboxBurst {
  id: string;
  /** tx = this phone talked, rx = a teammate. */
  direction: 'tx' | 'rx';
  roomId: number;
  talkerShortIdHex: string;
  startMs: number;
  durationMs: number;
  bytes: number;
}

export type EngineBlackboxList =
  | { ok: true; totalBytes: number; maxBytes: number; bursts: EngineBlackboxBurst[] }
  | { ok: false; reason: string };

export interface EngineBlackboxPlaybackState {
  playingId: string | null;
  positionMs: number;
  durationMs: number;
}

/** A notification for a later time (ADR-063). The id changes when the time does. */
export interface EngineReminder {
  id: string;
  atMs: number;
  title: string;
  text: string;
}

/** An imported offline map file (ADR-046). */
export interface EngineMapFile {
  id: string;
  name: string;
  kind: 'mbtiles' | 'pmtiles';
  format: 'pbf' | 'png' | 'jpg' | 'webp';
  path: string;
  minZoom: number;
  maxZoom: number;
  /** [west, south, east, north] or null. */
  bounds: [number, number, number, number] | null;
  bytes: number;
}

export interface EngineMapPrefs {
  shareLocation: boolean;
  /** 'online' or an imported file id. */
  baseMap: string;
}

export type EngineMapImportResult =
  { ok: true; file: EngineMapFile } | { ok: false; reason: string };

export type EngineBlobImportResult =
  | {
      ok: true;
      hash: string;
      size: number;
      mime: string;
      width?: number;
      height?: number;
      name?: string;
    }
  | { ok: false; reason: string };

/** This phone's Wi-Fi link for the HUD (ADR-043). */ export interface EngineWifiInfo {
  connected: boolean;
  wifiEnabled?: boolean;
  rssi?: number;
  frequencyMhz?: number;
  linkSpeedMbps?: number;
}

export interface EngineNetworkChangedEvent {
  type: 'networkChanged';
  available: boolean;
  boundAddress: string | null;
  tsMs: number;
}

export interface EngineTcpLinkEvent {
  type: 'tcp_link';
  action: 'accepted' | 'closed' | 'rejected';
  linkId: string;
  reason?: string;
  tsMs: number;
}

export interface EngineLinkOpenedEvent {
  type: 'linkOpened';
  linkId: string;
  role: EngineLinkRole;
  claimedPeerIdHex?: string;
  tsMs: number;
}

export interface EngineLinkHandshakeFrameEvent {
  type: 'linkHandshakeFrame';
  linkId: string;
  frameHex: string;
  tsMs: number;
}

export interface EngineLinkEstablishedEvent {
  type: 'linkEstablished';
  linkId: string;
  peerIdHex?: string;
  tsMs: number;
}

export interface EngineLinkMessageEvent {
  type: 'linkMessage';
  linkId: string;
  messageHex: string;
  tsMs: number;
}

export interface EngineLinkClosedEvent {
  type: 'linkClosed';
  linkId: string;
  reason: string;
  tsMs: number;
}

export type EngineEventPayload =
  | EnginePingAckEvent
  | EngineStateEvent
  | EngineErrorEvent
  | EnginePeersEvent
  | EngineFloorEvent
  | EngineStatsEvent
  | EngineTcpLinkEvent
  | EngineLinkOpenedEvent
  | EngineLinkHandshakeFrameEvent
  | EngineLinkEstablishedEvent
  | EngineLinkMessageEvent
  | EngineLinkClosedEvent
  | EngineNetworkChangedEvent
  | EngineSafetyEvent;

export interface DevCryptoEnvelopeCase {
  id: string;
  type: 'VOICE' | 'FLOOR';
  roomKeyHex: string;
  roomId: number;
  keyEpoch: number;
  senderShortIdHex: string;
  sessionId: number;
  seq: number;
  timestamp?: number;
  codec?: number;
  plaintextHex?: string;
  action?: number;
  priority?: number;
  floorSeq?: number;
  expectSubkeyHex: string;
  expectNonceHex: string;
  expectWireHex: string;
}

export interface DevCryptoNegativeCase {
  id: string;
  roomKeyHex: string;
  roomId: number;
  keyEpoch: number;
  wireHex: string;
  expectReason: string;
}

export interface DevCryptoRecordCase {
  id: string;
  sendKeyHex: string;
  initialCounter: number;
  messageLen: number;
  messageHex?: string;
  messageSeed?: number;
  messageSha256Hex?: string;
  frameCount: number;
  expectFramesHex?: string[];
  expectFramesSha256Hex?: string;
}

export interface DevCryptoMalformedSessionCase {
  id: string;
  frameHex: string;
  expectReason: string;
}

export interface DevCryptoCasesRequest {
  envelopeCases: DevCryptoEnvelopeCase[];
  negativeCases: DevCryptoNegativeCase[];
  recordCases: DevCryptoRecordCase[];
  malformedSessionFrames: DevCryptoMalformedSessionCase[];
  runBenchmarks: boolean;
}

export interface DevCryptoCaseResult {
  id: string;
  passed: boolean;
  actualHex: string;
  reason?: string;
}

export interface DevCryptoBenchmarks {
  voice60Iterations: number;
  voice60Warmup: number;
  voice60TotalMs: number;
  voice60AvgMs: number;
  record64kIterations: number;
  record64kSealAvgMs: number;
  record64kOpenAvgMs: number;
  record64kTotalAvgMs: number;
  bulk8MiBRecords: number;
  bulk8MiBSealMs: number;
  bulk8MiBSealMBps: number;
  bulk8MiBOpenMs: number;
  bulk8MiBOpenMBps: number;
  bulk8MiBTotalMs: number;
  bulk8MiBTotalMBps: number;
}

export interface DevCryptoCasesResponse {
  sdkInt: number;
  providers: string[];
  aesGcmProvider: string;
  hmacSha256Provider: string;
  envelopeResults: DevCryptoCaseResult[];
  negativeResults: DevCryptoCaseResult[];
  recordResults: DevCryptoCaseResult[];
  malformedResults: DevCryptoCaseResult[];
  benchmarks?: DevCryptoBenchmarks;
}

/** Phone-served web console (ADR-053). Never carries the console PIN. */
export type ConsoleEventPayload =
  | {
      type: 'request';
      id: number;
      method: string;
      path: string;
      query: string;
      body: string | null;
    }
  | {
      type: 'state';
      running: boolean;
      /** Switched on (it restarts by itself when Wi-Fi or the engine comes back). */
      wanted: boolean;
      ip: string | null;
      httpPort: number | null;
      httpsPort: number | null;
    };

export interface ConsoleInfo {
  ip: string;
  httpPort: number;
  httpsPort: number | null;
  pin: string;
  fingerprint: string | null;
}

export type WtEngineModuleEvents = {
  onEngineEvent: (payload: EngineEventPayload) => void;
  onConsoleEvent: (payload: ConsoleEventPayload) => void;
};
