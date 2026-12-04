import { constantTimeEqual } from '../crypto';
import {
  DEFAULT_SIGNATURE_VERIFIER,
  type MemberDirectory,
  type SignatureVerifier,
} from '../directory';
import { createLogger, type Logger } from '../logger';
import { bytesToHex, compareBytes } from '../protocol';
import { verifyEntrySignature } from './entry';
import type {
  EquivocationConflict,
  IngestBatchResult,
  LocalRooms,
  LogEntry,
  LogStore,
  RunIngestOutcome,
} from './types';

export interface LogIngestorDeps {
  localRooms: LocalRooms;
  directory: MemberDirectory;
  store: LogStore;
  verifier?: SignatureVerifier;
  logger?: Logger;
}

interface StreamGroup {
  roomId: number;
  author: Uint8Array;
  authorHex: string;
  entries: LogEntry[];
}

/**
 * Chain-based entry ingestor.
 *
 * Groups incoming entries into maximal contiguous-seq runs per `(roomId, author)` stream
 * and verifies ONLY the Ed25519 signature of the last entry in each run (which commits to
 * every earlier entry in the run through SHA-256 `prevHash` links).
 */
export class LogIngestor {
  private readonly localRooms: LocalRooms;
  private readonly directory: MemberDirectory;
  private readonly store: LogStore;
  private readonly verifier: SignatureVerifier;
  private readonly logger: Logger;

  public constructor(deps: LogIngestorDeps) {
    this.localRooms = deps.localRooms;
    this.directory = deps.directory;
    this.store = deps.store;
    this.verifier = deps.verifier ?? DEFAULT_SIGNATURE_VERIFIER;
    this.logger = deps.logger ?? createLogger('core/log');
  }

  public async ingestRun(entries: readonly LogEntry[]): Promise<IngestBatchResult> {
    if (entries.length === 0) {
      return { runs: [], totalStored: 0, conflicts: [], needsCertPeers: [] };
    }

    // 1. Group entries by stream (roomId, author).
    const groupMap = new Map<string, StreamGroup>();
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      const authorHex = bytesToHex(entry.authorPeerId);
      const key = `${entry.roomId}:${authorHex}`;
      let group = groupMap.get(key);
      if (group === undefined) {
        group = {
          roomId: entry.roomId,
          author: entry.authorPeerId.slice(),
          authorHex,
          entries: [],
        };
        groupMap.set(key, group);
      }
      group.entries.push(entry);
    }

    // Deterministic stream order: (roomId, author) ascending.
    const groups = Array.from(groupMap.values());
    groups.sort((a, b) => {
      if (a.roomId !== b.roomId) {
        return a.roomId < b.roomId ? -1 : 1;
      }
      return compareBytes(a.author, b.author);
    });

    const runs: RunIngestOutcome[] = [];
    const conflicts: EquivocationConflict[] = [];
    const needsCertByHex = new Map<string, Uint8Array>();
    let totalStored = 0;

    for (let g = 0; g < groups.length; g += 1) {
      const group = groups[g];
      // Stable sort by seq ascending (preserve input order for same seq so first entry wins).
      const sorted = group.entries
        .map((entry, idx) => ({ entry, idx }))
        .sort((a, b) => (a.entry.seq !== b.entry.seq ? a.entry.seq - b.entry.seq : a.idx - b.idx))
        .map((item) => item.entry);

      // Deduplicate identical (seq, entryHash); hold conflicting same-seq entries as separate runs.
      const primary: LogEntry[] = [];
      const conflictingExtras: LogEntry[] = [];
      for (let i = 0; i < sorted.length; i += 1) {
        const current = sorted[i];
        const prev = primary.length > 0 ? primary[primary.length - 1] : undefined;
        if (prev !== undefined && prev.seq === current.seq) {
          if (constantTimeEqual(prev.entryHash, current.entryHash)) {
            continue; // exact duplicate within batch
          }
          conflictingExtras.push(current);
          continue;
        }
        primary.push(current);
      }

      // Split primary into maximal contiguous-seq runs (seq + 1).
      const candidateRuns: LogEntry[][] = [];
      let currentRun: LogEntry[] = [];
      for (let i = 0; i < primary.length; i += 1) {
        const entry = primary[i];
        if (currentRun.length === 0 || entry.seq === currentRun[currentRun.length - 1].seq + 1) {
          currentRun.push(entry);
        } else {
          candidateRuns.push(currentRun);
          currentRun = [entry];
        }
      }
      if (currentRun.length > 0) {
        candidateRuns.push(currentRun);
      }

      // Any conflicting extra entries at the same seq are ingested afterwards as 1-entry runs.
      for (let i = 0; i < conflictingExtras.length; i += 1) {
        candidateRuns.push([conflictingExtras[i]]);
      }

      for (let r = 0; r < candidateRuns.length; r += 1) {
        const outcome = await this.ingestSingleRun(group.roomId, group.author, candidateRuns[r]);
        runs.push(outcome);
        totalStored += outcome.storedCount;
        if (outcome.conflict !== undefined) {
          conflicts.push(outcome.conflict);
        }
        if (outcome.status === 'NEEDS_CERT' && !needsCertByHex.has(group.authorHex)) {
          needsCertByHex.set(group.authorHex, group.author.slice());
        }
      }
    }

