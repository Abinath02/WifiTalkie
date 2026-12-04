import {
  AEAD_TAG_SIZE,
  FLOOR_PACKET_SIZE,
  MAX_SECURE_VOICE_PAYLOAD_BYTES,
  PacketFlags,
  PacketType,
  SENDER_SHORT_ID_BYTES,
  VOICE_HEADER_SIZE,
  bytesToHex,
  decode,
  encode,
  type DecodeErrorReason,
  type FloorPacket,
  type PacketTypeValue,
  type ProtocolPacket,
  type VoicePacket,
} from '../protocol';
import { ROOM_KEY_SIZE, type RoomKeyring } from './keyring';
import {
  AES_256_KEY_SIZE,
  AES_GCM_NONCE_SIZE,
  DOMAIN_LABELS,
  aes256GcmOpen,
  aes256GcmSeal,
  asciiToBytes,
  hkdfSha256,
} from './primitives';
import type { ReplayRejectReason, ReplayWindowTable } from './replay';

/**
 * Senders MUST start a new random sessionId before seq reaches this threshold
 * so that (subkey, nonce) is never reused within a keyEpoch.
 */
export const MAX_SAFE_SESSION_SEQ = 0xfffffff0;

export function needsSessionRotation(seq: number): boolean {
  return seq >>> 0 >= MAX_SAFE_SESSION_SEQ;
}

const PKT_DOMAIN_BYTES = asciiToBytes(DOMAIN_LABELS.PKT); // 7 bytes: "WT1/pkt"
const EMPTY_BYTES = new Uint8Array(0);

/**
 * Builds the 25-byte HKDF info for packet subkey derivation:
 * "WT1/pkt" (7) || type u8 (1) || roomId u32 BE (4) || keyEpoch u8 (1) || senderShortId (8) || sessionId u32 BE (4)
 */
export function buildPacketSubkeyInfo(
  type: PacketTypeValue,
  roomId: number,
  keyEpoch: number,
  senderShortId: Uint8Array,
  sessionId: number
): Uint8Array {
  if (senderShortId.byteLength !== SENDER_SHORT_ID_BYTES) {
    throw new RangeError(
      `senderShortId must be ${SENDER_SHORT_ID_BYTES} bytes, got ${senderShortId.byteLength}`
    );
  }
  const info = new Uint8Array(25);
  const view = new DataView(info.buffer, info.byteOffset, info.byteLength);
  info.set(PKT_DOMAIN_BYTES, 0);
  view.setUint8(7, type);
  view.setUint32(8, roomId >>> 0, false);
  view.setUint8(12, keyEpoch & 0xff);
  info.set(senderShortId, 13);
  view.setUint32(21, sessionId >>> 0, false);
  return info;
}

/**
 * Derives a 32-byte AES-256-GCM subkey for one (roomKey, type, roomId, keyEpoch, senderShortId, sessionId) tuple.
 */
export function derivePacketSubkey(
  roomKey: Uint8Array,
  type: PacketTypeValue,
  roomId: number,
  keyEpoch: number,
  senderShortId: Uint8Array,
  sessionId: number
): Uint8Array {
  if (roomKey.byteLength !== ROOM_KEY_SIZE) {
    throw new RangeError(`roomKey must be ${ROOM_KEY_SIZE} bytes, got ${roomKey.byteLength}`);
  }
  const info = buildPacketSubkeyInfo(type, roomId, keyEpoch, senderShortId, sessionId);
  return hkdfSha256(roomKey, EMPTY_BYTES, info, AES_256_KEY_SIZE);
}

/**
 * Builds the 12-byte AES-256-GCM nonce: 8 zero bytes || seq u32 BE.
 */
export function buildPacketNonce(seq: number): Uint8Array {
  const nonce = new Uint8Array(AES_GCM_NONCE_SIZE);
  const view = new DataView(nonce.buffer, nonce.byteOffset, nonce.byteLength);
  view.setUint32(8, seq >>> 0, false);
  return nonce;
}

/**
 * Bounded cache for derived packet subkeys keyed by
 * (roomId, keyEpoch, type, senderShortId, sessionId).
 */
export class SubkeyCache {
  private readonly cache = new Map<string, Uint8Array>();
  private readonly maxEntries: number;

  public constructor(maxEntries = 512) {
    this.maxEntries = maxEntries;
  }

