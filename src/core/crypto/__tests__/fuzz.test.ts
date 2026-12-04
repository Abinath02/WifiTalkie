import {
  decodeCert,
  decodeInvite,
  decodeInviteText,
  decodeJoinRequest,
  decodeJoinRequestText,
  decodeRevocation,
  decodeWelcome,
  decodeWelcomeText,
  generateDeviceIdentity,
  generateTeamRoot,
  openKeyGrant,
} from '../../identity';
import {
  RoomKeyring,
  base64UrlEncode,
  importBackup,
  openPacket,
  type RandomSource,
} from '../index';

function makeFuzzPrng(initialSeed: number): {
  nextU32: () => number;
  randomBytes: (len: number) => Uint8Array;
  rng: RandomSource;
} {
  let state = initialSeed >>> 0;
  const nextU32 = (): number => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    state = state >>> 0;
    return state;
  };
  const randomBytes = (len: number): Uint8Array => {
    const out = new Uint8Array(len);
    for (let i = 0; i < len; i += 1) {
      out[i] = nextU32() & 0xff;
    }
    return out;
  };
  return {
    nextU32,
    randomBytes,
    rng: { bytes: randomBytes },
  };
}

describe('core/crypto & identity fuzzing (10,000 random inputs each, never throws)', () => {
  const ITERATIONS = 10_000;

  it('decodeCert never throws on 10,000 random inputs', () => {
    const { nextU32, randomBytes } = makeFuzzPrng(0x11111111);
    for (let i = 0; i < ITERATIONS; i += 1) {
      const len = i % 3 === 0 ? 171 + (nextU32() % 40) : nextU32() % 260;
      const buf = randomBytes(len);
      if (i % 4 === 0 && len >= 171) {
        buf[0] = 1;
        buf[106] = len - 171;
      }
      const res = decodeCert(buf);
      expect(typeof res.ok).toBe('boolean');
    }
  });

  it('decodeRevocation never throws on 10,000 random inputs', () => {
    const { nextU32, randomBytes } = makeFuzzPrng(0x22222222);
    for (let i = 0; i < ITERATIONS; i += 1) {
      const len = i % 2 === 0 ? 137 : nextU32() % 200;
      const buf = randomBytes(len);
      if (i % 4 === 0 && len === 137) {
        buf[0] = 1;
      }
      const res = decodeRevocation(buf);
      expect(typeof res.ok).toBe('boolean');
    }
  });

  it('openKeyGrant never throws on 10,000 random inputs', () => {
    const { nextU32, randomBytes, rng } = makeFuzzPrng(0x33333333);
    const root = generateTeamRoot(rng);
    const member = generateDeviceIdentity(rng);

    for (let i = 0; i < ITERATIONS; i += 1) {
      const len = i % 2 === 0 ? 214 : nextU32() % 260;
      const buf = randomBytes(len);
      if (i % 4 === 0 && len === 214) {
        buf[0] = 1;
        buf.set(root.teamId, 1);
      }
      const res = openKeyGrant(buf, member, root.publicKey);
      expect(typeof res.ok).toBe('boolean');
    }
  });

  it('openPacket never throws on 10,000 random inputs', () => {
    const { nextU32, randomBytes } = makeFuzzPrng(0x44444444);
    const keyring = new RoomKeyring();
    keyring.setKey(1, 0, randomBytes(32));

    for (let i = 0; i < ITERATIONS; i += 1) {
      const len = i % 10 === 0 ? nextU32() % 1300 : nextU32() % 120;
      const buf = randomBytes(len);
      if (i % 3 === 0 && len >= 21) {
        buf[0] = 0x57;
        buf[1] = 1;
        buf[2] = (nextU32() % 2) + 1;
        buf[3] = 1;
      }
      const res = openPacket(buf, keyring);
      expect(typeof res.ok).toBe('boolean');
    }
  });

  it('importBackup never throws on 10,000 random inputs', async () => {
    const { nextU32, randomBytes } = makeFuzzPrng(0x55555555);
    const passphrase = 'fuzz-passphrase-12345';

    for (let i = 0; i < ITERATIONS; i += 1) {
      const len = nextU32() % 128;
      const buf = randomBytes(len);
      // Occasionally craft valid WTB1 magic with tiny cost so scrypt+GCM path is exercised safely too
      if (i % 500 === 0 && len >= 60) {
        buf[0] = 0x57;
        buf[1] = 0x54;
        buf[2] = 0x42;
        buf[3] = 0x31;
        buf[4] = 1;
        buf[5] = 4; // log2N=4 -> N=16 (tiny)
        buf[6] = 1;
        buf[7] = 1;
      }
      const res = await importBackup(buf, passphrase);
      expect(typeof res.ok).toBe('boolean');
    }
  });

  it('decodeJoinRequest never throws on 10,000 random inputs', () => {
    const { nextU32, randomBytes } = makeFuzzPrng(0x66666666);
    for (let i = 0; i < ITERATIONS; i += 1) {
      const len = i % 3 === 0 ? 130 + (nextU32() % 40) : nextU32() % 220;
      const buf = randomBytes(len);
      if (i % 4 === 0 && len >= 130) {
        buf[0] = 1;
        buf[65] = len - 130;
      }
      const res = decodeJoinRequest(buf);
      expect(typeof res.ok).toBe('boolean');
    }
  });

  it('decodeInvite never throws on 10,000 random inputs', () => {
    const { nextU32, randomBytes } = makeFuzzPrng(0x77777777);
    for (let i = 0; i < ITERATIONS; i += 1) {
      const len = i % 3 === 0 ? 34 + (nextU32() % 40) : nextU32() % 120;
      const buf = randomBytes(len);
      if (i % 4 === 0 && len >= 34) {
        buf[0] = 1;
        buf[33] = len - 34;
      }
      const res = decodeInvite(buf);
      expect(typeof res.ok).toBe('boolean');
    }
  });

  it('decodeWelcome never throws on 10,000 random inputs', () => {
    const { nextU32, randomBytes } = makeFuzzPrng(0x88888888);
    for (let i = 0; i < ITERATIONS; i += 1) {
      const len = nextU32() % 400;
      const buf = randomBytes(len);
      if (i % 3 === 0 && len >= 7) {
        buf[0] = 0x57;
        buf[1] = 0x54;
        buf[2] = 0x57;
        buf[3] = 0x31;
      }
      const res = decodeWelcome(buf);
      expect(typeof res.ok).toBe('boolean');
    }
  });

  function randomFuzzString(
    i: number,
    prefix: string,
    nextU32: () => number,
    randomBytes: (len: number) => Uint8Array
  ): string {
    const mode = i % 4;
    if (mode === 0) {
      return `${prefix}${base64UrlEncode(randomBytes(nextU32() % 200))}`;
    }
    if (mode === 1) {
      const len = nextU32() % 180;
      let s = prefix;
      for (let j = 0; j < len; j += 1) {
        s += String.fromCharCode(nextU32() % 128);
      }
      return s;
    }
    const len = nextU32() % 160;
    let s = '';
    for (let j = 0; j < len; j += 1) {
      s += String.fromCharCode(nextU32() % 0x200);
    }
    return s;
  }

  it('decodeJoinRequestText never throws on 10,000 random inputs', () => {
    const { nextU32, randomBytes } = makeFuzzPrng(0x99999999);
    for (let i = 0; i < ITERATIONS; i += 1) {
      const str = randomFuzzString(i, 'WTREQ1:', nextU32, randomBytes);
      const res = decodeJoinRequestText(str);
      expect(typeof res.ok).toBe('boolean');
    }
  });

  it('decodeInviteText never throws on 10,000 random inputs', () => {
    const { nextU32, randomBytes } = makeFuzzPrng(0xaaaaaaaa);
    for (let i = 0; i < ITERATIONS; i += 1) {
      const str = randomFuzzString(i, 'WTINV1:', nextU32, randomBytes);
      const res = decodeInviteText(str);
      expect(typeof res.ok).toBe('boolean');
    }
  });

  it('decodeWelcomeText never throws on 10,000 random inputs', () => {
    const { nextU32, randomBytes } = makeFuzzPrng(0xbbbbbbbb);
    for (let i = 0; i < ITERATIONS; i += 1) {
      const str = randomFuzzString(i, 'WTWEL1:', nextU32, randomBytes);
      const res = decodeWelcomeText(str);
      expect(typeof res.ok).toBe('boolean');
    }
  });
});
