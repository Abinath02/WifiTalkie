import { gcm } from '@noble/ciphers/aes.js';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { hmac } from '@noble/hashes/hmac.js';
import { sha256 } from '@noble/hashes/sha2.js';

export interface RandomSource {
  bytes(n: number): Uint8Array;
}

export const DOMAIN_LABELS = {
  CERT: 'WT1/cert',
  JOINREQ: 'WT1/joinreq',
  REVOKE: 'WT1/revoke',
  KEYGRANT: 'WT1/keygrant',
  PKT: 'WT1/pkt',
  KEYWRAP: 'WT1/keywrap',
  BACKUP: 'WT1/backup',
  ENTRY: 'WT1/entry',
  ACCOUNT: 'WT1/account',
  LOGIN: 'WT1/login',
} as const;

export const AES_256_KEY_SIZE = 32;
export const AES_GCM_NONCE_SIZE = 12;
export const AES_GCM_TAG_SIZE = 16;
export const ED25519_KEY_SIZE = 32;
export const ED25519_SIG_SIZE = 64;
export const X25519_KEY_SIZE = 32;
export const SHA256_SIZE = 32;

const ZERO_32 = new Uint8Array(32);

export function asciiToBytes(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code > 0x7f) {
      throw new RangeError(`Non-ASCII character at index ${i}`);
    }
    out[i] = code;
  }
  return out;
}

/**
 * Pure Hermes-safe UTF-8 encoder (RFC 3629, no TextEncoder or Node Buffer).
 */
export function utf8ToBytes(str: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < str.length; i += 1) {
    let cp = str.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff) {
      if (i + 1 >= str.length) {
        throw new RangeError('Lone high surrogate in string');
      }
      const lo = str.charCodeAt(i + 1);
      if (lo < 0xdc00 || lo > 0xdfff) {
        throw new RangeError('Invalid surrogate pair in string');
      }
      cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
      i += 1;
    } else if (cp >= 0xdc00 && cp <= 0xdfff) {
      throw new RangeError('Lone low surrogate in string');
    }

    if (cp <= 0x7f) {
      bytes.push(cp);
    } else if (cp <= 0x7ff) {
      bytes.push(0xc0 | (cp >>> 6), 0x80 | (cp & 0x3f));
    } else if (cp <= 0xffff) {
      bytes.push(0xe0 | (cp >>> 12), 0x80 | ((cp >>> 6) & 0x3f), 0x80 | (cp & 0x3f));
    } else {
      bytes.push(
        0xf0 | (cp >>> 18),
        0x80 | ((cp >>> 12) & 0x3f),
        0x80 | ((cp >>> 6) & 0x3f),
        0x80 | (cp & 0x3f)
      );
    }
  }
  return new Uint8Array(bytes);
}

/**
 * Strict RFC 3629 UTF-8 decoder (Hermes-safe).
 * Returns null on any malformed sequence, overlong encoding, surrogate code point, or truncation.
 */
export function bytesToUtf8Strict(bytes: Uint8Array): string | null {
  let out = '';
  let i = 0;
  const len = bytes.length;

  while (i < len) {
    const b0 = bytes[i];
    if (b0 <= 0x7f) {
      out += String.fromCharCode(b0);
      i += 1;
    } else if (b0 >= 0xc2 && b0 <= 0xdf) {
      if (i + 1 >= len) {
        return null;
      }
      const b1 = bytes[i + 1];
      if ((b1 & 0xc0) !== 0x80) {
        return null;
      }
      const cp = ((b0 & 0x1f) << 6) | (b1 & 0x3f);
      out += String.fromCharCode(cp);
      i += 2;
    } else if (b0 >= 0xe0 && b0 <= 0xef) {
      if (i + 2 >= len) {
        return null;
      }
      const b1 = bytes[i + 1];
      const b2 = bytes[i + 2];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) {
        return null;
      }
      // Reject overlong 3-byte sequences and UTF-16 surrogates (U+D800..U+DFFF)
      if (b0 === 0xe0 && b1 < 0xa0) {
        return null;
      }
      if (b0 === 0xed && b1 >= 0xa0) {
        return null;
      }
      const cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
      out += String.fromCharCode(cp);
      i += 3;
    } else if (b0 >= 0xf0 && b0 <= 0xf4) {
      if (i + 3 >= len) {
        return null;
      }
      const b1 = bytes[i + 1];
      const b2 = bytes[i + 2];
      const b3 = bytes[i + 3];
      if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) {
        return null;
      }
      // Reject overlong 4-byte sequences (< U+10000) and > U+10FFFF
      if (b0 === 0xf0 && b1 < 0x90) {
        return null;
      }
      if (b0 === 0xf4 && b1 >= 0x90) {
        return null;
      }
      const cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
      const offset = cp - 0x10000;
      out += String.fromCharCode(0xd800 + (offset >>> 10), 0xdc00 + (offset & 0x3ff));
      i += 4;
    } else {
      return null;
    }
  }

  return out;
}

