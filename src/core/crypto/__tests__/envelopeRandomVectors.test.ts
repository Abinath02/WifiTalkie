import envelopeRandom from '../../../../spec/vectors/envelope_random.json';
import {
  PacketFlags,
  PacketType,
  bytesToHex,
  hexToBytes,
  type AudioCodecValue,
  type FloorActionValue,
  type FloorPriorityValue,
} from '../../protocol';
import { SecureChannel } from '../../session';
import {
  RoomKeyring,
  buildPacketNonce,
  concatBytes,
  derivePacketSubkey,
  hashSha256,
  openPacket,
  sealPacket,
} from '../index';

function buildPatternMessage(len: number, seedByte: number): Uint8Array {
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i += 1) {
    out[i] = (seedByte + i * 31) & 0xff;
  }
  return out;
}

describe('spec/vectors/envelope_random.json (independent Node crypto random vectors)', () => {
  it('reproduces all 300 sealed VOICE and FLOOR packets byte-for-byte and opens them', () => {
    expect(envelopeRandom.sealed).toHaveLength(300);

    for (const c of envelopeRandom.sealed) {
      const roomKey = hexToBytes(c.roomKeyHex);
      const shortId = hexToBytes(c.senderShortIdHex);
      const pktType = c.type === 'VOICE' ? PacketType.VOICE : PacketType.FLOOR;

      const subkey = derivePacketSubkey(
        roomKey,
        pktType,
        c.roomId,
        c.keyEpoch,
        shortId,
        c.sessionId
      );
      expect(bytesToHex(subkey)).toBe(c.subkeyHex);
      expect(bytesToHex(buildPacketNonce(c.seq))).toBe(c.nonceHex);

      const sealed =
        c.type === 'VOICE'
          ? sealPacket(
              {
                type: PacketType.VOICE,
                header: {
                  flags: PacketFlags.SECURE,
                  senderShortId: shortId,
                  roomId: c.roomId,
                  keyEpoch: c.keyEpoch,
                  sessionId: c.sessionId,
                },
                seq: c.seq,
                timestamp: c.timestamp!,
                codec: c.codec as AudioCodecValue,
                payload: hexToBytes(c.plaintextHex!),
              },
              roomKey
            )
          : sealPacket(
              {
                type: PacketType.FLOOR,
                header: {
                  flags: PacketFlags.SECURE,
                  senderShortId: shortId,
                  roomId: c.roomId,
                  keyEpoch: c.keyEpoch,
                  sessionId: c.sessionId,
                },
                action: c.action as FloorActionValue,
                priority: c.priority as FloorPriorityValue,
                floorSeq: c.floorSeq!,
                seq: c.seq,
              },
              roomKey
            );

      expect(bytesToHex(sealed)).toBe(c.wireHex);

      const keyring = new RoomKeyring();
      keyring.setKey(c.roomId, c.keyEpoch, roomKey);
      const opened = openPacket(sealed, keyring);
      expect(opened.ok).toBe(true);
      if (opened.ok) {
        expect(opened.secure).toBe(true);
        if (c.type === 'VOICE' && opened.packet.type === PacketType.VOICE) {
          expect(bytesToHex(opened.packet.payload)).toBe(c.plaintextHex);
        } else if (c.type === 'FLOOR' && opened.packet.type === PacketType.FLOOR) {
          expect(opened.packet.action).toBe(c.action);
          expect(opened.packet.priority).toBe(c.priority);
          expect(opened.packet.floorSeq).toBe(c.floorSeq);
          expect(opened.packet.seq).toBe(c.seq);
        } else {
          throw new Error(`Unexpected packet type mismatch for sealed case ${c.id}`);
        }
      }
    }
  });

  it('rejects all 100 negative cases with their exact expected reason', () => {
    expect(envelopeRandom.negative).toHaveLength(100);

    for (const c of envelopeRandom.negative) {
      const keyring = new RoomKeyring();
      keyring.setKey(c.roomId, c.keyEpoch, hexToBytes(c.roomKeyHex));
      const res = openPacket(hexToBytes(c.wireHex), keyring);
      expect(res).toEqual({ ok: false, reason: c.expectReason });
    }
  });

  it('reproduces all 40 record-layer cases byte-for-byte (or via SHA-256) and round-trips through SecureChannel', () => {
    expect(envelopeRandom.records).toHaveLength(40);
    const dummyRecvKey = new Uint8Array(32);

    for (const c of envelopeRandom.records) {
      const sendKey = hexToBytes(c.sendKeyHex);
      const message =
        'messageHex' in c && typeof c.messageHex === 'string'
          ? hexToBytes(c.messageHex)
          : buildPatternMessage(c.messageLen, c.messageSeed!);

      if ('messageSha256Hex' in c && typeof c.messageSha256Hex === 'string') {
        expect(bytesToHex(hashSha256(message))).toBe(c.messageSha256Hex);
      }

      const sender = new SecureChannel({
        sendKey,
        recvKey: dummyRecvKey,
        initialSendCounter: c.initialCounter,
      });
      const receiver = new SecureChannel({
        sendKey: dummyRecvKey,
        recvKey: sendKey,
        initialRecvCounter: c.initialCounter,
      });

      const sealed = sender.seal(message);
      expect(sealed.ok).toBe(true);
      if (!sealed.ok) {
        throw new Error(`Seal failed on record case ${c.id}: ${sealed.reason}`);
      }
      expect(sealed.frames).toHaveLength(c.frameCount);

      if ('framesHex' in c && Array.isArray(c.framesHex)) {
        expect(sealed.frames.map((f) => bytesToHex(f))).toEqual(c.framesHex);
      } else if ('framesSha256Hex' in c && typeof c.framesSha256Hex === 'string') {
        expect(bytesToHex(hashSha256(concatBytes(...sealed.frames)))).toBe(c.framesSha256Hex);
      } else {
        throw new Error(`Invalid record vector entry ${c.id}`);
      }

      let delivered: Uint8Array | null = null;
      for (let idx = 0; idx < sealed.frames.length; idx += 1) {
        const res = receiver.open(sealed.frames[idx]);
        expect(res.ok).toBe(true);
        if (!res.ok) {
          throw new Error(`Open failed on record case ${c.id} frame ${idx}: ${res.reason}`);
        }
        if (idx < sealed.frames.length - 1) {
          expect(res.message).toBeNull();
        } else {
          delivered = res.message;
        }
      }
      expect(delivered).not.toBeNull();
      expect(bytesToHex(delivered!)).toBe(bytesToHex(message));
    }
  });
});
