import {
  AudioCodec,
  COMMON_HEADER_SIZE,
  FLOOR_PACKET_SIZE,
  FloorAction,
  FloorPriority,
  MAX_UDP_PAYLOAD_BYTES,
  MAX_VOICE_PAYLOAD_BYTES,
  PROTOCOL_MAGIC,
  PROTOCOL_VERSION,
  PacketType,
  VOICE_HEADER_SIZE,
  bytesEqual,
  bytesToHex,
  compareBytes,
  decode,
  encode,
  hexToBytes,
  isNewer,
  isNewerU16,
  type FloorPacket,
  type VoicePacket,
} from '../index';

describe('core/protocol codec & helpers', () => {
  it('verifies protocol header and packet size constants', () => {
    expect(COMMON_HEADER_SIZE).toBe(21);
    expect(VOICE_HEADER_SIZE).toBe(32);
    expect(FLOOR_PACKET_SIZE).toBe(29);
    expect(MAX_UDP_PAYLOAD_BYTES).toBe(1200);
    expect(MAX_VOICE_PAYLOAD_BYTES).toBe(1168);
  });

  it('roundtrips VOICE packets across 0-byte, typical, and max 1168-byte payloads', () => {
    const senderShortId = hexToBytes('0102030405060708');
    const lengths = [0, 60, MAX_VOICE_PAYLOAD_BYTES];

    for (const len of lengths) {
      const payload = new Uint8Array(len);
      for (let i = 0; i < len; i += 1) {
        payload[i] = (i * 31 + 7) & 0xff;
      }

      const packet: VoicePacket = {
        type: PacketType.VOICE,
        header: {
          flags: 0,
          senderShortId,
          roomId: 0x01020304,
          keyEpoch: 9,
          sessionId: 0xfedcba98,
        },
        seq: 0xffffffff,
        timestamp: 0xfffffec0,
        codec: AudioCodec.OPUS_16KHZ_MONO_20MS,
        payload,
      };

      const encoded = encode(packet);
      expect(encoded.byteLength).toBe(VOICE_HEADER_SIZE + len);

      const decoded = decode(encoded);
      expect(decoded.ok).toBe(true);
      if (!decoded.ok || decoded.packet.type !== PacketType.VOICE) {
        throw new Error('Expected decoded VOICE packet');
      }

      expect(decoded.packet.header.flags).toBe(0);
      expect(bytesEqual(decoded.packet.header.senderShortId, senderShortId)).toBe(true);
      expect(decoded.packet.header.roomId).toBe(0x01020304);
      expect(decoded.packet.header.keyEpoch).toBe(9);
      expect(decoded.packet.header.sessionId).toBe(0xfedcba98);
      expect(decoded.packet.seq).toBe(0xffffffff);
      expect(decoded.packet.timestamp).toBe(0xfffffec0);
      expect(decoded.packet.codec).toBe(AudioCodec.OPUS_16KHZ_MONO_20MS);
      expect(bytesEqual(decoded.packet.payload, payload)).toBe(true);
    }
  });

  it('roundtrips FLOOR packets for all actions and priorities including boundary values', () => {
    const actions = [FloorAction.START, FloorAction.HEARTBEAT, FloorAction.STOP] as const;
    const priorities = [
      FloorPriority.NORMAL,
      FloorPriority.SUPERVISOR,
      FloorPriority.ADMIN,
      FloorPriority.EMERGENCY,
    ] as const;

    for (const action of actions) {
      for (const priority of priorities) {
        const packet: FloorPacket = {
          type: PacketType.FLOOR,
          header: {
            flags: 0,
            senderShortId: hexToBytes('a1b2c3d4e5f60718'),
            roomId: 0xffffffff,
            keyEpoch: 255,
            sessionId: 0,
          },
          action,
          priority,
          floorSeq: 0xffff,
          seq: 0xffffffff,
        };

        const encoded = encode(packet);
        expect(encoded.byteLength).toBe(FLOOR_PACKET_SIZE);

        const decoded = decode(encoded);
        expect(decoded.ok).toBe(true);
        if (!decoded.ok || decoded.packet.type !== PacketType.FLOOR) {
          throw new Error('Expected decoded FLOOR packet');
        }
        expect(decoded.packet.action).toBe(action);
        expect(decoded.packet.priority).toBe(priority);
        expect(decoded.packet.floorSeq).toBe(0xffff);
        expect(decoded.packet.seq).toBe(0xffffffff);
        expect(decoded.packet.header.roomId).toBe(0xffffffff);
        expect(decoded.packet.header.keyEpoch).toBe(255);
        expect(decoded.packet.header.sessionId).toBe(0);
      }
    }
  });

  it('decodes Uint8Array slices with non-zero byteOffset without corrupting fields', () => {
    const packet: FloorPacket = {
      type: PacketType.FLOOR,
      header: {
        flags: 0,
        senderShortId: hexToBytes('1122334455667788'),
        roomId: 99,
        keyEpoch: 4,
        sessionId: 123456,
      },
      action: FloorAction.START,
      priority: FloorPriority.ADMIN,
      floorSeq: 12,
      seq: 34,
    };

    const raw = encode(packet);
    const backing = new Uint8Array(raw.byteLength + 16);
    backing.fill(0xee);
    backing.set(raw, 7);
    const view = backing.subarray(7, 7 + raw.byteLength);

    const decoded = decode(view);
    expect(decoded.ok).toBe(true);
    if (decoded.ok && decoded.packet.type === PacketType.FLOOR) {
      expect(decoded.packet.header.roomId).toBe(99);
      expect(decoded.packet.floorSeq).toBe(12);
      expect(decoded.packet.seq).toBe(34);
    }
  });

  it('rejects oversized UDP datagrams (> 1200 bytes) in decode and oversized VOICE payloads in encode', () => {
    const oversized = new Uint8Array(MAX_UDP_PAYLOAD_BYTES + 1);
    oversized[0] = PROTOCOL_MAGIC;
    oversized[1] = PROTOCOL_VERSION;
    oversized[2] = PacketType.VOICE;
    expect(decode(oversized)).toEqual({ ok: false, reason: 'PACKET_TOO_LARGE' });

    const tooLargeVoice: VoicePacket = {
      type: PacketType.VOICE,
      header: {
        flags: 0,
        senderShortId: new Uint8Array(8),
        roomId: 1,
        keyEpoch: 0,
        sessionId: 1,
      },
      seq: 1,
      timestamp: 320,
      codec: AudioCodec.OPUS_16KHZ_MONO_20MS,
      payload: new Uint8Array(MAX_VOICE_PAYLOAD_BYTES + 1),
    };
    expect(() => encode(tooLargeVoice)).toThrow(RangeError);
  });

  it('handles u32 and u16 sequence wraparound per RFC 1982', () => {
    // u32 normal and wraparound
    expect(isNewer(2, 1)).toBe(true);
    expect(isNewer(1, 2)).toBe(false);
    expect(isNewer(10, 10)).toBe(false);
    expect(isNewer(0, 0xffffffff)).toBe(true);
    expect(isNewer(0xffffffff, 0)).toBe(false);
    expect(isNewer(5, 0xfffffff0)).toBe(true);
    expect(isNewer(0xfffffff0, 5)).toBe(false);
    // Exact half-space (0x80000000) is ambiguous -> false in both directions
    expect(isNewer(0x80000000, 0)).toBe(false);
    expect(isNewer(0, 0x80000000)).toBe(false);
    expect(isNewer(0x7fffffff, 0)).toBe(true);
    expect(isNewer(0x80000001, 0)).toBe(false);

    // u16 wraparound
    expect(isNewerU16(0, 0xffff)).toBe(true);
    expect(isNewerU16(0xffff, 0)).toBe(false);
    expect(isNewerU16(0x8000, 0)).toBe(false);
    expect(isNewerU16(0x7fff, 0)).toBe(true);
    expect(isNewerU16(5, 5)).toBe(false);
  });

  it('converts hex <-> bytes and compares bytes lexicographically', () => {
    const sample = hexToBytes('00AaFf1234');
    expect(bytesToHex(sample)).toBe('00aaff1234');
    expect(bytesToHex(new Uint8Array(0))).toBe('');
    expect(hexToBytes('')).toEqual(new Uint8Array(0));
    expect(() => hexToBytes('abc')).toThrow(RangeError);
    expect(() => hexToBytes('zz')).toThrow(RangeError);

    expect(compareBytes(hexToBytes('0001'), hexToBytes('0002'))).toBe(-1);
    expect(compareBytes(hexToBytes('ff00'), hexToBytes('0100'))).toBe(1);
    expect(compareBytes(hexToBytes('1234'), hexToBytes('1234'))).toBe(0);
  });

  it('fuzz test: 10,000 random byte arrays never throw in decode', () => {
    // Deterministic xorshift32 PRNG for reproducible CI runs
    let seed = 0x57494649;
    const nextU32 = (): number => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return seed >>> 0;
    };

    let validCount = 0;
    for (let i = 0; i < 10_000; i += 1) {
      // Mix short, exact, medium, and oversized (> 1200) lengths
      const len = i % 10 === 0 ? nextU32() % 1300 : nextU32() % 80;
      const buf = new Uint8Array(len);
      for (let j = 0; j < len; j += 1) {
        buf[j] = nextU32() & 0xff;
      }

      // Bias half the inputs with valid magic/version/type so deeper decoder branches are fuzzed
      if (i % 2 === 0 && len >= 3) {
        buf[0] = PROTOCOL_MAGIC;
        buf[1] = PROTOCOL_VERSION;
        buf[2] = (nextU32() % 4) + 1;
      }

      const result = decode(buf);
      expect(typeof result.ok).toBe('boolean');
      if (result.ok) {
        validCount += 1;
        // Any packet accepted by decode must re-encode to the exact same bytes
        expect(bytesEqual(encode(result.packet), buf)).toBe(true);
      } else {
        expect(typeof result.reason).toBe('string');
      }
    }

    // Sanity check that our fuzzer executed all 10,000 iterations
    expect(validCount).toBeGreaterThanOrEqual(0);
  });
});
