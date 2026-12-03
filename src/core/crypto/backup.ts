import { scryptAsync } from '@noble/hashes/scrypt.js';

import {
  AES_256_KEY_SIZE,
  AES_GCM_NONCE_SIZE,
  AES_GCM_TAG_SIZE,
  DOMAIN_LABELS,
  aes256GcmOpen,
  aes256GcmSeal,
  asciiToBytes,
  constantTimeEqual,
  hkdfSha256,
  utf8ToBytes,
  type RandomSource,
} from './primitives';

export const BACKUP_MAGIC = 'WTB1';
const BACKUP_MAGIC_BYTES = asciiToBytes(BACKUP_MAGIC); // 4 bytes: 57 54 42 31
const BACKUP_DOMAIN_BYTES = asciiToBytes(DOMAIN_LABELS.BACKUP);

export const BACKUP_KDF_SCRYPT = 1;
export const BACKUP_SALT_SIZE = 16;
export const BACKUP_HEADER_SIZE = 36; // 4 magic + 1 kdfId + 1 log2N + 1 r + 1 p + 16 salt + 12 nonce
export const BACKUP_MIN_PASSPHRASE_LENGTH = 10;

export const BACKUP_MIN_LOG2N = 1;
export const BACKUP_MAX_LOG2N = 20;
export const BACKUP_MIN_R = 1;
export const BACKUP_MAX_R = 64;
export const BACKUP_MIN_P = 1;
export const BACKUP_MAX_P = 16;

export interface BackupScryptParams {
  log2N: number;
  r: number;
  p: number;
}

export const DEFAULT_BACKUP_SCRYPT_PARAMS: BackupScryptParams = {
  log2N: 15,
  r: 8,
  p: 1,
};

export type BackupErrorReason =
  | 'PASSPHRASE_TOO_SHORT'
  | 'BAD_PARAMS'
  | 'BAD_LENGTH'
  | 'BAD_MAGIC'
  | 'UNSUPPORTED_KDF'
  | 'AUTH_FAILED';

export type ExportBackupResult =
  | { ok: true; data: Uint8Array }
  | { ok: false; reason: 'PASSPHRASE_TOO_SHORT' | 'BAD_PARAMS' | 'BAD_LENGTH' };

export type ImportBackupResult =
  | { ok: true; rootPrivateKey: Uint8Array; params: BackupScryptParams }
  | { ok: false; reason: BackupErrorReason };

function countCodePoints(str: string): number {
  let count = 0;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      i += 1;
    }
    count += 1;
  }
  return count;
}

function validateScryptParams(params: BackupScryptParams): boolean {
  return (
    Number.isInteger(params.log2N) &&
    params.log2N >= BACKUP_MIN_LOG2N &&
    params.log2N <= BACKUP_MAX_LOG2N &&
    Number.isInteger(params.r) &&
    params.r >= BACKUP_MIN_R &&
    params.r <= BACKUP_MAX_R &&
    Number.isInteger(params.p) &&
    params.p >= BACKUP_MIN_P &&
    params.p <= BACKUP_MAX_P
  );
}

async function deriveBackupKey(
  passphraseUtf8: Uint8Array,
  salt: Uint8Array,
  params: BackupScryptParams
): Promise<Uint8Array> {
  const N = 2 ** params.log2N;
  const scryptOut = await scryptAsync(passphraseUtf8, salt, {
    N,
    r: params.r,
    p: params.p,
    dkLen: AES_256_KEY_SIZE,
    asyncTick: 10,
  });
  return hkdfSha256(scryptOut, salt, BACKUP_DOMAIN_BYTES, AES_256_KEY_SIZE);
}

/**
 * Encrypts the admin root private key (e.g., 32-byte Ed25519 seed) using scrypt + HKDF("WT1/backup") + AES-256-GCM.
 * Async so scrypt yields off the UI frame loop.
 */
