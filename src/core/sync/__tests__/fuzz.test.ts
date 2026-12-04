import { type RandomSource } from '../../crypto';
import { MemberDirectory } from '../../directory';
import { generateTeamRoot } from '../../identity';
import { InMemoryStore, decodeEntry } from '../../log';
import { type Logger } from '../../logger';
import {
  FrameType,
  SyncSession,
  decodeDirBody,
  decodeDoneBody,
  decodeEntriesBody,
  decodeFrame,
  decodeSummaryBody,
  decodeWantBody,
} from '../index';

function makeFuzzPrng(initialSeed: number): {
  nextU32: () => number;
  randomBytes: (len: number) => Uint8Array;
  rng: RandomSource;
} {
  let state = initialSeed >>> 0 || 1;
  const nextU32 = (): number => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state;
  };
  const randomBytes = (len: number): Uint8Array => {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i += 1) {
      out[i] = nextU32() & 0xff;
    }
    return out;
  };
  return { nextU32, randomBytes, rng: { bytes: randomBytes } };
}

describe('core/log & core/sync fuzzing (10,000 random inputs each, never throws)', () => {
  const ITERATIONS = 10_000;

  it('decodeEntry never throws on 10,000 random inputs', () => {
    const { nextU32, randomBytes } = makeFuzzPrng(0xa1111111);
    for (let i = 0; i < ITERATIONS; i += 1) {
      const len = i % 3 === 0 ? 145 + (nextU32() % 120) : nextU32() % 260;
      const buf = randomBytes(len);
      if (i % 4 === 0 && len >= 145) {
        buf[0] = 1;
        buf[1] = 1;
        const pLen = len - 144;
        buf[78] = (pLen >>> 8) & 0xff;
        buf[79] = pLen & 0xff;
      }
      const res = decodeEntry(buf);
      expect(typeof res.ok).toBe('boolean');
    }
  });

  it('decodeFrame never throws on 10,000 random inputs', () => {
    const { nextU32, randomBytes } = makeFuzzPrng(0xa2222222);
    for (let i = 0; i < ITERATIONS; i += 1) {
      const len = i % 200 === 0 ? 65_540 : nextU32() % 300;
      const buf = randomBytes(len);
      if (i % 3 === 0 && len >= 6) {
        buf[0] = (nextU32() % 5) + 1;
        buf[1] = 1;
        const bodyLen = len - 6;
        new DataView(buf.buffer).setUint32(2, bodyLen, false);
      }
      const res = decodeFrame(buf);
      expect(typeof res.ok).toBe('boolean');
    }
  });

  it('every frame body decoder (SUMMARY, WANT, DIR, ENTRIES, DONE) never throws on 10,000 random inputs each', () => {
    const { nextU32, randomBytes } = makeFuzzPrng(0xa3333333);
    for (let i = 0; i < ITERATIONS; i += 1) {
      const b1 = randomBytes(nextU32() % 220);
      expect(typeof decodeSummaryBody(b1).ok).toBe('boolean');

      const b2 = randomBytes(nextU32() % 220);
      expect(typeof decodeWantBody(b2).ok).toBe('boolean');

      const b3 = randomBytes(nextU32() % 260);
      expect(typeof decodeDirBody(b3).ok).toBe('boolean');

      const b4 = randomBytes(nextU32() % 260);
      expect(typeof decodeEntriesBody(b4).ok).toBe('boolean');

      const b5 = randomBytes(nextU32() % 16);
      expect(typeof decodeDoneBody(b5).ok).toBe('boolean');
    }
  });

  it('SyncSession.receive never throws on 10,000 random inputs', async () => {
    const { nextU32, randomBytes, rng } = makeFuzzPrng(0xa4444444);
    const root = generateTeamRoot(rng);
    const silentLogger: Logger = {
      debug: () => undefined,
      info: () => undefined,
      warn: () => undefined,
      error: () => undefined,
    };
    const directory = new MemberDirectory(root.publicKey, { logger: silentLogger });
    const store = new InMemoryStore();
    const localRooms = new Set([1]);

    for (let i = 0; i < ITERATIONS; i += 1) {
      const session = new SyncSession({
        localRooms,
        directory,
        store,
        budget: { maxFrames: 10, maxBytes: 128_000, maxEntries: 100 },
        logger: silentLogger,
      });
      await session.start();

      const len = i % 500 === 0 ? 65_540 : nextU32() % 240;
      const buf = randomBytes(len);
      if (i % 3 === 0 && len >= 6) {
        const type = (nextU32() % 5) + 1;
        buf[0] = type;
        buf[1] = 1;
        new DataView(buf.buffer).setUint32(2, len - 6, false);
        if (type === FrameType.SUMMARY && len >= 45) {
          buf.set(root.teamId, 6);
        }
      }

      const res = await session.receive(buf);
      expect(Array.isArray(res.out)).toBe(true);
      expect(Array.isArray(res.events)).toBe(true);
    }
  }, 60_000);
});
