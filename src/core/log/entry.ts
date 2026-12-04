import {
  DOMAIN_LABELS,
  ED25519_KEY_SIZE,
  SHA256_SIZE,
  asciiToBytes,
  bytesToUtf8Strict,
  concatBytes,
  constantTimeEqual,
  ed25519SignWithDomain,
  hashSha256,
  utf8ToBytes,
} from '../crypto';
import { DEFAULT_SIGNATURE_VERIFIER, type SignatureVerifier } from '../directory';
import { derivePeerId } from '../identity';
import {
  ENTRY_FIXED_SIZE,
  ENTRY_MAX_PAYLOAD,
  ENTRY_MIN_PAYLOAD,
  ENTRY_MIN_SIZE,
  ENTRY_SIGNATURE_SIZE,
  ENTRY_VERSION,
  EntryKind,
  type DecodeEntryResult,
  type EntryKindValue,
  type LogEntry,
} from './types';

export const ZERO_HASH = new Uint8Array(SHA256_SIZE);
export const ENTRY_DOMAIN_BYTES = asciiToBytes(DOMAIN_LABELS.ENTRY);

function isZeroHash(bytes: Uint8Array): boolean {
  if (bytes.byteLength !== SHA256_SIZE) {
    return false;
  }
  let acc = 0;
  for (let i = 0; i < SHA256_SIZE; i += 1) {
    acc |= bytes[i];
  }
  return acc === 0;
}

function hasNulByte(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.byteLength; i += 1) {
    if (bytes[i] === 0) {
      return true;
    }
  }
  return false;
}

function isU32(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

export interface CreateEntryParams {
  kind: EntryKindValue;
  roomId: number;
  authorPeerId: Uint8Array;
  seq: number;
  prevHash: Uint8Array;
  claimedAt: number;
  payload: string | Uint8Array;
}

/**
 * Encodes and signs a chat log entry (v1).
 * `signature = Ed25519(authorSigningPriv, "WT1/entry" || unsignedBytes)`.
 * `entryHash = SHA-256(unsignedBytes)`.
 */
export function createSignedEntry(
  params: CreateEntryParams,
  authorSigningPrivateKey: Uint8Array
): LogEntry {
  if (params.kind !== EntryKind.CHAT_TEXT) {
    throw new RangeError(`Unsupported entry kind: ${String(params.kind)}`);
  }
  if (!isU32(params.roomId)) {
    throw new RangeError(`roomId must be u32, got ${params.roomId}`);
  }
  if (params.authorPeerId.byteLength !== SHA256_SIZE) {
    throw new RangeError(`authorPeerId must be ${SHA256_SIZE} bytes`);
  }
  if (!isU32(params.seq) || params.seq === 0) {
    throw new RangeError(`seq must be u32 >= 1, got ${params.seq}`);
  }
  if (params.prevHash.byteLength !== SHA256_SIZE) {
    throw new RangeError(`prevHash must be ${SHA256_SIZE} bytes`);
  }
  const prevIsZero = isZeroHash(params.prevHash);
  if (params.seq === 1 && !prevIsZero) {
    throw new RangeError('seq = 1 requires all-zero prevHash');
  }
  if (params.seq > 1 && prevIsZero) {
    throw new RangeError('seq > 1 requires non-zero prevHash');
  }
  if (!isU32(params.claimedAt)) {
    throw new RangeError(`claimedAt must be u32, got ${params.claimedAt}`);
  }
  if (authorSigningPrivateKey.byteLength !== ED25519_KEY_SIZE) {
    throw new RangeError(`authorSigningPrivateKey must be ${ED25519_KEY_SIZE} bytes`);
  }

  const payloadBytes =
    typeof params.payload === 'string' ? utf8ToBytes(params.payload) : params.payload.slice();
  if (payloadBytes.byteLength < ENTRY_MIN_PAYLOAD || payloadBytes.byteLength > ENTRY_MAX_PAYLOAD) {
    throw new RangeError(
      `payload length must be ${ENTRY_MIN_PAYLOAD}..${ENTRY_MAX_PAYLOAD} bytes, got ${payloadBytes.byteLength}`
    );
  }
  if (hasNulByte(payloadBytes)) {
    throw new RangeError('CHAT_TEXT payload must not contain NUL bytes');
  }
  const text = bytesToUtf8Strict(payloadBytes);
  if (text === null) {
    throw new RangeError('CHAT_TEXT payload must be valid strict UTF-8');
  }

  const unsignedLen = ENTRY_FIXED_SIZE + payloadBytes.byteLength;
  const rawBytes = new Uint8Array(unsignedLen + ENTRY_SIGNATURE_SIZE);
  const view = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);

  view.setUint8(0, ENTRY_VERSION);
  view.setUint8(1, params.kind);
  view.setUint32(2, params.roomId, false);
  rawBytes.set(params.authorPeerId, 6);
  view.setUint32(38, params.seq, false);
  rawBytes.set(params.prevHash, 42);
  view.setUint32(74, params.claimedAt, false);
  view.setUint16(78, payloadBytes.byteLength, false);
  rawBytes.set(payloadBytes, ENTRY_FIXED_SIZE);

  const unsignedBytes = rawBytes.subarray(0, unsignedLen);
  const entryHash = hashSha256(unsignedBytes);
  const signature = ed25519SignWithDomain(
    authorSigningPrivateKey,
    DOMAIN_LABELS.ENTRY,
    unsignedBytes
  );
  rawBytes.set(signature, unsignedLen);

  return {
    version: ENTRY_VERSION,
    kind: params.kind,
    roomId: params.roomId,
    authorPeerId: params.authorPeerId.slice(),
    seq: params.seq,
    prevHash: params.prevHash.slice(),
    claimedAt: params.claimedAt,
    payload: payloadBytes,
    text,
    signature: signature.slice(),
    entryHash,
    rawBytes,
  };
}

