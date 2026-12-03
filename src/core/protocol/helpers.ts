const HEX_ALPHABET = '0123456789abcdef';

/**
 * RFC 1982 serial number comparison for unsigned 32-bit integers.
 * Returns true iff `a` is strictly newer than `b` modulo 2^32.
 * Returns false when `a === b` or at the ambiguous exact half-space (0x80000000).
 */
export function isNewer(a: number, b: number): boolean {
  const ua = a >>> 0;
  const ub = b >>> 0;
  if (ua === ub) {
    return false;
  }
  const diff = (ua - ub) >>> 0;
  return diff < 0x80000000;
}

/**
 * RFC 1982 serial number comparison for unsigned 16-bit integers.
 * Returns true iff `a` is strictly newer than `b` modulo 2^16.
 */
export function isNewerU16(a: number, b: number): boolean {
  const ua = a & 0xffff;
  const ub = b & 0xffff;
  if (ua === ub) {
    return false;
  }
  const diff = (ua - ub) & 0xffff;
  return diff < 0x8000;
}

/**
 * Converts a Uint8Array to a lowercase hexadecimal string (Hermes-safe, no Node Buffer).
 */
export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i];
    out += HEX_ALPHABET[byte >>> 4] + HEX_ALPHABET[byte & 0x0f];
  }
  return out;
}

function parseHexNibble(code: number): number {
  if (code >= 48 && code <= 57) {
    return code - 48; // '0'-'9'
  }
  if (code >= 97 && code <= 102) {
    return code - 87; // 'a'-'f'
  }
  if (code >= 65 && code <= 70) {
    return code - 55; // 'A'-'F'
  }
  return -1;
}

/**
 * Converts a hexadecimal string (optional 0x prefix rejected; plain hex chars only)
 * into a Uint8Array (Hermes-safe, no Node Buffer).
 * Throws RangeError if length is odd or any non-hex character is encountered.
 */
export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) {
    throw new RangeError(`Hex string must have even length, got ${hex.length}`);
  }
  const byteLength = hex.length / 2;
  const out = new Uint8Array(byteLength);
  for (let i = 0; i < byteLength; i += 1) {
    const hi = parseHexNibble(hex.charCodeAt(i * 2));
    const lo = parseHexNibble(hex.charCodeAt(i * 2 + 1));
    if (hi < 0 || lo < 0) {
      throw new RangeError(`Invalid hex character at index ${i * 2}`);
    }
    out[i] = (hi << 4) | lo;
  }
  return out;
}

/**
 * Unsigned bytewise lexicographical comparison.
 * Returns -1 if a < b, 1 if a > b, 0 if identical.
 */
export function compareBytes(a: Uint8Array, b: Uint8Array): -1 | 0 | 1 {
  const minLen = a.length < b.length ? a.length : b.length;
  for (let i = 0; i < minLen; i += 1) {
    if (a[i] < b[i]) {
      return -1;
    }
    if (a[i] > b[i]) {
      return 1;
    }
  }
  if (a.length < b.length) {
    return -1;
  }
  if (a.length > b.length) {
    return 1;
  }
  return 0;
}

export function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return compareBytes(a, b) === 0;
}
