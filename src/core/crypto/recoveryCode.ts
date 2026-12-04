/**
 * Recovery code text encoding for WTB1 backups with kdfId = 2.
 *
 * A recovery code is 16 random bytes (128 bits of entropy). Text form:
 *   - 26 Crockford base32 characters encoding the 16 bytes MSB-first
 *     (128 data bits + 2 zero pad bits = 130 bits = 26 x 5 bits), followed by
 *   - 2 Crockford base32 check characters encoding CRC-10/ATM over the 16 bytes (10 bits, MSB-first).
 *   - Total 28 characters, displayed as 7 groups of 4 separated by '-'.
 *
 * Parsing is case-insensitive, maps O->0 and I/L->1, ignores spaces and dashes (and surrounding
 * whitespace), and validates the check characters BEFORE the code is used for any decryption.
 */

export const RECOVERY_CODE_SIZE = 16;
export const RECOVERY_CODE_DATA_CHARS = 26;
export const RECOVERY_CODE_CHECK_CHARS = 2;
export const RECOVERY_CODE_TEXT_CHARS = RECOVERY_CODE_DATA_CHARS + RECOVERY_CODE_CHECK_CHARS; // 28
export const RECOVERY_CODE_GROUP_SIZE = 4;

const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** CRC-10/ATM: poly 0x233, init 0, no reflection, xorout 0. Check("123456789") = 0x199. */
const CRC10_POLY = 0x233;

export type RecoveryCodeErrorReason =
  'BAD_LENGTH' | 'BAD_CHAR' | 'NON_CANONICAL' | 'CHECKSUM_MISMATCH';

export type ParseRecoveryCodeResult =
  { ok: true; code: Uint8Array } | { ok: false; reason: RecoveryCodeErrorReason };

export function crc10Atm(data: Uint8Array): number {
  let crc = 0;
  for (let i = 0; i < data.byteLength; i += 1) {
    crc ^= data[i] << 2;
    for (let bit = 0; bit < 8; bit += 1) {
      if ((crc & 0x200) !== 0) {
        crc = ((crc << 1) ^ CRC10_POLY) & 0x3ff;
      } else {
        crc = (crc << 1) & 0x3ff;
      }
    }
  }
  return crc;
}

/** Maps one ASCII char code to its Crockford value (0..31) or -1. Only ASCII is accepted. */
function crockfordValue(code: number): number {
  let c = code;
  if (c >= 0x61 && c <= 0x7a) {
    c -= 0x20; // ASCII lower -> upper (never touches non-ASCII)
  }
  if (c === 0x4f) {
    c = 0x30; // O -> 0
  } else if (c === 0x49 || c === 0x4c) {
    c = 0x31; // I, L -> 1
  }
  if (c > 0x7f) {
    return -1;
  }
  return CROCKFORD_ALPHABET.indexOf(String.fromCharCode(c));
}

/** Formats 16 bytes as the canonical 28-character recovery code in 7 groups of 4 (dash-separated). */
export function formatRecoveryCode(code: Uint8Array): string {
  if (code.byteLength !== RECOVERY_CODE_SIZE) {
    throw new RangeError(`Recovery code must be ${RECOVERY_CODE_SIZE} bytes`);
  }
  let chars = '';
  let acc = 0;
  let accBits = 0;
  for (let i = 0; i < code.byteLength; i += 1) {
    acc = ((acc << 8) | code[i]) & 0xffff;
    accBits += 8;
    while (accBits >= 5) {
      accBits -= 5;
      chars += CROCKFORD_ALPHABET[(acc >>> accBits) & 0x1f];
    }
  }
  if (accBits > 0) {
    chars += CROCKFORD_ALPHABET[(acc << (5 - accBits)) & 0x1f];
  }
  const crc = crc10Atm(code);
  chars += CROCKFORD_ALPHABET[(crc >>> 5) & 0x1f] + CROCKFORD_ALPHABET[crc & 0x1f];

  const groups: string[] = [];
  for (let i = 0; i < chars.length; i += RECOVERY_CODE_GROUP_SIZE) {
    groups.push(chars.slice(i, i + RECOVERY_CODE_GROUP_SIZE));
  }
  return groups.join('-');
}

/**
 * Parses a user-entered recovery code. Never throws.
 * Typos are detected by the CRC-10 check characters before any decryption is attempted.
 */
export function parseRecoveryCode(text: string): ParseRecoveryCodeResult {
  if (typeof text !== 'string' || text.length > 256) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }
  const values: number[] = [];
  const trimmed = text.trim();
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code === 0x20 || code === 0x2d) {
      continue; // space, dash
    }
    const v = crockfordValue(code);
    if (v < 0) {
      return { ok: false, reason: 'BAD_CHAR' };
    }
    values.push(v);
  }
  if (values.length !== RECOVERY_CODE_TEXT_CHARS) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }

  const out = new Uint8Array(RECOVERY_CODE_SIZE);
  let acc = 0;
  let accBits = 0;
  let idx = 0;
  for (let i = 0; i < RECOVERY_CODE_DATA_CHARS; i += 1) {
    acc = ((acc << 5) | values[i]) & 0xffff;
    accBits += 5;
    if (accBits >= 8) {
      accBits -= 8;
      out[idx] = (acc >>> accBits) & 0xff;
      idx += 1;
    }
  }
  // 26 * 5 = 130 bits -> 16 bytes + 2 pad bits that must be zero.
  if (idx !== RECOVERY_CODE_SIZE || accBits !== 2 || (acc & 0x03) !== 0) {
    return { ok: false, reason: 'NON_CANONICAL' };
  }

  const expectedCrc =
    (values[RECOVERY_CODE_DATA_CHARS] << 5) | values[RECOVERY_CODE_DATA_CHARS + 1];
  if (crc10Atm(out) !== expectedCrc) {
    return { ok: false, reason: 'CHECKSUM_MISMATCH' };
  }
  return { ok: true, code: out };
}
