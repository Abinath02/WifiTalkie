import cryptoVectors from '../../../../spec/vectors/crypto.json';
import { bytesToHex, hexToBytes } from '../../protocol';
import {
  BACKUP_KDF_RECOVERY_CODE,
  RECOVERY_CODE_TEXT_CHARS,
  asciiToBytes,
  crc10Atm,
  exportBackup,
  exportBackupWithRecoveryCode,
  formatRecoveryCode,
  importBackup,
  parseRecoveryCode,
  type RandomSource,
} from '../index';

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

function makePrng(seed: number): { nextU32: () => number; rng: RandomSource } {
  let state = seed >>> 0 || 1;
  const nextU32 = (): number => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state;
  };
  return {
    nextU32,
    rng: {
      bytes(n: number): Uint8Array {
        const out = new Uint8Array(n);
        for (let i = 0; i < n; i += 1) {
          out[i] = nextU32() & 0xff;
        }
        return out;
      },
    },
  };
}

function queuedRng(chunks: Uint8Array[]): RandomSource {
  let idx = 0;
  return {
    bytes(n: number): Uint8Array {
      const next = chunks[idx];
      idx += 1;
      if (!next || next.byteLength !== n) {
        throw new Error(`Queued RNG mismatch: expected ${n} bytes`);
      }
      return next.slice();
    },
  };
}

