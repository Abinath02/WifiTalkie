import { constantTimeEqual } from '../crypto';
import { bytesToHex, compareBytes } from '../protocol';
import { ZERO_HASH } from './entry';
import type {
  EquivocationConflict,
  LogEntry,
  LogStore,
  PutEntriesResult,
  StreamHead,
  TimelineKey,
  TimelineOptions,
  TimelinePage,
} from './types';

function streamKey(roomId: number, authorHex: string): string {
  return `${roomId}:${authorHex}`;
}

function conflictKey(roomId: number, authorHex: string, seq: number): string {
  return `${roomId}:${authorHex}:${seq}`;
}

/**
 * Compares two timeline keys ascending by `(claimedAt, authorPeerId, seq)`.
 * Returns < 0 if a < b, > 0 if a > b, 0 if equal.
 */
export function compareTimelineKeys(a: TimelineKey, b: TimelineKey): number {
  if (a.claimedAt !== b.claimedAt) {
    return a.claimedAt < b.claimedAt ? -1 : 1;
  }
  const cmpAuthor = compareBytes(a.authorPeerId, b.authorPeerId);
  if (cmpAuthor !== 0) {
    return cmpAuthor;
  }
  if (a.seq !== b.seq) {
    return a.seq < b.seq ? -1 : 1;
  }
  return 0;
}

export function entryToTimelineKey(entry: LogEntry): TimelineKey {
  return {
    claimedAt: entry.claimedAt,
    authorPeerId: entry.authorPeerId.slice(),
    seq: entry.seq,
  };
}

interface StreamBucket {
  roomId: number;
  author: Uint8Array;
  authorHex: string;
  entries: Map<number, LogEntry>;
  head: number;
  maxSeq: number;
}

/**
 * In-memory async LogStore implementation (step 4; persistence is step 4b).
 * Allows gaps in storage while tracking the contiguous `head` (`1..head` all present).
 */
export class InMemoryStore implements LogStore {
  private readonly streams = new Map<string, StreamBucket>();
  private readonly conflictMap = new Map<string, EquivocationConflict>();

  public async putEntries(batch: readonly LogEntry[]): Promise<PutEntriesResult> {
    if (batch.length === 0) {
      return { ok: true, storedCount: 0, skippedCount: 0 };
    }

    // Phase 1: validate atomically against both existing store and within the batch itself.
    const seenInBatch = new Map<string, LogEntry>();
    const toInsert: { bucketKey: string; entry: LogEntry }[] = [];
    let skippedCount = 0;

    for (let i = 0; i < batch.length; i += 1) {
      const entry = batch[i];
      const authorHex = bytesToHex(entry.authorPeerId);
      const sKey = streamKey(entry.roomId, authorHex);
      const eKey = `${sKey}:${entry.seq}`;

      const prevInBatch = seenInBatch.get(eKey);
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
        skippedCount += 1;
        continue;
      }

      const existingBucket = this.streams.get(sKey);
      const existingEntry = existingBucket?.entries.get(entry.seq);
      if (existingEntry !== undefined) {
        if (!constantTimeEqual(existingEntry.entryHash, entry.entryHash)) {
          return {
            ok: false,
            reason: 'CONFLICTING_ENTRY',
            roomId: entry.roomId,
            author: entry.authorPeerId.slice(),
            seq: entry.seq,
            existingHash: existingEntry.entryHash.slice(),
            incomingHash: entry.entryHash.slice(),
          };
        }
        seenInBatch.set(eKey, existingEntry);
        skippedCount += 1;
        continue;
      }

      seenInBatch.set(eKey, entry);
      toInsert.push({ bucketKey: sKey, entry });
    }

    // Phase 2: commit all validated inserts.
    for (let i = 0; i < toInsert.length; i += 1) {
      const { bucketKey, entry } = toInsert[i];
      let bucket = this.streams.get(bucketKey);
      if (bucket === undefined) {
        bucket = {
          roomId: entry.roomId,
          author: entry.authorPeerId.slice(),
          authorHex: bytesToHex(entry.authorPeerId),
          entries: new Map<number, LogEntry>(),
          head: 0,
          maxSeq: 0,
        };
        this.streams.set(bucketKey, bucket);
      }
      bucket.entries.set(entry.seq, entry);
      if (entry.seq > bucket.maxSeq) {
        bucket.maxSeq = entry.seq;
      }
      while (bucket.entries.has(bucket.head + 1)) {
        bucket.head += 1;
      }
    }