/**
 * Structurally decodes a chat log entry (v1) and computes its `entryHash`.
 * Does NOT verify the Ed25519 signature. Never throws on untrusted bytes.
 */
export function decodeEntry(bytes: Uint8Array): DecodeEntryResult {
  if (bytes.byteLength < ENTRY_MIN_SIZE) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  const version = view.getUint8(0);
  if (version !== ENTRY_VERSION) {
    return { ok: false, reason: 'BAD_VERSION' };
  }

  const kind = view.getUint8(1);
  if (kind !== EntryKind.CHAT_TEXT) {
    return { ok: false, reason: 'BAD_KIND' };
  }

  const payloadLen = view.getUint16(78, false);
  if (payloadLen < ENTRY_MIN_PAYLOAD || payloadLen > ENTRY_MAX_PAYLOAD) {
    return { ok: false, reason: 'BAD_PAYLOAD_LEN' };
  }

  const unsignedLen = ENTRY_FIXED_SIZE + payloadLen;
  const expectedLen = unsignedLen + ENTRY_SIGNATURE_SIZE;
  if (bytes.byteLength < expectedLen) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }
  if (bytes.byteLength > expectedLen) {
    return { ok: false, reason: 'TRAILING_BYTES' };
  }

  const seq = view.getUint32(38, false);
  if (seq === 0) {
    return { ok: false, reason: 'BAD_SEQ' };
  }

  const prevHashView = bytes.subarray(42, 74);
  const prevZero = isZeroHash(prevHashView);
  if (seq === 1 && !prevZero) {
    return { ok: false, reason: 'BAD_PREV_HASH' };
  }
  if (seq > 1 && prevZero) {
    return { ok: false, reason: 'BAD_PREV_HASH' };
  }

  const payloadView = bytes.subarray(ENTRY_FIXED_SIZE, unsignedLen);
  if (hasNulByte(payloadView)) {
    return { ok: false, reason: 'BAD_PAYLOAD' };
  }
  const text = bytesToUtf8Strict(payloadView);
  if (text === null) {
    return { ok: false, reason: 'BAD_PAYLOAD' };
  }

  const rawCopy = bytes.slice();
  const entryHash = hashSha256(rawCopy.subarray(0, unsignedLen));

  return {
    ok: true,
    entry: {
      version,
      kind,
      roomId: view.getUint32(2, false),
      authorPeerId: rawCopy.slice(6, 38),
      seq,
      prevHash: rawCopy.slice(42, 74),
      claimedAt: view.getUint32(74, false),
      payload: rawCopy.slice(ENTRY_FIXED_SIZE, unsignedLen),
      text,
      signature: rawCopy.slice(unsignedLen, expectedLen),
      entryHash,
      rawBytes: rawCopy,
    },
  };
}

/**
 * Returns the exact unsigned prefix bytes covered by `entryHash` and `signature`.
 */
export function getEntryUnsignedBytes(entry: LogEntry): Uint8Array {
  return entry.rawBytes.subarray(0, ENTRY_FIXED_SIZE + entry.payload.byteLength);
}

/**
 * Verifies a single entry's Ed25519 signature and checks that `SHA-256(signingPub) == authorPeerId`.
 * Never throws.
 */
export function verifyEntrySignature(
  entry: LogEntry,
  authorSigningPub: Uint8Array,
  verifier: SignatureVerifier = DEFAULT_SIGNATURE_VERIFIER
): boolean {
  if (authorSigningPub.byteLength !== ED25519_KEY_SIZE) {
    return false;
  }
  if (!constantTimeEqual(derivePeerId(authorSigningPub), entry.authorPeerId)) {
    return false;
  }
  const signedInput = concatBytes(ENTRY_DOMAIN_BYTES, getEntryUnsignedBytes(entry));
  return verifier.verify(entry.signature, signedInput, authorSigningPub);
}
