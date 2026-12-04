import { scryptAsync } from '@noble/hashes/scrypt.js';

import {
  AES_256_KEY_SIZE,
  AES_GCM_NONCE_SIZE,
  AES_GCM_TAG_SIZE,
  DOMAIN_LABELS,
  aes256GcmOpen,
  aes256GcmSeal,
  asciiToBytes,
  concatBytes,
  constantTimeEqual,
  hkdfSha256,
  utf8ToBytes,
  type RandomSource,
} from './primitives';
import {
  RECOVERY_CODE_SIZE,
  formatRecoveryCode,
  parseRecoveryCode,
  type RecoveryCodeErrorReason,
} from './recoveryCode';

export const BACKUP_MAGIC = 'WTB1';
const BACKUP_MAGIC_BYTES = asciiToBytes(BACKUP_MAGIC); // 4 bytes: 57 54 42 31
const BACKUP_DOMAIN_BYTES = asciiToBytes(DOMAIN_LABELS.BACKUP);

export const BACKUP_KDF_SCRYPT = 1;
export const BACKUP_KDF_RECOVERY_CODE = 2;
export const BACKUP_SALT_SIZE = 16;
export const BACKUP_HEADER_SIZE = 36; // 4 magic + 1 kdfId + 3 (log2N,r,p | reserved) + 16 salt + 12 nonce
export const BACKUP_MIN_PASSPHRASE_LENGTH = 10;

/** HKDF info for kdfId 2: "WT1/backup" || 0x02 (11 bytes). */
const BACKUP_RECOVERY_INFO = concatBytes(
  BACKUP_DOMAIN_BYTES,
  new Uint8Array([BACKUP_KDF_RECOVERY_CODE])
);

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

/** Secret used to open a WTB1 file. A bare string is interpreted according to the file's kdfId. */
export type BackupSecret =
  { kind: 'passphrase'; passphrase: string } | { kind: 'recoveryCode'; code: string | Uint8Array };

export type BackupErrorReason =
  | 'PASSPHRASE_TOO_SHORT'
  | 'BAD_PARAMS'
  | 'BAD_LENGTH'
  | 'BAD_MAGIC'
  | 'UNSUPPORTED_KDF'
  | 'WRONG_SECRET_KIND'
  | 'BAD_RECOVERY_CODE'
  | 'AUTH_FAILED';

export type ExportBackupResult =
  | { ok: true; data: Uint8Array }
  | { ok: false; reason: 'PASSPHRASE_TOO_SHORT' | 'BAD_PARAMS' | 'BAD_LENGTH' };

export type ExportRecoveryBackupResult =
  | { ok: true; data: Uint8Array; recoveryCode: Uint8Array; recoveryCodeText: string }
  | { ok: false; reason: 'BAD_LENGTH' };

export type ImportBackupResult =
  | {
      ok: true;
      rootPrivateKey: Uint8Array;
      kdfId: typeof BACKUP_KDF_SCRYPT | typeof BACKUP_KDF_RECOVERY_CODE;
      /** scrypt parameters for kdfId 1; null for kdfId 2. */
      params: BackupScryptParams | null;
    }
  | { ok: false; reason: BackupErrorReason; codeError?: RecoveryCodeErrorReason };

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
 * kdfId 2 key derivation. No work factor: the recovery code is 128 uniformly random bits,
 * so offline brute force is infeasible regardless of KDF cost (see CRYPTO.md section 8.2).
 */
export function deriveRecoveryBackupKey(recoveryCode: Uint8Array, salt: Uint8Array): Uint8Array {
  if (recoveryCode.byteLength !== RECOVERY_CODE_SIZE) {
    throw new RangeError(`Recovery code must be ${RECOVERY_CODE_SIZE} bytes`);
  }
  return hkdfSha256(recoveryCode, salt, BACKUP_RECOVERY_INFO, AES_256_KEY_SIZE);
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
 * Encrypts the admin root private key under a freshly generated 128-bit recovery code (kdfId 2).
 * RandomSource draw order: recoveryCode (16), salt (16), nonce (12).
 * The caller must show `recoveryCodeText` to the user exactly once; it is never stored.
 */
export function exportBackupWithRecoveryCode(
  rootPrivateKey: Uint8Array,
  rng: RandomSource
): ExportRecoveryBackupResult {
  if (rootPrivateKey.byteLength === 0) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }
  const recoveryCode = rng.bytes(RECOVERY_CODE_SIZE);
  const salt = rng.bytes(BACKUP_SALT_SIZE);
  const nonce = rng.bytes(AES_GCM_NONCE_SIZE);
  if (
    recoveryCode.byteLength !== RECOVERY_CODE_SIZE ||
    salt.byteLength !== BACKUP_SALT_SIZE ||
    nonce.byteLength !== AES_GCM_NONCE_SIZE
  ) {
    throw new RangeError('RandomSource returned unexpected byte count for recovery backup');
  }

  const header = new Uint8Array(BACKUP_HEADER_SIZE);
  header.set(BACKUP_MAGIC_BYTES, 0);
  header[4] = BACKUP_KDF_RECOVERY_CODE;
  // header[5..7] reserved, must be 0
  header.set(salt, 8);
  header.set(nonce, 24);

  const key = deriveRecoveryBackupKey(recoveryCode, salt);
  const sealed = aes256GcmSeal(key, nonce, rootPrivateKey, header);

  const out = new Uint8Array(BACKUP_HEADER_SIZE + sealed.byteLength);
  out.set(header, 0);
  out.set(sealed, BACKUP_HEADER_SIZE);
  return {
    ok: true,
    data: out,
    recoveryCode,
    recoveryCodeText: formatRecoveryCode(recoveryCode),
  };
}