export async function exportBackup(
  rootPrivateKey: Uint8Array,
  passphrase: string,
  rng: RandomSource,
  params?: Partial<BackupScryptParams>
): Promise<ExportBackupResult> {
  if (rootPrivateKey.byteLength === 0) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }

  const normalized = passphrase.normalize('NFKC');
  if (countCodePoints(normalized) < BACKUP_MIN_PASSPHRASE_LENGTH) {
    return { ok: false, reason: 'PASSPHRASE_TOO_SHORT' };
  }

  const resolvedParams: BackupScryptParams = {
    log2N: params?.log2N ?? DEFAULT_BACKUP_SCRYPT_PARAMS.log2N,
    r: params?.r ?? DEFAULT_BACKUP_SCRYPT_PARAMS.r,
    p: params?.p ?? DEFAULT_BACKUP_SCRYPT_PARAMS.p,
  };
  if (!validateScryptParams(resolvedParams)) {
    return { ok: false, reason: 'BAD_PARAMS' };
  }

  const salt = rng.bytes(BACKUP_SALT_SIZE);
  const nonce = rng.bytes(AES_GCM_NONCE_SIZE);
  if (salt.byteLength !== BACKUP_SALT_SIZE || nonce.byteLength !== AES_GCM_NONCE_SIZE) {
    throw new RangeError('RandomSource returned unexpected byte count for backup salt/nonce');
  }

  const header = new Uint8Array(BACKUP_HEADER_SIZE);
  header.set(BACKUP_MAGIC_BYTES, 0);
  header[4] = BACKUP_KDF_SCRYPT;
  header[5] = resolvedParams.log2N;
  header[6] = resolvedParams.r;
  header[7] = resolvedParams.p;
  header.set(salt, 8);
  header.set(nonce, 24);

  const key = await deriveBackupKey(utf8ToBytes(normalized), salt, resolvedParams);
  const sealed = aes256GcmSeal(key, nonce, rootPrivateKey, header);

  const out = new Uint8Array(BACKUP_HEADER_SIZE + sealed.byteLength);
  out.set(header, 0);
  out.set(sealed, BACKUP_HEADER_SIZE);
  return { ok: true, data: out };
}

/**
 * Decrypts and authenticates an admin root-key backup file.
 * Never throws on malformed or untrusted input.
 */
export async function importBackup(
  bytes: Uint8Array,
  passphrase: string
): Promise<ImportBackupResult> {
  if (bytes.byteLength < BACKUP_HEADER_SIZE + AES_GCM_TAG_SIZE + 1) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }

  if (!constantTimeEqual(bytes.subarray(0, 4), BACKUP_MAGIC_BYTES)) {
    return { ok: false, reason: 'BAD_MAGIC' };
  }

  const kdfId = bytes[4];
  if (kdfId !== BACKUP_KDF_SCRYPT) {
    return { ok: false, reason: 'UNSUPPORTED_KDF' };
  }

  const params: BackupScryptParams = {
    log2N: bytes[5],
    r: bytes[6],
    p: bytes[7],
  };
  if (!validateScryptParams(params)) {
    return { ok: false, reason: 'BAD_PARAMS' };
  }

  const normalized = passphrase.normalize('NFKC');
  if (countCodePoints(normalized) < BACKUP_MIN_PASSPHRASE_LENGTH) {
    return { ok: false, reason: 'PASSPHRASE_TOO_SHORT' };
  }

  const salt = bytes.subarray(8, 24);
  const nonce = bytes.subarray(24, 36);
  const header = bytes.subarray(0, BACKUP_HEADER_SIZE);
  const ciphertextWithTag = bytes.subarray(BACKUP_HEADER_SIZE);

  try {
    const key = await deriveBackupKey(utf8ToBytes(normalized), salt, params);
    const plaintext = aes256GcmOpen(key, nonce, ciphertextWithTag, header);
    if (plaintext === null) {
      return { ok: false, reason: 'AUTH_FAILED' };
    }
    return { ok: true, rootPrivateKey: plaintext, params };
  } catch {
    return { ok: false, reason: 'AUTH_FAILED' };
  }
}
