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

export interface SetLocalIdentityParams {
  peerIdHex: string;
  shortIdHex: string;
  teamIdHex: string;
  defaultPriority: number;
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

export interface DevPttDownParams {
  roomId: number;
  priority?: number;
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
  acceptedTotal: number;
  rejectedLinkCap: number;
  rejectedHandshakeCap: number;
  closedFatal: number;
  closedTimeout: number;
  framesAssembled: number;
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
  tsMs: number;
}

export interface EngineStatsEvent {
  type: 'stats';
  stats: EngineNetStats;
  tcpStats: EngineTcpStats;
  schedulerWakeups: number;
  tsMs: number;
}

export interface EngineTcpLinkEvent {
  type: 'tcp_link';
  action: 'accepted' | 'closed' | 'rejected';
  linkId: string;
  reason?: string;
  tsMs: number;
}

export type EngineEventPayload =
  | EnginePingAckEvent
  | EngineStateEvent
  | EngineErrorEvent
  | EnginePeersEvent
  | EngineFloorEvent
  | EngineStatsEvent
  | EngineTcpLinkEvent;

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

export type WtEngineModuleEvents = {
  onEngineEvent: (payload: EngineEventPayload) => void;
};
