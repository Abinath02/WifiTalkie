import type { DirectoryCertSummaryItem, DirectoryRevocationSummaryItem } from '../directory';
import type { StreamHead } from '../log';

export const FRAME_VERSION = 1;
export const FRAME_HEADER_SIZE = 6; // type u8 + version u8 + length u32
export const MAX_FRAME_SIZE = 65_536; // 64 KiB including header
export const MAX_FRAME_BODY = MAX_FRAME_SIZE - FRAME_HEADER_SIZE; // 65,530

export const MAX_SUMMARY_STREAMS = 256;
export const MAX_SUMMARY_PAGES = 64;
export const MAX_DIR_WANTS = 256;
export const MAX_REV_WANTS = 64;
export const MAX_STREAM_WANTS = 256;
export const MAX_WANT_COUNT = 512;
export const MAX_ENTRIES_PER_FRAME = 512;

export const FrameType = {
  SUMMARY: 1,
  WANT: 2,
  DIR: 3,
  ENTRIES: 4,
  DONE: 5,
} as const;

export type FrameTypeValue = (typeof FrameType)[keyof typeof FrameType];

export interface SummaryBody {
  teamId: Uint8Array;
  dirItems: DirectoryCertSummaryItem[];
  revItems: DirectoryRevocationSummaryItem[];
  streamItems: StreamHead[];
  more: boolean;
}

export interface RevWantItem {
  revokedPeerId: Uint8Array;
  revSeq: number;
}

export interface StreamWantItem {
  roomId: number;
  author: Uint8Array;
  fromSeq: number;
  maxCount: number;
}

export interface WantBody {
  dirWants: Uint8Array[];
  revWants: RevWantItem[];
  streamWants: StreamWantItem[];
}

export interface DirBody {
  certs: Uint8Array[];
  revocations: Uint8Array[];
}

export interface EntriesBody {
  entries: Uint8Array[];
  more: boolean;
}

export type SyncFrame =
  | { type: typeof FrameType.SUMMARY; version: number; body: SummaryBody }
  | { type: typeof FrameType.WANT; version: number; body: WantBody }
  | { type: typeof FrameType.DIR; version: number; body: DirBody }
  | { type: typeof FrameType.ENTRIES; version: number; body: EntriesBody }
  | { type: typeof FrameType.DONE; version: number };

export type FrameErrorReason =
  | 'BAD_LENGTH'
  | 'FRAME_TOO_LARGE'
  | 'BAD_VERSION'
  | 'BAD_TYPE'
  | 'TRAILING_BYTES'
  | 'BAD_COUNT'
  | 'BAD_FLAG'
  | 'BAD_SEQ'
  | 'BAD_ITEM_LEN';

export type DecodeFrameResult =
  { ok: true; frame: SyncFrame } | { ok: false; reason: FrameErrorReason };

export type DecodeBodyResult<T> = { ok: true; body: T } | { ok: false; reason: FrameErrorReason };

export interface SyncBudget {
  maxFrames: number;
  maxBytes: number;
  maxEntries: number;
}

export const DEFAULT_SYNC_BUDGET: SyncBudget = {
  maxFrames: 256,
  maxBytes: 4 * 1024 * 1024,
  maxEntries: 10_000,
};

export type SyncAbortReason =
  | 'TEAM_MISMATCH'
  | 'FRAME_TOO_LARGE'
  | 'BAD_FRAME'
  | 'BAD_ENTRY'
  | 'SUMMARY_TOO_LARGE'
  | 'BUDGET_FRAMES'
  | 'BUDGET_BYTES'
  | 'BUDGET_ENTRIES';

export type SyncEvent =
  | {
      type: 'CONFLICT';
      roomId: number;
      author: Uint8Array;
      seq: number;
      hashA: Uint8Array;
      hashB: Uint8Array;
      source: 'SUMMARY' | 'ENTRY';
    }
  | { type: 'NEEDS_CERT'; peerId: Uint8Array }
  | { type: 'DIR_UPDATED'; certsAdded: number; revocationsAdded: number }
  | { type: 'ENTRIES_INGESTED'; storedCount: number }
  | { type: 'COMPLETE' }
  | { type: 'ABORTED'; reason: SyncAbortReason; detail?: string };

export interface SyncReceiveResult {
  out: Uint8Array[];
  events: SyncEvent[];
}
