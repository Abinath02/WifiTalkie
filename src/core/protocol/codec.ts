import {
  AEAD_TAG_SIZE,
  AudioCodec,
  COMMON_HEADER_SIZE,
  FLOOR_PACKET_SIZE,
  FloorAction,
  FloorPriority,
  MAX_SECURE_VOICE_PAYLOAD_BYTES,
  MAX_UDP_PAYLOAD_BYTES,
  MAX_VOICE_PAYLOAD_BYTES,
  PROTOCOL_MAGIC,
  PROTOCOL_VERSION,
  PacketFlags,
  PacketType,
  SECURE_FLOOR_PACKET_SIZE,
  SENDER_SHORT_ID_BYTES,
  VOICE_HEADER_SIZE,
  type AudioCodecValue,
  type FloorActionValue,
  type FloorPriorityValue,
} from './constants';
import type { CommonHeader, DecodeResult, FloorPacket, ProtocolPacket, VoicePacket } from './types';

function assertUintRange(value: number, max: number, name: string): void {
  if (!Number.isInteger(value) || value < 0 || value > max) {
    throw new RangeError(`${name} must be an integer in [0, ${max}], got ${value}`);
  }
}

function writeCommonHeader(
  out: Uint8Array,
  view: DataView,
  type: number,
  header: CommonHeader,
  flags: number
): void {
  assertUintRange(flags, 0xff, 'header.flags');
  if ((flags & PacketFlags.RESERVED_MASK) !== 0) {
    throw new RangeError(
      `header.flags bits 1-7 are reserved and must be 0, got 0x${flags.toString(16)}`
    );
  }
  if (header.senderShortId.length !== SENDER_SHORT_ID_BYTES) {
    throw new RangeError(
      `header.senderShortId must be ${SENDER_SHORT_ID_BYTES} bytes, got ${header.senderShortId.length}`
    );
  }
  assertUintRange(header.roomId, 0xffffffff, 'header.roomId');
  assertUintRange(header.keyEpoch, 0xff, 'header.keyEpoch');
  assertUintRange(header.sessionId, 0xffffffff, 'header.sessionId');

  view.setUint8(0, PROTOCOL_MAGIC);
  view.setUint8(1, PROTOCOL_VERSION);
  view.setUint8(2, type);
  view.setUint8(3, flags);
  out.set(header.senderShortId, 4);
  view.setUint32(12, header.roomId, false);
  view.setUint8(16, header.keyEpoch);
  view.setUint32(17, header.sessionId, false);
}

export function encodeVoice(packet: VoicePacket): Uint8Array {
  assertUintRange(packet.seq, 0xffffffff, 'voice.seq');
  assertUintRange(packet.timestamp, 0xffffffff, 'voice.timestamp');
  if (packet.codec !== AudioCodec.OPUS_16KHZ_MONO_20MS) {
    throw new RangeError(`Unsupported voice.codec: ${String(packet.codec)}`);
  }

  const isSecure = packet.secure === true || (packet.header.flags & PacketFlags.SECURE) !== 0;
  const flags = isSecure ? packet.header.flags | PacketFlags.SECURE : packet.header.flags;
  const maxPayload = isSecure ? MAX_SECURE_VOICE_PAYLOAD_BYTES : MAX_VOICE_PAYLOAD_BYTES;

  if (packet.payload.length > maxPayload) {
    throw new RangeError(`voice.payload length ${packet.payload.length} exceeds max ${maxPayload}`);
  }
  if (isSecure) {
    if (!packet.tag || packet.tag.length !== AEAD_TAG_SIZE) {
      throw new RangeError(`Secure VOICE packet requires a ${AEAD_TAG_SIZE}-byte tag`);
    }
  } else if (packet.tag !== undefined) {
    throw new RangeError('Plaintext VOICE packet must not carry an AEAD tag');
  }

  const totalLength = VOICE_HEADER_SIZE + packet.payload.length + (isSecure ? AEAD_TAG_SIZE : 0);
  const out = new Uint8Array(totalLength);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  writeCommonHeader(out, view, PacketType.VOICE, packet.header, flags);
  view.setUint32(21, packet.seq, false);
  view.setUint32(25, packet.timestamp, false);
  view.setUint8(29, packet.codec);
  view.setUint16(30, packet.payload.length, false);
  out.set(packet.payload, VOICE_HEADER_SIZE);
  if (isSecure && packet.tag) {
    out.set(packet.tag, VOICE_HEADER_SIZE + packet.payload.length);
  }

  return out;
}

