import {
  AES_256_KEY_SIZE,
  AES_GCM_NONCE_SIZE,
  AES_GCM_TAG_SIZE,
  DOMAIN_LABELS,
  ED25519_KEY_SIZE,
  ED25519_SIG_SIZE,
  ROOM_KEY_SIZE,
  SHA256_SIZE,
  X25519_KEY_SIZE,
  aes256GcmOpen,
  aes256GcmSeal,
  asciiToBytes,
  concatBytes,
  constantTimeEqual,
  ed25519SignWithDomain,
  ed25519VerifyWithDomain,
  hkdfSha256,
  x25519GetPublicKey,
  x25519SharedSecret,
  type RandomSource,
} from '../crypto';
import { deriveTeamId } from './keys';
import type { DeviceIdentity, OpenKeyGrantResult } from './types';

export const KEYGRANT_VERSION = 1;
export const KEYGRANT_CIPHERTEXT_SIZE = ROOM_KEY_SIZE + AES_GCM_TAG_SIZE; // 48
export const KEYGRANT_SIGNED_PREFIX_SIZE = 150; // 1 + 32 + 4 + 1 + 32 + 32 + 48
export const KEYGRANT_SIZE = KEYGRANT_SIGNED_PREFIX_SIZE + ED25519_SIG_SIZE; // 214

const KEYWRAP_INFO = asciiToBytes(DOMAIN_LABELS.KEYWRAP);
const KEYWRAP_OKM_SIZE = AES_256_KEY_SIZE + AES_GCM_NONCE_SIZE; // 44

export interface CreateKeyGrantParams {
  teamId: Uint8Array;
  roomId: number;
  keyEpoch: number;
  recipientPeerId: Uint8Array;
  recipientAgreementPub: Uint8Array;
  roomKey: Uint8Array;
}

/**
 * Creates a signed, recipient-encrypted KeyGrant delivering one 32-byte RoomKey.
 * Wire layout (214 bytes):
 * version(1) | teamId(32) | roomId(4) | keyEpoch(1) | recipientPeerId(32) |
 * ephPub(32) | ciphertext(48) | issuerSig(64)
 */
export function createKeyGrant(
  params: CreateKeyGrantParams,
  rootPrivateKey: Uint8Array,
  rng: RandomSource,
  ephemeralPrivateKeyOverride?: Uint8Array
): Uint8Array {
  if (params.teamId.byteLength !== SHA256_SIZE) {
    throw new RangeError(`teamId must be ${SHA256_SIZE} bytes`);
  }
  if (!Number.isInteger(params.roomId) || params.roomId < 0 || params.roomId > 0xffffffff) {
    throw new RangeError(`roomId must be u32, got ${params.roomId}`);
  }
  if (!Number.isInteger(params.keyEpoch) || params.keyEpoch < 0 || params.keyEpoch > 0xff) {
    throw new RangeError(`keyEpoch must be u8, got ${params.keyEpoch}`);
  }
  if (params.recipientPeerId.byteLength !== SHA256_SIZE) {
    throw new RangeError(`recipientPeerId must be ${SHA256_SIZE} bytes`);
  }
  if (params.recipientAgreementPub.byteLength !== X25519_KEY_SIZE) {
    throw new RangeError(`recipientAgreementPub must be ${X25519_KEY_SIZE} bytes`);
  }
  if (params.roomKey.byteLength !== ROOM_KEY_SIZE) {
    throw new RangeError(`roomKey must be ${ROOM_KEY_SIZE} bytes`);
  }

  const ephPriv = ephemeralPrivateKeyOverride ?? rng.bytes(X25519_KEY_SIZE);
  if (ephPriv.byteLength !== X25519_KEY_SIZE) {
    throw new RangeError(`ephemeralPrivateKey must be ${X25519_KEY_SIZE} bytes`);
  }

  const ephPub = x25519GetPublicKey(ephPriv);
  const shared = x25519SharedSecret(ephPriv, params.recipientAgreementPub);
  if (shared === null) {
    throw new RangeError('Invalid recipientAgreementPub (low-order point)');
  }

  const salt = concatBytes(ephPub, params.recipientAgreementPub);
  const okm = hkdfSha256(shared, salt, KEYWRAP_INFO, KEYWRAP_OKM_SIZE);
  const wrapKey = okm.subarray(0, AES_256_KEY_SIZE);
  const nonce = okm.subarray(AES_256_KEY_SIZE, KEYWRAP_OKM_SIZE);

  const out = new Uint8Array(KEYGRANT_SIZE);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  view.setUint8(0, KEYGRANT_VERSION);
  out.set(params.teamId, 1);
  view.setUint32(33, params.roomId, false);
  view.setUint8(37, params.keyEpoch);
  out.set(params.recipientPeerId, 38);
  out.set(ephPub, 70);

  // aad = teamId(32) || roomId(4) || keyEpoch(1) || recipientPeerId(32) = out[1..70)
  const aad = out.subarray(1, 70);
  const ciphertext = aes256GcmSeal(wrapKey, nonce, params.roomKey, aad);
  out.set(ciphertext, 102);

  const issuerSig = ed25519SignWithDomain(
    rootPrivateKey,
    DOMAIN_LABELS.KEYGRANT,
    out.subarray(0, KEYGRANT_SIGNED_PREFIX_SIZE)
  );
  out.set(issuerSig, KEYGRANT_SIGNED_PREFIX_SIZE);

  return out;
}