function resolvePassphrase(secret: string | BackupSecret): string | null {
  if (typeof secret === 'string') {
    return secret;
  }
  return secret.kind === 'passphrase' ? secret.passphrase : null;
}

type ResolvedCode =
  | { ok: true; code: Uint8Array }
  | {
      ok: false;
      reason: 'WRONG_SECRET_KIND' | 'BAD_RECOVERY_CODE';
      codeError?: RecoveryCodeErrorReason;
    };

function resolveRecoveryCode(secret: string | BackupSecret): ResolvedCode {
  let input: string | Uint8Array;
  if (typeof secret === 'string') {
    input = secret;
  } else if (secret.kind === 'recoveryCode') {
    input = secret.code;
  } else {
    return { ok: false, reason: 'WRONG_SECRET_KIND' };
  }
  if (typeof input === 'string') {
    const parsed = parseRecoveryCode(input);
    if (!parsed.ok) {
      return { ok: false, reason: 'BAD_RECOVERY_CODE', codeError: parsed.reason };
    }
    return { ok: true, code: parsed.code };
  }
  if (!(input instanceof Uint8Array) || input.byteLength !== RECOVERY_CODE_SIZE) {
    return { ok: false, reason: 'BAD_RECOVERY_CODE', codeError: 'BAD_LENGTH' };
  }
  return { ok: true, code: input };
}

/**
 * Decrypts and authenticates an admin root-key backup file (kdfId 1 or 2).
 * A bare string secret is a passphrase for kdfId 1 and a recovery-code text for kdfId 2.
 * Recovery-code typos are rejected via the check characters before any decryption.
 * Never throws on malformed or untrusted input.
 */
export async function importBackup(
  bytes: Uint8Array,
  secret: string | BackupSecret
): Promise<ImportBackupResult> {
  if (bytes.byteLength < BACKUP_HEADER_SIZE + AES_GCM_TAG_SIZE + 1) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }

  if (!constantTimeEqual(bytes.subarray(0, 4), BACKUP_MAGIC_BYTES)) {
    return { ok: false, reason: 'BAD_MAGIC' };
  }

  const kdfId = bytes[4];
  const salt = bytes.subarray(8, 24);
  const nonce = bytes.subarray(24, 36);
  const header = bytes.subarray(0, BACKUP_HEADER_SIZE);
  const ciphertextWithTag = bytes.subarray(BACKUP_HEADER_SIZE);

  if (kdfId === BACKUP_KDF_RECOVERY_CODE) {
    if (bytes[5] !== 0 || bytes[6] !== 0 || bytes[7] !== 0) {
      return { ok: false, reason: 'BAD_PARAMS' };
    }
    const resolved = resolveRecoveryCode(secret);
    if (!resolved.ok) {
      return resolved.codeError !== undefined
        ? { ok: false, reason: resolved.reason, codeError: resolved.codeError }
        : { ok: false, reason: resolved.reason };
    }
    try {
      const key = deriveRecoveryBackupKey(resolved.code, salt);
      const plaintext = aes256GcmOpen(key, nonce, ciphertextWithTag, header);
      if (plaintext === null) {
        return { ok: false, reason: 'AUTH_FAILED' };
      }
      return { ok: true, rootPrivateKey: plaintext, kdfId: BACKUP_KDF_RECOVERY_CODE, params: null };
    } catch {
      return { ok: false, reason: 'AUTH_FAILED' };
    }
  }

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

  const passphrase = resolvePassphrase(secret);
  if (passphrase === null) {
    return { ok: false, reason: 'WRONG_SECRET_KIND' };
  }
  if (typeof passphrase !== 'string') {
    return { ok: false, reason: 'PASSPHRASE_TOO_SHORT' };
  }

  const normalized = passphrase.normalize('NFKC');
  if (countCodePoints(normalized) < BACKUP_MIN_PASSPHRASE_LENGTH) {
    return { ok: false, reason: 'PASSPHRASE_TOO_SHORT' };
  }

  try {
    const key = await deriveBackupKey(utf8ToBytes(normalized), salt, params);
    const plaintext = aes256GcmOpen(key, nonce, ciphertextWithTag, header);
    if (plaintext === null) {
      return { ok: false, reason: 'AUTH_FAILED' };
    }
    return { ok: true, rootPrivateKey: plaintext, kdfId: BACKUP_KDF_SCRYPT, params };
  } catch {
    return { ok: false, reason: 'AUTH_FAILED' };
  }
}