export function encodeFloor(packet: FloorPacket): Uint8Array {
  if (
    packet.action !== FloorAction.START &&
    packet.action !== FloorAction.HEARTBEAT &&
    packet.action !== FloorAction.STOP
  ) {
    throw new RangeError(`Unsupported floor.action: ${String(packet.action)}`);
  }
  if (
    packet.priority !== FloorPriority.NORMAL &&
    packet.priority !== FloorPriority.SUPERVISOR &&
    packet.priority !== FloorPriority.ADMIN &&
    packet.priority !== FloorPriority.EMERGENCY
  ) {
    throw new RangeError(`Unsupported floor.priority: ${String(packet.priority)}`);
  }
  assertUintRange(packet.floorSeq, 0xffff, 'floor.floorSeq');
  assertUintRange(packet.seq, 0xffffffff, 'floor.seq');

  const isSecure = packet.secure === true || (packet.header.flags & PacketFlags.SECURE) !== 0;
  const flags = isSecure ? packet.header.flags | PacketFlags.SECURE : packet.header.flags;

  if (isSecure) {
    if (!packet.tag || packet.tag.length !== AEAD_TAG_SIZE) {
      throw new RangeError(`Secure FLOOR packet requires a ${AEAD_TAG_SIZE}-byte tag`);
    }
  } else if (packet.tag !== undefined) {
    throw new RangeError('Plaintext FLOOR packet must not carry an AEAD tag');
  }

  const out = new Uint8Array(isSecure ? SECURE_FLOOR_PACKET_SIZE : FLOOR_PACKET_SIZE);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  writeCommonHeader(out, view, PacketType.FLOOR, packet.header, flags);
  view.setUint8(21, packet.action);
  view.setUint8(22, packet.priority);
  view.setUint16(23, packet.floorSeq, false);
  view.setUint32(25, packet.seq, false);
  if (isSecure && packet.tag) {
    out.set(packet.tag, FLOOR_PACKET_SIZE);
  }

  return out;
}

export function encode(packet: ProtocolPacket): Uint8Array {
  if (packet.type === PacketType.VOICE) {
    return encodeVoice(packet);
  }
  return encodeFloor(packet);
}

function isAudioCodec(value: number): value is AudioCodecValue {
  return value === AudioCodec.OPUS_16KHZ_MONO_20MS;
}

function isFloorAction(value: number): value is FloorActionValue {
  return (
    value === FloorAction.START || value === FloorAction.HEARTBEAT || value === FloorAction.STOP
  );
}

function isFloorPriority(value: number): value is FloorPriorityValue {
  return (
    value === FloorPriority.NORMAL ||
    value === FloorPriority.SUPERVISOR ||
    value === FloorPriority.ADMIN ||
    value === FloorPriority.EMERGENCY
  );
}

/**
 * Decodes a wire-format v1 VOICE or FLOOR datagram (plaintext or SECURE envelope).
 * Never throws on untrusted/malformed input.
 */
