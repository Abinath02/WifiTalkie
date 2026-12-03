import {
  DOMAIN_LABELS,
  ED25519_KEY_SIZE,
  ED25519_SIG_SIZE,
  SHA256_SIZE,
  constantTimeEqual,
  ed25519SignWithDomain,
  ed25519VerifyWithDomain,
} from '../crypto';
import { createLogger } from '../logger';
import { bytesToHex } from '../protocol';
import { verifyCert } from './cert';
import { deriveTeamId } from './keys';
import type {
  CertErrorReason,
  DecodeRevocationResult,
  MemberCert,
  RevocationRecord,
  VerifyRevocationResult,
} from './types';

export const REVOCATION_VERSION = 1;
export const REVOCATION_PREFIX_SIZE = 73; // 1 + 32 + 32 + 4 + 4
export const REVOCATION_SIZE = REVOCATION_PREFIX_SIZE + ED25519_SIG_SIZE; // 137

const log = createLogger('core/identity');

export interface IssueRevocationParams {
  teamId: Uint8Array;
  revokedPeerId: Uint8Array;
  revSeq: number;
  issuedAt: number;
}

export function issueRevocation(
  params: IssueRevocationParams,
  rootPrivateKey: Uint8Array
): Uint8Array {
  if (params.teamId.byteLength !== SHA256_SIZE) {
    throw new RangeError(`teamId must be ${SHA256_SIZE} bytes`);
  }
  if (params.revokedPeerId.byteLength !== SHA256_SIZE) {
    throw new RangeError(`revokedPeerId must be ${SHA256_SIZE} bytes`);
  }
  if (!Number.isInteger(params.revSeq) || params.revSeq < 0 || params.revSeq > 0xffffffff) {
    throw new RangeError(`revSeq must be u32, got ${params.revSeq}`);
  }
  if (!Number.isInteger(params.issuedAt) || params.issuedAt < 0 || params.issuedAt > 0xffffffff) {
    throw new RangeError(`issuedAt must be u32, got ${params.issuedAt}`);
  }

  const out = new Uint8Array(REVOCATION_SIZE);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);

  view.setUint8(0, REVOCATION_VERSION);
  out.set(params.teamId, 1);
  out.set(params.revokedPeerId, 33);
  view.setUint32(65, params.revSeq, false);
  view.setUint32(69, params.issuedAt, false);

  const signature = ed25519SignWithDomain(
    rootPrivateKey,
    DOMAIN_LABELS.REVOKE,
    out.subarray(0, REVOCATION_PREFIX_SIZE)
  );
  out.set(signature, REVOCATION_PREFIX_SIZE);
  return out;
}

/**
 * Structurally decodes a revocation record without verifying its signature.
 * Never throws on untrusted bytes.
 */
