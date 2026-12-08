import { aes256GcmSeal, ed25519Verify, x25519SharedSecret, type RandomSource } from '../../crypto';
import { MemberDirectory, type SignatureVerifier } from '../../directory';
import {
  MemberRole,
  generateDeviceIdentity,
  generateTeamRoot,
  issueCert,
  issueRevocation,
  type DeviceIdentity,
  type TeamRootIdentity,
} from '../../identity';
import { EntryKind, InMemoryStore, LogWriter } from '../../log';
import type { Logger } from '../../logger';
import { bytesEqual, bytesToHex } from '../../protocol';
import { SyncSession } from '../../sync';
import {
  EncryptedSyncAdapter,
  Handshake,
  MAX_RECORD_CHUNK,
  MAX_SESSION_MESSAGE_SIZE,
  RECORD_COUNTER_LIMIT,
  SecureChannel,
  SessionFrameType,
  buildRecordNonce,
  buildSessionHeader,
  encodeRecordFrame,
  wrapSessionFrame,
} from '../index';

const SILENT_LOGGER: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

interface SeededPrng {
  rng: RandomSource;
  nextU32(): number;
  nextInt(maxExclusive: number): number;
  chance(percent: number): boolean;
}

function makePrng(seed: number): SeededPrng {
  let state = seed >>> 0 || 1;
  const nextU32 = (): number => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state;
  };
  return {
    rng: {
      bytes(n: number): Uint8Array {
        const out = new Uint8Array(n);
        for (let i = 0; i < n; i += 1) {
          out[i] = nextU32() & 0xff;
        }
        return out;
      },
    },
    nextU32,
    nextInt(maxExclusive: number): number {
      return nextU32() % maxExclusive;
    },
    chance(percent: number): boolean {
      return nextU32() % 100 < percent;
    },
  };
}

function makeFixedRng(chunks: readonly Uint8Array[]): RandomSource {
  let idx = 0;
  return {
    bytes(n: number): Uint8Array {
      const next = chunks[idx];
      idx += 1;
      if (!next || next.byteLength !== n) {
        throw new Error(`Fixed RNG mismatch at ${idx - 1}`);
      }
      return next.slice();
    },
  };
}

function makeCountingVerifier(): { verifier: SignatureVerifier; calls: () => number } {
  let count = 0;
  return {
    verifier: {
      verify(sig, msg, pub) {
        count += 1;
        return ed25519Verify(sig, msg, pub);
      },
    },
    calls: () => count,
  };
}

interface TestMember {
  id: DeviceIdentity;
  certBytes: Uint8Array;
  dir: MemberDirectory;
}

function makeMember(
  name: string,
  root: TeamRootIdentity,
  rng: RandomSource,
  options?: { issuedAt?: number; notAfter?: number; dirVerifier?: SignatureVerifier }
): TestMember {
  const id = generateDeviceIdentity(rng);
  const certBytes = issueCert(
    {
      teamId: root.teamId,
      signingPub: id.signingPublicKey,
      agreementPub: id.agreementPublicKey,
      role: MemberRole.MEMBER,
      issuedAt: options?.issuedAt ?? 1000,
      notAfter: options?.notAfter ?? 0,
      name,
    },
    root.privateKey
  );
  const dir = new MemberDirectory(root.publicKey, {
    verifier: options?.dirVerifier,
    logger: SILENT_LOGGER,
  });
  dir.addCert(certBytes, 1500);
  return { id, certBytes, dir };
}

function runHandshakePair(
  initiator: Handshake,
  responder: Handshake
): {
  hs1: Uint8Array;
  hs2: Uint8Array;
  hs3: Uint8Array;
} {
  responder.start();
  const s1 = initiator.start();
  if (s1.out.length !== 1) {
    throw new Error('Expected HS1');
  }
  const hs1 = s1.out[0];
  const s2 = responder.receive(hs1);
  if (s2.out.length !== 1) {
    throw new Error(`Expected HS2, aborted: ${responder.abortReason}`);
  }
  const hs2 = s2.out[0];
  const s3 = initiator.receive(hs2);
  if (s3.out.length !== 1 || !s3.done) {
    throw new Error(`Expected HS3 + done, aborted: ${initiator.abortReason}`);
  }
  const hs3 = s3.out[0];
  const s4 = responder.receive(hs3);
  if (!s4.done) {
    throw new Error(`Expected responder done, aborted: ${responder.abortReason}`);
  }
  return { hs1, hs2, hs3 };
}