export function decode(bytes: Uint8Array): DecodeResult {
  if (bytes.byteLength > MAX_UDP_PAYLOAD_BYTES) {
    return { ok: false, reason: 'PACKET_TOO_LARGE' };
  }
  if (bytes.byteLength < COMMON_HEADER_SIZE) {
    return { ok: false, reason: 'TRUNCATED_HEADER' };
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  const magic = view.getUint8(0);
  if (magic !== PROTOCOL_MAGIC) {
    return { ok: false, reason: 'INVALID_MAGIC' };
  }

  const version = view.getUint8(1);
  if (version !== PROTOCOL_VERSION) {
    return { ok: false, reason: 'UNSUPPORTED_VERSION' };
  }

  const type = view.getUint8(2);
  if (type !== PacketType.VOICE && type !== PacketType.FLOOR) {
    return { ok: false, reason: 'INVALID_TYPE' };
  }

  const flags = view.getUint8(3);
  if ((flags & PacketFlags.RESERVED_MASK) !== 0) {
    return { ok: false, reason: 'INVALID_FLAGS' };
  }
  const secure = (flags & PacketFlags.SECURE) !== 0;

  const header: CommonHeader = {
    flags,
    senderShortId: bytes.slice(4, 4 + SENDER_SHORT_ID_BYTES),
    roomId: view.getUint32(12, false),
    keyEpoch: view.getUint8(16),
    sessionId: view.getUint32(17, false),
  };

  if (type === PacketType.VOICE) {
    if (bytes.byteLength < VOICE_HEADER_SIZE) {
      return { ok: false, reason: 'TRUNCATED_VOICE_HEADER' };
    }

    const seq = view.getUint32(21, false);
    const timestamp = view.getUint32(25, false);
    const codec = view.getUint8(29);
    if (!isAudioCodec(codec)) {
      return { ok: false, reason: 'INVALID_CODEC' };
    }

    const payloadLen = view.getUint16(30, false);
    const maxPayload = secure ? MAX_SECURE_VOICE_PAYLOAD_BYTES : MAX_VOICE_PAYLOAD_BYTES;
    if (payloadLen > maxPayload) {
      return { ok: false, reason: 'PAYLOAD_TOO_LARGE' };
    }

    const payloadEnd = VOICE_HEADER_SIZE + payloadLen;
    const expectedLength = payloadEnd + (secure ? AEAD_TAG_SIZE : 0);
    if (bytes.byteLength < expectedLength) {
      return { ok: false, reason: 'TRUNCATED_VOICE_PAYLOAD' };
    }
    if (bytes.byteLength > expectedLength) {
      return { ok: false, reason: 'TRAILING_BYTES' };
    }

    const payload = bytes.slice(VOICE_HEADER_SIZE, payloadEnd);
    const tag = secure ? bytes.slice(payloadEnd, expectedLength) : undefined;

    return {
      ok: true,
      packet: {
        type: PacketType.VOICE,
        header,
        seq,
        timestamp,
        codec,
        payload,
        secure,
        ...(tag !== undefined ? { tag } : {}),
      },
    };
  }

  // PacketType.FLOOR
  const expectedFloorLength = secure ? SECURE_FLOOR_PACKET_SIZE : FLOOR_PACKET_SIZE;
  if (bytes.byteLength < expectedFloorLength) {
    return { ok: false, reason: 'TRUNCATED_FLOOR_BODY' };
  }
  if (bytes.byteLength > expectedFloorLength) {
    return { ok: false, reason: 'TRAILING_BYTES' };
  }

  const action = view.getUint8(21);
  if (!isFloorAction(action)) {
    return { ok: false, reason: 'INVALID_FLOOR_ACTION' };
  }

  const priority = view.getUint8(22);
  if (!isFloorPriority(priority)) {
    return { ok: false, reason: 'INVALID_FLOOR_PRIORITY' };
  }

  const floorSeq = view.getUint16(23, false);
  const seq = view.getUint32(25, false);
  const tag = secure ? bytes.slice(FLOOR_PACKET_SIZE, SECURE_FLOOR_PACKET_SIZE) : undefined;

  return {
    ok: true,
    packet: {
      type: PacketType.FLOOR,
      header,
      action,
      priority,
      floorSeq,
      seq,
      secure,
      ...(tag !== undefined ? { tag } : {}),
    },
  };
}
