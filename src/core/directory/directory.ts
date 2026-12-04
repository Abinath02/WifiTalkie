import {
  DOMAIN_LABELS,
  ED25519_KEY_SIZE,
  asciiToBytes,
  concatBytes,
  constantTimeEqual,
  ed25519Verify,
  hashSha256,
} from '../crypto';
import {
  CERT_FIXED_HEADER_SIZE,
  REVOCATION_PREFIX_SIZE,
  REVOCATION_SIZE,
  decodeCert,
  decodeRevocation,
  deriveTeamId,
  type MemberCert,
  type RevocationRecord,
} from '../identity';
import { createLogger, type Logger } from '../logger';
import { bytesToHex, compareBytes } from '../protocol';
import type {
  AddCertResult,
  AddRevocationResult,
  DirectoryCertSummaryItem,
  DirectoryRevocationSummaryItem,
  DirectorySummary,
  LoadTrustedResult,
  SignatureVerifier,
} from './types';

const CERT_DOMAIN_BYTES = asciiToBytes(DOMAIN_LABELS.CERT);
const REVOKE_DOMAIN_BYTES = asciiToBytes(DOMAIN_LABELS.REVOKE);
const MAX_FAILED_CACHE_SIZE = 1024;

export const DEFAULT_SIGNATURE_VERIFIER: SignatureVerifier = {
  verify(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean {
    return ed25519Verify(signature, message, publicKey);
  },
};

interface StoredCert {
  cert: MemberCert;
  certHash: Uint8Array;
  certHashHex: string;
  rawBytes: Uint8Array;
}

interface StoredRevocation {
  record: RevocationRecord;
  rawBytes: Uint8Array;
}

export interface MemberDirectoryOptions {
  verifier?: SignatureVerifier;
  logger?: Logger;
}

/**
 * In-memory member directory anchored to a pinned team root public key.
 *
 * Security & performance model:
 * - Each certificate received from the network is Ed25519-verified ONCE against
 *   `rootPub` (~45 ms on a Galaxy A16) and the verification outcome is cached by
 *   `certHash = SHA-256(certBytes)`.
 * - Objects loaded via `loadTrusted()` from local storage are trusted and NOT
 *   re-verified (assumption: local app storage is integrity-protected by the OS
 *   sandbox / persistence layer; a compromised local filesystem is out of scope).
 * - A newer cert for the same `peerId` replaces the stored one ONLY if `issuedAt`
 *   is strictly greater.
 * - A revocation ALWAYS wins over a cert regardless of arrival order.
 */
export class MemberDirectory {
  private readonly rootPub: Uint8Array;
  private readonly teamIdBytes: Uint8Array;
  private readonly verifier: SignatureVerifier;
  private readonly logger: Logger;

  private readonly certsByPeerHex = new Map<string, StoredCert>();
  private readonly revocationsByPeerHex = new Map<string, StoredRevocation>();
  /** Cache of certHashHex -> verified MemberCert (so repeated ingestion skips Ed25519). */
  private readonly verifiedCertCache = new Map<string, MemberCert>();
  /** Bounded cache of certHashHex whose Ed25519 signature failed (prevents repeated DoS checks). */
  private readonly failedCertCache = new Set<string>();

  public constructor(rootPub: Uint8Array, options?: MemberDirectoryOptions) {
    if (rootPub.byteLength !== ED25519_KEY_SIZE) {
      throw new RangeError(`rootPub must be ${ED25519_KEY_SIZE} bytes`);
    }
    this.rootPub = rootPub.slice();
    this.teamIdBytes = deriveTeamId(this.rootPub);
    this.verifier = options?.verifier ?? DEFAULT_SIGNATURE_VERIFIER;
    this.logger = options?.logger ?? createLogger('core/directory');
  }

  public get teamId(): Uint8Array {
    return this.teamIdBytes.slice();
  }

  public get rootPublicKey(): Uint8Array {
    return this.rootPub.slice();
  }

  private rememberFailedCert(certHashHex: string): void {
    if (this.failedCertCache.size >= MAX_FAILED_CACHE_SIZE) {
      const oldest = this.failedCertCache.values().next().value;
      if (oldest !== undefined) {
        this.failedCertCache.delete(oldest);
      }
    }
    this.failedCertCache.add(certHashHex);
  }

  /**
   * Verifies and ingests a serialized MemberCert against the pinned rootPub.
   * Never throws on untrusted bytes.
   */
  public addCert(bytes: Uint8Array, nowSec: number): AddCertResult {
    const decoded = decodeCert(bytes);
    if (!decoded.ok) {
      return decoded;
    }

    const cert = decoded.cert;
    if (!constantTimeEqual(cert.teamId, this.teamIdBytes)) {
      return { ok: false, reason: 'TEAM_ID_MISMATCH' };
    }

    const peerHex = bytesToHex(cert.peerId);
    if (this.revocationsByPeerHex.has(peerHex)) {
      return { ok: false, reason: 'REVOKED' };
    }

    const certHash = hashSha256(bytes);
    const certHashHex = bytesToHex(certHash);

    const existing = this.certsByPeerHex.get(peerHex);
    if (existing !== undefined) {
      if (existing.certHashHex === certHashHex) {
        if (existing.cert.notAfter !== 0 && nowSec >= existing.cert.notAfter) {
          return { ok: false, reason: 'EXPIRED' };
        }
        return {
          ok: true,
          status: 'DUPLICATE',
          cert: existing.cert,
          certHash: existing.certHash.slice(),
        };
      }
      if (cert.issuedAt <= existing.cert.issuedAt) {
        return { ok: false, reason: 'STALE' };
      }
    }

    if (this.failedCertCache.has(certHashHex)) {
      return { ok: false, reason: 'BAD_SIGNATURE' };
    }

    let verifiedCert = this.verifiedCertCache.get(certHashHex);
    if (verifiedCert === undefined) {
      const nameLen = bytes[106];
      const prefixLen = CERT_FIXED_HEADER_SIZE + nameLen;
      const signedInput = concatBytes(CERT_DOMAIN_BYTES, bytes.subarray(0, prefixLen));
      const signature = bytes.subarray(prefixLen, prefixLen + 64);
      const sigOk = this.verifier.verify(signature, signedInput, this.rootPub);
      if (!sigOk) {
        this.rememberFailedCert(certHashHex);
        return { ok: false, reason: 'BAD_SIGNATURE' };
      }
      verifiedCert = cert;
      this.verifiedCertCache.set(certHashHex, verifiedCert);
    }

    if (verifiedCert.notAfter !== 0 && nowSec >= verifiedCert.notAfter) {
      return { ok: false, reason: 'EXPIRED' };
    }

    const rawCopy = bytes.slice();
    this.certsByPeerHex.set(peerHex, {
      cert: verifiedCert,
      certHash,
      certHashHex,
      rawBytes: rawCopy,
    });

    const status = existing !== undefined ? 'REPLACED' : 'ADDED';
    this.logger.debug('Ingested member cert', {
      peerIdPrefix: peerHex.slice(0, 16),
      issuedAt: verifiedCert.issuedAt,
      status,
    });

    return {
      ok: true,
      status,
      cert: verifiedCert,
      certHash: certHash.slice(),
    };
  }

  /**
   * Verifies and ingests a serialized RevocationRecord against the pinned rootPub.
   * Always removes any existing cert for the revoked peer (revocation always wins).
   * Never throws on untrusted bytes.
   */
  public addRevocation(bytes: Uint8Array): AddRevocationResult {
    const decoded = decodeRevocation(bytes);
    if (!decoded.ok) {
      return decoded;
    }

    const record = decoded.record;
    if (!constantTimeEqual(record.teamId, this.teamIdBytes)) {
      return { ok: false, reason: 'TEAM_ID_MISMATCH' };
    }

    const peerHex = bytesToHex(record.revokedPeerId);
    const existing = this.revocationsByPeerHex.get(peerHex);
    if (existing !== undefined && constantTimeEqual(existing.rawBytes, bytes)) {
      return { ok: true, status: 'DUPLICATE', record: existing.record };
    }

    const signedInput = concatBytes(REVOKE_DOMAIN_BYTES, bytes.subarray(0, REVOCATION_PREFIX_SIZE));
    const signature = bytes.subarray(REVOCATION_PREFIX_SIZE, REVOCATION_SIZE);
    const sigOk = this.verifier.verify(signature, signedInput, this.rootPub);
    if (!sigOk) {
      return { ok: false, reason: 'BAD_SIGNATURE' };
    }

    if (existing !== undefined) {
      if (record.revSeq < existing.record.revSeq) {
        return { ok: false, reason: 'STALE' };
      }
      if (record.revSeq === existing.record.revSeq) {
        return { ok: true, status: 'DUPLICATE', record: existing.record };
      }
    }

    // Revocation always wins: remove any stored cert for this peer.
    this.certsByPeerHex.delete(peerHex);
    this.revocationsByPeerHex.set(peerHex, {
      record,
      rawBytes: bytes.slice(),
    });

    const status = existing !== undefined ? 'REPLACED' : 'ADDED';
    this.logger.info('Ingested member revocation', {
      revokedPeerPrefix: peerHex.slice(0, 16),
      revSeq: record.revSeq,
      status,
    });

    return { ok: true, status, record };
  }

  /**
   * Loads certs and revocations from trusted local storage WITHOUT re-verifying
   * Ed25519 signatures (avoids paying 45 ms per cert on app startup).
   * Revocations are applied first so revocation always wins.
   */
  public loadTrusted(
    certs: readonly Uint8Array[],
    revocations: readonly Uint8Array[]
  ): LoadTrustedResult {
    let revocationsLoaded = 0;
    let certsLoaded = 0;
    let skipped = 0;

    for (let i = 0; i < revocations.length; i += 1) {
      const raw = revocations[i];
      const decoded = decodeRevocation(raw);
      if (!decoded.ok || !constantTimeEqual(decoded.record.teamId, this.teamIdBytes)) {
        skipped += 1;
        continue;
      }
      const peerHex = bytesToHex(decoded.record.revokedPeerId);
      const existing = this.revocationsByPeerHex.get(peerHex);
      if (existing !== undefined && decoded.record.revSeq <= existing.record.revSeq) {
        skipped += 1;
        continue;
      }
      this.certsByPeerHex.delete(peerHex);
      this.revocationsByPeerHex.set(peerHex, {
        record: decoded.record,
        rawBytes: raw.slice(),
      });
      revocationsLoaded += 1;
    }

    for (let i = 0; i < certs.length; i += 1) {
      const raw = certs[i];
      const decoded = decodeCert(raw);
      if (!decoded.ok || !constantTimeEqual(decoded.cert.teamId, this.teamIdBytes)) {
        skipped += 1;
        continue;
      }
      const peerHex = bytesToHex(decoded.cert.peerId);
      if (this.revocationsByPeerHex.has(peerHex)) {
        skipped += 1;
        continue;
      }
      const existing = this.certsByPeerHex.get(peerHex);
      if (existing !== undefined && decoded.cert.issuedAt <= existing.cert.issuedAt) {
        skipped += 1;
        continue;
      }
      const certHash = hashSha256(raw);
      const certHashHex = bytesToHex(certHash);
      this.verifiedCertCache.set(certHashHex, decoded.cert);
      this.certsByPeerHex.set(peerHex, {
        cert: decoded.cert,
        certHash,
        certHashHex,
        rawBytes: raw.slice(),
      });
      certsLoaded += 1;
    }

    return { certsLoaded, revocationsLoaded, skipped };
  }

  public getCert(peerId: Uint8Array): MemberCert | null {
    const peerHex = bytesToHex(peerId);
    if (this.revocationsByPeerHex.has(peerHex)) {
      return null;
    }
    return this.certsByPeerHex.get(peerHex)?.cert ?? null;
  }

  public getCertBytes(peerId: Uint8Array): Uint8Array | null {
    const peerHex = bytesToHex(peerId);
    if (this.revocationsByPeerHex.has(peerHex)) {
      return null;
    }
    const stored = this.certsByPeerHex.get(peerHex);
    return stored !== undefined ? stored.rawBytes.slice() : null;
  }

  public getRevocation(peerId: Uint8Array): RevocationRecord | null {
    return this.revocationsByPeerHex.get(bytesToHex(peerId))?.record ?? null;
  }

  public getRevocationBytes(peerId: Uint8Array): Uint8Array | null {
    const stored = this.revocationsByPeerHex.get(bytesToHex(peerId));
    return stored !== undefined ? stored.rawBytes.slice() : null;
  }

  public isRevoked(peerId: Uint8Array): boolean {
    return this.revocationsByPeerHex.has(bytesToHex(peerId));
  }

  public listMembers(): MemberCert[] {
    const members: MemberCert[] = [];
    for (const [peerHex, stored] of this.certsByPeerHex.entries()) {
      if (!this.revocationsByPeerHex.has(peerHex)) {
        members.push(stored.cert);
      }
    }
    members.sort((a, b) => compareBytes(a.peerId, b.peerId));
    return members;
  }

  /**
   * Returns a deterministic sorted summary for sync:
   * - certs sorted bytewise by `peerId`
   * - revocations sorted bytewise by `revokedPeerId`
   */
  public summary(): DirectorySummary {
    const certs: DirectoryCertSummaryItem[] = [];
    for (const [peerHex, stored] of this.certsByPeerHex.entries()) {
      if (!this.revocationsByPeerHex.has(peerHex)) {
        certs.push({
          peerId: stored.cert.peerId.slice(),
          certHash: stored.certHash.slice(),
        });
      }
    }
    certs.sort((a, b) => compareBytes(a.peerId, b.peerId));

    const revocations: DirectoryRevocationSummaryItem[] = [];
    for (const stored of this.revocationsByPeerHex.values()) {
      revocations.push({
        revokedPeerId: stored.record.revokedPeerId.slice(),
        revSeq: stored.record.revSeq,
      });
    }
    revocations.sort((a, b) => compareBytes(a.revokedPeerId, b.revokedPeerId));

    return { certs, revocations };
  }
}
