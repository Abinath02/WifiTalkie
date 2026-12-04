import {
  DOMAIN_LABELS,
  ED25519_KEY_SIZE,
  ED25519_SIG_SIZE,
  SHA256_SIZE,
  X25519_KEY_SIZE,
  asciiToBytes,
  base64UrlDecode,
  base64UrlEncode,
  bytesToUtf8Strict,
  constantTimeEqual,
  ed25519SignWithDomain,
  ed25519VerifyWithDomain,
  utf8ToBytes,
} from '../crypto';
import { bytesToHex } from '../protocol';
import { derivePeerId, deriveShortId, deriveTeamId } from './keys';
import type {
  DecodeInviteResult,
  DecodeInviteTextResult,
  DecodeJoinRequestResult,
  DecodeJoinRequestTextResult,
  DecodeWelcomeResult,
  DecodeWelcomeTextResult,
  DeviceIdentity,
  InspectJoinRequestResult,
  InspectJoinRequestTextResult,
} from './types';

export const JOIN_REQUEST_VERSION = 1;
export const JOIN_REQUEST_FIXED_HEADER_SIZE = 66; // 1 + 32 + 32 + 1
export const JOIN_REQUEST_SIGNATURE_SIZE = ED25519_SIG_SIZE; // 64
export const JOIN_REQUEST_MIN_STRUCTURAL_SIZE =
  JOIN_REQUEST_FIXED_HEADER_SIZE + JOIN_REQUEST_SIGNATURE_SIZE; // 130
export const JOIN_REQUEST_MAX_NAME_BYTES = 32;

export const TEAM_INVITE_VERSION = 1;
export const TEAM_INVITE_FIXED_HEADER_SIZE = 34; // 1 + 32 + 1
export const TEAM_INVITE_MAX_NAME_BYTES = 32;

export const WELCOME_MAGIC = 'WTW1';
const WELCOME_MAGIC_BYTES = asciiToBytes(WELCOME_MAGIC); // 57 54 57 31
export const WELCOME_MIN_SIZE = 7; // 4 magic + 2 certLen + 1 grantCount

export const JOIN_REQUEST_TEXT_PREFIX = 'WTREQ1:';
export const TEAM_INVITE_TEXT_PREFIX = 'WTINV1:';
export const WELCOME_TEXT_PREFIX = 'WTWEL1:';

const FINGERPRINT_BYTES = 12;

