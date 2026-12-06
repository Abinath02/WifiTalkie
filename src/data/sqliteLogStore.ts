import { constantTimeEqual } from '../core/crypto';
import {
  ZERO_HASH,
  decodeEntry,
  entryToTimelineKey,
  type EquivocationConflict,
  type LogEntry,
  type LogStore,
  type PutEntriesResult,
  type StreamHead,
  type TimelineOptions,
  type TimelinePage,
} from '../core/log';
import { bytesToHex } from '../core/protocol';
import { fromSqlBlob, toTightUint8Array, type SqlDatabase } from './sql';

interface RawRow extends Record<string, unknown> {
  raw: unknown;
}

interface SeqHashRow extends Record<string, unknown> {
  seq: number;
  entry_hash: unknown;
}

interface StreamRow extends Record<string, unknown> {
  room_id: number;
  author: unknown;
  head: number;
  head_hash: unknown;
  max_seq: number;
}

interface ConflictRow extends Record<string, unknown> {
  room_id: number;
  author: unknown;
  seq: number;
  hash_a: unknown;
  hash_b: unknown;
}

function decodeStoredEntry(rawValue: unknown): LogEntry {
  const raw = fromSqlBlob(rawValue, 'raw');
  const decoded = decodeEntry(raw);
  if (!decoded.ok) {
    throw new Error(`Corrupted entry blob in SQLite (${decoded.reason})`);
  }
  return decoded.entry;
}

/**
 * SQLite-backed implementation of `LogStore`.
 * Preserves the exact observable semantics of `InMemoryStore`:
 * - Atomic `putEntries` updating `entries` and `streams` in one transaction
 * - Contiguous `head` advancement through gap-filling inserts
 * - Keyset-paginated `timeline` ordered descending by `(claimedAt, authorPeerId, seq)`
 * - Persistent first-seen equivocation conflicts
 */
export class SqliteLogStore implements LogStore {
  private readonly db: SqlDatabase;

  public constructor(db: SqlDatabase) {
    this.db = db;
  }

