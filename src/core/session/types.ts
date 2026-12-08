import type { MemberCert } from '../identity';

export const SESSION_FRAME_VERSION = 1;
export const SESSION_FRAME_HEADER_SIZE = 6; // type u8 + version u8 + length u32 BE

export const HANDSHAKE_PROTOCOL_VERSION = 1;

export const SessionFrameType = {
  HS1: 16,
  HS2: 17,
  HS3: 18,
  RECORD: 19,
} as const;

export type SessionFrameTypeValue = (typeof SessionFrameType)[keyof typeof SessionFrameType];

export const SESSION_DOMAIN_LABELS = {
  HS_R: 'WT1/hs-r',
  HS_I: 'WT1/hs-i',
  HS_KEYS: 'WT1/hs-keys',
} as const;

export const HS_NONCE_SIZE = 32;
export const HS1_BODY_SIZE = 1 + 32 + 32 + 32; // 97
export const HS1_FRAME_SIZE = SESSION_FRAME_HEADER_SIZE + HS1_BODY_SIZE; // 103

export const HS2_FIXED_PREFIX_SIZE = 32 + 32 + 2; // 66 (ephPubR + nonceR + certLenR)
export const HS2_FIXED_OVERHEAD = HS2_FIXED_PREFIX_SIZE + 64; // 130 (+ sigR)

export const HS3_FIXED_PREFIX_SIZE = 2; // certLenI
export const HS3_FIXED_OVERHEAD = HS3_FIXED_PREFIX_SIZE + 64; // 66 (+ sigI)

export const RECORD_FLAG_FINAL = 0;
export const RECORD_FLAG_MORE = 1;
export const RECORD_FLAG_SIZE = 1;
export const MAX_RECORD_CHUNK = 16_384;
export const RECORD_TAG_SIZE = 16;
export const RECORD_BODY_MIN = RECORD_FLAG_SIZE + RECORD_TAG_SIZE; // 17
export const RECORD_BODY_MAX = RECORD_FLAG_SIZE + MAX_RECORD_CHUNK + RECORD_TAG_SIZE; // 16,401
export const RECORD_FRAME_MIN = SESSION_FRAME_HEADER_SIZE + RECORD_BODY_MIN; // 23
export const RECORD_FRAME_MAX = SESSION_FRAME_HEADER_SIZE + RECORD_BODY_MAX; // 16,407

export const MAX_SESSION_MESSAGE_SIZE = 65_536; // 4 * 16,384
export const RECORD_COUNTER_LIMIT = 0xfffffff0;

export interface Hs1Body {
  version: number;
  teamId: Uint8Array;
  ephPubI: Uint8Array;
  nonceI: Uint8Array;
  rawBody: Uint8Array;
}

export interface Hs2Body {
  ephPubR: Uint8Array;
  nonceR: Uint8Array;
  certR: Uint8Array;
  sigR: Uint8Array;
  unsignedPrefix: Uint8Array;
  rawBody: Uint8Array;
}

export interface Hs3Body {
  certI: Uint8Array;
  sigI: Uint8Array;
  unsignedPrefix: Uint8Array;
  rawBody: Uint8Array;
}

export interface RecordBody {
  header: Uint8Array; // 6-byte frame header (AAD)
  ciphertextWithTag: Uint8Array; // ciphertext || tag16
}

export type SessionFrame =
  | { type: typeof SessionFrameType.HS1; version: number; body: Hs1Body }
  | { type: typeof SessionFrameType.HS2; version: number; body: Hs2Body }
  | { type: typeof SessionFrameType.HS3; version: number; body: Hs3Body }
  | { type: typeof SessionFrameType.RECORD; version: number; body: RecordBody };

export type SessionFrameErrorReason =
  'BAD_LENGTH' | 'FRAME_TOO_LARGE' | 'BAD_VERSION' | 'BAD_TYPE' | 'TRAILING_BYTES' | 'BAD_CERT_LEN';

export type DecodeSessionFrameResult =
  { ok: true; frame: SessionFrame } | { ok: false; reason: SessionFrameErrorReason };

export type DecodeSessionBodyResult<T> =
  { ok: true; body: T } | { ok: false; reason: SessionFrameErrorReason };

export type HandshakeRole = 'initiator' | 'responder';

export type HandshakePhase =
  'INIT' | 'AWAIT_HS1' | 'AWAIT_HS2' | 'AWAIT_HS3' | 'COMPLETE' | 'ABORTED';

export type HandshakeAbortReason =
  | 'TIMED_OUT'
  | 'BAD_STATE'
  | 'BAD_FRAME'
  | 'UNEXPECTED_FRAME'
  | 'TEAM_MISMATCH'
  | 'LOW_ORDER_KEY'
  | 'BAD_CERT'
  | 'EXPIRED_CERT'
  | 'REVOKED'
  | 'STALE_CERT'
  | 'SELF_CONNECTION'
  | 'PEER_MISMATCH'
  | 'BAD_SIGNATURE';

export interface SessionKeys {
  kI2R: Uint8Array;
  kR2I: Uint8Array;
}

export type HandshakeEvent =
  | { type: 'COMPLETE'; peerCert: MemberCert }
  | { type: 'ABORTED'; reason: HandshakeAbortReason; detail?: string };

export interface HandshakeStepResult {
  out: Uint8Array[];
  events: HandshakeEvent[];
  done: boolean;
}

export type ChannelErrorReason =
  | 'CHANNEL_CLOSED'
  | 'MESSAGE_TOO_LARGE'
  | 'COUNTER_LIMIT'
  | 'BAD_FRAME'
  | 'DECRYPT_FAILED'
  | 'BAD_FLAG'
  | 'REASSEMBLY_OVERFLOW';

export type SealResult =
  { ok: true; frames: Uint8Array[] } | { ok: false; reason: ChannelErrorReason };

export type OpenResult =
  { ok: true; message: Uint8Array | null } | { ok: false; reason: ChannelErrorReason };
