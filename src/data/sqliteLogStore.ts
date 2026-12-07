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
import { bytesToHex, compareBytes } from '../core/protocol';
import {
  fromSqlBlob,
  toTightUint8Array,
  type SqlBindValue,
  type SqlDatabase,
  type SqlExecutor,
} from './sql';

interface RawRow extends Record<string, unknown> {
  raw: unknown;
}

interface SeqHashRow extends Record<string, unknown> {
  seq: number;
  entry_hash: unknown;
}

interface StreamSeqHashRow extends Record<string, unknown> {
  room_id: number;
  author: unknown;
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

interface StoreCache {
  maxVariables: number | null;
  streamsLoaded: boolean;
  streams: Map<string, StreamHead>;
  lastEntries: Map<string, LogEntry>;
}

const DEFAULT_MAX_SQL_VARIABLES = 999;
const MAX_INSERT_ROWS_PER_CHUNK = 250;
const ENTRY_INSERT_COLUMNS = 9;
const STREAM_UPSERT_COLUMNS = 5;
const STREAM_KEY_PREDICATE_VARS = 2;
const ENTRY_RANGE_PREDICATE_VARS = 4;

const SINGLE_ENTRY_INSERT_SQL = `INSERT INTO entries
  (room_id, author, seq, entry_hash, prev_hash, claimed_at, kind, payload, raw)
 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`;

const SINGLE_STREAM_SELECT_SQL =
  'SELECT room_id, author, head, head_hash, max_seq FROM streams WHERE room_id = ? AND author = ?';

const SINGLE_STREAM_UPSERT_SQL = `INSERT INTO streams (room_id, author, head, head_hash, max_seq)
 VALUES (?, ?, ?, ?, ?)
 ON CONFLICT(room_id, author) DO UPDATE SET
   head = excluded.head,
   head_hash = excluded.head_hash,
   max_seq = excluded.max_seq`;

const dbCaches = new WeakMap<SqlDatabase, StoreCache>();

function getStoreCache(db: SqlDatabase): StoreCache {
  let cache = dbCaches.get(db);
  if (cache === undefined) {
    cache = {
      maxVariables: null,
      streamsLoaded: false,
      streams: new Map<string, StreamHead>(),
      lastEntries: new Map<string, LogEntry>(),
    };
    dbCaches.set(db, cache);
  }
  return cache;
}

function makeStreamKey(roomId: number, author: Uint8Array): string {
  return `${roomId}:${bytesToHex(author)}`;
}

function cloneStreamHead(head: StreamHead): StreamHead {
  return {
    roomId: head.roomId,
    author: head.author.slice(),
    head: head.head,
    headHash: head.headHash.slice(),
    maxSeq: head.maxSeq,
  };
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
 * Reads `MAX_VARIABLE_NUMBER` directly from SQLite's `PRAGMA compile_options` once per DB handle.
 * Falls back to the conservative pre-3.32 SQLite default (999) if not reported.
 */
async function resolveMaxVariables(exec: SqlExecutor, cache: StoreCache): Promise<number> {
  if (cache.maxVariables !== null) {
    return cache.maxVariables;
  }
  let limit = DEFAULT_MAX_SQL_VARIABLES;
  try {
    const rows = await exec.all<Record<string, unknown>>('PRAGMA compile_options;');
    for (let i = 0; i < rows.length; i += 1) {
      const value = rows[i].compile_options;
      if (typeof value === 'string' && value.startsWith('MAX_VARIABLE_NUMBER=')) {
        const parsed = Number(value.slice('MAX_VARIABLE_NUMBER='.length));
        if (Number.isInteger(parsed) && parsed >= ENTRY_INSERT_COLUMNS) {
          limit = parsed;
          break;
        }
      }
    }
  } catch {
    limit = DEFAULT_MAX_SQL_VARIABLES;
  }
  cache.maxVariables = limit;
  return limit;
}

function buildMultiRowInsertEntriesSql(rowCount: number): string {
  if (rowCount === 1) {
    return SINGLE_ENTRY_INSERT_SQL;
  }
  const placeholders = new Array<string>(rowCount).fill('(?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
  return `INSERT INTO entries (room_id, author, seq, entry_hash, prev_hash, claimed_at, kind, payload, raw) VALUES ${placeholders}`;
}

function buildMultiRowUpsertStreamsSql(rowCount: number): string {
  if (rowCount === 1) {
    return SINGLE_STREAM_UPSERT_SQL;
  }
  const placeholders = new Array<string>(rowCount).fill('(?, ?, ?, ?, ?)').join(', ');
  return `INSERT INTO streams (room_id, author, head, head_hash, max_seq) VALUES ${placeholders} ON CONFLICT(room_id, author) DO UPDATE SET head = excluded.head, head_hash = excluded.head_hash, max_seq = excluded.max_seq`;
}

/**
 * SQLite-backed implementation of `LogStore`.
 * Preserves the exact observable semantics of `InMemoryStore`:
 * - Atomic `putEntries` updating `entries` and `streams` in one transaction
 * - Multi-row batched `INSERT`s sized dynamically from SQLite's `MAX_VARIABLE_NUMBER`
 * - In-memory contiguous `head` advancement (tail scan only on gap-filling suffixes)
 * - Batched stream/duplicate lookups and commit-safe stream metadata cache
 * - Keyset-paginated `timeline` ordered descending by `(claimedAt, authorPeerId, seq)`
 * - Persistent first-seen equivocation conflicts
 */
export class SqliteLogStore implements LogStore {
  private readonly db: SqlDatabase;
  private readonly cache: StoreCache;

  public constructor(db: SqlDatabase) {
    this.db = db;
    this.cache = getStoreCache(db);
  }

  public async putEntries(batch: readonly LogEntry[]): Promise<PutEntriesResult> {
    if (batch.length === 0) {
      return { ok: true, storedCount: 0, skippedCount: 0 };
    }

    // Group and check batch-internal conflicts/duplicates before touching SQLite.
    interface StreamBatch {
      sKey: string;
      roomId: number;
      author: Uint8Array;
      authorBlob: Uint8Array;
      minSeq: number;
      maxSeq: number;
      bySeq: Map<number, LogEntry>;
    }
    const streamBatches = new Map<string, StreamBatch>();
    let batchDupCount = 0;

    for (let i = 0; i < batch.length; i += 1) {
      const entry = batch[i];
      const sKey = makeStreamKey(entry.roomId, entry.authorPeerId);
      let sb = streamBatches.get(sKey);
      if (sb === undefined) {
        const authorCopy = entry.authorPeerId.slice();
        sb = {
          sKey,
          roomId: entry.roomId,
          author: authorCopy,
          authorBlob: toTightUint8Array(authorCopy),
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

    const maxVars = await resolveMaxVariables(this.db, this.cache);
    const streamBatchList = Array.from(streamBatches.values());

    interface UpdatedStreamInfo {
      sKey: string;
      streamHead: StreamHead;
      latestEntry: LogEntry | null;
    }
    type TxOutcome =
      | { ok: true; storedCount: number; skippedCount: number; updated: UpdatedStreamInfo[] }
      | Extract<PutEntriesResult, { ok: false }>;

    const txOutcome = await this.db.transaction<TxOutcome>(async (tx) => {
      // Phase 1a: Load existing `streams` rows for all streams in the batch in 1 query (chunked if needed).
      const existingStreams = new Map<string, StreamHead>();
      const maxStreamsPerQuery = Math.max(1, Math.floor(maxVars / STREAM_KEY_PREDICATE_VARS));
      for (let offset = 0; offset < streamBatchList.length; offset += maxStreamsPerQuery) {
        const chunk = streamBatchList.slice(offset, offset + maxStreamsPerQuery);
        let rows: StreamRow[];
        if (chunk.length === 1) {
          rows = await tx.all<StreamRow>(SINGLE_STREAM_SELECT_SQL, [
            chunk[0].roomId,
            chunk[0].authorBlob,
          ]);
        } else {
          const where = new Array<string>(chunk.length)
            .fill('(room_id = ? AND author = ?)')
            .join(' OR ');
          const params: SqlBindValue[] = new Array(chunk.length * 2);
          for (let i = 0; i < chunk.length; i += 1) {
            params[i * 2] = chunk[i].roomId;
            params[i * 2 + 1] = chunk[i].authorBlob;
          }
          rows = await tx.all<StreamRow>(
            `SELECT room_id, author, head, head_hash, max_seq FROM streams WHERE ${where}`,
            params
          );
        }
        for (let i = 0; i < rows.length; i += 1) {
          const row = rows[i];
          const author = fromSqlBlob(row.author, 'author');
          const roomId = Number(row.room_id);
          existingStreams.set(makeStreamKey(roomId, author), {
            roomId,
            author,
            head: Number(row.head),
            headHash: fromSqlBlob(row.head_hash, 'head_hash'),
            maxSeq: Number(row.max_seq),
          });
        }
      }

      // Phase 1b: Check existing entries ONLY for streams whose incoming minSeq <= stored maxSeq.
      // Because `entries` is append-only and `streams.max_seq` is updated atomically in the same
      // transaction, no row can exist for seq > prevMaxSeq.
      const overlapBatches: StreamBatch[] = [];
      for (let i = 0; i < streamBatchList.length; i += 1) {
        const sb = streamBatchList[i];
        const prevMaxSeq = existingStreams.get(sb.sKey)?.maxSeq ?? 0;
        if (sb.minSeq <= prevMaxSeq) {
          overlapBatches.push(sb);
        }
      }

      const existingHashesByStream = new Map<string, Map<number, Uint8Array>>();
      if (overlapBatches.length > 0) {
        const maxRangesPerQuery = Math.max(1, Math.floor(maxVars / ENTRY_RANGE_PREDICATE_VARS));
        for (let offset = 0; offset < overlapBatches.length; offset += maxRangesPerQuery) {
          const chunk = overlapBatches.slice(offset, offset + maxRangesPerQuery);
          let rows: StreamSeqHashRow[];
          if (chunk.length === 1) {
            const sb = chunk[0];
            rows = await tx.all<StreamSeqHashRow>(
              'SELECT room_id, author, seq, entry_hash FROM entries WHERE room_id = ? AND author = ? AND seq >= ? AND seq <= ?',
              [sb.roomId, sb.authorBlob, sb.minSeq, sb.maxSeq]
            );
          } else {
            const where = new Array<string>(chunk.length)
              .fill('(room_id = ? AND author = ? AND seq >= ? AND seq <= ?)')
              .join(' OR ');
            const params: SqlBindValue[] = new Array(chunk.length * 4);
            for (let i = 0; i < chunk.length; i += 1) {
              const sb = chunk[i];
              params[i * 4] = sb.roomId;
              params[i * 4 + 1] = sb.authorBlob;
              params[i * 4 + 2] = sb.minSeq;
              params[i * 4 + 3] = sb.maxSeq;
            }
            rows = await tx.all<StreamSeqHashRow>(
              `SELECT room_id, author, seq, entry_hash FROM entries WHERE ${where}`,
              params
            );
          }
          for (let i = 0; i < rows.length; i += 1) {
            const row = rows[i];
            const key = makeStreamKey(Number(row.room_id), fromSqlBlob(row.author, 'author'));
            let seqMap = existingHashesByStream.get(key);
            if (seqMap === undefined) {
              seqMap = new Map<number, Uint8Array>();
              existingHashesByStream.set(key, seqMap);
            }
            seqMap.set(Number(row.seq), fromSqlBlob(row.entry_hash, 'entry_hash'));
          }
        }
      }

      const toInsertByStream: { sb: StreamBatch; entries: LogEntry[] }[] = [];
      let skippedCount = batchDupCount;

      for (let i = 0; i < streamBatchList.length; i += 1) {
        const sb = streamBatchList[i];
        const existingHashes = existingHashesByStream.get(sb.sKey);
        const toInsert: LogEntry[] = [];
        for (const entry of sb.bySeq.values()) {
          const existingHash = existingHashes?.get(entry.seq);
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
        return { ok: true, storedCount: 0, skippedCount, updated: [] };
      }

      // Phase 2a: Multi-row INSERT into `entries` in chunks respecting SQLite's variable limit.
      const flatToInsert: { authorBlob: Uint8Array; entry: LogEntry }[] = [];
      for (let s = 0; s < toInsertByStream.length; s += 1) {
        const { sb, entries } = toInsertByStream[s];
        for (let i = 0; i < entries.length; i += 1) {
          flatToInsert.push({ authorBlob: sb.authorBlob, entry: entries[i] });
        }
      }

      const insertChunkRows = Math.max(
        1,
        Math.min(MAX_INSERT_ROWS_PER_CHUNK, Math.floor(maxVars / ENTRY_INSERT_COLUMNS))
      );
      let storedCount = 0;
      for (let offset = 0; offset < flatToInsert.length; offset += insertChunkRows) {
        const chunk = flatToInsert.slice(offset, offset + insertChunkRows);
        const sql = buildMultiRowInsertEntriesSql(chunk.length);
        const params: SqlBindValue[] = new Array(chunk.length * ENTRY_INSERT_COLUMNS);
        for (let i = 0; i < chunk.length; i += 1) {
          const { authorBlob, entry } = chunk[i];
          const base = i * ENTRY_INSERT_COLUMNS;
          params[base] = entry.roomId;
          params[base + 1] = authorBlob;
          params[base + 2] = entry.seq;
          params[base + 3] = toTightUint8Array(entry.entryHash);
          params[base + 4] = toTightUint8Array(entry.prevHash);
          params[base + 5] = entry.claimedAt;
          params[base + 6] = entry.kind;
          params[base + 7] = toTightUint8Array(entry.payload);
          params[base + 8] = toTightUint8Array(entry.rawBytes);
        }
        await tx.run(sql, params);
        storedCount += chunk.length;
      }

      // Phase 2b: Compute updated contiguous `head` in memory; only scan DB tail if a gap bridged
      // into previously stored higher-seq rows (`prevMaxSeq > head`).
      const updated: UpdatedStreamInfo[] = new Array(toInsertByStream.length);
      for (let s = 0; s < toInsertByStream.length; s += 1) {
        const { sb, entries } = toInsertByStream[s];
        const prev = existingStreams.get(sb.sKey);
        const prevHead = prev !== undefined ? prev.head : 0;
        let head = prevHead;
        let headHash: Uint8Array = prev !== undefined ? prev.headHash.slice() : ZERO_HASH.slice();
        const prevMaxSeq = prev !== undefined ? prev.maxSeq : 0;
        const lastInserted = entries[entries.length - 1];
        const newMaxSeq = lastInserted.seq > prevMaxSeq ? lastInserted.seq : prevMaxSeq;

        for (let i = 0; i < entries.length; i += 1) {
          const e = entries[i];
          if (e.seq === head + 1) {
            head = e.seq;
            headHash = e.entryHash.slice();
          } else if (e.seq > head + 1) {
            break;
          }
        }

        if (head > prevHead && prevMaxSeq > head) {
          const tailRows = await tx.all<SeqHashRow>(
            'SELECT seq, entry_hash FROM entries WHERE room_id = ? AND author = ? AND seq > ? ORDER BY seq ASC',
            [sb.roomId, sb.authorBlob, head]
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

        updated[s] = {
          sKey: sb.sKey,
          streamHead: {
            roomId: sb.roomId,
            author: sb.author.slice(),
            head,
            headHash,
            maxSeq: newMaxSeq,
          },
          latestEntry: lastInserted.seq === newMaxSeq ? lastInserted : null,
        };
      }

      // Phase 2c: Upsert all modified `streams` rows in 1 multi-row statement (chunked if needed).
      const maxStreamsPerUpsert = Math.max(1, Math.floor(maxVars / STREAM_UPSERT_COLUMNS));
      for (let offset = 0; offset < updated.length; offset += maxStreamsPerUpsert) {
        const chunk = updated.slice(offset, offset + maxStreamsPerUpsert);
        const sql = buildMultiRowUpsertStreamsSql(chunk.length);
        const params: SqlBindValue[] = new Array(chunk.length * STREAM_UPSERT_COLUMNS);
        for (let i = 0; i < chunk.length; i += 1) {
          const sh = chunk[i].streamHead;
          const base = i * STREAM_UPSERT_COLUMNS;
          params[base] = sh.roomId;
          params[base + 1] = toTightUint8Array(sh.author);
          params[base + 2] = sh.head;
          params[base + 3] = toTightUint8Array(sh.headHash);
          params[base + 4] = sh.maxSeq;
        }
        await tx.run(sql, params);
      }

      return { ok: true, storedCount, skippedCount, updated };
    });

    if (!txOutcome.ok) {
      return txOutcome;
    }

    // Update in-memory cache ONLY after transaction commit succeeded.
    for (let i = 0; i < txOutcome.updated.length; i += 1) {
      const item = txOutcome.updated[i];
      this.cache.streams.set(item.sKey, cloneStreamHead(item.streamHead));
      if (item.latestEntry !== null) {
        this.cache.lastEntries.set(item.sKey, item.latestEntry);
      }
    }

    return {
      ok: true,
      storedCount: txOutcome.storedCount,
      skippedCount: txOutcome.skippedCount,
    };
  }

  private async ensureStreamsLoaded(): Promise<void> {
    if (this.cache.streamsLoaded) {
      return;
    }
    const rows = await this.db.all<StreamRow>(
      'SELECT room_id, author, head, head_hash, max_seq FROM streams ORDER BY room_id ASC, author ASC'
    );
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      const roomId = Number(row.room_id);
      const author = fromSqlBlob(row.author, 'author');
      this.cache.streams.set(makeStreamKey(roomId, author), {
        roomId,
        author,
        head: Number(row.head),
        headHash: fromSqlBlob(row.head_hash, 'head_hash'),
        maxSeq: Number(row.max_seq),
      });
    }
    this.cache.streamsLoaded = true;
  }

  public async getEntry(roomId: number, author: Uint8Array, seq: number): Promise<LogEntry | null> {
    const key = makeStreamKey(roomId, author);
    const cachedLast = this.cache.lastEntries.get(key);
    if (cachedLast !== undefined && cachedLast.seq === seq) {
      return cachedLast;
    }

    let stream = this.cache.streams.get(key);
    if (stream === undefined && !this.cache.streamsLoaded) {
      await this.ensureStreamsLoaded();
      stream = this.cache.streams.get(key);
    }
    if (stream === undefined || seq > stream.maxSeq) {
      return null;
    }

    const rows = await this.db.all<RawRow>(
      'SELECT raw FROM entries WHERE room_id = ? AND author = ? AND seq = ?',
      [roomId, toTightUint8Array(author), seq]
    );
    if (rows.length === 0) {
      return null;
    }
    const entry = decodeStoredEntry(rows[0].raw);
    if (entry.seq === stream.maxSeq) {
      this.cache.lastEntries.set(key, entry);
    }
    return entry;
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
    await this.ensureStreamsLoaded();
    const list = Array.from(this.cache.streams.values()).map(cloneStreamHead);
    list.sort((a, b) => {
      if (a.roomId !== b.roomId) {
        return a.roomId - b.roomId;
      }
      return compareBytes(a.author, b.author);
    });
    return list;
  }

  public async getHead(roomId: number, author: Uint8Array): Promise<StreamHead | null> {
    const key = makeStreamKey(roomId, author);
    const cached = this.cache.streams.get(key);
    if (cached !== undefined) {
      return cloneStreamHead(cached);
    }
    if (this.cache.streamsLoaded) {
      return null;
    }
    const rows = await this.db.all<StreamRow>(SINGLE_STREAM_SELECT_SQL, [
      roomId,
      toTightUint8Array(author),
    ]);
    if (rows.length === 0) {
      return null;
    }
    const row = rows[0];
    const head: StreamHead = {
      roomId: Number(row.room_id),
      author: fromSqlBlob(row.author, 'author'),
      head: Number(row.head),
      headHash: fromSqlBlob(row.head_hash, 'head_hash'),
      maxSeq: Number(row.max_seq),
    };
    this.cache.streams.set(key, cloneStreamHead(head));
    return head;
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