export function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (let i = 0; i < parts.length; i += 1) {
    total += parts[i].byteLength;
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < parts.length; i += 1) {
    out.set(parts[i], offset);
    offset += parts[i].byteLength;
  }
  return out;
}

/**
 * Constant-time byte array equality check.
 * Does not short-circuit on first differing byte.
 */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.byteLength; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

const B64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

const B64URL_DECODE_TABLE = (() => {
  const table = new Int16Array(128);
  table.fill(-1);
  for (let i = 0; i < B64URL_ALPHABET.length; i += 1) {
    table[B64URL_ALPHABET.charCodeAt(i)] = i;
  }
  return table;
})();

/**
 * Unpadded RFC 4648 Section 5 base64url encoder (Hermes-safe).
 */
export function base64UrlEncode(bytes: Uint8Array): string {
  let out = '';
  const len = bytes.byteLength;
  let i = 0;

  while (i + 3 <= len) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out +=
      B64URL_ALPHABET[(n >>> 18) & 0x3f] +
      B64URL_ALPHABET[(n >>> 12) & 0x3f] +
      B64URL_ALPHABET[(n >>> 6) & 0x3f] +
      B64URL_ALPHABET[n & 0x3f];
    i += 3;
  }

  const rem = len - i;
  if (rem === 1) {
    const n = bytes[i];
    out += B64URL_ALPHABET[(n >>> 2) & 0x3f] + B64URL_ALPHABET[(n << 4) & 0x3f];
  } else if (rem === 2) {
    const n = (bytes[i] << 8) | bytes[i + 1];
    out +=
      B64URL_ALPHABET[(n >>> 10) & 0x3f] +
      B64URL_ALPHABET[(n >>> 4) & 0x3f] +
      B64URL_ALPHABET[(n << 2) & 0x3f];
  }

  return out;
}

/**
 * Strict unpadded RFC 4648 Section 5 base64url decoder (Hermes-safe).
 * Rejects padding, invalid characters, invalid lengths (len % 4 === 1), and non-zero trailing bits.
 */
export function base64UrlDecode(str: string): Uint8Array | null {
  const len = str.length;
  const rem = len % 4;
  if (rem === 1) {
    return null;
  }

  const outLen = Math.floor(len / 4) * 3 + (rem === 2 ? 1 : rem === 3 ? 2 : 0);
  const out = new Uint8Array(outLen);
  let outIdx = 0;
  let i = 0;

  const val = (idx: number): number => {
    const code = str.charCodeAt(idx);
    if (code >= 128) {
      return -1;
    }
    return B64URL_DECODE_TABLE[code];
  };

  while (i + 4 <= len) {
    const c0 = val(i);
    const c1 = val(i + 1);
    const c2 = val(i + 2);
    const c3 = val(i + 3);
    if ((c0 | c1 | c2 | c3) < 0) {
      return null;
    }
    const n = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    out[outIdx] = (n >>> 16) & 0xff;
    out[outIdx + 1] = (n >>> 8) & 0xff;
    out[outIdx + 2] = n & 0xff;
    outIdx += 3;
    i += 4;
  }

  if (rem === 2) {
    const c0 = val(i);
    const c1 = val(i + 1);
    if ((c0 | c1) < 0 || (c1 & 0x0f) !== 0) {
      return null;
    }
    out[outIdx] = ((c0 << 2) | (c1 >>> 4)) & 0xff;
  } else if (rem === 3) {
    const c0 = val(i);
    const c1 = val(i + 1);
    const c2 = val(i + 2);
    if ((c0 | c1 | c2) < 0 || (c2 & 0x03) !== 0) {
      return null;
    }
    const n = (c0 << 10) | (c1 << 4) | (c2 >>> 2);
    out[outIdx] = (n >>> 8) & 0xff;
    out[outIdx + 1] = n & 0xff;
  }

  return out;
}