    return { ok: true, storedCount: toInsert.length, skippedCount };
  }

  public async getEntry(roomId: number, author: Uint8Array, seq: number): Promise<LogEntry | null> {
    const bucket = this.streams.get(streamKey(roomId, bytesToHex(author)));
    if (bucket === undefined) {
      return null;
    }
    return bucket.entries.get(seq) ?? null;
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
    const bucket = this.streams.get(streamKey(roomId, bytesToHex(author)));
    if (bucket === undefined || bucket.entries.size === 0) {
      return [];
    }
    const startSeq = fromSeq < 1 ? 1 : fromSeq;
    const matchedSeqs: number[] = [];
    for (const seq of bucket.entries.keys()) {
      if (seq >= startSeq) {
        matchedSeqs.push(seq);
      }
    }
    matchedSeqs.sort((a, b) => a - b);
    const count = matchedSeqs.length < limit ? matchedSeqs.length : limit;
    const out: LogEntry[] = [];
    for (let i = 0; i < count; i += 1) {
      const entry = bucket.entries.get(matchedSeqs[i]);
      if (entry !== undefined) {
        out.push(entry);
      }
    }
    return out;
  }

  private bucketToHead(bucket: StreamBucket): StreamHead {
    const headEntry = bucket.head > 0 ? bucket.entries.get(bucket.head) : undefined;
    return {
      roomId: bucket.roomId,
      author: bucket.author.slice(),
      head: bucket.head,
      headHash: headEntry !== undefined ? headEntry.entryHash.slice() : ZERO_HASH.slice(),
      maxSeq: bucket.maxSeq,
    };
  }

  public async getStreams(): Promise<StreamHead[]> {
    const heads: StreamHead[] = [];
    for (const bucket of this.streams.values()) {
      if (bucket.entries.size > 0) {
        heads.push(this.bucketToHead(bucket));
      }
    }
    heads.sort((a, b) => {
      if (a.roomId !== b.roomId) {
        return a.roomId < b.roomId ? -1 : 1;
      }
      return compareBytes(a.author, b.author);
    });
    return heads;
  }

  public async getHead(roomId: number, author: Uint8Array): Promise<StreamHead | null> {
    const bucket = this.streams.get(streamKey(roomId, bytesToHex(author)));
    if (bucket === undefined || bucket.entries.size === 0) {
      return null;
    }
    return this.bucketToHead(bucket);
  }

  public async timeline(roomId: number, options: TimelineOptions): Promise<TimelinePage> {
    const limit = options.limit;
    if (limit <= 0) {
      return { entries: [], nextBeforeKey: null };
    }

    const roomEntries: LogEntry[] = [];
    for (const bucket of this.streams.values()) {
      if (bucket.roomId !== roomId) {
        continue;
      }
      for (const entry of bucket.entries.values()) {
        if (options.beforeKey !== undefined) {
          if (compareTimelineKeys(entryToTimelineKey(entry), options.beforeKey) >= 0) {
            continue;
          }
        }
        roomEntries.push(entry);
      }
    }

    // Newest first: descending by (claimedAt, authorPeerId, seq).
    roomEntries.sort((a, b) => compareTimelineKeys(entryToTimelineKey(b), entryToTimelineKey(a)));

    const hasMore = roomEntries.length > limit;
    const pageEntries = roomEntries.slice(0, limit);
    const nextBeforeKey =
      hasMore && pageEntries.length > 0
        ? entryToTimelineKey(pageEntries[pageEntries.length - 1])
        : null;

    return { entries: pageEntries, nextBeforeKey };
  }

  public async addConflict(conflict: EquivocationConflict): Promise<boolean> {
    const key = conflictKey(conflict.roomId, bytesToHex(conflict.author), conflict.seq);
    if (this.conflictMap.has(key)) {
      return false;
    }
    this.conflictMap.set(key, {
      roomId: conflict.roomId,
      author: conflict.author.slice(),
      seq: conflict.seq,
      hashA: conflict.hashA.slice(),
      hashB: conflict.hashB.slice(),
    });
    return true;
  }

  public async conflicts(): Promise<EquivocationConflict[]> {
    const list: EquivocationConflict[] = [];
    for (const c of this.conflictMap.values()) {
      list.push({
        roomId: c.roomId,
        author: c.author.slice(),
        seq: c.seq,
        hashA: c.hashA.slice(),
        hashB: c.hashB.slice(),
      });
    }
    list.sort((a, b) => {
      if (a.roomId !== b.roomId) {
        return a.roomId < b.roomId ? -1 : 1;
      }
      const cmp = compareBytes(a.author, b.author);
      if (cmp !== 0) {
        return cmp;
      }
      return a.seq - b.seq;
    });
    return list;
  }
}
