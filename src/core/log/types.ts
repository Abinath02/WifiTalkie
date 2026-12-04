export const ENTRY_VERSION = 1;

export const EntryKind = {
  CHAT_TEXT: 1,
} as const;

export type EntryKindValue = (typeof EntryKind)[keyof typeof EntryKind];

export const ENTRY_FIXED_SIZE = 80; // 1 + 1 + 4 + 32 + 4 + 32 + 4 + 2
export const ENTRY_SIGNATURE_SIZE = 64;
export const ENTRY_MIN_PAYLOAD = 1;
export const ENTRY_MAX_PAYLOAD = 4096;
export const ENTRY_MIN_SIZE = ENTRY_FIXED_SIZE + ENTRY_MIN_PAYLOAD + ENTRY_SIGNATURE_SIZE; // 145
export const ENTRY_MAX_SIZE = ENTRY_FIXED_SIZE + ENTRY_MAX_PAYLOAD + ENTRY_SIGNATURE_SIZE; // 4240

export interface LogEntry {
  version: number;
  kind: EntryKindValue;
  roomId: number;
  authorPeerId: Uint8Array;
  seq: number;
  prevHash: Uint8Array;
  claimedAt: number;
  payload: Uint8Array;
  /** Decoded UTF-8 text for CHAT_TEXT entries. */
  text: string;
  signature: Uint8Array;
  /** SHA-256 of the exact unsigned bytes (bytes[0 .. 80 + payload.length - 1]). */
  entryHash: Uint8Array;
  /** Exact wire representation (144 + payload.length bytes). */
  rawBytes: Uint8Array;
}

export type EntryErrorReason =
  | 'BAD_LENGTH'
  | 'BAD_VERSION'
  | 'BAD_KIND'
  | 'BAD_PAYLOAD_LEN'
  | 'TRAILING_BYTES'
  | 'BAD_SEQ'
  | 'BAD_PREV_HASH'
  | 'BAD_PAYLOAD';

export type DecodeEntryResult =
  { ok: true; entry: LogEntry } | { ok: false; reason: EntryErrorReason };

export interface StreamHead {
  roomId: number;
  author: Uint8Array;
  /** Highest seq such that 1..head are all present (0 if seq 1 is missing). */
  head: number;
  /** entryHash of seq = head, or 32 zero bytes if head === 0. */
  headHash: Uint8Array;
  /** Highest stored seq for this stream (may exceed head when gaps exist). */
  maxSeq: number;
}

export interface EquivocationConflict {
  roomId: number;
  author: Uint8Array;
  seq: number;
  /** entryHash of the first (kept) entry. */
  hashA: Uint8Array;
  /** entryHash of the conflicting entry. */
  hashB: Uint8Array;
}

export interface TimelineKey {
  claimedAt: number;
  authorPeerId: Uint8Array;
  seq: number;
}

export interface TimelineOptions {
  beforeKey?: TimelineKey;
  limit: number;
}

export interface TimelinePage {
  entries: LogEntry[];
  nextBeforeKey: TimelineKey | null;
}

export type PutEntriesResult =
  | { ok: true; storedCount: number; skippedCount: number }
  | {
      ok: false;
      reason: 'CONFLICTING_ENTRY';
      roomId: number;
      author: Uint8Array;
      seq: number;
      existingHash: Uint8Array;
      incomingHash: Uint8Array;
    };

export interface LogStore {
  putEntries(batch: readonly LogEntry[]): Promise<PutEntriesResult>;
  getEntry(roomId: number, author: Uint8Array, seq: number): Promise<LogEntry | null>;
  getRange(roomId: number, author: Uint8Array, fromSeq: number, limit: number): Promise<LogEntry[]>;
  getStreams(): Promise<StreamHead[]>;
  getHead(roomId: number, author: Uint8Array): Promise<StreamHead | null>;
  timeline(roomId: number, options: TimelineOptions): Promise<TimelinePage>;
  addConflict(conflict: EquivocationConflict): Promise<boolean>;
  conflicts(): Promise<EquivocationConflict[]>;
}

/** Room membership check (e.g. a ReadonlySet<number> or wrapper around RoomKeyring). */
export interface LocalRooms {
  has(roomId: number): boolean;
}

export type IngestRunStatus =
  | 'ACCEPTED'
  | 'DUPLICATE'
  | 'ROOM_UNKNOWN'
  | 'REVOKED'
  | 'NEEDS_CERT'
  | 'BROKEN_LINK'
  | 'BAD_SIGNATURE'
  | 'CONFLICT';

export interface RunIngestOutcome {
  roomId: number;
  author: Uint8Array;
  fromSeq: number;
  toSeq: number;
  count: number;
  storedCount: number;
  status: IngestRunStatus;
  conflict?: EquivocationConflict;
}

export interface IngestBatchResult {
  runs: RunIngestOutcome[];
  totalStored: number;
  conflicts: EquivocationConflict[];
  needsCertPeers: Uint8Array[];
}