    return {
      runs,
      totalStored,
      conflicts,
      needsCertPeers: Array.from(needsCertByHex.values()),
    };
  }

  private async ingestSingleRun(
    roomId: number,
    author: Uint8Array,
    run: readonly LogEntry[]
  ): Promise<RunIngestOutcome> {
    const first = run[0];
    const last = run[run.length - 1];
    const baseOutcome = {
      roomId,
      author: author.slice(),
      fromSeq: first.seq,
      toSeq: last.seq,
      count: run.length,
      storedCount: 0,
    };

    // 1. Room must be held in this device's keyring.
    if (!this.localRooms.has(roomId)) {
      return { ...baseOutcome, status: 'ROOM_UNKNOWN' };
    }

    // 2. Verify all internal hash links within the contiguous run (cheap SHA-256 comparison).
    for (let i = 1; i < run.length; i += 1) {
      if (!constantTimeEqual(run[i].prevHash, run[i - 1].entryHash)) {
        return { ...baseOutcome, status: 'BROKEN_LINK' };
      }
    }

    // 3. Compare against already-stored entries at matching seqs.
    const toStore: LogEntry[] = [];
    let firstConflict: { seq: number; hashA: Uint8Array; hashB: Uint8Array } | null = null;
    for (let i = 0; i < run.length; i += 1) {
      const entry = run[i];
      const existing = await this.store.getEntry(roomId, author, entry.seq);
      if (existing !== null) {
        if (!constantTimeEqual(existing.entryHash, entry.entryHash)) {
          if (firstConflict === null) {
            firstConflict = {
              seq: entry.seq,
              hashA: existing.entryHash.slice(),
              hashB: entry.entryHash.slice(),
            };
          }
        }
      } else {
        toStore.push(entry);
      }
    }

    // If every entry in the run is already stored with identical hashes, skip crypto work.
    if (toStore.length === 0 && firstConflict === null) {
      return { ...baseOutcome, status: 'DUPLICATE' };
    }

    // 4. Revoked author: reject any entry that is not already stored (v1 has no last-valid-seq cutoff).
    if (this.directory.isRevoked(author)) {
      return { ...baseOutcome, status: 'REVOKED' };
    }

    // 5. Author certificate must be present (verified, non-revoked) in the directory.
    const cert = this.directory.getCert(author);
    if (cert === null) {
      return { ...baseOutcome, status: 'NEEDS_CERT' };
    }

    // 6. Verify ONLY the last entry's Ed25519 signature (commits to the entire run via prevHash).
    const sigValid = verifyEntrySignature(last, cert.signingPub, this.verifier);
    if (!sigValid) {
      return { ...baseOutcome, status: 'BAD_SIGNATURE' };
    }

    // 7. Record equivocation ONLY after the conflicting run's signature verified.
    if (firstConflict !== null) {
      const conflict: EquivocationConflict = {
        roomId,
        author: author.slice(),
        seq: firstConflict.seq,
        hashA: firstConflict.hashA,
        hashB: firstConflict.hashB,
      };
      await this.store.addConflict(conflict);
      this.logger.warn('Detected author equivocation', {
        roomId,
        authorPrefix: bytesToHex(author).slice(0, 16),
        seq: conflict.seq,
      });
      return { ...baseOutcome, status: 'CONFLICT', conflict };
    }

    // 8. Check backward hash link to already stored (first.seq - 1), if present.
    if (first.seq > 1) {
      const storedPrev = await this.store.getEntry(roomId, author, first.seq - 1);
      if (storedPrev !== null && !constantTimeEqual(first.prevHash, storedPrev.entryHash)) {
        return { ...baseOutcome, status: 'BROKEN_LINK' };
      }
    }

    // 9. Check forward hash link to already stored (last.seq + 1), if present.
    const storedNext = await this.store.getEntry(roomId, author, last.seq + 1);
    if (storedNext !== null && !constantTimeEqual(storedNext.prevHash, last.entryHash)) {
      return { ...baseOutcome, status: 'BROKEN_LINK' };
    }

    // 10. Atomically store all new entries of this run.
    const putRes = await this.store.putEntries(toStore);
    if (!putRes.ok) {
      // Defensive fallback in case of concurrent conflicting write.
      const conflict: EquivocationConflict = {
        roomId: putRes.roomId,
        author: putRes.author,
        seq: putRes.seq,
        hashA: putRes.existingHash,
        hashB: putRes.incomingHash,
      };
      await this.store.addConflict(conflict);
      return { ...baseOutcome, status: 'CONFLICT', conflict };
    }

    return {
      ...baseOutcome,
      storedCount: putRes.storedCount,
      status: 'ACCEPTED',
    };
  }
}
