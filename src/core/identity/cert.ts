import {
  DOMAIN_LABELS,
  ED25519_KEY_SIZE,
  ED25519_SIG_SIZE,
  SHA256_SIZE,
  X25519_KEY_SIZE,
  bytesToUtf8Strict,
  constantTimeEqual,
  ed25519SignWithDomain,
  ed25519VerifyWithDomain,
  utf8ToBytes,
} from '../crypto';
import { derivePeerId, deriveShortId, deriveTeamId } from './keys';
import {
  MemberRole,
  type DecodeCertResult,
  type MemberCert,
  type MemberRoleValue,
  type VerifyCertResult,
} from './types';

export const CERT_VERSION = 1;
export const CERT_FIXED_HEADER_SIZE = 107; // 1 + 32 + 32 + 32 + 1 + 4 + 4 + 1
export const CERT_SIGNATURE_SIZE = ED25519_SIG_SIZE; // 64
export const CERT_MIN_STRUCTURAL_SIZE = CERT_FIXED_HEADER_SIZE + CERT_SIGNATURE_SIZE; // 171
export const CERT_MAX_NAME_BYTES = 32;

function isMemberRole(value: number): value is MemberRoleValue {
  return (
    value === MemberRole.MEMBER || value === MemberRole.SUPERVISOR || value === MemberRole.ADMIN
  );
}

function hasDisallowedControlChar(str: string): boolean {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export interface IssueCertParams {
  teamId: Uint8Array;
  signingPub: Uint8Array;
  agreementPub: Uint8Array;
  role: MemberRoleValue;
  issuedAt: number;
  notAfter: number;
  name: string;
}

export function issueCert(params: IssueCertParams, rootPrivateKey: Uint8Array): Uint8Array {
  if (params.teamId.byteLength !== SHA256_SIZE) {
    throw new RangeError(`teamId must be ${SHA256_SIZE} bytes`);
  }
  if (params.signingPub.byteLength !== ED25519_KEY_SIZE) {
    throw new RangeError(`signingPub must be ${ED25519_KEY_SIZE} bytes`);
  }
  if (params.agreementPub.byteLength !== X25519_KEY_SIZE) {
    throw new RangeError(`agreementPub must be ${X25519_KEY_SIZE} bytes`);
  }
  if (!isMemberRole(params.role)) {
    throw new RangeError(`Invalid role: ${String(params.role)}`);
  }
  if (!Number.isInteger(params.issuedAt) || params.issuedAt < 0 || params.issuedAt > 0xffffffff) {
    throw new RangeError(`issuedAt must be u32, got ${params.issuedAt}`);
  }
  if (!Number.isInteger(params.notAfter) || params.notAfter < 0 || params.notAfter > 0xffffffff) {
    throw new RangeError(`notAfter must be u32, got ${params.notAfter}`);
  }
  if (hasDisallowedControlChar(params.name)) {
    throw new RangeError('Certificate name must not contain control characters');
  }

  const nameBytes = utf8ToBytes(params.name);
  if (nameBytes.byteLength < 1 || nameBytes.byteLength > CERT_MAX_NAME_BYTES) {
    throw new RangeError(
      `Certificate name UTF-8 length must be 1..${CERT_MAX_NAME_BYTES} bytes, got ${nameBytes.byteLength}`
    );
  }

  const prefixLen = CERT_FIXED_HEADER_SIZE + nameBytes.byteLength;
  const out = new Uint8Array(prefixLen + CERT_SIGNATURE_SIZE);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  view.setUint8(0, CERT_VERSION);
  out.set(params.teamId, 1);
  out.set(params.signingPub, 33);
  out.set(params.agreementPub, 65);
  view.setUint8(97, params.role);
  view.setUint32(98, params.issuedAt, false);
  view.setUint32(102, params.notAfter, false);
  view.setUint8(106, nameBytes.byteLength);
  out.set(nameBytes, 107);

  const signature = ed25519SignWithDomain(
    rootPrivateKey,
    DOMAIN_LABELS.CERT,
    out.subarray(0, prefixLen)
  );
  out.set(signature, prefixLen);
  return out;
}

/**
 * Structurally decodes a member certificate without verifying its signature or expiration.
 * Never throws on untrusted bytes.
 */
export function decodeCert(bytes: Uint8Array): DecodeCertResult {
  if (bytes.byteLength < CERT_MIN_STRUCTURAL_SIZE) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const nameLen = view.getUint8(106);
  const expectedLen = CERT_FIXED_HEADER_SIZE + nameLen + CERT_SIGNATURE_SIZE;
  if (bytes.byteLength !== expectedLen) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }

  const version = view.getUint8(0);
  if (version !== CERT_VERSION) {
    return { ok: false, reason: 'BAD_VERSION' };
  }

  const role = view.getUint8(97);
  if (!isMemberRole(role)) {
    return { ok: false, reason: 'BAD_ROLE' };
  }

  if (nameLen < 1 || nameLen > CERT_MAX_NAME_BYTES) {
    return { ok: false, reason: 'BAD_NAME' };
  }

  const nameBytes = bytes.subarray(107, 107 + nameLen);
  const name = bytesToUtf8Strict(nameBytes);
  if (name === null || hasDisallowedControlChar(name)) {
    return { ok: false, reason: 'BAD_NAME' };
  }

  const teamId = bytes.slice(1, 33);
  const signingPub = bytes.slice(33, 65);
  const agreementPub = bytes.slice(65, 97);
  const issuedAt = view.getUint32(98, false);
  const notAfter = view.getUint32(102, false);
  const signature = bytes.slice(CERT_FIXED_HEADER_SIZE + nameLen, expectedLen);
  const peerId = derivePeerId(signingPub);
  const senderShortId = deriveShortId(peerId);

  const cert: MemberCert = {
    version,
    teamId,
    signingPub,
    agreementPub,
    role,
    issuedAt,
    notAfter,
    name,
    peerId,
    senderShortId,
    signature,
  };

  return { ok: true, cert };
}