export function hasDisallowedControlChar(str: string): boolean {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * Validates and encodes a display/team name as strict UTF-8 (1..32 bytes, no control chars).
 * Returns null if invalid.
 */
export function encodeValidatedName(name: string, maxBytes = 32): Uint8Array | null {
  if (hasDisallowedControlChar(name)) {
    return null;
  }
  try {
    const bytes = utf8ToBytes(name);
    if (bytes.byteLength < 1 || bytes.byteLength > maxBytes) {
      return null;
    }
    return bytes;
  } catch {
    return null;
  }
}

/**
 * Formats the first 12 bytes of a 32-byte teamId as 6 space-separated groups of 4 uppercase hex chars.
 */
export function formatTeamFingerprint(teamId: Uint8Array): string {
  if (teamId.byteLength !== SHA256_SIZE) {
    throw new RangeError(`teamId must be ${SHA256_SIZE} bytes`);
  }
  const hex = bytesToHex(teamId.subarray(0, FINGERPRINT_BYTES)).toUpperCase();
  const groups: string[] = [];
  for (let i = 0; i < hex.length; i += 4) {
    groups.push(hex.slice(i, i + 4));
  }
  return groups.join(' ');
}

// ---------------------------------------------------------------------------
// JoinRequest
// ---------------------------------------------------------------------------

/**
 * Creates a proof-of-possession signed JoinRequest.
 * Layout: version(1) | signingPub(32) | agreementPub(32) | nameLen(1) | name(nameLen) | signature(64)
 */
export function encodeJoinRequest(identity: DeviceIdentity, name: string): Uint8Array {
  if (identity.signingPrivateKey.byteLength !== ED25519_KEY_SIZE) {
    throw new RangeError(`signingPrivateKey must be ${ED25519_KEY_SIZE} bytes`);
  }
  if (identity.signingPublicKey.byteLength !== ED25519_KEY_SIZE) {
    throw new RangeError(`signingPublicKey must be ${ED25519_KEY_SIZE} bytes`);
  }
  if (identity.agreementPublicKey.byteLength !== X25519_KEY_SIZE) {
    throw new RangeError(`agreementPublicKey must be ${X25519_KEY_SIZE} bytes`);
  }

  const nameBytes = encodeValidatedName(name, JOIN_REQUEST_MAX_NAME_BYTES);
  if (nameBytes === null) {
    throw new RangeError(
      `JoinRequest name must be 1..${JOIN_REQUEST_MAX_NAME_BYTES} valid UTF-8 bytes with no control chars`
    );
  }

  const prefixLen = JOIN_REQUEST_FIXED_HEADER_SIZE + nameBytes.byteLength;
  const out = new Uint8Array(prefixLen + JOIN_REQUEST_SIGNATURE_SIZE);
  out[0] = JOIN_REQUEST_VERSION;
  out.set(identity.signingPublicKey, 1);
  out.set(identity.agreementPublicKey, 33);
  out[65] = nameBytes.byteLength;
  out.set(nameBytes, 66);

  const signature = ed25519SignWithDomain(
    identity.signingPrivateKey,
    DOMAIN_LABELS.JOINREQ,
    out.subarray(0, prefixLen)
  );
  out.set(signature, prefixLen);
  return out;
}

/**
 * Decodes a JoinRequest and evaluates its Ed25519 proof-of-possession signature without rejecting
 * solely on bad signature (reports proofOfPossessionValid). Never throws.
 */
export function inspectJoinRequest(bytes: Uint8Array): InspectJoinRequestResult {
  if (bytes.byteLength < JOIN_REQUEST_MIN_STRUCTURAL_SIZE) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }

  const nameLen = bytes[65];
  const prefixLen = JOIN_REQUEST_FIXED_HEADER_SIZE + nameLen;
  const expectedLen = prefixLen + JOIN_REQUEST_SIGNATURE_SIZE;
  if (bytes.byteLength !== expectedLen) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }

  const version = bytes[0];
  if (version !== JOIN_REQUEST_VERSION) {
    return { ok: false, reason: 'BAD_VERSION' };
  }

  if (nameLen < 1 || nameLen > JOIN_REQUEST_MAX_NAME_BYTES) {
    return { ok: false, reason: 'BAD_NAME' };
  }

  const name = bytesToUtf8Strict(bytes.subarray(66, prefixLen));
  if (name === null || hasDisallowedControlChar(name)) {
    return { ok: false, reason: 'BAD_NAME' };
  }

  const signingPub = bytes.slice(1, 33);
  const agreementPub = bytes.slice(33, 65);
  const signature = bytes.slice(prefixLen, expectedLen);
  const proofOfPossessionValid = ed25519VerifyWithDomain(
    signingPub,
    DOMAIN_LABELS.JOINREQ,
    bytes.subarray(0, prefixLen),
    signature
  );

  const peerId = derivePeerId(signingPub);
  const senderShortId = deriveShortId(peerId);

  return {
    ok: true,
    request: {
      version,
      signingPub,
      agreementPub,
      name,
      peerId,
      senderShortId,
      signature,
      proofOfPossessionValid,
    },
  };
}

/**
 * Decodes and verifies a JoinRequest (including proof of possession).
 * Never throws on untrusted bytes.
 */
export function decodeJoinRequest(bytes: Uint8Array): DecodeJoinRequestResult {
  const inspected = inspectJoinRequest(bytes);
  if (!inspected.ok) {
    return inspected;
  }
  if (!inspected.request.proofOfPossessionValid) {
    return { ok: false, reason: 'BAD_SIGNATURE' };
  }
  const { version, signingPub, agreementPub, name, peerId, senderShortId, signature } =
    inspected.request;
  return {
    ok: true,
    request: {
      version,
      signingPub,
      agreementPub,
      name,
      peerId,
      senderShortId,
      signature,
    },
  };
}