describe('core/crypto recovery-code backup (WTB1 kdfId 2)', () => {
  it('CRC-10/ATM matches the catalogue check value 0x199 for "123456789"', () => {
    expect(crc10Atm(asciiToBytes('123456789'))).toBe(0x199);
  });

  it('formats 28 chars in 7 dash-separated groups of 4 and parses leniently (case, O/I/L, spaces)', () => {
    const { rng } = makePrng(0xabc);
    for (let i = 0; i < 200; i += 1) {
      const code = rng.bytes(16);
      const text = formatRecoveryCode(code);
      expect(text).toMatch(/^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){6}$/);
      expect(text.replace(/-/g, '').length).toBe(RECOVERY_CODE_TEXT_CHARS);

      const parsed = parseRecoveryCode(text);
      expect(parsed.ok && bytesToHex(parsed.code)).toBe(bytesToHex(code));

      const sloppy = `  ${text.toLowerCase().replace(/-/g, ' ').replace(/0/g, 'o').replace(/1/g, 'l')}\n`;
      const parsedSloppy = parseRecoveryCode(sloppy);
      expect(parsedSloppy.ok && bytesToHex(parsedSloppy.code)).toBe(bytesToHex(code));
      const parsedI = parseRecoveryCode(text.replace(/1/g, 'I'));
      expect(parsedI.ok).toBe(true);
    }
  });

  it('detects EVERY single-character substitution and adjacent transposition via the check chars', () => {
    const { rng } = makePrng(0x5151);
    const code = rng.bytes(16);
    const compact = formatRecoveryCode(code).replace(/-/g, '');
    let substitutions = 0;
    for (let pos = 0; pos < compact.length; pos += 1) {
      for (const sym of CROCKFORD) {
        if (sym === compact[pos]) {
          continue;
        }
        const typo = compact.slice(0, pos) + sym + compact.slice(pos + 1);
        const res = parseRecoveryCode(typo);
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(['CHECKSUM_MISMATCH', 'NON_CANONICAL']).toContain(res.reason);
        }
        substitutions += 1;
      }
    }
    expect(substitutions).toBe(28 * 31);
    for (let pos = 0; pos + 1 < compact.length; pos += 1) {
      if (compact[pos] === compact[pos + 1]) {
        continue;
      }
      const swapped =
        compact.slice(0, pos) + compact[pos + 1] + compact[pos] + compact.slice(pos + 2);
      expect(parseRecoveryCode(swapped).ok).toBe(false);
    }
  });

  it('rejects bad length, bad characters (U, punctuation, non-ASCII) without throwing', () => {
    expect(parseRecoveryCode('')).toEqual({ ok: false, reason: 'BAD_LENGTH' });
    expect(parseRecoveryCode('ABCD-EFGH')).toEqual({ ok: false, reason: 'BAD_LENGTH' });
    expect(parseRecoveryCode('U'.repeat(28))).toEqual({ ok: false, reason: 'BAD_CHAR' });
    expect(parseRecoveryCode('0000_0000')).toEqual({ ok: false, reason: 'BAD_CHAR' });
    expect(parseRecoveryCode('\u0131'.repeat(28))).toEqual({ ok: false, reason: 'BAD_CHAR' });
    expect(parseRecoveryCode('A'.repeat(1000))).toEqual({ ok: false, reason: 'BAD_LENGTH' });
  });

  it('roundtrips, rejects wrong code, typo (before decryption), tampered header, and secret-kind mismatch', async () => {
    const { rng } = makePrng(0x7777);
    const rootPriv = rng.bytes(32);
    const exported = exportBackupWithRecoveryCode(rootPriv, rng);
    if (!exported.ok) {
      throw new Error('export failed');
    }
    expect(exported.data.byteLength).toBe(36 + 32 + 16);
    expect(exported.data[4]).toBe(BACKUP_KDF_RECOVERY_CODE);
    expect(Array.from(exported.data.subarray(5, 8))).toEqual([0, 0, 0]);

    // Roundtrip via text (bare string and explicit kind) and via raw bytes
    for (const secret of [
      exported.recoveryCodeText,
      { kind: 'recoveryCode' as const, code: exported.recoveryCodeText },
      { kind: 'recoveryCode' as const, code: exported.recoveryCode },
    ]) {
      const res = await importBackup(exported.data, secret);
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(bytesToHex(res.rootPrivateKey)).toBe(bytesToHex(rootPriv));
        expect(res.kdfId).toBe(2);
        expect(res.params).toBeNull();
      }
    }

    // Wrong (but well-formed) code -> AUTH_FAILED
    const other = formatRecoveryCode(rng.bytes(16));
    expect(await importBackup(exported.data, other)).toEqual({ ok: false, reason: 'AUTH_FAILED' });

    // Typo -> BAD_RECOVERY_CODE / CHECKSUM_MISMATCH (detected before any decryption)
    const chars = exported.recoveryCodeText.split('');
    chars[0] = chars[0] === 'A' ? 'B' : 'A';
    const typoRes = await importBackup(exported.data, chars.join(''));
    expect(typoRes.ok).toBe(false);
    if (!typoRes.ok) {
      expect(typoRes.reason).toBe('BAD_RECOVERY_CODE');
      expect(['CHECKSUM_MISMATCH', 'NON_CANONICAL']).toContain(typoRes.codeError);
    }

    // Passphrase-kind secret on a kdfId 2 file -> WRONG_SECRET_KIND
    expect(
      await importBackup(exported.data, { kind: 'passphrase', passphrase: 'long-enough-pass' })
    ).toEqual({ ok: false, reason: 'WRONG_SECRET_KIND' });
    expect(
      await importBackup(exported.data, { kind: 'recoveryCode', code: new Uint8Array(15) })
    ).toEqual({ ok: false, reason: 'BAD_RECOVERY_CODE', codeError: 'BAD_LENGTH' });

    // Tampered header bytes: reserved -> BAD_PARAMS; salt/nonce/magic -> AUTH_FAILED/BAD_MAGIC
    for (let i = 0; i < 36; i += 1) {
      const t = exported.data.slice();
      t[i] ^= 0x01;
      const res = await importBackup(t, exported.recoveryCodeText);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        if (i < 4) {
          expect(res.reason).toBe('BAD_MAGIC');
        } else if (i === 4) {
          expect(res.reason).toBe('UNSUPPORTED_KDF'); // 2 ^ 1 = 3
        } else if (i < 8) {
          expect(res.reason).toBe('BAD_PARAMS');
        } else {
          expect(res.reason).toBe('AUTH_FAILED');
        }
      }
    }
    // Tampered ciphertext / tag
    for (const i of [36, 50, 67, 68, 83]) {
      const t = exported.data.slice();
      t[i] ^= 0x80;
      expect(await importBackup(t, exported.recoveryCodeText)).toEqual({
        ok: false,
        reason: 'AUTH_FAILED',
      });
    }
  });

  it('kdfId 1 (scrypt passphrase) still works and rejects a recovery-code secret', async () => {
    const { rng } = makePrng(0x8888);
    const rootPriv = rng.bytes(32);
    const exported = await exportBackup(rootPriv, 'a-strong-passphrase', rng, {
      log2N: 8,
      r: 4,
      p: 1,
    });
    if (!exported.ok) {
      throw new Error('export failed');
    }
    const res = await importBackup(exported.data, 'a-strong-passphrase');
    expect(res.ok && res.kdfId === 1 && bytesToHex(res.rootPrivateKey)).toBe(bytesToHex(rootPriv));
    const res2 = await importBackup(exported.data, {
      kind: 'passphrase',
      passphrase: 'a-strong-passphrase',
    });
    expect(res2.ok && res2.params).toEqual({ log2N: 8, r: 4, p: 1 });
    expect(
      await importBackup(exported.data, { kind: 'recoveryCode', code: new Uint8Array(16) })
    ).toEqual({ ok: false, reason: 'WRONG_SECRET_KIND' });
  });

  it('reproduces the independent Node-crypto kdfId 2 vector byte-for-byte', async () => {
    const v = cryptoVectors.backupRecoveryCode;
    expect(v.crc10AtmCheck123456789).toBe(crc10Atm(asciiToBytes('123456789')));
    const code = hexToBytes(v.recoveryCodeHex);
    expect(crc10Atm(code)).toBe(v.crc10);
    expect(formatRecoveryCode(code)).toBe(v.recoveryCodeText);
    const parsed = parseRecoveryCode(v.recoveryCodeText);
    expect(parsed.ok && bytesToHex(parsed.code)).toBe(v.recoveryCodeHex);
    expect(parseRecoveryCode(v.typoText)).toEqual({ ok: false, reason: 'CHECKSUM_MISMATCH' });

    const exported = exportBackupWithRecoveryCode(
      hexToBytes(v.rootPrivateKeyHex),
      queuedRng([code, hexToBytes(v.saltHex), hexToBytes(v.nonceHex)])
    );
    if (!exported.ok) {
      throw new Error('export failed');
    }
    expect(bytesToHex(exported.data.subarray(0, 36))).toBe(v.headerHex);
    expect(bytesToHex(exported.data)).toBe(v.wireHex);
    expect(exported.recoveryCodeText).toBe(v.recoveryCodeText);

    const imported = await importBackup(hexToBytes(v.wireHex), v.recoveryCodeText);
    expect(imported.ok && bytesToHex(imported.rootPrivateKey)).toBe(v.rootPrivateKeyHex);
    expect(await importBackup(hexToBytes(v.wireHex), v.typoText)).toEqual({
      ok: false,
      reason: 'BAD_RECOVERY_CODE',
      codeError: 'CHECKSUM_MISMATCH',
    });
  });

  it('importBackup (kdfId 2 paths) never throws on 10,000 random inputs', async () => {
    const { nextU32, rng } = makePrng(0x2b2b2b2b);
    const validCode = formatRecoveryCode(rng.bytes(16));
    for (let i = 0; i < 10_000; i += 1) {
      const len = nextU32() % 120;
      const buf = rng.bytes(len);
      if (i % 2 === 0 && len >= 8) {
        buf.set([0x57, 0x54, 0x42, 0x31, 2], 0);
        if (i % 4 === 0) {
          buf[5] = 0;
          buf[6] = 0;
          buf[7] = 0;
        }
      }
      let secret: string | { kind: 'recoveryCode'; code: string | Uint8Array };
      switch (i % 4) {
        case 0:
          secret = validCode;
          break;
        case 1:
          secret = String.fromCharCode(...Array.from(rng.bytes(nextU32() % 40)));
          break;
        case 2:
          secret = { kind: 'recoveryCode', code: rng.bytes(nextU32() % 20) };
          break;
        default:
          secret = { kind: 'recoveryCode', code: validCode.toLowerCase() };
      }
      const res = await importBackup(buf, secret);
      expect(typeof res.ok).toBe('boolean');
      const p = parseRecoveryCode(String.fromCharCode(...Array.from(rng.bytes(nextU32() % 40))));
      expect(typeof p.ok).toBe('boolean');
    }
  });
});