/**
 * Verifies a member certificate against `rootPublicKey` at `nowSec`.
 * Always verifies the Ed25519 signature over the EXACT received serialized bytes (never re-serialized).
 * Never throws on untrusted input.
 */
export function verifyCert(
  bytes: Uint8Array,
  rootPublicKey: Uint8Array,
  nowSec: number
): VerifyCertResult {
  if (rootPublicKey.byteLength !== ED25519_KEY_SIZE) {
    return { ok: false, reason: 'BAD_SIGNATURE' };
  }

  if (bytes.byteLength < CERT_MIN_STRUCTURAL_SIZE) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const nameLen = view.getUint8(106);
  const prefixLen = CERT_FIXED_HEADER_SIZE + nameLen;
  const expectedLen = prefixLen + CERT_SIGNATURE_SIZE;
  if (bytes.byteLength !== expectedLen) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }

  const version = view.getUint8(0);
  if (version !== CERT_VERSION) {
    return { ok: false, reason: 'BAD_VERSION' };
  }

  const expectedTeamId = deriveTeamId(rootPublicKey);
  const rawTeamId = bytes.subarray(1, 33);
  if (!constantTimeEqual(rawTeamId, expectedTeamId)) {
    return { ok: false, reason: 'TEAM_ID_MISMATCH' };
  }

  const role = view.getUint8(97);
  if (!isMemberRole(role)) {
    return { ok: false, reason: 'BAD_ROLE' };
  }

  if (nameLen < 1 || nameLen > CERT_MAX_NAME_BYTES) {
    return { ok: false, reason: 'BAD_NAME' };
  }

  const name = bytesToUtf8Strict(bytes.subarray(107, prefixLen));
  if (name === null || hasDisallowedControlChar(name)) {
    return { ok: false, reason: 'BAD_NAME' };
  }

  const signature = bytes.subarray(prefixLen, expectedLen);
  const sigOk = ed25519VerifyWithDomain(
    rootPublicKey,
    DOMAIN_LABELS.CERT,
    bytes.subarray(0, prefixLen),
    signature
  );
  if (!sigOk) {
    return { ok: false, reason: 'BAD_SIGNATURE' };
  }

  const issuedAt = view.getUint32(98, false);
  const notAfter = view.getUint32(102, false);
  if (notAfter !== 0 && nowSec >= notAfter) {
    return { ok: false, reason: 'EXPIRED' };
  }

  const signingPub = bytes.slice(33, 65);
  const peerId = derivePeerId(signingPub);
  const senderShortId = deriveShortId(peerId);

  return {
    ok: true,
    cert: {
      version,
      teamId: bytes.slice(1, 33),
      signingPub,
      agreementPub: bytes.slice(65, 97),
      role,
      issuedAt,
      notAfter,
      name,
      peerId,
      senderShortId,
      signature: bytes.slice(prefixLen, expectedLen),
    },
  };
}
