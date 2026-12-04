import {
  AudioCodec,
  FloorAction,
  FloorPriority,
  MAX_SECURE_VOICE_PAYLOAD_BYTES,
  PacketFlags,
  PacketType,
  SECURE_FLOOR_PACKET_SIZE,
  bytesEqual,
  bytesToHex,
  encode,
  hexToBytes,
  type FloorPacket,
  type VoicePacket,
} from '../../protocol';
import {
  MAX_SAFE_SESSION_SEQ,
  ReplayWindow,
  ReplayWindowTable,
  RoomKeyring,
  SubkeyCache,
  base64UrlDecode,
  base64UrlEncode,
  buildPacketNonce,
  bytesToUtf8Strict,
  constantTimeEqual,
  derivePacketSubkey,
  exportBackup,
  importBackup,
  isNewerEpoch,
  needsSessionRotation,
  openPacket,
  sealPacket,
  utf8ToBytes,
  type RandomSource,
} from '../index';

function makeDeterministicRng(initialSeed: number): RandomSource {
  let state = initialSeed >>> 0;
  return {
    bytes(n: number): Uint8Array {
      const out = new Uint8Array(n);
      for (let i = 0; i < n; i += 1) {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        state = state >>> 0;
        out[i] = state & 0xff;
      }
      return out;
    },
  };
}