/**
 * Verifies issuer signature, teamId, and recipientPeerId, then decrypts the RoomKey.
 * Never throws on malformed or tampered bytes.
 */
export function openKeyGrant(
  bytes: Uint8Array,
  myIdentity: DeviceIdentity,
  rootPublicKey: Uint8Array
): OpenKeyGrantResult {
  if (rootPublicKey.byteLength !== ED25519_KEY_SIZE) {
    return { ok: false, reason: 'BAD_SIGNATURE' };
  }

  if (bytes.byteLength !== KEYGRANT_SIZE) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint8(0);
  if (version !== KEYGRANT_VERSION) {
    return { ok: false, reason: 'BAD_VERSION' };
  }

  const expectedTeamId = deriveTeamId(rootPublicKey);
  const rawTeamId = bytes.subarray(1, 33);
  if (!constantTimeEqual(rawTeamId, expectedTeamId)) {
    return { ok: false, reason: 'TEAM_ID_MISMATCH' };
  }

  const sigOk = ed25519VerifyWithDomain(
    rootPublicKey,
    DOMAIN_LABELS.KEYGRANT,
    bytes.subarray(0, KEYGRANT_SIGNED_PREFIX_SIZE),
    bytes.subarray(KEYGRANT_SIGNED_PREFIX_SIZE, KEYGRANT_SIZE)
  );
  if (!sigOk) {
    return { ok: false, reason: 'BAD_SIGNATURE' };
  }

  const rawRecipientPeerId = bytes.subarray(38, 70);
  if (!constantTimeEqual(rawRecipientPeerId, myIdentity.peerId)) {
    return { ok: false, reason: 'WRONG_RECIPIENT' };
  }

  const ephPub = bytes.subarray(70, 102);
  const shared = x25519SharedSecret(myIdentity.agreementPrivateKey, ephPub);
  if (shared === null) {
    return { ok: false, reason: 'DECRYPT_FAILED' };
  }

  const salt = concatBytes(ephPub, myIdentity.agreementPublicKey);
  const okm = hkdfSha256(shared, salt, KEYWRAP_INFO, KEYWRAP_OKM_SIZE);
  const wrapKey = okm.subarray(0, AES_256_KEY_SIZE);
  const nonce = okm.subarray(AES_256_KEY_SIZE, KEYWRAP_OKM_SIZE);

  const aad = bytes.subarray(1, 70);
  const ciphertext = bytes.subarray(102, 150);
  const roomKey = aes256GcmOpen(wrapKey, nonce, ciphertext, aad);
  if (roomKey === null || roomKey.byteLength !== ROOM_KEY_SIZE) {
    return { ok: false, reason: 'DECRYPT_FAILED' };
  }

  return {
    ok: true,
    grant: {
      version,
      teamId: bytes.slice(1, 33),
      roomId: view.getUint32(33, false),
      keyEpoch: view.getUint8(37),
      recipientPeerId: bytes.slice(38, 70),
      ephPub: bytes.slice(70, 102),
      roomKey,
    },
  };
}

export type InspectKeyGrantResult =
  | { ok: true; roomId: number; keyEpoch: number; recipientPeerId: Uint8Array }
  | { ok: false; reason: 'BAD_LENGTH' | 'BAD_VERSION' | 'TEAM_ID_MISMATCH' | 'BAD_SIGNATURE' };

/**
 * Checks a KeyGrant's structure, team and issuer signature WITHOUT decrypting it, so any
 * teammate can relay grants addressed to someone else (ADR-036). Never throws.
 */
export function inspectKeyGrant(
  bytes: Uint8Array,
  rootPublicKey: Uint8Array
): InspectKeyGrantResult {
  if (rootPublicKey.byteLength !== ED25519_KEY_SIZE) {
    return { ok: false, reason: 'BAD_SIGNATURE' };
  }
  if (bytes.byteLength !== KEYGRANT_SIZE) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint8(0) !== KEYGRANT_VERSION) {
    return { ok: false, reason: 'BAD_VERSION' };
  }
  if (!constantTimeEqual(bytes.subarray(1, 33), deriveTeamId(rootPublicKey))) {
    return { ok: false, reason: 'TEAM_ID_MISMATCH' };
  }
  const sigOk = ed25519VerifyWithDomain(
    rootPublicKey,
    DOMAIN_LABELS.KEYGRANT,
    bytes.subarray(0, KEYGRANT_SIGNED_PREFIX_SIZE),
    bytes.subarray(KEYGRANT_SIGNED_PREFIX_SIZE, KEYGRANT_SIZE)
  );
  if (!sigOk) {
    return { ok: false, reason: 'BAD_SIGNATURE' };
  }
  return {
    ok: true,
    roomId: view.getUint32(33, false),
    keyEpoch: view.getUint8(37),
    recipientPeerId: bytes.slice(38, 70),
  };
}