  public async putEntries(batch: readonly LogEntry[]): Promise<PutEntriesResult> {
    if (batch.length === 0) {
      return { ok: true, storedCount: 0, skippedCount: 0 };
    }

    // Group and check batch-internal conflicts/duplicates before touching SQLite.
    interface StreamBatch {
      roomId: number;
      author: Uint8Array;
      minSeq: number;
      maxSeq: number;
      bySeq: Map<number, LogEntry>;
    }
    const streamBatches = new Map<string, StreamBatch>();
    let batchDupCount = 0;

    for (let i = 0; i < batch.length; i += 1) {
      const entry = batch[i];
      const sKey = `${entry.roomId}:${bytesToHex(entry.authorPeerId)}`;
      let sb = streamBatches.get(sKey);
      if (sb === undefined) {
        sb = {
          roomId: entry.roomId,
          author: entry.authorPeerId.slice(),
          minSeq: entry.seq,
          maxSeq: entry.seq,
          bySeq: new Map<number, LogEntry>(),
        };
        streamBatches.set(sKey, sb);
      }
      const prevInBatch = sb.bySeq.get(entry.seq);
      if (prevInBatch !== undefined) {
        if (!constantTimeEqual(prevInBatch.entryHash, entry.entryHash)) {
          return {
            ok: false,
            reason: 'CONFLICTING_ENTRY',
            roomId: entry.roomId,
            author: entry.authorPeerId.slice(),
            seq: entry.seq,
            existingHash: prevInBatch.entryHash.slice(),
            incomingHash: entry.entryHash.slice(),
          };
        }
        batchDupCount += 1;
        continue;
      }
      sb.bySeq.set(entry.seq, entry);
      if (entry.seq < sb.minSeq) {
        sb.minSeq = entry.seq;
      }
      if (entry.seq > sb.maxSeq) {
        sb.maxSeq = entry.seq;
      }
    }

    return this.db.transaction<PutEntriesResult>(async (tx) => {
      const toInsertByStream: { sb: StreamBatch; entries: LogEntry[] }[] = [];
      let skippedCount = batchDupCount;

      // Phase 1: check every candidate against existing rows inside the transaction.
      for (const sb of streamBatches.values()) {
        const authorBlob = toTightUint8Array(sb.author);
        const existingRows = await tx.all<SeqHashRow>(
          'SELECT seq, entry_hash FROM entries WHERE room_id = ? AND author = ? AND seq >= ? AND seq <= ?',
          [sb.roomId, authorBlob, sb.minSeq, sb.maxSeq]
        );
        const existingHashes = new Map<number, Uint8Array>();
        for (let i = 0; i < existingRows.length; i += 1) {
          existingHashes.set(
            Number(existingRows[i].seq),
            fromSqlBlob(existingRows[i].entry_hash, 'entry_hash')
          );
        }

        const toInsert: LogEntry[] = [];
        for (const entry of sb.bySeq.values()) {
          const existingHash = existingHashes.get(entry.seq);
          if (existingHash !== undefined) {
            if (!constantTimeEqual(existingHash, entry.entryHash)) {
              return {
                ok: false,
                reason: 'CONFLICTING_ENTRY',
                roomId: entry.roomId,
                author: entry.authorPeerId.slice(),
                seq: entry.seq,
                existingHash: existingHash.slice(),
                incomingHash: entry.entryHash.slice(),
              };
            }
            skippedCount += 1;
            continue;
          }
          toInsert.push(entry);
        }

        if (toInsert.length > 0) {
          toInsert.sort((a, b) => a.seq - b.seq);
          toInsertByStream.push({ sb, entries: toInsert });
        }
      }

      if (toInsertByStream.length === 0) {
        return { ok: true, storedCount: 0, skippedCount };
      }

      // Phase 2: insert all new entries and update materialized `streams` rows atomically.
      let storedCount = 0;
      for (let s = 0; s < toInsertByStream.length; s += 1) {
        const { sb, entries } = toInsertByStream[s];
        const authorBlob = toTightUint8Array(sb.author);

        for (let i = 0; i < entries.length; i += 1) {
          const entry = entries[i];
          await tx.run(
            `INSERT INTO entries
              (room_id, author, seq, entry_hash, prev_hash, claimed_at, kind, payload, raw)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              entry.roomId,
              authorBlob,
              entry.seq,
              toTightUint8Array(entry.entryHash),
              toTightUint8Array(entry.prevHash),
              entry.claimedAt,
              entry.kind,
              toTightUint8Array(entry.payload),
              toTightUint8Array(entry.rawBytes),
            ]
          );
          storedCount += 1;
        }

        const streamRows = await tx.all<StreamRow>(
          'SELECT room_id, author, head, head_hash, max_seq FROM streams WHERE room_id = ? AND author = ?',
          [sb.roomId, authorBlob]
        );

        let head = streamRows.length > 0 ? Number(streamRows[0].head) : 0;
        let headHash =
          streamRows.length > 0
            ? fromSqlBlob(streamRows[0].head_hash, 'head_hash')
            : ZERO_HASH.slice();
        const prevMaxSeq = streamRows.length > 0 ? Number(streamRows[0].max_seq) : 0;
        const maxInsertedSeq = entries[entries.length - 1].seq;
        const newMaxSeq = maxInsertedSeq > prevMaxSeq ? maxInsertedSeq : prevMaxSeq;

        // Advance contiguous head through any newly connected/gap-filled entries.
        const minInsertedSeq = entries[0].seq;
        if (minInsertedSeq <= head + 1) {
          const tailRows = await tx.all<SeqHashRow>(
            'SELECT seq, entry_hash FROM entries WHERE room_id = ? AND author = ? AND seq > ? ORDER BY seq ASC',
            [sb.roomId, authorBlob, head]
          );
          for (let i = 0; i < tailRows.length; i += 1) {
            const seq = Number(tailRows[i].seq);
            if (seq !== head + 1) {
              break;
            }
            head = seq;
            headHash = fromSqlBlob(tailRows[i].entry_hash, 'entry_hash');
          }
        }

        await tx.run(
          `INSERT INTO streams (room_id, author, head, head_hash, max_seq)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(room_id, author) DO UPDATE SET
             head = excluded.head,
             head_hash = excluded.head_hash,
             max_seq = excluded.max_seq`,
          [sb.roomId, authorBlob, head, toTightUint8Array(headHash), newMaxSeq]
        );
      }

      return { ok: true, storedCount, skippedCount };
    });
  }

  public async getEntry(roomId: number, author: Uint8Array, seq: number): Promise<LogEntry | null> {
    const rows = await this.db.all<RawRow>(
      'SELECT raw FROM entries WHERE room_id = ? AND author = ? AND seq = ?',
      [roomId, toTightUint8Array(author), seq]
    );
    if (rows.length === 0) {
      return null;
    }
    return decodeStoredEntry(rows[0].raw);
  }

  public async getRange(
    roomId: number,
    author: Uint8Array,
    fromSeq: number,
    limit: number
  ): Promise<LogEntry[]> {
    if (limit <= 0) {
      return [];
    }
    const startSeq = fromSeq < 1 ? 1 : fromSeq;
    const rows = await this.db.all<RawRow>(
      'SELECT raw FROM entries WHERE room_id = ? AND author = ? AND seq >= ? ORDER BY seq ASC LIMIT ?',
      [roomId, toTightUint8Array(author), startSeq, limit]
    );
    const out: LogEntry[] = new Array(rows.length);
    for (let i = 0; i < rows.length; i += 1) {
      out[i] = decodeStoredEntry(rows[i].raw);
    }
    return out;
  }

  public async getStreams(): Promise<StreamHead[]> {
    const rows = await this.db.all<StreamRow>(
      'SELECT room_id, author, head, head_hash, max_seq FROM streams ORDER BY room_id ASC, author ASC'
    );
    return rows.map((row) => ({
      roomId: Number(row.room_id),
      author: fromSqlBlob(row.author, 'author'),
      head: Number(row.head),
      headHash: fromSqlBlob(row.head_hash, 'head_hash'),
      maxSeq: Number(row.max_seq),
    }));
  }

  public async getHead(roomId: number, author: Uint8Array): Promise<StreamHead | null> {
    const rows = await this.db.all<StreamRow>(
      'SELECT room_id, author, head, head_hash, max_seq FROM streams WHERE room_id = ? AND author = ?',
      [roomId, toTightUint8Array(author)]
    );
    if (rows.length === 0) {
      return null;
    }
    const row = rows[0];
    return {
      roomId: Number(row.room_id),
      author: fromSqlBlob(row.author, 'author'),
      head: Number(row.head),
      headHash: fromSqlBlob(row.head_hash, 'head_hash'),
      maxSeq: Number(row.max_seq),
    };
  }

  public async timeline(roomId: number, options: TimelineOptions): Promise<TimelinePage> {
    const limit = options.limit;
    if (limit <= 0) {
      return { entries: [], nextBeforeKey: null };
    }

    const fetchLimit = limit + 1;
    let rows: RawRow[];
    if (options.beforeKey !== undefined) {
      rows = await this.db.all<RawRow>(
        `SELECT raw FROM entries
         WHERE room_id = ? AND (claimed_at, author, seq) < (?, ?, ?)
         ORDER BY claimed_at DESC, author DESC, seq DESC
         LIMIT ?`,
        [
          roomId,
          options.beforeKey.claimedAt,
          toTightUint8Array(options.beforeKey.authorPeerId),
          options.beforeKey.seq,
          fetchLimit,
        ]
      );
    } else {
      rows = await this.db.all<RawRow>(
        `SELECT raw FROM entries
         WHERE room_id = ?
         ORDER BY claimed_at DESC, author DESC, seq DESC
         LIMIT ?`,
        [roomId, fetchLimit]
      );
    }

    const hasMore = rows.length > limit;
    const count = hasMore ? limit : rows.length;
    const entries: LogEntry[] = new Array(count);
    for (let i = 0; i < count; i += 1) {
      entries[i] = decodeStoredEntry(rows[i].raw);
    }
    const nextBeforeKey =
      hasMore && entries.length > 0 ? entryToTimelineKey(entries[entries.length - 1]) : null;

    return { entries, nextBeforeKey };
  }

  public async addConflict(conflict: EquivocationConflict): Promise<boolean> {
    const res = await this.db.run(
      `INSERT OR IGNORE INTO conflicts (room_id, author, seq, hash_a, hash_b)
       VALUES (?, ?, ?, ?, ?)`,
      [
        conflict.roomId,
        toTightUint8Array(conflict.author),
        conflict.seq,
        toTightUint8Array(conflict.hashA),
        toTightUint8Array(conflict.hashB),
      ]
    );
    return res.changes > 0;
  }

  public async conflicts(): Promise<EquivocationConflict[]> {
    const rows = await this.db.all<ConflictRow>(
      'SELECT room_id, author, seq, hash_a, hash_b FROM conflicts ORDER BY room_id ASC, author ASC, seq ASC'
    );
    return rows.map((row) => ({
      roomId: Number(row.room_id),
      author: fromSqlBlob(row.author, 'author'),
      seq: Number(row.seq),
      hashA: fromSqlBlob(row.hash_a, 'hash_a'),
      hashB: fromSqlBlob(row.hash_b, 'hash_b'),
    }));
  }
}
