import type {
  CertErrorReason,
  MemberCert,
  RevocationErrorReason,
  RevocationRecord,
} from '../identity';

/**
 * Injected Ed25519 signature verifier interface so bulk ingestion and directory
 * tests can count exact cryptographic verification calls.
 */
export interface SignatureVerifier {
  verify(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean;
}

export interface DirectoryCertSummaryItem {
  peerId: Uint8Array;
  certHash: Uint8Array;
}

export interface DirectoryRevocationSummaryItem {
  revokedPeerId: Uint8Array;
  revSeq: number;
}

export interface DirectorySummary {
  certs: DirectoryCertSummaryItem[];
  revocations: DirectoryRevocationSummaryItem[];
}

export type AddCertResult =
  | {
      ok: true;
      status: 'ADDED' | 'REPLACED' | 'DUPLICATE';
      cert: MemberCert;
      certHash: Uint8Array;
    }
  | {
      ok: false;
      reason: CertErrorReason | 'REVOKED' | 'STALE';
    };

export type AddRevocationResult =
  | {
      ok: true;
      status: 'ADDED' | 'REPLACED' | 'DUPLICATE';
      record: RevocationRecord;
    }
  | {
      ok: false;
      reason: RevocationErrorReason | 'STALE';
    };

export interface LoadTrustedResult {
  certsLoaded: number;
  revocationsLoaded: number;
  skipped: number;
}