  private static makeKey(
    roomId: number,
    keyEpoch: number,
    type: PacketTypeValue,
    senderShortId: Uint8Array,
    sessionId: number
  ): string {
    return `${roomId >>> 0}:${keyEpoch & 0xff}:${type}:${bytesToHex(senderShortId)}:${sessionId >>> 0}`;
  }

  public getOrDerive(
    roomKey: Uint8Array,
    type: PacketTypeValue,
    roomId: number,
    keyEpoch: number,
    senderShortId: Uint8Array,
    sessionId: number
  ): Uint8Array {
    const key = SubkeyCache.makeKey(roomId, keyEpoch, type, senderShortId, sessionId);
    const cached = this.cache.get(key);
    if (cached) {
      return cached;
    }
    if (this.cache.size >= this.maxEntries) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }
    const derived = derivePacketSubkey(roomKey, type, roomId, keyEpoch, senderShortId, sessionId);
    this.cache.set(key, derived);
    return derived;
  }

  public evictRoomEpoch(roomId: number, keyEpoch: number): void {
    const prefix = `${roomId >>> 0}:${keyEpoch & 0xff}:`;
    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) {
        this.cache.delete(key);
      }
    }
  }

  public clear(): void {
    this.cache.clear();
  }

  public get size(): number {
    return this.cache.size;
  }
}

/**
 * Seals a VOICE or FLOOR packet into a v1 SECURE wire datagram (flags bit 0 = 1).
 */
export function sealPacket(
  packet: ProtocolPacket,
  roomKey: Uint8Array,
  subkeyCache?: SubkeyCache
): Uint8Array {
  if ((packet.header.flags & PacketFlags.RESERVED_MASK) !== 0) {
    throw new RangeError('Reserved header.flags bits 1-7 must be 0 in v1');
  }

  const subkey = subkeyCache
    ? subkeyCache.getOrDerive(
        roomKey,
        packet.type,
        packet.header.roomId,
        packet.header.keyEpoch,
        packet.header.senderShortId,
        packet.header.sessionId
      )
    : derivePacketSubkey(
        roomKey,
        packet.type,
        packet.header.roomId,
        packet.header.keyEpoch,
        packet.header.senderShortId,
        packet.header.sessionId
      );

  const nonce = buildPacketNonce(packet.seq);

  if (packet.type === PacketType.VOICE) {
    if (packet.payload.byteLength > MAX_SECURE_VOICE_PAYLOAD_BYTES) {
      throw new RangeError(
        `VOICE payload length ${packet.payload.byteLength} exceeds SECURE max ${MAX_SECURE_VOICE_PAYLOAD_BYTES}`
      );
    }

    // Build 32-byte AAD (common header with flags=SECURE + VOICE metadata)
    const aad = new Uint8Array(VOICE_HEADER_SIZE);
    const view = new DataView(aad.buffer, aad.byteOffset, aad.byteLength);
    // Reuse encode layout via temporary plaintext header then set SECURE flag
    const headerWire = encode({
      ...packet,
      header: { ...packet.header, flags: PacketFlags.NONE },
      payload: EMPTY_BYTES,
      secure: false,
      tag: undefined,
    });
    aad.set(headerWire.subarray(0, VOICE_HEADER_SIZE), 0);
    view.setUint8(3, PacketFlags.SECURE);
    view.setUint16(30, packet.payload.byteLength, false);

    const sealed = aes256GcmSeal(subkey, nonce, packet.payload, aad);
    const out = new Uint8Array(VOICE_HEADER_SIZE + sealed.byteLength);
    out.set(aad, 0);
    out.set(sealed, VOICE_HEADER_SIZE);
    return out;
  }

  // FLOOR: AAD = 29 bytes (with flags=SECURE), empty plaintext, 16-byte tag appended
  const floorAad = encode({
    ...packet,
    header: { ...packet.header, flags: PacketFlags.NONE },
    secure: false,
    tag: undefined,
  });
  floorAad[3] = PacketFlags.SECURE;

  const tag = aes256GcmSeal(subkey, nonce, EMPTY_BYTES, floorAad);
  const out = new Uint8Array(FLOOR_PACKET_SIZE + AEAD_TAG_SIZE);
  out.set(floorAad, 0);
  out.set(tag, FLOOR_PACKET_SIZE);
  return out;
}

export type OpenPacketErrorReason =
  DecodeErrorReason | 'PLAINTEXT_REJECTED' | 'UNKNOWN_KEY' | 'AUTH_FAILED' | ReplayRejectReason;

