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

export type EngineEventPayload = EnginePingAckEvent | EngineStateEvent | EngineErrorEvent;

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
