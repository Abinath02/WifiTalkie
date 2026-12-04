import {
  DEFAULT_SIGNATURE_VERIFIER,
  type MemberDirectory,
  type SignatureVerifier,
} from '../directory';
import {
  LogIngestor,
  decodeEntry,
  type EntryErrorReason,
  type IngestBatchResult,
  type LocalRooms,
  type LogEntry,
  type LogStore,
} from '../log';
import { createLogger, type Logger } from '../logger';
import { bytesToHex } from '../protocol';
import { decodeFrame, encodeWantFrame } from './frames';
import {
  FrameType,
  MAX_DIR_WANTS,
  MAX_STREAM_WANTS,
  MAX_WANT_COUNT,
  type FrameErrorReason,
  type StreamWantItem,
} from './types';

export interface LiveIngestDeps {
  localRooms: LocalRooms;
  directory: MemberDirectory;
  store: LogStore;
  verifier?: SignatureVerifier;
  logger?: Logger;
}

export type LiveIngestResult =
  | {
      ok: true;
      ingest: IngestBatchResult;
      gapWants: StreamWantItem[];
      needsCertPeers: Uint8Array[];
      /** Ready-to-send WANT frame if any gap or missing cert was detected, else null. */
      wantFrame: Uint8Array | null;
    }
  | {
      ok: false;
      reason: FrameErrorReason | 'WRONG_FRAME_TYPE' | 'BAD_ENTRY';
      entryReason?: EntryErrorReason;
    };

/**
 * Ingests a live-pushed ENTRIES frame (e.g. produced by `entryToFrame`) reusing the exact
 * same LogIngestor validation path as bulk sync.
 *
 * If an accepted entry creates or leaves a gap (`maxSeq > head`), the entry is stored
 * (gaps are allowed in storage; `head` remains the contiguous head) and a WANT requesting
 * the missing range `head + 1 .. maxSeq` is returned.
 */
export async function ingestLiveFrame(
  frameBytes: Uint8Array,
  deps: LiveIngestDeps
): Promise<LiveIngestResult> {
  const decodedFrame = decodeFrame(frameBytes);
  if (!decodedFrame.ok) {
    return decodedFrame;
  }
  if (decodedFrame.frame.type !== FrameType.ENTRIES) {
    return { ok: false, reason: 'WRONG_FRAME_TYPE' };
  }

  const entries: LogEntry[] = [];
  const rawEntries = decodedFrame.frame.body.entries;
  for (let i = 0; i < rawEntries.length; i += 1) {
    const decoded = decodeEntry(rawEntries[i]);
    if (!decoded.ok) {
      return { ok: false, reason: 'BAD_ENTRY', entryReason: decoded.reason };
    }
    entries.push(decoded.entry);
  }

  const ingestor = new LogIngestor({
    localRooms: deps.localRooms,
    directory: deps.directory,
    store: deps.store,
    verifier: deps.verifier ?? DEFAULT_SIGNATURE_VERIFIER,
    logger: deps.logger ?? createLogger('core/sync'),
  });

  const ingest = await ingestor.ingestRun(entries);

  // Detect gaps for any stream touched by accepted entries.
  const gapWants: StreamWantItem[] = [];
  const checkedStreams = new Set<string>();
  for (let i = 0; i < ingest.runs.length; i += 1) {
    const run = ingest.runs[i];
    if (run.status !== 'ACCEPTED' && run.status !== 'DUPLICATE') {
      continue;
    }
    const key = `${run.roomId}:${bytesToHex(run.author)}`;
    if (checkedStreams.has(key)) {
      continue;
    }
    checkedStreams.add(key);

    const head = await deps.store.getHead(run.roomId, run.author);
    if (head !== null && head.maxSeq > head.head) {
      const missing = head.maxSeq - head.head;
      gapWants.push({
        roomId: run.roomId,
        author: run.author.slice(),
        fromSeq: head.head + 1,
        maxCount: missing > MAX_WANT_COUNT ? MAX_WANT_COUNT : missing,
      });
    }
  }

  const dirWants = ingest.needsCertPeers.slice(0, MAX_DIR_WANTS);
  const cappedGapWants = gapWants.slice(0, MAX_STREAM_WANTS);

  const wantFrame =
    dirWants.length > 0 || cappedGapWants.length > 0
      ? encodeWantFrame({
          dirWants,
          revWants: [],
          streamWants: cappedGapWants,
        })
      : null;

  return {
    ok: true,
    ingest,
    gapWants: cappedGapWants,
    needsCertPeers: ingest.needsCertPeers,
    wantFrame,
  };
}
