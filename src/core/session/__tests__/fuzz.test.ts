import type { RandomSource } from '../../crypto';
import { MemberDirectory } from '../../directory';
import { MemberRole, generateDeviceIdentity, generateTeamRoot, issueCert } from '../../identity';
import type { Logger } from '../../logger';
import {
  Handshake,
  SecureChannel,
  decodeHs1Body,
  decodeHs2Body,
  decodeHs3Body,
  decodeRecordBody,
  decodeSessionFrame,
} from '../index';

const SILENT_LOGGER: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

function makeFuzzRng(seed: number): { rng: RandomSource; nextInt: (max: number) => number } {
  let state = seed >>> 0 || 1;
  const next = (): number => {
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
          out[i] = next() & 0xff;
        }
        return out;
      },
    },
    nextInt(max: number): number {
      return next() % max;
    },
  };
}

describe('core/session fuzzing (10,000 random inputs per decoder, Handshake.receive, SecureChannel.open)', () => {
  const ITERATIONS = 10_000;

  it('decoders (decodeSessionFrame, decodeHs1/2/3Body, decodeRecordBody) never throw across 10,000 random inputs each', () => {
    const fuzz = makeFuzzRng(0xf001);
    const header6 = new Uint8Array([19, 1, 0, 0, 0, 20]);

    for (let i = 0; i < ITERATIONS; i += 1) {
      const len = i % 10 === 0 ? fuzz.nextInt(512) : fuzz.nextInt(128);
      const buf = fuzz.rng.bytes(len);

      const fRes = decodeSessionFrame(buf);
      expect(typeof fRes.ok).toBe('boolean');

      const h1Res = decodeHs1Body(buf);
      expect(typeof h1Res.ok).toBe('boolean');

      const h2Res = decodeHs2Body(buf);
      expect(typeof h2Res.ok).toBe('boolean');

      const h3Res = decodeHs3Body(buf);
      expect(typeof h3Res.ok).toBe('boolean');

      const rRes = decodeRecordBody(buf, i % 5 === 0 ? buf.subarray(0, fuzz.nextInt(10)) : header6);
      expect(typeof rRes.ok).toBe('boolean');
    }
  });

  it('Handshake.receive never throws and never completes across 10,000 random inputs (initiator and responder)', () => {
    const fuzz = makeFuzzRng(0xf002);
    const root = generateTeamRoot(fuzz.rng);
    const id = generateDeviceIdentity(fuzz.rng);
    const cert = issueCert(
      {
        teamId: root.teamId,
        signingPub: id.signingPublicKey,
        agreementPub: id.agreementPublicKey,
        role: MemberRole.MEMBER,
        issuedAt: 1000,
        notAfter: 0,
        name: 'FuzzPeer',
      },
      root.privateKey
    );
    const dir = new MemberDirectory(root.publicKey, { logger: SILENT_LOGGER });
    const clock = { nowSec: () => 2000 };

    for (let i = 0; i < ITERATIONS; i += 1) {
      const len = fuzz.nextInt(360);
      const input = fuzz.rng.bytes(len);
      // Occasionally craft matching session envelope header to push deeper into body decoders
      if (i % 4 === 0 && input.byteLength >= 6) {
        input[0] = 16 + (i % 4);
        input[1] = 1;
        const bodyLen = input.byteLength - 6;
        input[2] = (bodyLen >>> 24) & 0xff;
        input[3] = (bodyLen >>> 16) & 0xff;
        input[4] = (bodyLen >>> 8) & 0xff;
        input[5] = bodyLen & 0xff;
      }

      const role = i % 2 === 0 ? 'responder' : 'initiator';
      const hs = new Handshake({
        role,
        ownSigningPrivateKey: id.signingPrivateKey,
        ownCertBytes: cert,
        directory: dir,
        rng: fuzz.rng,
        clock,
        logger: SILENT_LOGGER,
      });
      if (role === 'responder') {
        hs.start();
      } else {
        // Keep initiator fast: avoid 5,000 X25519 keygens by feeding fixed-seed RNG to start()
        hs.start();
      }
      const res = hs.receive(input);
      expect(res.done).toBe(false);
      expect(hs.phase).toBe('ABORTED');
    }
  }, 60_000);

  it('SecureChannel.open never throws and never decrypts across 10,000 random inputs', () => {
    const fuzz = makeFuzzRng(0xf003);
    const sendKey = fuzz.rng.bytes(32);
    const recvKey = fuzz.rng.bytes(32);

    for (let i = 0; i < ITERATIONS; i += 1) {
      const ch = new SecureChannel({ sendKey, recvKey, logger: SILENT_LOGGER });
      const len = i % 20 === 0 ? fuzz.nextInt(512) : fuzz.nextInt(96);
      const input = fuzz.rng.bytes(len);
      if (i % 3 === 0 && input.byteLength >= 23) {
        input[0] = 19;
        input[1] = 1;
        const bodyLen = input.byteLength - 6;
        input[2] = (bodyLen >>> 24) & 0xff;
        input[3] = (bodyLen >>> 16) & 0xff;
        input[4] = (bodyLen >>> 8) & 0xff;
        input[5] = bodyLen & 0xff;
      }
      const res = ch.open(input);
      expect(res.ok).toBe(false);
      expect(ch.isClosed).toBe(true);
    }
  });
});
