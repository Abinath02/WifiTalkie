import sessionVectors from '../../../../spec/vectors/session.json';
import { concatBytes, hashSha256, x25519SharedSecret, type RandomSource } from '../../crypto';
import { MemberDirectory } from '../../directory';
import { createLogger, type Logger } from '../../logger';
import { bytesToHex, hexToBytes } from '../../protocol';
import { Handshake, SessionFrameType, decodeSessionFrame } from '../index';

const SILENT_LOGGER: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

function makeFixedRng(chunks: readonly Uint8Array[]): RandomSource {
  let idx = 0;
  return {
    bytes(n: number): Uint8Array {
      if (idx >= chunks.length) {
        throw new Error(`Fixed RNG exhausted at call ${idx}`);
      }
      const next = chunks[idx];
      idx += 1;
      if (next.byteLength !== n) {
        throw new Error(`Fixed RNG chunk ${idx - 1} length ${next.byteLength} !== requested ${n}`);
      }
      return next.slice();
    },
  };
}

describe('core/session cross-implementation test vectors (spec/vectors/session.json)', () => {
  it('reproduces HS1, HS2, HS3, H2, H3, shared secret, and derived session keys byte-for-byte', () => {
    const rootPub = hexToBytes(sessionVectors.identities.rootPubHex);
    const initPriv = hexToBytes(sessionVectors.identities.initiatorSigningSeedHex);
    const initCert = hexToBytes(sessionVectors.identities.initiatorCertWireHex);
    const respPriv = hexToBytes(sessionVectors.identities.responderSigningSeedHex);
    const respCert = hexToBytes(sessionVectors.identities.responderCertWireHex);

    const ephPrivI = hexToBytes(sessionVectors.handshake.ephPrivIHex);
    const nonceI = hexToBytes(sessionVectors.handshake.nonceIHex);
    const ephPrivR = hexToBytes(sessionVectors.handshake.ephPrivRHex);
    const nonceR = hexToBytes(sessionVectors.handshake.nonceRHex);

    const clock = { nowSec: () => sessionVectors.nowSec };
    const dirI = new MemberDirectory(rootPub, { logger: SILENT_LOGGER });
    const dirR = new MemberDirectory(rootPub, { logger: SILENT_LOGGER });

    const hsI = new Handshake({
      role: 'initiator',
      ownSigningPrivateKey: initPriv,
      ownCertBytes: initCert,
      directory: dirI,
      rng: makeFixedRng([ephPrivI, nonceI]),
      clock,
      logger: SILENT_LOGGER,
    });
    const hsR = new Handshake({
      role: 'responder',
      ownSigningPrivateKey: respPriv,
      ownCertBytes: respCert,
      directory: dirR,
      rng: makeFixedRng([ephPrivR, nonceR]),
      clock,
      logger: SILENT_LOGGER,
    });

    // Step 1: Initiator emits HS1
    const rStart = hsR.start();
    expect(rStart.out).toEqual([]);
    const iStart = hsI.start();
    expect(iStart.out.length).toBe(1);
    const hs1Frame = iStart.out[0];
    expect(bytesToHex(hs1Frame)).toBe(sessionVectors.handshake.hs1FrameHex);

    // Step 2: Responder receives HS1 and emits HS2
    const rHs1 = hsR.receive(hs1Frame);
    expect(rHs1.done).toBe(false);
    expect(rHs1.out.length).toBe(1);
    const hs2Frame = rHs1.out[0];
    expect(bytesToHex(hs2Frame)).toBe(sessionVectors.handshake.hs2FrameHex);

    // Verify transcript digest H2 independently
    const d1 = decodeSessionFrame(hs1Frame);
    const d2 = decodeSessionFrame(hs2Frame);
    expect(d1.ok && d1.frame.type === SessionFrameType.HS1).toBe(true);
    expect(d2.ok && d2.frame.type === SessionFrameType.HS2).toBe(true);
    if (
      d1.ok &&
      d1.frame.type === SessionFrameType.HS1 &&
      d2.ok &&
      d2.frame.type === SessionFrameType.HS2
    ) {
      const h2 = hashSha256(concatBytes(d1.frame.body.rawBody, d2.frame.body.unsignedPrefix));
      expect(bytesToHex(h2)).toBe(sessionVectors.handshake.h2Hex);
      expect(bytesToHex(d2.frame.body.sigR)).toBe(sessionVectors.handshake.sigRHex);
    }

    // Step 3: Initiator receives HS2, emits HS3, completes
    const iHs2 = hsI.receive(hs2Frame);
    expect(iHs2.done).toBe(true);
    expect(iHs2.out.length).toBe(1);
    const hs3Frame = iHs2.out[0];
    expect(bytesToHex(hs3Frame)).toBe(sessionVectors.handshake.hs3FrameHex);

    // Verify transcript digest H3 and X25519 shared secret
    const d3 = decodeSessionFrame(hs3Frame);
    expect(d3.ok && d3.frame.type === SessionFrameType.HS3).toBe(true);
    if (
      d1.ok &&
      d1.frame.type === SessionFrameType.HS1 &&
      d2.ok &&
      d2.frame.type === SessionFrameType.HS2 &&
      d3.ok &&
      d3.frame.type === SessionFrameType.HS3
    ) {
      const h3 = hashSha256(
        concatBytes(d1.frame.body.rawBody, d2.frame.body.rawBody, d3.frame.body.unsignedPrefix)
      );
      expect(bytesToHex(h3)).toBe(sessionVectors.handshake.h3Hex);
      expect(bytesToHex(d3.frame.body.sigI)).toBe(sessionVectors.handshake.sigIHex);
      const shared = x25519SharedSecret(ephPrivI, d2.frame.body.ephPubR);
      expect(shared).not.toBeNull();
      expect(bytesToHex(shared!)).toBe(sessionVectors.handshake.sharedSecretHex);
    }

    // Step 4: Responder receives HS3 and completes
    const rHs3 = hsR.receive(hs3Frame);
    expect(rHs3.done).toBe(true);
    expect(rHs3.out).toEqual([]);

    // Derived keys match vector byte-for-byte on both sides
    expect(bytesToHex(hsI.keys!.kI2R)).toBe(sessionVectors.handshake.kI2RHex);
    expect(bytesToHex(hsI.keys!.kR2I)).toBe(sessionVectors.handshake.kR2IHex);
    expect(bytesToHex(hsR.keys!.kI2R)).toBe(sessionVectors.handshake.kI2RHex);
    expect(bytesToHex(hsR.keys!.kR2I)).toBe(sessionVectors.handshake.kR2IHex);

    // Step 5: Record 1 (single-fragment, counter 0) matches byte-for-byte
    const chI = hsI.channel!;
    const chR = hsR.channel!;
    const singleMsg = hexToBytes(sessionVectors.records.singleFragment.messageHex);
    const sealedSingle = chI.seal(singleMsg);
    expect(sealedSingle.ok).toBe(true);
    if (!sealedSingle.ok) {
      throw new Error('Expected single seal ok');
    }
    expect(sealedSingle.frames.length).toBe(1);
    expect(bytesToHex(sealedSingle.frames[0])).toBe(sessionVectors.records.singleFragment.frameHex);

    const openedSingle = chR.open(sealedSingle.frames[0]);
    expect(openedSingle.ok).toBe(true);
    if (openedSingle.ok) {
      expect(openedSingle.message).not.toBeNull();
      expect(bytesToHex(openedSingle.message!)).toBe(
        sessionVectors.records.singleFragment.messageHex
      );
    }

    // Step 6: Record 2 (two-fragment 16,385 B message, counters 1 and 2) matches byte-for-byte
    const twoMsg = hexToBytes(sessionVectors.records.twoFragment.messageHex);
    const sealedTwo = chI.seal(twoMsg);
    expect(sealedTwo.ok).toBe(true);
    if (!sealedTwo.ok) {
      throw new Error('Expected two-fragment seal ok');
    }
    expect(sealedTwo.frames.length).toBe(2);
    expect(bytesToHex(sealedTwo.frames[0])).toBe(
      sessionVectors.records.twoFragment.frames[0].frameHex
    );
    expect(bytesToHex(sealedTwo.frames[1])).toBe(
      sessionVectors.records.twoFragment.frames[1].frameHex
    );

    const openFrag0 = chR.open(sealedTwo.frames[0]);
    expect(openFrag0).toEqual({ ok: true, message: null });
    const openFrag1 = chR.open(sealedTwo.frames[1]);
    expect(openFrag1.ok).toBe(true);
    if (openFrag1.ok) {
      expect(openFrag1.message).not.toBeNull();
      expect(bytesToHex(openFrag1.message!)).toBe(sessionVectors.records.twoFragment.messageHex);
    }

    // Sanity check logger factory didn't break
    expect(createLogger('test')).toBeDefined();
  });

  it('rejects all 4 malformed session wire frames with exact expected reason codes', () => {
    expect(sessionVectors.malformed.length).toBe(4);
    for (const tc of sessionVectors.malformed) {
      const res = decodeSessionFrame(hexToBytes(tc.frameHex));
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.reason).toBe(tc.expectReason);
      }
    }
  });
});