// ---------------------------------------------------------------------------
// TeamInvite
// ---------------------------------------------------------------------------

/**
 * Encodes an unsigned TeamInvite trust anchor.
 * Layout: version(1) | rootPub(32) | nameLen(1) | teamName(nameLen)
 */
export function encodeInvite(rootPub: Uint8Array, teamName: string): Uint8Array {
  if (rootPub.byteLength !== ED25519_KEY_SIZE) {
    throw new RangeError(`rootPub must be ${ED25519_KEY_SIZE} bytes`);
  }
  const nameBytes = encodeValidatedName(teamName, TEAM_INVITE_MAX_NAME_BYTES);
  if (nameBytes === null) {
    throw new RangeError(
      `Team name must be 1..${TEAM_INVITE_MAX_NAME_BYTES} valid UTF-8 bytes with no control chars`
    );
  }

  const out = new Uint8Array(TEAM_INVITE_FIXED_HEADER_SIZE + nameBytes.byteLength);
  out[0] = TEAM_INVITE_VERSION;
  out.set(rootPub, 1);
  out[33] = nameBytes.byteLength;
  out.set(nameBytes, 34);
  return out;
}

/**
 * Decodes a TeamInvite. Never throws on untrusted bytes.
 */
export function decodeInvite(bytes: Uint8Array): DecodeInviteResult {
  if (bytes.byteLength < TEAM_INVITE_FIXED_HEADER_SIZE) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }

  const nameLen = bytes[33];
  const expectedLen = TEAM_INVITE_FIXED_HEADER_SIZE + nameLen;
  if (bytes.byteLength !== expectedLen) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }

  const version = bytes[0];
  if (version !== TEAM_INVITE_VERSION) {
    return { ok: false, reason: 'BAD_VERSION' };
  }

  if (nameLen < 1 || nameLen > TEAM_INVITE_MAX_NAME_BYTES) {
    return { ok: false, reason: 'BAD_NAME' };
  }

  const teamName = bytesToUtf8Strict(bytes.subarray(34, expectedLen));
  if (teamName === null || hasDisallowedControlChar(teamName)) {
    return { ok: false, reason: 'BAD_NAME' };
  }

  const rootPub = bytes.slice(1, 33);
  const teamId = deriveTeamId(rootPub);
  const fingerprint = formatTeamFingerprint(teamId);

  return {
    ok: true,
    invite: {
      version,
      rootPub,
      teamId,
      fingerprint,
      teamName,
    },
  };
}

// ---------------------------------------------------------------------------
// WelcomeBundle
// ---------------------------------------------------------------------------

/**
 * Encodes a WelcomeBundle containing a serialized MemberCert and 0..255 serialized KeyGrants.
 * Layout: magic("WTW1") | certLen(u16) | cert | grantCount(u8) | repeated { grantLen(u16) | grant }
 */
export function encodeWelcome(certBytes: Uint8Array, grants: readonly Uint8Array[]): Uint8Array {
  if (certBytes.byteLength > 0xffff) {
    throw new RangeError(`certBytes exceeds u16 length: ${certBytes.byteLength}`);
  }
  if (grants.length > 0xff) {
    throw new RangeError(`grantCount exceeds u8 max (255): ${grants.length}`);
  }

  let totalLen = WELCOME_MIN_SIZE + certBytes.byteLength;
  for (let i = 0; i < grants.length; i += 1) {
    if (grants[i].byteLength > 0xffff) {
      throw new RangeError(`grant[${i}] exceeds u16 length: ${grants[i].byteLength}`);
    }
    totalLen += 2 + grants[i].byteLength;
  }

  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  out.set(WELCOME_MAGIC_BYTES, 0);
  view.setUint16(4, certBytes.byteLength, false);
  out.set(certBytes, 6);

  let cursor = 6 + certBytes.byteLength;
  view.setUint8(cursor, grants.length);
  cursor += 1;

  for (let i = 0; i < grants.length; i += 1) {
    const grant = grants[i];
    view.setUint16(cursor, grant.byteLength, false);
    cursor += 2;
    out.set(grant, cursor);
    cursor += grant.byteLength;
  }

  return out;
}