describe('core/crypto primitives, keyring, envelope, replay, and backup', () => {
  it('constantTimeEqual, base64url, and strict UTF-8 helpers roundtrip and reject malformed input', () => {
    const a = hexToBytes('01020304');
    const b = hexToBytes('01020304');
    const c = hexToBytes('01020305');
    expect(constantTimeEqual(a, b)).toBe(true);
    expect(constantTimeEqual(a, c)).toBe(false);
    expect(constantTimeEqual(a, hexToBytes('0102'))).toBe(false);

    const rng = makeDeterministicRng(12345);
    for (let len = 0; len <= 35; len += 1) {
      const data = rng.bytes(len);
      const encoded = base64UrlEncode(data);
      expect(encoded.includes('=')).toBe(false);
      expect(encoded.includes('+')).toBe(false);
      expect(encoded.includes('/')).toBe(false);
      const decoded = base64UrlDecode(encoded);
      expect(decoded).not.toBeNull();
      expect(bytesEqual(decoded!, data)).toBe(true);
    }
    expect(base64UrlDecode('a')).toBeNull(); // invalid length % 4 === 1
    expect(base64UrlDecode('ab==')).toBeNull(); // padding rejected
    expect(base64UrlDecode('AB')).toBeNull(); // non-zero trailing bits rejected
    expect(base64UrlDecode('****')).toBeNull();

    const text = 'Alpha-1 · தமிழ் 🎙️';
    expect(bytesToUtf8Strict(utf8ToBytes(text))).toBe(text);
    expect(bytesToUtf8Strict(new Uint8Array([0xc0, 0xaf]))).toBeNull(); // overlong '/'
    expect(bytesToUtf8Strict(new Uint8Array([0xed, 0xa0, 0x80]))).toBeNull(); // UTF-16 surrogate
    expect(bytesToUtf8Strict(new Uint8Array([0xf4, 0x90, 0x80, 0x80]))).toBeNull(); // > U+10FFFF
    expect(bytesToUtf8Strict(new Uint8Array([0xe2, 0x82]))).toBeNull(); // truncated
  });

  it('RoomKeyring keeps current and previous epochs, handles mod-256 wraparound, and evicts subkey cache', () => {
    const rng = makeDeterministicRng(77);
    const keyring = new RoomKeyring();
    const cache = new SubkeyCache();
    keyring.onEvict((roomId, keyEpoch) => cache.evictRoomEpoch(roomId, keyEpoch));

    expect(isNewerEpoch(0, 255)).toBe(true);
    expect(isNewerEpoch(255, 0)).toBe(false);
    expect(isNewerEpoch(128, 0)).toBe(false);

    const k254 = rng.bytes(32);
    const k255 = rng.bytes(32);
    const k0 = rng.bytes(32);
    const shortId = hexToBytes('0102030405060708');

    keyring.setKey(10, 254, k254);
    cache.getOrDerive(k254, PacketType.VOICE, 10, 254, shortId, 1);
    expect(cache.size).toBe(1);

    keyring.setKey(10, 255, k255);
    expect(keyring.listEpochs(10)).toEqual([255, 254]);
    expect(bytesEqual(keyring.getKey(10, 254)!, k254)).toBe(true);

    // Setting epoch 0 (newer than 255 mod 256) evicts epoch 254 and purges its cached subkey
    keyring.setKey(10, 0, k0);
    expect(keyring.listEpochs(10)).toEqual([0, 255]);
    expect(keyring.getKey(10, 254)).toBeNull();
    expect(bytesEqual(keyring.getKey(10, 255)!, k255)).toBe(true);
    expect(bytesEqual(keyring.getKey(10, 0)!, k0)).toBe(true);
    expect(cache.size).toBe(0);

    // rotateKey increments 0 -> 1
    const rotated = keyring.rotateKey(10, rng);
    expect(rotated.keyEpoch).toBe(1);
    expect(keyring.listEpochs(10)).toEqual([1, 0]);
  });

  it('seals & opens VOICE (0..1152 bytes) and FLOOR packets; byte-by-byte tamper fails on every single byte', () => {
    const rng = makeDeterministicRng(999);
    const roomKey = rng.bytes(32);
    const shortId = hexToBytes('1122334455667788');
    const keyring = new RoomKeyring();
    keyring.setKey(7, 2, roomKey);

    const voicePacket: VoicePacket = {
      type: PacketType.VOICE,
      header: {
        flags: PacketFlags.SECURE,
        senderShortId: shortId,
        roomId: 7,
        keyEpoch: 2,
        sessionId: 0x12345678,
      },
      seq: 42,
      timestamp: 13440,
      codec: AudioCodec.OPUS_16KHZ_MONO_20MS,
      payload: hexToBytes('0102030405060708090a'),
    };

    const sealedVoice = sealPacket(voicePacket, roomKey);
    expect(sealedVoice.byteLength).toBe(32 + 10 + 16);

    const openedVoice = openPacket(sealedVoice, keyring);
    expect(openedVoice.ok).toBe(true);
    if (openedVoice.ok && openedVoice.packet.type === PacketType.VOICE) {
      expect(bytesEqual(openedVoice.packet.payload, voicePacket.payload)).toBe(true);
    }

    // Tamper EVERY SINGLE BYTE of the sealed VOICE packet -> openPacket must fail
    for (let i = 0; i < sealedVoice.byteLength; i += 1) {
      const tampered = sealedVoice.slice();
      tampered[i] ^= 0x01;
      const res = openPacket(tampered, keyring);
      expect(res.ok).toBe(false);
    }

    // Max SECURE VOICE payload (1152 bytes -> 1200 bytes wire)
    const maxVoice = sealPacket(
      { ...voicePacket, payload: rng.bytes(MAX_SECURE_VOICE_PAYLOAD_BYTES) },
      roomKey
    );
    expect(maxVoice.byteLength).toBe(1200);
    expect(openPacket(maxVoice, keyring).ok).toBe(true);

    // Secure FLOOR packet (45 bytes)
    const floorPacket: FloorPacket = {
      type: PacketType.FLOOR,
      header: {
        flags: PacketFlags.SECURE,
        senderShortId: shortId,
        roomId: 7,
        keyEpoch: 2,
        sessionId: 0x12345678,
      },
      action: FloorAction.START,
      priority: FloorPriority.EMERGENCY,
      floorSeq: 3,
      seq: 1,
    };
    const sealedFloor = sealPacket(floorPacket, roomKey);
    expect(sealedFloor.byteLength).toBe(SECURE_FLOOR_PACKET_SIZE);
    expect(openPacket(sealedFloor, keyring).ok).toBe(true);

    // Tamper EVERY SINGLE BYTE of the sealed FLOOR packet -> openPacket must fail
    for (let i = 0; i < sealedFloor.byteLength; i += 1) {
      const tampered = sealedFloor.slice();
      tampered[i] ^= 0x80;
      const res = openPacket(tampered, keyring);
      expect(res.ok).toBe(false);
    }

    expect(needsSessionRotation(MAX_SAFE_SESSION_SEQ - 1)).toBe(false);
    expect(needsSessionRotation(MAX_SAFE_SESSION_SEQ)).toBe(true);
  });

  it('rejects wrong key, wrong epoch, wrong roomId, wrong senderShortId, wrong sessionId, and plaintext by default', () => {
    const rng = makeDeterministicRng(2026);
    const roomKey = rng.bytes(32);
    const wrongKey = rng.bytes(32);
    const shortId = hexToBytes('aabbccddeeff0011');
    const pkt: VoicePacket = {
      type: PacketType.VOICE,
      header: {
        flags: PacketFlags.SECURE,
        senderShortId: shortId,
        roomId: 10,
        keyEpoch: 4,
        sessionId: 555,
      },
      seq: 1,
      timestamp: 320,
      codec: AudioCodec.OPUS_16KHZ_MONO_20MS,
      payload: hexToBytes('cafebabe'),
    };
    const sealed = sealPacket(pkt, roomKey);

    // Wrong key at matching (roomId, epoch)
    const wrongKeyring = new RoomKeyring();
    wrongKeyring.setKey(10, 4, wrongKey);
    expect(openPacket(sealed, wrongKeyring)).toEqual({ ok: false, reason: 'AUTH_FAILED' });

    // Wrong epoch in keyring
    const wrongEpochRing = new RoomKeyring();
    wrongEpochRing.setKey(10, 5, roomKey);
    expect(openPacket(sealed, wrongEpochRing)).toEqual({ ok: false, reason: 'UNKNOWN_KEY' });

    // Wrong roomId in keyring
    const wrongRoomRing = new RoomKeyring();
    wrongRoomRing.setKey(11, 4, roomKey);
    expect(openPacket(sealed, wrongRoomRing)).toEqual({ ok: false, reason: 'UNKNOWN_KEY' });

    // Modified senderShortId in wire header (offset 4)
    const goodRing = new RoomKeyring();
    goodRing.setKey(10, 4, roomKey);
    const badShortId = sealed.slice();
    badShortId[4] ^= 0xff;
    expect(openPacket(badShortId, goodRing)).toEqual({ ok: false, reason: 'AUTH_FAILED' });

    // Modified sessionId in wire header (offset 17)
    const badSession = sealed.slice();
    badSession[17] ^= 0xff;
    expect(openPacket(badSession, goodRing)).toEqual({ ok: false, reason: 'AUTH_FAILED' });

    // Plaintext packet dropped by default, accepted only with allowPlaintext: true
    const plainWire = encode({ ...pkt, header: { ...pkt.header, flags: 0 }, secure: false });
    expect(openPacket(plainWire, goodRing)).toEqual({ ok: false, reason: 'PLAINTEXT_REJECTED' });
    expect(openPacket(plainWire, goodRing, { allowPlaintext: true }).ok).toBe(true);
  });

  it('property test: 10,000 random tuples have unique (subkey, nonce) iff the tuple is unique', () => {
    const rng = makeDeterministicRng(0x575431);
    const roomKey = rng.bytes(32);

    const nextU32 = (): number => {
      const b = rng.bytes(4);
      return new DataView(b.buffer).getUint32(0, false);
    };

    const tupleToPair = new Map<string, string>();
    const pairToTuple = new Map<string, string>();

    for (let i = 0; i < 10_000; i += 1) {
      const type = (nextU32() & 1) === 0 ? PacketType.VOICE : PacketType.FLOOR;
      // Deliberately pick from a small pool occasionally to exercise intentional tuple duplicates too
      const reuse = i > 0 && i % 50 === 0;
      const roomId = reuse ? 1 : nextU32();
      const keyEpoch = reuse ? 1 : nextU32() & 0xff;
      const shortId = reuse ? hexToBytes('0102030405060708') : rng.bytes(8);
      const sessionId = reuse ? 42 : nextU32();
      const seq = reuse ? 7 : nextU32();

      const tupleKey = `${type}:${roomId}:${keyEpoch}:${bytesToHex(shortId)}:${sessionId}:${seq}`;
      const subkey = derivePacketSubkey(roomKey, type, roomId, keyEpoch, shortId, sessionId);
      const nonce = buildPacketNonce(seq);
      const pairKey = `${bytesToHex(subkey)}:${bytesToHex(nonce)}`;

      const existingPair = tupleToPair.get(tupleKey);
      if (existingPair !== undefined) {
        expect(existingPair).toBe(pairKey);
      } else {
        expect(pairToTuple.has(pairKey)).toBe(false);
        tupleToPair.set(tupleKey, pairKey);
        pairToTuple.set(pairKey, tupleKey);
      }
    }

    expect(tupleToPair.size).toBeGreaterThan(9500);
  });

  it('ReplayWindow handles duplicates, reorder inside window, too old, window slide, wraparound, large jump, and does not update on AEAD failure', () => {
    const rw = new ReplayWindow();

    // First packet
    expect(rw.accept(100)).toEqual({ ok: true });
    // Duplicate rejected
    expect(rw.accept(100)).toEqual({ ok: false, reason: 'REPLAY_DUPLICATE' });

    // Reorder inside 64-entry window (100 - 63 = 37 is oldest valid; 36 is too old)
    expect(rw.accept(99)).toEqual({ ok: true });
    expect(rw.accept(99)).toEqual({ ok: false, reason: 'REPLAY_DUPLICATE' });
    expect(rw.accept(68)).toEqual({ ok: true }); // hiMask bit 32
    expect(rw.accept(37)).toEqual({ ok: true }); // hiMask bit 63 (oldest boundary)
    expect(rw.accept(37)).toEqual({ ok: false, reason: 'REPLAY_DUPLICATE' });
    expect(rw.accept(36)).toEqual({ ok: false, reason: 'REPLAY_TOO_OLD' });

    // Slide forward by 10 -> maxSeq = 110; 47 is oldest valid, 46 is too old
    expect(rw.accept(110)).toEqual({ ok: true });
    expect(rw.accept(46)).toEqual({ ok: false, reason: 'REPLAY_TOO_OLD' });
    expect(rw.accept(47)).toEqual({ ok: true });
    expect(rw.accept(99)).toEqual({ ok: false, reason: 'REPLAY_DUPLICATE' }); // preserved across slide

    // Large jump (> 64) resets old bitmap
    expect(rw.accept(500)).toEqual({ ok: true });
    expect(rw.accept(436)).toEqual({ ok: false, reason: 'REPLAY_TOO_OLD' });
    expect(rw.accept(437)).toEqual({ ok: true });

    // Wraparound across 0xFFFFFFFF -> 0 -> 1
    const wrap = new ReplayWindow();
    expect(wrap.accept(0xfffffffe)).toEqual({ ok: true });
    expect(wrap.accept(0xffffffff)).toEqual({ ok: true });
    expect(wrap.accept(0)).toEqual({ ok: true });
    expect(wrap.accept(1)).toEqual({ ok: true });
    expect(wrap.accept(0xffffffff)).toEqual({ ok: false, reason: 'REPLAY_DUPLICATE' });
    expect(wrap.accept(0xfffffffd)).toEqual({ ok: true }); // out-of-order across wraparound boundary!
    expect(wrap.accept(0xfffffffd)).toEqual({ ok: false, reason: 'REPLAY_DUPLICATE' });

    // Receiver pipeline must NOT advance ReplayWindow when AEAD fails
    const rng = makeDeterministicRng(88);
    const roomKey = rng.bytes(32);
    const keyring = new RoomKeyring();
    keyring.setKey(1, 0, roomKey);
    const replayTable = new ReplayWindowTable();

    const validPkt = sealPacket(
      {
        type: PacketType.FLOOR,
        header: {
          flags: PacketFlags.SECURE,
          senderShortId: hexToBytes('0102030405060708'),
          roomId: 1,
          keyEpoch: 0,
          sessionId: 9,
        },
        action: FloorAction.START,
        priority: FloorPriority.NORMAL,
        floorSeq: 1,
        seq: 50,
      },
      roomKey
    );

    const forgedPkt = validPkt.slice();
    forgedPkt[forgedPkt.byteLength - 1] ^= 0xff;
    expect(openPacket(forgedPkt, keyring, { replayTable })).toEqual({
      ok: false,
      reason: 'AUTH_FAILED',
    });

    // Valid packet with the same seq=50 must STILL succeed because forged packet did not poison window!
    expect(openPacket(validPkt, keyring, { replayTable }).ok).toBe(true);
    // Replaying the valid packet now must fail as duplicate
    expect(openPacket(validPkt, keyring, { replayTable })).toEqual({
      ok: false,
      reason: 'REPLAY_DUPLICATE',
    });
  });

  it('Admin backup roundtrips with NFKC passphrase normalization and rejects wrong passphrase, tampered header, and short passphrase', async () => {
    const rng = makeDeterministicRng(4242);
    const rootPriv = rng.bytes(32);
    const tiny = { log2N: 8, r: 4, p: 1 };

    // Short passphrase rejected (< 10 chars)
    const shortRes = await exportBackup(rootPriv, 'short1234', rng, tiny);
    expect(shortRes).toEqual({ ok: false, reason: 'PASSPHRASE_TOO_SHORT' });

    // Export with full-width ASCII characters that normalize via NFKC
    const exported = await exportBackup(rootPriv, 'correct-horse-123', rng, tiny);
    expect(exported.ok).toBe(true);
    if (!exported.ok) {
      throw new Error('Expected backup export success');
    }
    expect(exported.data.byteLength).toBe(36 + 32 + 16);

    // Import with exact passphrase succeeds
    const imported = await importBackup(exported.data, 'correct-horse-123');
    expect(imported.ok).toBe(true);
    if (imported.ok) {
      expect(bytesEqual(imported.rootPrivateKey, rootPriv)).toBe(true);
      expect(imported.params).toEqual(tiny);
    }

    // NFKC equivalence: fullwidth 'ｃ' (U+FF43) normalizes to 'c'
    const nfkcImported = await importBackup(exported.data, '\uff43orrect-horse-123');
    expect(nfkcImported.ok).toBe(true);

    // Wrong passphrase fails
    expect(await importBackup(exported.data, 'wrong-horse-12345')).toEqual({
      ok: false,
      reason: 'AUTH_FAILED',
    });

    // Short passphrase on import rejected
    expect(await importBackup(exported.data, 'short')).toEqual({
      ok: false,
      reason: 'PASSPHRASE_TOO_SHORT',
    });

    // Tampered header (magic, kdfId, log2N, salt, nonce) all fail
    const badMagic = exported.data.slice();
    badMagic[0] ^= 0x01;
    expect(await importBackup(badMagic, 'correct-horse-123')).toEqual({
      ok: false,
      reason: 'BAD_MAGIC',
    });

    // kdfId 2 (recovery code) is now a defined KDF; a kdfId-1 header relabelled as kdfId 2 has
    // non-zero reserved bytes (log2N/r/p) and is rejected as BAD_PARAMS. kdfId 3 is unsupported.
    const relabelledKdf2 = exported.data.slice();
    relabelledKdf2[4] = 2;
    expect(await importBackup(relabelledKdf2, 'correct-horse-123')).toEqual({
      ok: false,
      reason: 'BAD_PARAMS',
    });

    const badKdf = exported.data.slice();
    badKdf[4] = 3;
    expect(await importBackup(badKdf, 'correct-horse-123')).toEqual({
      ok: false,
      reason: 'UNSUPPORTED_KDF',
    });

    const tamperedNonce = exported.data.slice();
    tamperedNonce[24] ^= 0x01;
    expect(await importBackup(tamperedNonce, 'correct-horse-123')).toEqual({
      ok: false,
      reason: 'AUTH_FAILED',
    });
  });
});
