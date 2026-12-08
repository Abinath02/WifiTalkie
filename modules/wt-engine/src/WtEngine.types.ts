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

export type WtEngineModuleEvents = {
  onEngineEvent: (payload: EngineEventPayload) => void;
};