export function decodeRevocation(bytes: Uint8Array): DecodeRevocationResult {
  if (bytes.byteLength !== REVOCATION_SIZE) {
    return { ok: false, reason: 'BAD_LENGTH' };
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint8(0);
  if (version !== REVOCATION_VERSION) {
    return { ok: false, reason: 'BAD_VERSION' };
  }

  return {
    ok: true,
    record: {
      version,
      teamId: bytes.slice(1, 33),
      revokedPeerId: bytes.slice(33, 65),
      revSeq: view.getUint32(65, false),
      issuedAt: view.getUint32(69, false),
      signature: bytes.slice(REVOCATION_PREFIX_SIZE, REVOCATION_SIZE),
    },
  };
}

/**
 * Verifies a revocation record against `rootPublicKey` over the exact serialized bytes.
 * Never throws on untrusted bytes.
 */
export function verifyRevocation(
  bytes: Uint8Array,
  rootPublicKey: Uint8Array
): VerifyRevocationResult {
  if (rootPublicKey.byteLength !== ED25519_KEY_SIZE) {
    return { ok: false, reason: 'BAD_SIGNATURE' };
  }

  const decoded = decodeRevocation(bytes);
  if (!decoded.ok) {
    return decoded;
  }

  const expectedTeamId = deriveTeamId(rootPublicKey);
  if (!constantTimeEqual(decoded.record.teamId, expectedTeamId)) {
    return { ok: false, reason: 'TEAM_ID_MISMATCH' };
  }

  const sigOk = ed25519VerifyWithDomain(
    rootPublicKey,
    DOMAIN_LABELS.REVOKE,
    bytes.subarray(0, REVOCATION_PREFIX_SIZE),
    bytes.subarray(REVOCATION_PREFIX_SIZE, REVOCATION_SIZE)
  );
  if (!sigOk) {
    return { ok: false, reason: 'BAD_SIGNATURE' };
  }

  return { ok: true, record: decoded.record };
}

export function isRevoked(
  peerId: Uint8Array,
  verifiedRecords: readonly RevocationRecord[]
): boolean {
  for (let i = 0; i < verifiedRecords.length; i += 1) {
    if (constantTimeEqual(peerId, verifiedRecords[i].revokedPeerId)) {
      return true;
    }
  }
  return false;
}

export type AdmitPeerResult =
  { ok: true; cert: MemberCert } | { ok: false; reason: CertErrorReason | 'REVOKED' };

/**
 * Authoritative peer table keyed by full 32-byte peerId with a secondary
 * senderShortId index that detects and logs shortId collisions.
 */
export class PeerTable {
  private readonly peersById = new Map<string, MemberCert>();
  private readonly peerIdsByShortId = new Map<string, string[]>();
  private readonly revocations: RevocationRecord[] = [];
  private readonly rootPublicKey: Uint8Array;

  public constructor(rootPublicKey: Uint8Array) {
    if (rootPublicKey.byteLength !== ED25519_KEY_SIZE) {
      throw new RangeError(`rootPublicKey must be ${ED25519_KEY_SIZE} bytes`);
    }
    this.rootPublicKey = rootPublicKey.slice();
  }

  public addRevocation(bytes: Uint8Array): VerifyRevocationResult {
    const res = verifyRevocation(bytes, this.rootPublicKey);
    if (!res.ok) {
      return res;
    }
    this.revocations.push(res.record);
    const revokedHex = bytesToHex(res.record.revokedPeerId);
    const existing = this.peersById.get(revokedHex);
    if (existing) {
      this.peersById.delete(revokedHex);
      const shortHex = bytesToHex(existing.senderShortId);
      const list = this.peerIdsByShortId.get(shortHex);
      if (list) {
        const filtered = list.filter((id) => id !== revokedHex);
        if (filtered.length === 0) {
          this.peerIdsByShortId.delete(shortHex);
        } else {
          this.peerIdsByShortId.set(shortHex, filtered);
        }
      }
    }
    return res;
  }

  public admitPeer(certBytes: Uint8Array, nowSec: number): AdmitPeerResult {
    const verified = verifyCert(certBytes, this.rootPublicKey, nowSec);
    if (!verified.ok) {
      return verified;
    }

    if (isRevoked(verified.cert.peerId, this.revocations)) {
      return { ok: false, reason: 'REVOKED' };
    }

    const peerIdHex = bytesToHex(verified.cert.peerId);
    const shortIdHex = bytesToHex(verified.cert.senderShortId);

    this.peersById.set(peerIdHex, verified.cert);
    const existingIds = this.peerIdsByShortId.get(shortIdHex) ?? [];
    if (!existingIds.includes(peerIdHex)) {
      if (existingIds.length > 0) {
        log.warn('Detected senderShortId collision between distinct peerIds', {
          shortIdHex,
          existingPeerIds: existingIds,
          newPeerId: peerIdHex,
        });
      }
      this.peerIdsByShortId.set(shortIdHex, [...existingIds, peerIdHex]);
    }

    return { ok: true, cert: verified.cert };
  }

  public getByPeerId(peerId: Uint8Array): MemberCert | null {
    return this.peersById.get(bytesToHex(peerId)) ?? null;
  }

  public findByShortId(shortId: Uint8Array): MemberCert[] {
    const ids = this.peerIdsByShortId.get(bytesToHex(shortId)) ?? [];
    const result: MemberCert[] = [];
    for (let i = 0; i < ids.length; i += 1) {
      const cert = this.peersById.get(ids[i]);
      if (cert) {
        result.push(cert);
      }
    }
    return result;
  }

  public getVerifiedRevocations(): readonly RevocationRecord[] {
    return this.revocations;
  }
}