export type OpenPacketResult =
  | { ok: true; packet: ProtocolPacket; secure: boolean }
  | { ok: false; reason: OpenPacketErrorReason };

export interface OpenPacketOptions {
  allowPlaintext?: boolean;
  replayTable?: ReplayWindowTable;
  subkeyCache?: SubkeyCache;
}

/**
 * Full receiver pipeline:
 * 1. Structural decode
 * 2. Plaintext gate (rejected unless allowPlaintext === true)
 * 3. Lookup room key by (roomId, keyEpoch)
 * 4. AEAD open (VOICE decrypt + auth; FLOOR auth)
 * 5. Replay check & update (ONLY after AEAD succeeds)
 * 6. Deliver plaintext packet
 *
 * Never throws on untrusted input.
 */
export function openPacket(
  bytes: Uint8Array,
  keyring: RoomKeyring,
  options?: OpenPacketOptions
): OpenPacketResult {
  const decoded = decode(bytes);
  if (!decoded.ok) {
    return { ok: false, reason: decoded.reason };
  }

  const packet = decoded.packet;
  const isSecure = packet.secure === true;

  if (!isSecure) {
    if (options?.allowPlaintext !== true) {
      return { ok: false, reason: 'PLAINTEXT_REJECTED' };
    }
    if (options.replayTable) {
      const window = options.replayTable.getOrCreate(
        packet.header.senderShortId,
        packet.header.sessionId,
        packet.type
      );
      const replay = window.accept(packet.seq);
      if (!replay.ok) {
        return { ok: false, reason: replay.reason };
      }
    }
    return { ok: true, packet, secure: false };
  }

  const roomKey = keyring.getKey(packet.header.roomId, packet.header.keyEpoch);
  if (roomKey === null) {
    return { ok: false, reason: 'UNKNOWN_KEY' };
  }

  const subkey = options?.subkeyCache
    ? options.subkeyCache.getOrDerive(
        roomKey,
        packet.type,
        packet.header.roomId,
        packet.header.keyEpoch,
        packet.header.senderShortId,
        packet.header.sessionId
      )
    : derivePacketSubkey(
        roomKey,
        packet.type,
        packet.header.roomId,
        packet.header.keyEpoch,
        packet.header.senderShortId,
        packet.header.sessionId
      );

  const nonce = buildPacketNonce(packet.seq);

  if (packet.type === PacketType.VOICE) {
    const aad = bytes.subarray(0, VOICE_HEADER_SIZE);
    const ciphertextWithTag = bytes.subarray(VOICE_HEADER_SIZE);
    const plaintext = aes256GcmOpen(subkey, nonce, ciphertextWithTag, aad);
    if (plaintext === null) {
      return { ok: false, reason: 'AUTH_FAILED' };
    }

    if (options?.replayTable) {
      const window = options.replayTable.getOrCreate(
        packet.header.senderShortId,
        packet.header.sessionId,
        packet.type
      );
      const replay = window.accept(packet.seq);
      if (!replay.ok) {
        return { ok: false, reason: replay.reason };
      }
    }

    const openedVoice: VoicePacket = {
      type: PacketType.VOICE,
      header: packet.header,
      seq: packet.seq,
      timestamp: packet.timestamp,
      codec: packet.codec,
      payload: plaintext,
      secure: true,
    };
    return { ok: true, packet: openedVoice, secure: true };
  }

  // FLOOR
  const aad = bytes.subarray(0, FLOOR_PACKET_SIZE);
  const tag = bytes.subarray(FLOOR_PACKET_SIZE);
  const opened = aes256GcmOpen(subkey, nonce, tag, aad);
  if (opened === null) {
    return { ok: false, reason: 'AUTH_FAILED' };
  }

  if (options?.replayTable) {
    const window = options.replayTable.getOrCreate(
      packet.header.senderShortId,
      packet.header.sessionId,
      packet.type
    );
    const replay = window.accept(packet.seq);
    if (!replay.ok) {
      return { ok: false, reason: replay.reason };
    }
  }

  const openedFloor: FloorPacket = {
    type: PacketType.FLOOR,
    header: packet.header,
    action: packet.action,
    priority: packet.priority,
    floorSeq: packet.floorSeq,
    seq: packet.seq,
    secure: true,
  };
  return { ok: true, packet: openedFloor, secure: true };
}