/**
 * Decodes a WelcomeBundle strictly validating magic, all field lengths, and zero trailing bytes.
 * Never throws on untrusted bytes.
 */
export function decodeWelcome(bytes: Uint8Array): DecodeWelcomeResult {
  if (bytes.byteLength < WELCOME_MIN_SIZE) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }

  if (!constantTimeEqual(bytes.subarray(0, 4), WELCOME_MAGIC_BYTES)) {
    return { ok: false, reason: 'BAD_MAGIC' };
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const certLen = view.getUint16(4, false);
  if (6 + certLen + 1 > bytes.byteLength) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }

  const certBytes = bytes.slice(6, 6 + certLen);
  let cursor = 6 + certLen;

  const grantCount = view.getUint8(cursor);
  cursor += 1;

  const grants: Uint8Array[] = [];
  for (let i = 0; i < grantCount; i += 1) {
    if (cursor + 2 > bytes.byteLength) {
      return { ok: false, reason: 'BAD_LENGTH' };
    }
    const grantLen = view.getUint16(cursor, false);
    cursor += 2;
    if (cursor + grantLen > bytes.byteLength) {
      return { ok: false, reason: 'BAD_LENGTH' };
    }
    grants.push(bytes.slice(cursor, cursor + grantLen));
    cursor += grantLen;
  }

  if (cursor !== bytes.byteLength) {
    return { ok: false, reason: 'TRAILING_BYTES' };
  }

  return {
    ok: true,
    bundle: {
      certBytes,
      grants,
    },
  };
}

// ---------------------------------------------------------------------------
// Text Transport Codecs (WTREQ1: / WTINV1: / WTWEL1:)
// ---------------------------------------------------------------------------

function decodePrefixedBase64Url(
  text: string,
  prefix: string
): { ok: true; bytes: Uint8Array } | { ok: false; reason: 'BAD_PREFIX' | 'BAD_BASE64' } {
  const trimmed = text.trim();
  if (!trimmed.startsWith(prefix)) {
    return { ok: false, reason: 'BAD_PREFIX' };
  }
  const encoded = trimmed.slice(prefix.length);
  if (encoded.length === 0) {
    return { ok: false, reason: 'BAD_BASE64' };
  }
  const decoded = base64UrlDecode(encoded);
  if (decoded === null) {
    return { ok: false, reason: 'BAD_BASE64' };
  }
  return { ok: true, bytes: decoded };
}

export function encodeJoinRequestText(bytes: Uint8Array): string {
  return `${JOIN_REQUEST_TEXT_PREFIX}${base64UrlEncode(bytes)}`;
}

export function decodeJoinRequestText(text: string): DecodeJoinRequestTextResult {
  const raw = decodePrefixedBase64Url(text, JOIN_REQUEST_TEXT_PREFIX);
  if (!raw.ok) {
    return raw;
  }
  return decodeJoinRequest(raw.bytes);
}

export function inspectJoinRequestText(text: string): InspectJoinRequestTextResult {
  const raw = decodePrefixedBase64Url(text, JOIN_REQUEST_TEXT_PREFIX);
  if (!raw.ok) {
    return raw;
  }
  return inspectJoinRequest(raw.bytes);
}

export function encodeInviteText(bytes: Uint8Array): string {
  return `${TEAM_INVITE_TEXT_PREFIX}${base64UrlEncode(bytes)}`;
}

export function decodeInviteText(text: string): DecodeInviteTextResult {
  const raw = decodePrefixedBase64Url(text, TEAM_INVITE_TEXT_PREFIX);
  if (!raw.ok) {
    return raw;
  }
  return decodeInvite(raw.bytes);
}

export function encodeWelcomeText(bytes: Uint8Array): string {
  return `${WELCOME_TEXT_PREFIX}${base64UrlEncode(bytes)}`;
}

export function decodeWelcomeText(text: string): DecodeWelcomeTextResult {
  const raw = decodePrefixedBase64Url(text, WELCOME_TEXT_PREFIX);
  if (!raw.ok) {
    return raw;
  }
  return decodeWelcome(raw.bytes);
}
