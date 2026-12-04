import type {
  AudioCodecValue,
  FloorActionValue,
  FloorPriorityValue,
  PacketType,
} from './constants';

export interface CommonHeader {
  flags: number;
  senderShortId: Uint8Array;
  roomId: number;
  keyEpoch: number;
  sessionId: number;
}

export interface VoicePacket {
  type: typeof PacketType.VOICE;
  header: CommonHeader;
  seq: number;
  timestamp: number;
  codec: AudioCodecValue;
  /** Plaintext audio bytes when !secure, or AES-256-GCM ciphertext bytes when secure. */
  payload: Uint8Array;
  /** True when header.flags bit 0 (SECURE) is set. */
  secure?: boolean;
  /** 16-byte AES-256-GCM authentication tag when secure is true. */
  tag?: Uint8Array;
}

export interface FloorPacket {
  type: typeof PacketType.FLOOR;
  header: CommonHeader;
  action: FloorActionValue;
  priority: FloorPriorityValue;
  floorSeq: number;
  seq: number;
  /** True when header.flags bit 0 (SECURE) is set. */
  secure?: boolean;
  /** 16-byte AES-256-GCM authentication tag when secure is true. */
  tag?: Uint8Array;
}

export type ProtocolPacket = VoicePacket | FloorPacket;

export type DecodeErrorReason =
  | 'PACKET_TOO_LARGE'
  | 'TRUNCATED_HEADER'
  | 'INVALID_MAGIC'
  | 'UNSUPPORTED_VERSION'
  | 'INVALID_TYPE'
  | 'INVALID_FLAGS'
  | 'TRUNCATED_VOICE_HEADER'
  | 'INVALID_CODEC'
  | 'PAYLOAD_TOO_LARGE'
  | 'TRUNCATED_VOICE_PAYLOAD'
  | 'TRUNCATED_FLOOR_BODY'
  | 'TRAILING_BYTES'
  | 'INVALID_FLOOR_ACTION'
  | 'INVALID_FLOOR_PRIORITY';

export type DecodeResult =
  { ok: true; packet: ProtocolPacket } | { ok: false; reason: DecodeErrorReason };