export function hashSha256(data: Uint8Array): Uint8Array {
  return sha256(data);
}

export function hmacSha256(key: Uint8Array, data: Uint8Array): Uint8Array {
  return hmac(sha256, key, data);
}

export function hkdfSha256(
  ikm: Uint8Array,
  salt: Uint8Array | undefined,
  info: Uint8Array,
  length: number
): Uint8Array {
  return hkdf(sha256, ikm, salt, info, length);
}

export function aes256GcmSeal(
  key: Uint8Array,
  nonce: Uint8Array,
  plaintext: Uint8Array,
  aad: Uint8Array
): Uint8Array {
  if (key.byteLength !== AES_256_KEY_SIZE) {
    throw new RangeError(`AES-256-GCM key must be ${AES_256_KEY_SIZE} bytes`);
  }
  if (nonce.byteLength !== AES_GCM_NONCE_SIZE) {
    throw new RangeError(`AES-256-GCM nonce must be ${AES_GCM_NONCE_SIZE} bytes`);
  }
  return gcm(key, nonce, aad).encrypt(plaintext);
}

export function aes256GcmOpen(
  key: Uint8Array,
  nonce: Uint8Array,
  ciphertextWithTag: Uint8Array,
  aad: Uint8Array
): Uint8Array | null {
  if (
    key.byteLength !== AES_256_KEY_SIZE ||
    nonce.byteLength !== AES_GCM_NONCE_SIZE ||
    ciphertextWithTag.byteLength < AES_GCM_TAG_SIZE
  ) {
    return null;
  }
  try {
    return gcm(key, nonce, aad).decrypt(ciphertextWithTag);
  } catch {
    return null;
  }
}

export function ed25519GetPublicKey(privateKey: Uint8Array): Uint8Array {
  if (privateKey.byteLength !== ED25519_KEY_SIZE) {
    throw new RangeError(`Ed25519 private key must be ${ED25519_KEY_SIZE} bytes`);
  }
  return ed25519.getPublicKey(privateKey);
}

export function ed25519SignWithDomain(
  privateKey: Uint8Array,
  domainLabel: string,
  message: Uint8Array
): Uint8Array {
  if (privateKey.byteLength !== ED25519_KEY_SIZE) {
    throw new RangeError(`Ed25519 private key must be ${ED25519_KEY_SIZE} bytes`);
  }
  const input = concatBytes(asciiToBytes(domainLabel), message);
  return ed25519.sign(input, privateKey);
}

export function ed25519VerifyWithDomain(
  publicKey: Uint8Array,
  domainLabel: string,
  message: Uint8Array,
  signature: Uint8Array
): boolean {
  if (publicKey.byteLength !== ED25519_KEY_SIZE || signature.byteLength !== ED25519_SIG_SIZE) {
    return false;
  }
  try {
    const input = concatBytes(asciiToBytes(domainLabel), message);
    return ed25519.verify(signature, input, publicKey);
  } catch {
    return false;
  }
}

export function x25519GetPublicKey(privateKey: Uint8Array): Uint8Array {
  if (privateKey.byteLength !== X25519_KEY_SIZE) {
    throw new RangeError(`X25519 private key must be ${X25519_KEY_SIZE} bytes`);
  }
  return x25519.getPublicKey(privateKey);
}

export function x25519SharedSecret(
  privateKey: Uint8Array,
  peerPublicKey: Uint8Array
): Uint8Array | null {
  if (privateKey.byteLength !== X25519_KEY_SIZE || peerPublicKey.byteLength !== X25519_KEY_SIZE) {
    return null;
  }
  try {
    const shared = x25519.getSharedSecret(privateKey, peerPublicKey);
    if (constantTimeEqual(shared, ZERO_32)) {
      return null;
    }
    return shared;
  } catch {
    return null;
  }
}

/**
 * Raw Ed25519 verification over an already domain-prefixed message. Never throws.
 */
export function ed25519Verify(
  signature: Uint8Array,
  message: Uint8Array,
  publicKey: Uint8Array
): boolean {
  if (publicKey.byteLength !== ED25519_KEY_SIZE || signature.byteLength !== ED25519_SIG_SIZE) {
    return false;
  }
  try {
    return ed25519.verify(signature, message, publicKey);
  } catch {
    return false;
  }
}