describe('core/session Handshake & SecureChannel', () => {
  it('completes handshake in both roles, caches peer cert, and exchanges 100 messages each way including boundary sizes', () => {
    const prng = makePrng(0x1001);
    const root = generateTeamRoot(prng.rng);
    const dirVerA = makeCountingVerifier();
    const dirVerB = makeCountingVerifier();
    const alice = makeMember('Alice', root, prng.rng, { dirVerifier: dirVerA.verifier });
    const bob = makeMember('Bob', root, prng.rng, { dirVerifier: dirVerB.verifier });
    const baseVerA = dirVerA.calls();
    const baseVerB = dirVerB.calls();
    const clock = { nowSec: () => 2000 };

    // Role 1: Alice initiates, Bob responds (with expectedPeerId pinning)
    const hsA1 = new Handshake({
      role: 'initiator',
      ownSigningPrivateKey: alice.id.signingPrivateKey,
      ownCertBytes: alice.certBytes,
      directory: alice.dir,
      rng: prng.rng,
      clock,
      expectedPeerId: bob.id.peerId,
      deadlineSec: 2010,
      logger: SILENT_LOGGER,
    });
    const hsB1 = new Handshake({
      role: 'responder',
      ownSigningPrivateKey: bob.id.signingPrivateKey,
      ownCertBytes: bob.certBytes,
      directory: bob.dir,
      rng: prng.rng,
      clock,
      deadlineSec: 2010,
      logger: SILENT_LOGGER,
    });
    runHandshakePair(hsA1, hsB1);

    expect(hsA1.phase).toBe('COMPLETE');
    expect(hsB1.phase).toBe('COMPLETE');
    expect(bytesEqual(hsA1.keys!.kI2R, hsB1.keys!.kI2R)).toBe(true);
    expect(bytesEqual(hsA1.keys!.kR2I, hsB1.keys!.kR2I)).toBe(true);
    expect(bytesEqual(hsA1.keys!.kI2R, hsA1.keys!.kR2I)).toBe(false);
    expect(hsA1.peerCert?.name).toBe('Bob');
    expect(hsB1.peerCert?.name).toBe('Alice');
    expect(dirVerA.calls() - baseVerA).toBe(1);
    expect(dirVerB.calls() - baseVerB).toBe(1);

    // Role 2: Bob initiates, Alice responds -> peer certs already cached (0 new verifyCert calls!)
    const hsB2 = new Handshake({
      role: 'initiator',
      ownSigningPrivateKey: bob.id.signingPrivateKey,
      ownCertBytes: bob.certBytes,
      directory: bob.dir,
      rng: prng.rng,
      clock,
      logger: SILENT_LOGGER,
    });
    const hsA2 = new Handshake({
      role: 'responder',
      ownSigningPrivateKey: alice.id.signingPrivateKey,
      ownCertBytes: alice.certBytes,
      directory: alice.dir,
      rng: prng.rng,
      clock,
      logger: SILENT_LOGGER,
    });
    runHandshakePair(hsB2, hsA2);
    expect(dirVerA.calls() - baseVerA).toBe(1);
    expect(dirVerB.calls() - baseVerB).toBe(1);
    expect(bytesEqual(hsB2.keys!.kI2R, hsA2.keys!.kI2R)).toBe(true);
    expect(bytesEqual(hsB2.keys!.kR2I, hsA2.keys!.kR2I)).toBe(true);
    // Forward secrecy: fresh session derives different keys
    expect(bytesEqual(hsA1.keys!.kI2R, hsB2.keys!.kI2R)).toBe(false);

    // Exchange 100 messages each direction including exact boundary sizes
    const chA = hsA1.channel!;
    const chB = hsB1.channel!;
    const boundarySizes = [0, 1, MAX_RECORD_CHUNK, MAX_RECORD_CHUNK + 1, MAX_SESSION_MESSAGE_SIZE];
    const expectedFrags = [1, 1, 1, 2, 4];

    for (let i = 0; i < 100; i += 1) {
      const size = i < boundarySizes.length ? boundarySizes[i] : (i * 137) % 3000;
      const msgAB = prng.rng.bytes(size);
      const sealedAB = chA.seal(msgAB);
      expect(sealedAB.ok).toBe(true);
      if (!sealedAB.ok) {
        throw new Error('seal AB failed');
      }
      if (i < expectedFrags.length) {
        expect(sealedAB.frames.length).toBe(expectedFrags[i]);
      }
      let reassembledAB: Uint8Array | null = null;
      for (let f = 0; f < sealedAB.frames.length; f += 1) {
        const res = chB.open(sealedAB.frames[f]);
        expect(res.ok).toBe(true);
        if (res.ok) {
          if (f < sealedAB.frames.length - 1) {
            expect(res.message).toBeNull();
          } else {
            reassembledAB = res.message;
          }
        }
      }
      expect(reassembledAB).not.toBeNull();
      expect(bytesEqual(reassembledAB!, msgAB)).toBe(true);

      // Reverse direction B -> A
      const msgBA = prng.rng.bytes(size);
      const sealedBA = chB.seal(msgBA);
      expect(sealedBA.ok).toBe(true);
      if (!sealedBA.ok) {
        throw new Error('seal BA failed');
      }
      let reassembledBA: Uint8Array | null = null;
      for (let f = 0; f < sealedBA.frames.length; f += 1) {
        const res = chA.open(sealedBA.frames[f]);
        expect(res.ok).toBe(true);
        if (res.ok && f === sealedBA.frames.length - 1) {
          reassembledBA = res.message;
        }
      }
      expect(reassembledBA).not.toBeNull();
      expect(bytesEqual(reassembledBA!, msgBA)).toBe(true);
    }

    // Deadline check
    const expiredHs = new Handshake({
      role: 'initiator',
      ownSigningPrivateKey: alice.id.signingPrivateKey,
      ownCertBytes: alice.certBytes,
      directory: alice.dir,
      rng: prng.rng,
      clock: { nowSec: () => 5000 },
      deadlineSec: 5000,
      logger: SILENT_LOGGER,
    });
    expect(expiredHs.isExpired()).toBe(true);
    expect(expiredHs.deadlineSec).toBe(5000);
    const expRes = expiredHs.start();
    expect(expRes.done).toBe(false);
    expect(expiredHs.abortReason).toBe('TIMED_OUT');
  });

  it('rejects all negative handshake conditions (team, cert, expiry, revocation, wrong key, self, expectedPeer, replay, reflection, low-order, malformed)', () => {
    const prng = makePrng(0x2002);
    const rootA = generateTeamRoot(prng.rng);
    const rootB = generateTeamRoot(prng.rng);
    const alice = makeMember('Alice', rootA, prng.rng);
    const bob = makeMember('Bob', rootA, prng.rng);
    const charlie = makeMember('Charlie', rootA, prng.rng);
    const outsider = makeMember('Outsider', rootB, prng.rng);
    const clock = { nowSec: () => 2000 };

    // 1. Wrong teamId in HS1
    {
      const hsI = new Handshake({
        role: 'initiator',
        ownSigningPrivateKey: outsider.id.signingPrivateKey,
        ownCertBytes: outsider.certBytes,
        directory: outsider.dir,
        rng: prng.rng,
        clock,
        logger: SILENT_LOGGER,
      });
      const hsR = new Handshake({
        role: 'responder',
        ownSigningPrivateKey: bob.id.signingPrivateKey,
        ownCertBytes: bob.certBytes,
        directory: bob.dir,
        rng: prng.rng,
        clock,
        logger: SILENT_LOGGER,
      });
      hsR.start();
      const res = hsR.receive(hsI.start().out[0]);
      expect(res.done).toBe(false);
      expect(hsR.abortReason).toBe('TEAM_MISMATCH');
    }

    // 2. Cert from another team (HS1 has rootA teamId, HS2 presents outsider's rootB cert)
    {
      const rogueDir = new MemberDirectory(rootA.publicKey, { logger: SILENT_LOGGER });
      const hsI = new Handshake({
        role: 'initiator',
        ownSigningPrivateKey: alice.id.signingPrivateKey,
        ownCertBytes: alice.certBytes,
        directory: alice.dir,
        rng: prng.rng,
        clock,
        logger: SILENT_LOGGER,
      });
      const hsR = new Handshake({
        role: 'responder',
        ownSigningPrivateKey: outsider.id.signingPrivateKey,
        ownCertBytes: outsider.certBytes,
        directory: rogueDir,
        rng: prng.rng,
        clock,
        logger: SILENT_LOGGER,
      });
      hsR.start();
      const hs2 = hsR.receive(hsI.start().out[0]).out[0];
      hsI.receive(hs2);
      expect(hsI.phase).toBe('ABORTED');
      expect(hsI.abortReason).toBe('TEAM_MISMATCH');
    }

    // 3. Expired cert (notAfter != 0 honored)
    {
      const expiredBob = makeMember('ExpiredBob', rootA, prng.rng, {
        issuedAt: 1000,
        notAfter: 1999,
      });
      const hsI = new Handshake({
        role: 'initiator',
        ownSigningPrivateKey: alice.id.signingPrivateKey,
        ownCertBytes: alice.certBytes,
        directory: new MemberDirectory(rootA.publicKey, { logger: SILENT_LOGGER }),
        rng: prng.rng,
        clock: { nowSec: () => 2000 },
        logger: SILENT_LOGGER,
      });
      const hsR = new Handshake({
        role: 'responder',
        ownSigningPrivateKey: expiredBob.id.signingPrivateKey,
        ownCertBytes: expiredBob.certBytes,
        directory: new MemberDirectory(rootA.publicKey, { logger: SILENT_LOGGER }),
        rng: prng.rng,
        clock: { nowSec: () => 2000 },
        logger: SILENT_LOGGER,
      });
      hsR.start();
      const hs2 = hsR.receive(hsI.start().out[0]).out[0];
      hsI.receive(hs2);
      expect(hsI.phase).toBe('ABORTED');
      expect(hsI.abortReason).toBe('EXPIRED_CERT');
    }

    // 4. Revoked peer (both responder revoked and initiator revoked)
    {
      const revBob = issueRevocation(
        { teamId: rootA.teamId, revokedPeerId: bob.id.peerId, revSeq: 1, issuedAt: 1500 },
        rootA.privateKey
      );
      const dirWithRev = new MemberDirectory(rootA.publicKey, { logger: SILENT_LOGGER });
      dirWithRev.addRevocation(revBob);

      const hsI = new Handshake({
        role: 'initiator',
        ownSigningPrivateKey: alice.id.signingPrivateKey,
        ownCertBytes: alice.certBytes,
        directory: dirWithRev,
        rng: prng.rng,
        clock,
        logger: SILENT_LOGGER,
      });
      const hsR = new Handshake({
        role: 'responder',
        ownSigningPrivateKey: bob.id.signingPrivateKey,
        ownCertBytes: bob.certBytes,
        directory: new MemberDirectory(rootA.publicKey, { logger: SILENT_LOGGER }),
        rng: prng.rng,
        clock,
        logger: SILENT_LOGGER,
      });
      hsR.start();
      const hs2 = hsR.receive(hsI.start().out[0]).out[0];
      hsI.receive(hs2);
      expect(hsI.abortReason).toBe('REVOKED');

      // Now revoked peer initiates against responder who holds revocation
      const hsI2 = new Handshake({
        role: 'initiator',
        ownSigningPrivateKey: bob.id.signingPrivateKey,
        ownCertBytes: bob.certBytes,
        directory: new MemberDirectory(rootA.publicKey, { logger: SILENT_LOGGER }),
        rng: prng.rng,
        clock,
        logger: SILENT_LOGGER,
      });
      const hsR2 = new Handshake({
        role: 'responder',
        ownSigningPrivateKey: alice.id.signingPrivateKey,
        ownCertBytes: alice.certBytes,
        directory: dirWithRev,
        rng: prng.rng,
        clock,
        logger: SILENT_LOGGER,
      });
      hsR2.start();
      const hs2b = hsR2.receive(hsI2.start().out[0]).out[0];
      const hs3b = hsI2.receive(hs2b).out[0];
      hsR2.receive(hs3b);
      expect(hsR2.abortReason).toBe('REVOKED');
    }

    // 5. Cert whose key does not match the signing key / HS2 & HS3 signed by another key
    {
      // Responder sends Bob's cert but signs HS2 with Charlie's private key
      const hsI = new Handshake({
        role: 'initiator',
        ownSigningPrivateKey: alice.id.signingPrivateKey,
        ownCertBytes: alice.certBytes,
        directory: new MemberDirectory(rootA.publicKey, { logger: SILENT_LOGGER }),
        rng: prng.rng,
        clock,
        logger: SILENT_LOGGER,
      });
      const hsRMismatch = new Handshake({
        role: 'responder',
        ownSigningPrivateKey: charlie.id.signingPrivateKey,
        ownCertBytes: bob.certBytes,
        directory: new MemberDirectory(rootA.publicKey, { logger: SILENT_LOGGER }),
        rng: prng.rng,
        clock,
        logger: SILENT_LOGGER,
      });
      hsRMismatch.start();
      const hs2 = hsRMismatch.receive(hsI.start().out[0]).out[0];
      hsI.receive(hs2);
      expect(hsI.abortReason).toBe('BAD_SIGNATURE');

      // Initiator sends Alice's cert but signs HS3 with Charlie's private key
      const hsIMismatch = new Handshake({
        role: 'initiator',
        ownSigningPrivateKey: charlie.id.signingPrivateKey,
        ownCertBytes: alice.certBytes,
        directory: new MemberDirectory(rootA.publicKey, { logger: SILENT_LOGGER }),
        rng: prng.rng,
        clock,
        logger: SILENT_LOGGER,
      });
      const hsR = new Handshake({
        role: 'responder',
        ownSigningPrivateKey: bob.id.signingPrivateKey,
        ownCertBytes: bob.certBytes,
        directory: new MemberDirectory(rootA.publicKey, { logger: SILENT_LOGGER }),
        rng: prng.rng,
        clock,
        logger: SILENT_LOGGER,
      });
      hsR.start();
      const hs2ok = hsR.receive(hsIMismatch.start().out[0]).out[0];
      const hs3bad = hsIMismatch.receive(hs2ok).out[0];
      hsR.receive(hs3bad);
      expect(hsR.abortReason).toBe('BAD_SIGNATURE');
    }

    // 6. Connecting to ourselves
    {
      const hsI = new Handshake({
        role: 'initiator',
        ownSigningPrivateKey: alice.id.signingPrivateKey,
        ownCertBytes: alice.certBytes,
        directory: new MemberDirectory(rootA.publicKey, { logger: SILENT_LOGGER }),
        rng: prng.rng,
        clock,
        logger: SILENT_LOGGER,
      });
      const hsR = new Handshake({
        role: 'responder',
        ownSigningPrivateKey: alice.id.signingPrivateKey,
        ownCertBytes: alice.certBytes,
        directory: new MemberDirectory(rootA.publicKey, { logger: SILENT_LOGGER }),
        rng: prng.rng,
        clock,
        logger: SILENT_LOGGER,
      });
      hsR.start();
      const hs2 = hsR.receive(hsI.start().out[0]).out[0];
      hsI.receive(hs2);
      expect(hsI.abortReason).toBe('SELF_CONNECTION');
    }

    // 7. expectedPeerId mismatch
    {
      const hsI = new Handshake({
        role: 'initiator',
        ownSigningPrivateKey: alice.id.signingPrivateKey,
        ownCertBytes: alice.certBytes,
        directory: new MemberDirectory(rootA.publicKey, { logger: SILENT_LOGGER }),
        rng: prng.rng,
        clock,
        expectedPeerId: charlie.id.peerId,
        logger: SILENT_LOGGER,
      });
      const hsR = new Handshake({
        role: 'responder',
        ownSigningPrivateKey: bob.id.signingPrivateKey,
        ownCertBytes: bob.certBytes,
        directory: new MemberDirectory(rootA.publicKey, { logger: SILENT_LOGGER }),
        rng: prng.rng,
        clock,
        logger: SILENT_LOGGER,
      });
      hsR.start();
      const hs2 = hsR.receive(hsI.start().out[0]).out[0];
      hsI.receive(hs2);
      expect(hsI.abortReason).toBe('PEER_MISMATCH');
    }

    // 8. HS3 replayed into a fresh session rejected; HS2 reflected back as HS3 rejected
    {
      const hsI1 = new Handshake({
        role: 'initiator',
        ownSigningPrivateKey: alice.id.signingPrivateKey,
        ownCertBytes: alice.certBytes,
        directory: new MemberDirectory(rootA.publicKey, { logger: SILENT_LOGGER }),
        rng: prng.rng,
        clock,
        logger: SILENT_LOGGER,
      });
      const hsR1 = new Handshake({
        role: 'responder',
        ownSigningPrivateKey: bob.id.signingPrivateKey,
        ownCertBytes: bob.certBytes,
        directory: new MemberDirectory(rootA.publicKey, { logger: SILENT_LOGGER }),
        rng: prng.rng,
        clock,
        logger: SILENT_LOGGER,
      });
      const { hs1, hs2, hs3 } = runHandshakePair(hsI1, hsR1);

      // Replay HS3 into a fresh responder session
      const hsRReplay = new Handshake({
        role: 'responder',
        ownSigningPrivateKey: bob.id.signingPrivateKey,
        ownCertBytes: bob.certBytes,
        directory: new MemberDirectory(rootA.publicKey, { logger: SILENT_LOGGER }),
        rng: prng.rng,
        clock,
        logger: SILENT_LOGGER,
      });
      hsRReplay.start();
      hsRReplay.receive(hs1);
      hsRReplay.receive(hs3);
      expect(hsRReplay.abortReason).toBe('BAD_SIGNATURE');

      // Reflect HS2 back to responder when expecting HS3
      const hsRReflect = new Handshake({
        role: 'responder',
        ownSigningPrivateKey: bob.id.signingPrivateKey,
        ownCertBytes: bob.certBytes,
        directory: new MemberDirectory(rootA.publicKey, { logger: SILENT_LOGGER }),
        rng: prng.rng,
        clock,
        logger: SILENT_LOGGER,
      });
      hsRReflect.start();
      hsRReflect.receive(hs1);
      hsRReflect.receive(hs2);
      expect(hsRReflect.abortReason).toBe('UNEXPECTED_FRAME');
    }

    // 9. Low-order X25519 ephemeral key rejected on responder (HS1) and initiator (HS2)
    {
      const lowOrderPoint = new Uint8Array(32); // all-zero point (order 4 / low-order)
      const hs1LowBody = new Uint8Array(97);
      hs1LowBody[0] = 1;
      hs1LowBody.set(rootA.teamId, 1);
      hs1LowBody.set(lowOrderPoint, 33);
      hs1LowBody.set(prng.rng.bytes(32), 65);
      const hs1LowFrame = wrapSessionFrame(SessionFrameType.HS1, hs1LowBody);

      const hsR = new Handshake({
        role: 'responder',
        ownSigningPrivateKey: bob.id.signingPrivateKey,
        ownCertBytes: bob.certBytes,
        directory: new MemberDirectory(rootA.publicKey, { logger: SILENT_LOGGER }),
        rng: prng.rng,
        clock,
        logger: SILENT_LOGGER,
      });
      hsR.start();
      hsR.receive(hs1LowFrame);
      expect(hsR.abortReason).toBe('LOW_ORDER_KEY');

      // Verify x25519SharedSecret directly rejects low-order point too
      expect(x25519SharedSecret(prng.rng.bytes(32), lowOrderPoint)).toBeNull();
    }

    // 10. Truncated, oversized, and trailing-byte frames rejected cleanly
    {
      const hsI = new Handshake({
        role: 'initiator',
        ownSigningPrivateKey: alice.id.signingPrivateKey,
        ownCertBytes: alice.certBytes,
        directory: alice.dir,
        rng: prng.rng,
        clock,
        logger: SILENT_LOGGER,
      });
      const validHs1 = hsI.start().out[0];

      for (const badFrame of [
        validHs1.subarray(0, validHs1.byteLength - 1), // truncated
        new Uint8Array([...validHs1, 0x00]), // trailing byte
        new Uint8Array(20_000), // oversized
      ]) {
        const hsR = new Handshake({
          role: 'responder',
          ownSigningPrivateKey: bob.id.signingPrivateKey,
          ownCertBytes: bob.certBytes,
          directory: bob.dir,
          rng: prng.rng,
          clock,
          logger: SILENT_LOGGER,
        });
        hsR.start();
        const res = hsR.receive(badFrame);
        expect(res.done).toBe(false);
        expect(hsR.phase).toBe('ABORTED');
        expect(hsR.abortReason).toBe('BAD_FRAME');
      }
    }
  });

  it('flips EVERY byte of HS1, HS2, and HS3 one at a time and never ends in success', () => {
    const prng = makePrng(0x3003);
    const root = generateTeamRoot(prng.rng);
    const alice = makeMember('Alice', root, prng.rng);
    const bob = makeMember('Bob', root, prng.rng);
    const clock = { nowSec: () => 2000 };

    const ephI = prng.rng.bytes(32);
    const nonceI = prng.rng.bytes(32);
    const ephR = prng.rng.bytes(32);
    const nonceR = prng.rng.bytes(32);

    // Pre-populate directories so valid certs hit cache during ~670 flips
    alice.dir.addCert(bob.certBytes, 2000);
    bob.dir.addCert(alice.certBytes, 2000);

    const refI = new Handshake({
      role: 'initiator',
      ownSigningPrivateKey: alice.id.signingPrivateKey,
      ownCertBytes: alice.certBytes,
      directory: alice.dir,
      rng: makeFixedRng([ephI, nonceI]),
      clock,
      logger: SILENT_LOGGER,
    });
    const refR = new Handshake({
      role: 'responder',
      ownSigningPrivateKey: bob.id.signingPrivateKey,
      ownCertBytes: bob.certBytes,
      directory: bob.dir,
      rng: makeFixedRng([ephR, nonceR]),
      clock,
      logger: SILENT_LOGGER,
    });
    const { hs1, hs2, hs3 } = runHandshakePair(refI, refR);

    // Flip EVERY byte of HS1: full handshake must never reach COMPLETE on both ends
    for (let i = 0; i < hs1.byteLength; i += 1) {
      const tampered = hs1.slice();
      tampered[i] ^= 0x01;
      const hsI = new Handshake({
        role: 'initiator',
        ownSigningPrivateKey: alice.id.signingPrivateKey,
        ownCertBytes: alice.certBytes,
        directory: alice.dir,
        rng: makeFixedRng([ephI, nonceI]),
        clock,
        logger: SILENT_LOGGER,
      });
      const hsR = new Handshake({
        role: 'responder',
        ownSigningPrivateKey: bob.id.signingPrivateKey,
        ownCertBytes: bob.certBytes,
        directory: bob.dir,
        rng: makeFixedRng([ephR, nonceR]),
        clock,
        logger: SILENT_LOGGER,
      });
      hsR.start();
      hsI.start();
      const r1 = hsR.receive(tampered);
      if (r1.out.length === 1) {
        // Responder accepted modified ephPubI/nonceI, but initiator's H2 will mismatch sigR!
        const i2 = hsI.receive(r1.out[0]);
        expect(i2.done).toBe(false);
        expect(hsI.phase).toBe('ABORTED');
      } else {
        expect(hsR.phase).toBe('ABORTED');
      }
    }

    // Flip EVERY byte of HS2: initiator must ALWAYS abort
    for (let i = 0; i < hs2.byteLength; i += 1) {
      const tampered = hs2.slice();
      tampered[i] ^= 0x01;
      const hsI = new Handshake({
        role: 'initiator',
        ownSigningPrivateKey: alice.id.signingPrivateKey,
        ownCertBytes: alice.certBytes,
        directory: alice.dir,
        rng: makeFixedRng([ephI, nonceI]),
        clock,
        logger: SILENT_LOGGER,
      });
      hsI.start();
      const res = hsI.receive(tampered);
      expect(res.done).toBe(false);
      expect(hsI.phase).toBe('ABORTED');
    }

    // Flip EVERY byte of HS3: responder must ALWAYS abort
    for (let i = 0; i < hs3.byteLength; i += 1) {
      const tampered = hs3.slice();
      tampered[i] ^= 0x01;
      const hsR = new Handshake({
        role: 'responder',
        ownSigningPrivateKey: bob.id.signingPrivateKey,
        ownCertBytes: bob.certBytes,
        directory: bob.dir,
        rng: makeFixedRng([ephR, nonceR]),
        clock,
        logger: SILENT_LOGGER,
      });
      hsR.start();
      hsR.receive(hs1);
      const res = hsR.receive(tampered);
      expect(res.done).toBe(false);
      expect(hsR.phase).toBe('ABORTED');
    }
  });

  it('enforces strict record security: every-byte flip, reorder, duplicate, drop, bad flags, reassembly overflow, counter limit, and 65,537 B reject', () => {
    const prng = makePrng(0x4004);
    const kI2R = prng.rng.bytes(32);
    const kR2I = prng.rng.bytes(32);

    const makePair = () => ({
      send: new SecureChannel({ sendKey: kI2R, recvKey: kR2I, logger: SILENT_LOGGER }),
      recv: new SecureChannel({ sendKey: kR2I, recvKey: kI2R, logger: SILENT_LOGGER }),
    });

    // 1. Flip EVERY byte of one RECORD frame -> fatal, channel stays closed
    {
      const base = makePair();
      const sealed = base.send.seal(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));
      expect(sealed.ok).toBe(true);
      if (!sealed.ok) throw new Error('seal failed');
      const rec = sealed.frames[0];
      for (let i = 0; i < rec.byteLength; i += 1) {
        const { recv } = makePair();
        const tampered = rec.slice();
        tampered[i] ^= 0x01;
        const r = recv.open(tampered);
        expect(r.ok).toBe(false);
        expect(recv.isClosed).toBe(true);
        // Channel remains closed on subsequent valid record
        expect(recv.open(rec)).toEqual({ ok: false, reason: 'CHANNEL_CLOSED' });
      }
    }

    // 2. Reorder -> fatal & stays closed
    {
      const { send, recv } = makePair();
      const r0 = send.seal(new Uint8Array([10])) as { ok: true; frames: Uint8Array[] };
      const r1 = send.seal(new Uint8Array([20])) as { ok: true; frames: Uint8Array[] };
      expect(recv.open(r1.frames[0])).toEqual({ ok: false, reason: 'DECRYPT_FAILED' });
      expect(recv.isClosed).toBe(true);
      expect(recv.open(r0.frames[0])).toEqual({ ok: false, reason: 'CHANNEL_CLOSED' });
    }

    // 3. Duplicate -> fatal & stays closed
    {
      const { send, recv } = makePair();
      const r0 = send.seal(new Uint8Array([10])) as { ok: true; frames: Uint8Array[] };
      expect(recv.open(r0.frames[0]).ok).toBe(true);
      expect(recv.open(r0.frames[0])).toEqual({ ok: false, reason: 'DECRYPT_FAILED' });
      expect(recv.isClosed).toBe(true);
    }

    // 4. Drop record 0 then deliver record 1 -> fatal & stays closed
    {
      const { send, recv } = makePair();
      send.seal(new Uint8Array([10])); // dropped
      const r1 = send.seal(new Uint8Array([20])) as { ok: true; frames: Uint8Array[] };
      expect(recv.open(r1.frames[0])).toEqual({ ok: false, reason: 'DECRYPT_FAILED' });
      expect(recv.isClosed).toBe(true);
    }

    // Helper to forge a syntactically valid AEAD-encrypted record with custom flag/chunk
    const craftRecord = (counter: number, flag: number, chunk: Uint8Array): Uint8Array => {
      const pt = new Uint8Array(1 + chunk.byteLength);
      pt[0] = flag;
      pt.set(chunk, 1);
      const header = buildSessionHeader(SessionFrameType.RECORD, pt.byteLength + 16);
      const ct = aes256GcmSeal(kI2R, buildRecordNonce(counter), pt, header);
      return encodeRecordFrame(ct);
    };

    // 5. Bad flag sequences: invalid flag=2, empty flag=1, empty final flag=0 after flag=1
    {
      const p1 = makePair();
      expect(p1.recv.open(craftRecord(0, 2, new Uint8Array([1])))).toEqual({
        ok: false,
        reason: 'BAD_FLAG',
      });
      expect(p1.recv.isClosed).toBe(true);

      const p2 = makePair();
      expect(p2.recv.open(craftRecord(0, 1, new Uint8Array(0)))).toEqual({
        ok: false,
        reason: 'BAD_FLAG',
      });
      expect(p2.recv.isClosed).toBe(true);

      const p3 = makePair();
      expect(p3.recv.open(craftRecord(0, 1, new Uint8Array([9])))).toEqual({
        ok: true,
        message: null,
      });
      expect(p3.recv.open(craftRecord(1, 0, new Uint8Array(0)))).toEqual({
        ok: false,
        reason: 'BAD_FLAG',
      });
      expect(p3.recv.isClosed).toBe(true);
    }

    // 6. Reassembly overflow (> 65,536 bytes across fragments)
    {
      const { recv } = makePair();
      const fullChunk = new Uint8Array(MAX_RECORD_CHUNK).fill(0x55);
      for (let c = 0; c < 4; c += 1) {
        expect(recv.open(craftRecord(c, 1, fullChunk))).toEqual({ ok: true, message: null });
      }
      expect(recv.open(craftRecord(4, 0, new Uint8Array([0x99])))).toEqual({
        ok: false,
        reason: 'REASSEMBLY_OVERFLOW',
      });
      expect(recv.isClosed).toBe(true);
    }

    // 7. Counter hard limit (>= 0xFFFFFFF0) refuses seal and closes channel
    {
      const chAtLimit = new SecureChannel({
        sendKey: kI2R,
        recvKey: kR2I,
        initialSendCounter: RECORD_COUNTER_LIMIT,
        logger: SILENT_LOGGER,
      });
      expect(chAtLimit.seal(new Uint8Array([1]))).toEqual({ ok: false, reason: 'COUNTER_LIMIT' });
      expect(chAtLimit.isClosed).toBe(true);
      expect(chAtLimit.seal(new Uint8Array([1]))).toEqual({ ok: false, reason: 'CHANNEL_CLOSED' });

      // Multi-fragment crossing limit atomically refuses and closes
      const chNearLimit = new SecureChannel({
        sendKey: kI2R,
        recvKey: kR2I,
        initialSendCounter: RECORD_COUNTER_LIMIT - 1,
        logger: SILENT_LOGGER,
      });
      expect(chNearLimit.seal(new Uint8Array(MAX_RECORD_CHUNK + 1))).toEqual({
        ok: false,
        reason: 'COUNTER_LIMIT',
      });
      expect(chNearLimit.isClosed).toBe(true);
    }

    // 8. Message of 65,537 bytes rejected by seal
    {
      const { send } = makePair();
      expect(send.seal(new Uint8Array(MAX_SESSION_MESSAGE_SIZE + 1))).toEqual({
        ok: false,
        reason: 'MESSAGE_TOO_LARGE',
      });
      expect(send.isClosed).toBe(false);
    }
  });

  it('3-peer SyncSession convergence over SecureChannel matches unencrypted run across 50 seeds, and 1-byte attack leaves stores unchanged', async () => {
    const SEEDS = 50;

    interface SimWorldPeer {
      id: DeviceIdentity;
      cert: Uint8Array;
      dir: MemberDirectory;
      store: InMemoryStore;
      writer: LogWriter;
      rooms: Set<number>;
    }

    const createWorld = (seed: number) => {
      const prng = makePrng(0x77000 + seed * 4999);
      const root = generateTeamRoot(prng.rng);
      const peers: SimWorldPeer[] = ['A', 'B', 'C'].map((name) => {
        const id = generateDeviceIdentity(prng.rng);
        const cert = issueCert(
          {
            teamId: root.teamId,
            signingPub: id.signingPublicKey,
            agreementPub: id.agreementPublicKey,
            role: MemberRole.MEMBER,
            issuedAt: 1000,
            notAfter: 0,
            name,
          },
          root.privateKey
        );
        const dir = new MemberDirectory(root.publicKey, { logger: SILENT_LOGGER });
        dir.addCert(cert, 1500);
        const store = new InMemoryStore();
        const writer = new LogWriter(store, id);
        return { id, cert, dir, store, writer, rooms: new Set([1, 2]) };
      });
      return { prng, root, peers };
    };

    const syncPlain = async (a: SimWorldPeer, b: SimWorldPeer): Promise<void> => {
      const sA = new SyncSession({
        localRooms: a.rooms,
        directory: a.dir,
        store: a.store,
        clock: { nowSec: () => 3000 },
        logger: SILENT_LOGGER,
      });
      const sB = new SyncSession({
        localRooms: b.rooms,
        directory: b.dir,
        store: b.store,
        clock: { nowSec: () => 3000 },
        logger: SILENT_LOGGER,
      });
      const qA: Uint8Array[] = [];
      const qB: Uint8Array[] = [];
      qB.push(...(await sA.start()));
      qA.push(...(await sB.start()));
      while (qA.length > 0 || qB.length > 0) {
        if (qA.length > 0) {
          const r = await sA.receive(qA.shift()!);
          qB.push(...r.out);
        }
        if (qB.length > 0) {
          const r = await sB.receive(qB.shift()!);
          qA.push(...r.out);
        }
      }
      expect(sA.phase).toBe('COMPLETE');
      expect(sB.phase).toBe('COMPLETE');
    };

    const syncEncrypted = async (
      a: SimWorldPeer,
      b: SimWorldPeer,
      hsRng: RandomSource
    ): Promise<void> => {
      const hsA = new Handshake({
        role: 'initiator',
        ownSigningPrivateKey: a.id.signingPrivateKey,
        ownCertBytes: a.cert,
        directory: a.dir,
        rng: hsRng,
        clock: { nowSec: () => 3000 },
        logger: SILENT_LOGGER,
      });
      const hsB = new Handshake({
        role: 'responder',
        ownSigningPrivateKey: b.id.signingPrivateKey,
        ownCertBytes: b.cert,
        directory: b.dir,
        rng: hsRng,
        clock: { nowSec: () => 3000 },
        logger: SILENT_LOGGER,
      });
      runHandshakePair(hsA, hsB);

      const sA = new SyncSession({
        localRooms: a.rooms,
        directory: a.dir,
        store: a.store,
        clock: { nowSec: () => 3000 },
        logger: SILENT_LOGGER,
      });
      const sB = new SyncSession({
        localRooms: b.rooms,
        directory: b.dir,
        store: b.store,
        clock: { nowSec: () => 3000 },
        logger: SILENT_LOGGER,
      });
      const adA = new EncryptedSyncAdapter(sA, hsA.channel!);
      const adB = new EncryptedSyncAdapter(sB, hsB.channel!);

      const qA: Uint8Array[] = [];
      const qB: Uint8Array[] = [];
      const startA = await adA.start();
      const startB = await adB.start();
      expect(startA.ok && startB.ok).toBe(true);
      if (!startA.ok || !startB.ok) throw new Error('adapter start failed');
      qB.push(...startA.out);
      qA.push(...startB.out);

      while (qA.length > 0 || qB.length > 0) {
        if (qA.length > 0) {
          const r = await adA.receive(qA.shift()!);
          expect(r.ok).toBe(true);
          if (r.ok) qB.push(...r.out);
        }
        if (qB.length > 0) {
          const r = await adB.receive(qB.shift()!);
          expect(r.ok).toBe(true);
          if (r.ok) qA.push(...r.out);
        }
      }
      expect(sA.phase).toBe('COMPLETE');
      expect(sB.phase).toBe('COMPLETE');
    };

    const snapshotWorld = async (peers: readonly SimWorldPeer[]) =>
      Promise.all(
        peers.map(async (p) => ({
          streams: (await p.store.getStreams()).map((s) => ({
            roomId: s.roomId,
            author: bytesToHex(s.author),
            head: s.head,
            headHash: bytesToHex(s.headHash),
            maxSeq: s.maxSeq,
          })),
          dir: {
            certs: p.dir.summary().certs.map((c) => ({
              peerId: bytesToHex(c.peerId),
              certHash: bytesToHex(c.certHash),
            })),
            revs: p.dir.summary().revocations.map((r) => ({
              revokedPeerId: bytesToHex(r.revokedPeerId),
              revSeq: r.revSeq,
            })),
          },
        }))
      );

    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const plain = createWorld(seed);
      const enc = createWorld(seed);
      const hsPrng = makePrng(0x99000 + seed * 31);

      const rounds = 2 + (seed % 2);
      for (let r = 0; r < rounds; r += 1) {
        for (let p = 0; p < 3; p += 1) {
          const count = 1 + plain.prng.nextInt(3);
          enc.prng.nextInt(3); // keep prngs aligned
          for (let m = 0; m < count; m += 1) {
            const roomId = plain.prng.chance(50) ? 1 : 2;
            enc.prng.chance(50);
            const text = `seed${seed}-r${r}-p${p}-m${m}`;
            const ts = 2000 + r * 100 + m;
            await plain.peers[p].writer.appendLocal(roomId, EntryKind.CHAT_TEXT, text, ts);
            await enc.peers[p].writer.appendLocal(roomId, EntryKind.CHAT_TEXT, text, ts);
          }
        }
        // Pairwise reliable sync across all 3 peers
        await syncPlain(plain.peers[0], plain.peers[1]);
        await syncPlain(plain.peers[1], plain.peers[2]);
        await syncPlain(plain.peers[0], plain.peers[2]);

        await syncEncrypted(enc.peers[0], enc.peers[1], hsPrng.rng);
        await syncEncrypted(enc.peers[1], enc.peers[2], hsPrng.rng);
        await syncEncrypted(enc.peers[0], enc.peers[2], hsPrng.rng);
      }

      const snapPlain = await snapshotWorld(plain.peers);
      const snapEnc = await snapshotWorld(enc.peers);
      expect(snapEnc).toEqual(snapPlain);
      // All 3 peers converged to identical state
      expect(snapEnc[0]).toEqual(snapEnc[1]);
      expect(snapEnc[1]).toEqual(snapEnc[2]);
    }

    // On-path attacker flips 1 byte of an encrypted sync frame -> channel closes, stores unchanged
    {
      const world = createWorld(999);
      const hsPrng = makePrng(0xbeef);
      await world.peers[0].writer.appendLocal(1, EntryKind.CHAT_TEXT, 'secret-sync-msg', 3000);

      const hsA = new Handshake({
        role: 'initiator',
        ownSigningPrivateKey: world.peers[0].id.signingPrivateKey,
        ownCertBytes: world.peers[0].cert,
        directory: world.peers[0].dir,
        rng: hsPrng.rng,
        clock: { nowSec: () => 3000 },
        logger: SILENT_LOGGER,
      });
      const hsB = new Handshake({
        role: 'responder',
        ownSigningPrivateKey: world.peers[1].id.signingPrivateKey,
        ownCertBytes: world.peers[1].cert,
        directory: world.peers[1].dir,
        rng: hsPrng.rng,
        clock: { nowSec: () => 3000 },
        logger: SILENT_LOGGER,
      });
      runHandshakePair(hsA, hsB);

      const adA = new EncryptedSyncAdapter(
        new SyncSession({
          localRooms: world.peers[0].rooms,
          directory: world.peers[0].dir,
          store: world.peers[0].store,
          clock: { nowSec: () => 3000 },
          logger: SILENT_LOGGER,
        }),
        hsA.channel!
      );
      const adB = new EncryptedSyncAdapter(
        new SyncSession({
          localRooms: world.peers[1].rooms,
          directory: world.peers[1].dir,
          store: world.peers[1].store,
          clock: { nowSec: () => 3000 },
          logger: SILENT_LOGGER,
        }),
        hsB.channel!
      );

      const started = await adA.start();
      expect(started.ok).toBe(true);
      if (!started.ok) throw new Error('start failed');
      const tampered = started.out[0].slice();
      tampered[tampered.byteLength - 1] ^= 0x01;

      const recvRes = await adB.receive(tampered);
      expect(recvRes).toEqual({ ok: false, reason: 'DECRYPT_FAILED' });
      expect(hsB.channel!.isClosed).toBe(true);
      expect(await world.peers[1].store.getStreams()).toEqual([]);
    }
  }, 120_000);

  it('secret hygiene: spy logger never receives any private, ephemeral, nonce, or session key bytes', () => {
    const prng = makePrng(0x5005);
    const root = generateTeamRoot(prng.rng);
    const alice = makeMember('Alice', root, prng.rng);
    const bob = makeMember('Bob', root, prng.rng);
    const ephI = prng.rng.bytes(32);
    const nonceI = prng.rng.bytes(32);
    const ephR = prng.rng.bytes(32);
    const nonceR = prng.rng.bytes(32);

    const logLines: string[] = [];
    const recordLog = (level: string, message: string, meta?: Record<string, unknown>) => {
      logLines.push(`${level}:${message}:${JSON.stringify(meta ?? {})}`);
    };
    const spyLogger: Logger = {
      debug: (m, meta) => recordLog('debug', m, meta),
      info: (m, meta) => recordLog('info', m, meta),
      warn: (m, meta) => recordLog('warn', m, meta),
      error: (m, meta) => recordLog('error', m, meta),
    };

    const hsI = new Handshake({
      role: 'initiator',
      ownSigningPrivateKey: alice.id.signingPrivateKey,
      ownCertBytes: alice.certBytes,
      directory: alice.dir,
      rng: makeFixedRng([ephI, nonceI]),
      clock: { nowSec: () => 2000 },
      logger: spyLogger,
    });
    const hsR = new Handshake({
      role: 'responder',
      ownSigningPrivateKey: bob.id.signingPrivateKey,
      ownCertBytes: bob.certBytes,
      directory: bob.dir,
      rng: makeFixedRng([ephR, nonceR]),
      clock: { nowSec: () => 2000 },
      logger: spyLogger,
    });
    runHandshakePair(hsI, hsR);

    const keys = hsI.keys!;
    const msg = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x42, 0x42, 0x42, 0x42]);
    const sealed = hsI.channel!.seal(msg) as { ok: true; frames: Uint8Array[] };
    hsR.channel!.open(sealed.frames[0]);
    // Also trigger a fatal channel log
    const bad = sealed.frames[0].slice();
    bad[bad.byteLength - 1] ^= 0xff;
    hsR.channel!.open(bad);

    expect(logLines.length).toBeGreaterThan(0);
    const combined = logLines.join('\n').toLowerCase();

    const secrets = [
      alice.id.signingPrivateKey,
      bob.id.signingPrivateKey,
      ephI,
      ephR,
      nonceI,
      nonceR,
      keys.kI2R,
      keys.kR2I,
      msg,
    ];
    for (const secret of secrets) {
      const hex = bytesToHex(secret).toLowerCase();
      expect(combined).not.toContain(hex);
      // Also ensure no 16-byte half of any key leaks
      if (hex.length >= 32) {
        expect(combined).not.toContain(hex.slice(0, 32));
        expect(combined).not.toContain(hex.slice(-32));
      }
    }
  });
});
