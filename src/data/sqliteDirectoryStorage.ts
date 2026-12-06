import { hashSha256 } from '../core/crypto';
import type { MemberDirectory } from '../core/directory';
import type { MemberCert, RevocationRecord } from '../core/identity';
import { fromSqlBlob, toTightUint8Array, type SqlDatabase } from './sql';

interface RawRow extends Record<string, unknown> {
  raw: unknown;
}

interface IssuedAtRow extends Record<string, unknown> {
  issued_at: number;
}

interface RevSeqRow extends Record<string, unknown> {
  rev_seq: number;
}

export interface PersistedDirectoryData {
  certs: Uint8Array[];
  revocations: Uint8Array[];
}

/**
 * SQLite persistence for verified member certificates and revocations.
 *
 * Trust assumption (documented in docs/DATA.md & docs/THREAT_MODEL.md):
 * Only root-verified certs and revocations are written here, and the SQLite file
 * resides in app-private storage (Android `allowBackup="false"`). At startup,
 * `loadAll()` feeds directly into `MemberDirectory.loadTrusted()` without re-running
 * Ed25519 verification (~45 ms/cert on Galaxy A16).
 */
export class SqliteDirectoryStorage {
  private readonly db: SqlDatabase;

  public constructor(db: SqlDatabase) {
    this.db = db;
  }

  public async saveCert(cert: MemberCert, rawBytes: Uint8Array): Promise<boolean> {
    const peerBlob = toTightUint8Array(cert.peerId);
    const certHash = toTightUint8Array(hashSha256(rawBytes));
    const rawBlob = toTightUint8Array(rawBytes);

    return this.db.transaction(async (tx) => {
      const revoked = await tx.all<RevSeqRow>(
        'SELECT rev_seq FROM revocations WHERE revoked_peer_id = ?',
        [peerBlob]
      );
      if (revoked.length > 0) {
        return false;
      }

      const existing = await tx.all<IssuedAtRow>('SELECT issued_at FROM certs WHERE peer_id = ?', [
        peerBlob,
      ]);
      if (existing.length > 0 && cert.issuedAt <= Number(existing[0].issued_at)) {
        return false;
      }

      await tx.run(
        `INSERT INTO certs (peer_id, cert_hash, issued_at, raw)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(peer_id) DO UPDATE SET
           cert_hash = excluded.cert_hash,
           issued_at = excluded.issued_at,
           raw = excluded.raw`,
        [peerBlob, certHash, cert.issuedAt, rawBlob]
      );
      return true;
    });
  }

  public async saveRevocation(record: RevocationRecord, rawBytes: Uint8Array): Promise<boolean> {
    const peerBlob = toTightUint8Array(record.revokedPeerId);
    const rawBlob = toTightUint8Array(rawBytes);

    return this.db.transaction(async (tx) => {
      const existing = await tx.all<RevSeqRow>(
        'SELECT rev_seq FROM revocations WHERE revoked_peer_id = ?',
        [peerBlob]
      );
      if (existing.length > 0 && record.revSeq <= Number(existing[0].rev_seq)) {
        return false;
      }

      // Revocation always wins: remove any stored cert for this peer in the same transaction.
      await tx.run('DELETE FROM certs WHERE peer_id = ?', [peerBlob]);
      await tx.run(
        `INSERT INTO revocations (revoked_peer_id, rev_seq, issued_at, raw)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(revoked_peer_id) DO UPDATE SET
           rev_seq = excluded.rev_seq,
           issued_at = excluded.issued_at,
           raw = excluded.raw`,
        [peerBlob, record.revSeq, record.issuedAt, rawBlob]
      );
      return true;
    });
  }

  public async loadAll(): Promise<PersistedDirectoryData> {
    const revRows = await this.db.all<RawRow>(
      'SELECT raw FROM revocations ORDER BY revoked_peer_id ASC'
    );
    const certRows = await this.db.all<RawRow>('SELECT raw FROM certs ORDER BY peer_id ASC');
    return {
      revocations: revRows.map((r) => fromSqlBlob(r.raw, 'raw')),
      certs: certRows.map((r) => fromSqlBlob(r.raw, 'raw')),
    };
  }

  /**
   * Loads persisted revocations and certs into an in-memory `MemberDirectory` via `loadTrusted`.
   */
  public async hydrateDirectory(directory: MemberDirectory): Promise<void> {
    const { certs, revocations } = await this.loadAll();
    directory.loadTrusted(certs, revocations);
  }

  /**
   * Persists all currently verified certs and revocations from `directory` into SQLite.
   */
  public async persistFromDirectory(directory: MemberDirectory): Promise<void> {
    const summary = directory.summary();
    await this.db.transaction(async (tx) => {
      for (let i = 0; i < summary.revocations.length; i += 1) {
        const revItem = summary.revocations[i];
        const record = directory.getRevocation(revItem.revokedPeerId);
        const raw = directory.getRevocationBytes(revItem.revokedPeerId);
        if (record === null || raw === null) {
          continue;
        }
        const peerBlob = toTightUint8Array(record.revokedPeerId);
        const existing = await tx.all<RevSeqRow>(
          'SELECT rev_seq FROM revocations WHERE revoked_peer_id = ?',
          [peerBlob]
        );
        if (existing.length > 0 && record.revSeq <= Number(existing[0].rev_seq)) {
          continue;
        }
        await tx.run('DELETE FROM certs WHERE peer_id = ?', [peerBlob]);
        await tx.run(
          `INSERT INTO revocations (revoked_peer_id, rev_seq, issued_at, raw)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(revoked_peer_id) DO UPDATE SET
             rev_seq = excluded.rev_seq,
             issued_at = excluded.issued_at,
             raw = excluded.raw`,
          [peerBlob, record.revSeq, record.issuedAt, toTightUint8Array(raw)]
        );
      }

      for (let i = 0; i < summary.certs.length; i += 1) {
        const certItem = summary.certs[i];
        const cert = directory.getCert(certItem.peerId);
        const raw = directory.getCertBytes(certItem.peerId);
        if (cert === null || raw === null) {
          continue;
        }
        const peerBlob = toTightUint8Array(cert.peerId);
        const revoked = await tx.all<RevSeqRow>(
          'SELECT rev_seq FROM revocations WHERE revoked_peer_id = ?',
          [peerBlob]
        );
        if (revoked.length > 0) {
          continue;
        }
        const existing = await tx.all<IssuedAtRow>(
          'SELECT issued_at FROM certs WHERE peer_id = ?',
          [peerBlob]
        );
        if (existing.length > 0 && cert.issuedAt <= Number(existing[0].issued_at)) {
          continue;
        }
        await tx.run(
          `INSERT INTO certs (peer_id, cert_hash, issued_at, raw)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(peer_id) DO UPDATE SET
             cert_hash = excluded.cert_hash,
             issued_at = excluded.issued_at,
             raw = excluded.raw`,
          [peerBlob, toTightUint8Array(certItem.certHash), cert.issuedAt, toTightUint8Array(raw)]
        );
      }
    });
  }
}
