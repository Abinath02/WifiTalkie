import {
  FloorPriority,
  type FloorActionValue,
  type FloorPacket,
  type FloorPriorityValue,
} from '../protocol';

export const DEFAULT_FLOOR_TIMING = {
  heartbeatIntervalMs: 500,
  watchdogMs: 1500,
  contentionWindowMs: 200,
  maxTalkMs: 60000,
} as const;

export const FLOOR_START_STOP_REPEAT = 3;
export const FLOOR_HEARTBEAT_REPEAT = 1;

export interface FloorConfig {
  roomId: number;
  localShortId: Uint8Array;
  localPriority: FloorPriorityValue;
  heartbeatIntervalMs: number;
  watchdogMs: number;
  contentionWindowMs: number;
  maxTalkMs: number;
}

export interface FloorConfigInput {
  roomId: number;
  localShortId: Uint8Array;
  localPriority?: FloorPriorityValue;
  heartbeatIntervalMs?: number;
  watchdogMs?: number;
  contentionWindowMs?: number;
  maxTalkMs?: number;
}

export type FloorStatus = 'IDLE' | 'TALKING' | 'RECEIVING';

export interface FloorHolder {
  shortId: Uint8Array;
  priority: FloorPriorityValue;
  /**
   * Floor burst sequence number. Null only when late-adopted via RX_VOICE
   * without a known floorSeq; upgraded once a HEARTBEAT from the holder arrives.
   */
  floorSeq: number | null;
  lastHeardMs: number;
  startedMs: number;
}

export interface PeerFloorSeqRecord {
  floorSeq: number;
  ended: boolean;
}

export interface FloorState {
  status: FloorStatus;
  holder: FloorHolder | null;
  localFloorSeq: number;
  lastHeartbeatSentMs: number | null;
  peerLastFloorSeq: Readonly<Record<string, PeerFloorSeqRecord>>;
  config: FloorConfig;
}

export type FloorEvent =
  | { type: 'PTT_DOWN'; priority?: FloorPriorityValue }
  | { type: 'PTT_UP' }
  | { type: 'RX_FLOOR'; packet: FloorPacket }
  | { type: 'RX_VOICE'; senderShortId: Uint8Array; floorSeq?: number }
  | { type: 'TICK' };

export type FloorEffect =
  | {
      type: 'SEND_FLOOR';
      action: FloorActionValue;
      priority: FloorPriorityValue;
      floorSeq: number;
      repeat: number;
    }
  | { type: 'START_CAPTURE' }
  | { type: 'STOP_CAPTURE' }
  | { type: 'START_PLAYBACK'; holder: Uint8Array }
  | { type: 'STOP_PLAYBACK' }
  | { type: 'EMIT_BUSY'; holder: Uint8Array }
  | { type: 'EMIT_FLOOR_LOST'; winner: Uint8Array }
  | { type: 'EMIT_IDLE' };

export interface FloorTransition {
  state: FloorState;
  effects: FloorEffect[];
}

export const DEFAULT_LOCAL_PRIORITY: FloorPriorityValue = FloorPriority.NORMAL;
