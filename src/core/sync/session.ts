import { SHA256_SIZE, constantTimeEqual } from '../crypto';
import {
  DEFAULT_SIGNATURE_VERIFIER,
  type MemberDirectory,
  type SignatureVerifier,
} from '../directory';
import type { Clock } from '../identity';
import {
  LogIngestor,
  decodeEntry,
  type LocalRooms,
  type LogEntry,
  type LogStore,
  type StreamHead,
} from '../log';
import { createLogger, type Logger } from '../logger';
import { bytesToHex, compareBytes } from '../protocol';
import {
  decodeFrame,
  encodeDirFrame,
  encodeDoneFrame,
  encodeEntriesPages,
  encodeSummaryPages,
  encodeWantFrame,
} from './frames';
import {
  DEFAULT_SYNC_BUDGET,
  FRAME_HEADER_SIZE,
  FrameType,
  MAX_DIR_WANTS,
  MAX_FRAME_SIZE,
  MAX_REV_WANTS,
  MAX_STREAM_WANTS,
  MAX_SUMMARY_PAGES,
  MAX_WANT_COUNT,
  type DirBody,
  type EntriesBody,
  type RevWantItem,
  type StreamWantItem,
  type SummaryBody,
  type SyncAbortReason,
  type SyncBudget,
  type SyncEvent,
  type SyncReceiveResult,
  type WantBody,
} from './types';

function streamKey(roomId: number, authorHex: string): string {
  return `${roomId}:${authorHex}`;
}

export interface AnswerWantResult {
  frames: Uint8Array[];
  entriesCount: number;
}

/**
 * Pure responder helper that produces DIR and/or ENTRIES frames answering a WANT body.
 * Shared between SyncSession and live-push gap recovery.
 */
export async function answerWant(
  want: WantBody,
  directory: MemberDirectory,
  store: LogStore,
  localRooms: LocalRooms,
  maxFrameSize: number = MAX_FRAME_SIZE
): Promise<AnswerWantResult> {
  const frames: Uint8Array[] = [];
  let entriesCount = 0;

  if (want.dirWants.length > 0 || want.revWants.length > 0) {
    const certs: Uint8Array[] = [];
    const seenCert = new Set<string>();
    for (let i = 0; i < want.dirWants.length; i += 1) {
      const peerId = want.dirWants[i];
      const hex = bytesToHex(peerId);
      if (seenCert.has(hex)) {
        continue;
      }
      seenCert.add(hex);
      const raw = directory.getCertBytes(peerId);
      if (raw !== null) {
        certs.push(raw);
      }
    }

    const revocations: Uint8Array[] = [];
    const seenRev = new Set<string>();
    for (let i = 0; i < want.revWants.length; i += 1) {
      const item = want.revWants[i];
      const hex = bytesToHex(item.revokedPeerId);
      if (seenRev.has(hex)) {
        continue;
      }
      seenRev.add(hex);
      const raw = directory.getRevocationBytes(item.revokedPeerId);
      if (raw !== null) {
        revocations.push(raw);
      }
    }

    frames.push(encodeDirFrame({ certs, revocations }));
  }

  if (want.streamWants.length > 0) {
    const rawEntries: Uint8Array[] = [];
    for (let i = 0; i < want.streamWants.length; i += 1) {
      const sw = want.streamWants[i];
      if (!localRooms.has(sw.roomId)) {
        continue;
      }
      const range = await store.getRange(sw.roomId, sw.author, sw.fromSeq, sw.maxCount);
      for (let j = 0; j < range.length; j += 1) {
        rawEntries.push(range[j].rawBytes);
      }
    }
    entriesCount = rawEntries.length;
    const entryFrames = encodeEntriesPages(rawEntries, maxFrameSize - FRAME_HEADER_SIZE);
    for (let i = 0; i < entryFrames.length; i += 1) {
      frames.push(entryFrames[i]);
    }
  }

  return { frames, entriesCount };
}

export interface SyncSessionOptions {
  teamId?: Uint8Array;
  localRooms: LocalRooms;
  directory: MemberDirectory;
  store: LogStore;
  verifier?: SignatureVerifier;
  clock?: Clock;
  budget?: Partial<SyncBudget>;
  logger?: Logger;
  /**
   * Largest frame this session will EMIT (default MAX_FRAME_SIZE). Transports that spend bytes
   * on their own tags (the TCP link: 2 B) pass a smaller value. Incoming frames still accept 64 KiB.
   */
  maxFrameSize?: number;
}

export type SyncSessionPhase =
  'INIT' | 'AWAIT_SUMMARY' | 'AWAIT_DIR' | 'AWAIT_ENTRIES' | 'DONE' | 'COMPLETE' | 'ABORTED';

/**
 * Pure, transport-agnostic delta-sync session (no timers, no I/O).
 *
 * Syncs directory (revocations + certs) first, then streams for rooms held in `localRooms`.
 * Enforces frame/byte/entry budgets, teamId pinning, fork detection, and chain-based verification.
 */
export class SyncSession {
  private readonly teamId: Uint8Array;
  private readonly localRooms: LocalRooms;
  private readonly directory: MemberDirectory;
  private readonly store: LogStore;
  private readonly ingestor: LogIngestor;
  private readonly clock: Clock;
  private readonly budget: SyncBudget;
  private readonly logger: Logger;
  private readonly maxFrameSize: number;

  private currentPhase: SyncSessionPhase = 'INIT';
  private localDone = false;
  private remoteDone = false;
  private abortReason: SyncAbortReason | null = null;

  private framesUsed = 0;
  private bytesUsed = 0;
  private entriesUsed = 0;

  // Remote summary accumulation (deduplicated across pages).
  private summaryPagesReceived = 0;
  private remoteSummaryComplete = false;
  private readonly remoteCerts = new Map<string, { peerId: Uint8Array; certHash: Uint8Array }>();
  private readonly remoteRevs = new Map<string, { revokedPeerId: Uint8Array; revSeq: number }>();
  private readonly remoteStreams = new Map<string, StreamHead>();

  // Pending directory wants queue.
  private pendingDirWants: Uint8Array[] = [];
  private pendingRevWants: RevWantItem[] = [];

  // Active stream request tracking for progress / loop guard.
  private readonly skippedStreams = new Set<string>();
  private inFlightStreamHeads = new Map<string, number>();
  private inFlightStreamStored = new Map<string, number>();

  // Internal queue to serialize async receive calls.
  private receiveChain: Promise<void> = Promise.resolve();

  public constructor(options: SyncSessionOptions) {
    const teamId = options.teamId ?? options.directory.teamId;
    if (teamId.byteLength !== SHA256_SIZE) {
      throw new RangeError(`teamId must be ${SHA256_SIZE} bytes`);
    }
    this.teamId = teamId.slice();
    this.localRooms = options.localRooms;
    this.directory = options.directory;
    this.store = options.store;
    this.clock = options.clock ?? { nowSec: () => 0 };
    this.logger = options.logger ?? createLogger('core/sync');
    const maxFrameSize = options.maxFrameSize ?? MAX_FRAME_SIZE;
    if (!Number.isInteger(maxFrameSize) || maxFrameSize > MAX_FRAME_SIZE) {
      throw new RangeError(`maxFrameSize must be an integer <= ${MAX_FRAME_SIZE}`);
    }
    this.maxFrameSize = maxFrameSize;
    this.ingestor = new LogIngestor({
      localRooms: options.localRooms,
      directory: options.directory,
      store: options.store,
      verifier: options.verifier ?? DEFAULT_SIGNATURE_VERIFIER,
      logger: this.logger,
    });
    this.budget = {
      maxFrames: options.budget?.maxFrames ?? DEFAULT_SYNC_BUDGET.maxFrames,
      maxBytes: options.budget?.maxBytes ?? DEFAULT_SYNC_BUDGET.maxBytes,
      maxEntries: options.budget?.maxEntries ?? DEFAULT_SYNC_BUDGET.maxEntries,
    };
  }

  public get phase(): SyncSessionPhase {
    return this.currentPhase;
  }

  public get abortedReason(): SyncAbortReason | null {
    return this.abortReason;
  }

  private chargeFramesAndBytes(frameCount: number, byteCount: number): SyncAbortReason | null {
    if (this.framesUsed + frameCount > this.budget.maxFrames) {
      return 'BUDGET_FRAMES';
    }
    if (this.bytesUsed + byteCount > this.budget.maxBytes) {
      return 'BUDGET_BYTES';
    }
    this.framesUsed += frameCount;
    this.bytesUsed += byteCount;
    return null;
  }

  private chargeEntries(entryCount: number): SyncAbortReason | null {
    if (this.entriesUsed + entryCount > this.budget.maxEntries) {
      return 'BUDGET_ENTRIES';
    }
    this.entriesUsed += entryCount;
    return null;
  }

  private abort(reason: SyncAbortReason, events: SyncEvent[], detail?: string): SyncReceiveResult {
    this.currentPhase = 'ABORTED';
    this.abortReason = reason;
    const evt: SyncEvent =
      detail !== undefined ? { type: 'ABORTED', reason, detail } : { type: 'ABORTED', reason };
    events.push(evt);
    this.logger.warn('Sync session aborted', { reason, ...(detail ? { detail } : {}) });
    return { out: [], events };
  }

  private pushOutgoing(out: Uint8Array[], frame: Uint8Array, events: SyncEvent[]): boolean {
    const budgetErr = this.chargeFramesAndBytes(1, frame.byteLength);
    if (budgetErr !== null) {
      this.abort(budgetErr, events);
      out.length = 0;
      return false;
    }
    out.push(frame);
    return true;
  }

  /**
   * Starts the sync session by emitting our SUMMARY frame(s).
   */
  public async start(): Promise<Uint8Array[]> {
    if (this.currentPhase !== 'INIT') {
      return [];
    }
    const dirSummary = this.directory.summary();
    const allStreams = await this.store.getStreams();
    const localStreams = allStreams.filter((s) => this.localRooms.has(s.roomId));
    const pages = encodeSummaryPages(
      this.teamId,
      dirSummary,
      localStreams,
      this.maxFrameSize - FRAME_HEADER_SIZE
    );

    let totalBytes = 0;
    for (let i = 0; i < pages.length; i += 1) {
      totalBytes += pages[i].byteLength;
    }
    const budgetErr = this.chargeFramesAndBytes(pages.length, totalBytes);
    if (budgetErr !== null) {
      this.currentPhase = 'ABORTED';
      this.abortReason = budgetErr;
      return [];
    }

    this.currentPhase = 'AWAIT_SUMMARY';
    return pages;
  }

  /**
   * Processes one incoming binary sync frame. Never throws on untrusted bytes.
   */
  public async receive(frameBytes: Uint8Array): Promise<SyncReceiveResult> {
    let result!: SyncReceiveResult;
    const run = this.receiveChain.then(async () => {
      result = await this.receiveInternal(frameBytes);
    });
    this.receiveChain = run.catch(() => undefined);
    await run;
    return result;
  }

  private async receiveInternal(frameBytes: Uint8Array): Promise<SyncReceiveResult> {
    const events: SyncEvent[] = [];
    const out: Uint8Array[] = [];

    if (this.currentPhase === 'ABORTED') {
      return { out, events };
    }

    // Defensive guard against non-Uint8Array or oversize input.
    if (!(frameBytes instanceof Uint8Array)) {
      return this.abort('BAD_FRAME', events, 'NOT_UINT8ARRAY');
    }
    if (frameBytes.byteLength > MAX_FRAME_SIZE) {
      return this.abort('FRAME_TOO_LARGE', events);
    }

    const inBudgetErr = this.chargeFramesAndBytes(1, frameBytes.byteLength);
    if (inBudgetErr !== null) {
      return this.abort(inBudgetErr, events);
    }

    const decoded = decodeFrame(frameBytes);
    if (!decoded.ok) {
      if (decoded.reason === 'FRAME_TOO_LARGE') {
        return this.abort('FRAME_TOO_LARGE', events);
      }
      return this.abort('BAD_FRAME', events, decoded.reason);
    }

    const frame = decoded.frame;
    switch (frame.type) {
      case FrameType.SUMMARY:
        return this.handleSummary(frame.body, out, events);
      case FrameType.WANT:
        return this.handleWant(frame.body, out, events);
      case FrameType.DIR:
        return this.handleDir(frame.body, out, events);
      case FrameType.ENTRIES:
        return this.handleEntries(frame.body, out, events);
      case FrameType.DONE:
        return this.handleDone(out, events);
    }
  }

  private async handleSummary(
    body: SummaryBody,
    out: Uint8Array[],
    events: SyncEvent[]
  ): Promise<SyncReceiveResult> {
    if (!constantTimeEqual(body.teamId, this.teamId)) {
      return this.abort('TEAM_MISMATCH', events);
    }
    if (this.remoteSummaryComplete) {
      return { out, events };
    }
    this.summaryPagesReceived += 1;
    if (this.summaryPagesReceived > MAX_SUMMARY_PAGES) {
      return this.abort('SUMMARY_TOO_LARGE', events);
    }

    for (let i = 0; i < body.dirItems.length; i += 1) {
      const item = body.dirItems[i];
      this.remoteCerts.set(bytesToHex(item.peerId), item);
    }
    for (let i = 0; i < body.revItems.length; i += 1) {
      const item = body.revItems[i];
      const hex = bytesToHex(item.revokedPeerId);
      const existing = this.remoteRevs.get(hex);
      if (existing === undefined || item.revSeq > existing.revSeq) {
        this.remoteRevs.set(hex, item);
      }
    }
    for (let i = 0; i < body.streamItems.length; i += 1) {
      const item = body.streamItems[i];
      this.remoteStreams.set(streamKey(item.roomId, bytesToHex(item.author)), item);
    }

    if (body.more) {
      return { out, events };
    }

    this.remoteSummaryComplete = true;
    this.computePendingDirWants();

    if (this.pendingDirWants.length > 0 || this.pendingRevWants.length > 0) {
      this.sendNextDirWant(out, events);
      return { out, events };
    }

    await this.requestNextStreams(out, events);
    return { out, events };
  }

  private computePendingDirWants(): void {
    const localSummary = this.directory.summary();
    const localCertHashByHex = new Map<string, Uint8Array>();
    for (let i = 0; i < localSummary.certs.length; i += 1) {
      localCertHashByHex.set(
        bytesToHex(localSummary.certs[i].peerId),
        localSummary.certs[i].certHash
      );
    }
    const localRevSeqByHex = new Map<string, number>();
    for (let i = 0; i < localSummary.revocations.length; i += 1) {
      localRevSeqByHex.set(
        bytesToHex(localSummary.revocations[i].revokedPeerId),
        localSummary.revocations[i].revSeq
      );
    }

    // Request revocations we lack or hold at a lower revSeq.
    const revWants: RevWantItem[] = [];
    for (const [peerHex, remoteRev] of this.remoteRevs.entries()) {
      const localSeq = localRevSeqByHex.get(peerHex);
      if (localSeq === undefined || remoteRev.revSeq > localSeq) {
        revWants.push({
          revokedPeerId: remoteRev.revokedPeerId.slice(),
          revSeq: remoteRev.revSeq,
        });
      }
    }
    revWants.sort((a, b) => compareBytes(a.revokedPeerId, b.revokedPeerId));

    // Request certs for non-revoked peers we lack or whose certHash differs.
    const dirWants: Uint8Array[] = [];
    for (const [peerHex, remoteCert] of this.remoteCerts.entries()) {
      if (localRevSeqByHex.has(peerHex) || this.remoteRevs.has(peerHex)) {
        continue;
      }
      const localHash = localCertHashByHex.get(peerHex);
      if (localHash === undefined || !constantTimeEqual(localHash, remoteCert.certHash)) {
        dirWants.push(remoteCert.peerId.slice());
      }
    }
    dirWants.sort(compareBytes);

    this.pendingRevWants = revWants;
    this.pendingDirWants = dirWants;
  }

  private sendNextDirWant(out: Uint8Array[], events: SyncEvent[]): void {
    const dirChunk = this.pendingDirWants.splice(0, MAX_DIR_WANTS);
    const revChunk = this.pendingRevWants.splice(0, MAX_REV_WANTS);
    const wantFrame = encodeWantFrame({
      dirWants: dirChunk,
      revWants: revChunk,
      streamWants: [],
    });
    if (this.pushOutgoing(out, wantFrame, events)) {
      this.currentPhase = 'AWAIT_DIR';
    }
  }

  private async handleWant(
    body: WantBody,
    out: Uint8Array[],
    events: SyncEvent[]
  ): Promise<SyncReceiveResult> {
    const answered = await answerWant(
      body,
      this.directory,
      this.store,
      this.localRooms,
      this.maxFrameSize
    );
    const entryBudgetErr = this.chargeEntries(answered.entriesCount);
    if (entryBudgetErr !== null) {
      return this.abort(entryBudgetErr, events);
    }

    for (let i = 0; i < answered.frames.length; i += 1) {
      if (!this.pushOutgoing(out, answered.frames[i], events)) {
        return { out, events };
      }
    }
    return { out, events };
  }

  private async handleDir(
    body: DirBody,
    out: Uint8Array[],
    events: SyncEvent[]
  ): Promise<SyncReceiveResult> {
    let revocationsAdded = 0;
    let certsAdded = 0;

    // Apply revocations BEFORE certs so a revocation in the same frame wins.
    for (let i = 0; i < body.revocations.length; i += 1) {
      const res = this.directory.addRevocation(body.revocations[i]);
      if (res.ok && (res.status === 'ADDED' || res.status === 'REPLACED')) {
        revocationsAdded += 1;
      }
    }

    const nowSec = this.clock.nowSec();
    for (let i = 0; i < body.certs.length; i += 1) {
      const res = this.directory.addCert(body.certs[i], nowSec);
      if (res.ok && (res.status === 'ADDED' || res.status === 'REPLACED')) {
        certsAdded += 1;
      }
    }

    if (certsAdded > 0 || revocationsAdded > 0) {
      events.push({ type: 'DIR_UPDATED', certsAdded, revocationsAdded });
    }

    if (this.currentPhase === 'AWAIT_DIR') {
      if (this.pendingDirWants.length > 0 || this.pendingRevWants.length > 0) {
        this.sendNextDirWant(out, events);
      } else {
        await this.requestNextStreams(out, events);
      }
    }

    return { out, events };
  }

  private async handleEntries(
    body: EntriesBody,
    out: Uint8Array[],
    events: SyncEvent[]
  ): Promise<SyncReceiveResult> {
    const entryBudgetErr = this.chargeEntries(body.entries.length);
    if (entryBudgetErr !== null) {
      return this.abort(entryBudgetErr, events);
    }

    const decodedEntries: LogEntry[] = [];
    for (let i = 0; i < body.entries.length; i += 1) {
      const decoded = decodeEntry(body.entries[i]);
      if (!decoded.ok) {
        return this.abort('BAD_ENTRY', events, decoded.reason);
      }
      decodedEntries.push(decoded.entry);
    }

    const ingestRes = await this.ingestor.ingestRun(decodedEntries);

    for (let i = 0; i < ingestRes.runs.length; i += 1) {
      const run = ingestRes.runs[i];
      const sKey = streamKey(run.roomId, bytesToHex(run.author));
      if (run.storedCount > 0) {
        this.inFlightStreamStored.set(
          sKey,
          (this.inFlightStreamStored.get(sKey) ?? 0) + run.storedCount
        );
      }
      if (run.status === 'CONFLICT' && run.conflict !== undefined) {
        this.skippedStreams.add(sKey);
        events.push({
          type: 'CONFLICT',
          roomId: run.conflict.roomId,
          author: run.conflict.author,
          seq: run.conflict.seq,
          hashA: run.conflict.hashA,
          hashB: run.conflict.hashB,
          source: 'ENTRY',
        });
      } else if (
        run.status === 'REVOKED' ||
        run.status === 'BROKEN_LINK' ||
        run.status === 'BAD_SIGNATURE'
      ) {
        this.skippedStreams.add(sKey);
      } else if (run.status === 'NEEDS_CERT') {
        this.skippedStreams.add(sKey);
        events.push({ type: 'NEEDS_CERT', peerId: run.author.slice() });
      }
    }

    if (ingestRes.totalStored > 0) {
      events.push({ type: 'ENTRIES_INGESTED', storedCount: ingestRes.totalStored });
    }

    if (!body.more && this.currentPhase === 'AWAIT_ENTRIES') {
      // Loop guard: drop any requested stream that made zero progress in this round.
      for (const [sKey, prevHead] of this.inFlightStreamHeads.entries()) {
        const remote = this.remoteStreams.get(sKey);
        if (remote === undefined) {
          continue;
        }
        const curHead = (await this.store.getHead(remote.roomId, remote.author))?.head ?? 0;
        const stored = this.inFlightStreamStored.get(sKey) ?? 0;
        if (curHead <= prevHead && stored === 0) {
          this.skippedStreams.add(sKey);
        }
      }
      this.inFlightStreamHeads.clear();
      this.inFlightStreamStored.clear();

      await this.requestNextStreams(out, events);
    }

    return { out, events };
  }

  private async requestNextStreams(out: Uint8Array[], events: SyncEvent[]): Promise<void> {
    const streamWants: StreamWantItem[] = [];
    const nextInFlight = new Map<string, number>();

    const sortedRemote = Array.from(this.remoteStreams.entries()).sort((a, b) => {
      if (a[1].roomId !== b[1].roomId) {
        return a[1].roomId < b[1].roomId ? -1 : 1;
      }
      return compareBytes(a[1].author, b[1].author);
    });

    for (let i = 0; i < sortedRemote.length; i += 1) {
      if (streamWants.length >= MAX_STREAM_WANTS) {
        break;
      }
      const [sKey, remote] = sortedRemote[i];
      if (this.skippedStreams.has(sKey)) {
        continue;
      }
      // Ignore streams for rooms this device does not hold a key for.
      if (!this.localRooms.has(remote.roomId)) {
        this.skippedStreams.add(sKey);
        continue;
      }
      // Skip streams from revoked authors.
      if (this.directory.isRevoked(remote.author)) {
        this.skippedStreams.add(sKey);
        continue;
      }
      // Skip streams whose author cert is still missing after directory sync.
      if (this.directory.getCert(remote.author) === null) {
        this.skippedStreams.add(sKey);
        events.push({ type: 'NEEDS_CERT', peerId: remote.author.slice() });
        continue;
      }

      // Fork detection at remote.head (covers both equal head and overlapping head).
      if (remote.head > 0) {
        const localAtRemoteHead = await this.store.getEntry(
          remote.roomId,
          remote.author,
          remote.head
        );
        if (
          localAtRemoteHead !== null &&
          !constantTimeEqual(localAtRemoteHead.entryHash, remote.headHash)
        ) {
          this.skippedStreams.add(sKey);
          events.push({
            type: 'CONFLICT',
            roomId: remote.roomId,
            author: remote.author.slice(),
            seq: remote.head,
            hashA: localAtRemoteHead.entryHash.slice(),
            hashB: remote.headHash.slice(),
            source: 'SUMMARY',
          });
          continue;
        }
      }

      const localHead = await this.store.getHead(remote.roomId, remote.author);
      const ourHead = localHead?.head ?? 0;
      const targetMax = remote.maxSeq > remote.head ? remote.maxSeq : remote.head;
      if (targetMax <= ourHead) {
        continue;
      }

      const missing = targetMax - ourHead;
      const maxCount = missing > MAX_WANT_COUNT ? MAX_WANT_COUNT : missing;
      streamWants.push({
        roomId: remote.roomId,
        author: remote.author.slice(),
        fromSeq: ourHead + 1,
        maxCount,
      });
      nextInFlight.set(sKey, ourHead);
    }

    if (streamWants.length > 0) {
      const wantFrame = encodeWantFrame({
        dirWants: [],
        revWants: [],
        streamWants,
      });
      if (this.pushOutgoing(out, wantFrame, events)) {
        this.inFlightStreamHeads = nextInFlight;
        this.inFlightStreamStored = new Map<string, number>();
        this.currentPhase = 'AWAIT_ENTRIES';
      }
      return;
    }

    // Nothing left to request -> send DONE.
    if (!this.localDone) {
      const doneFrame = encodeDoneFrame();
      if (this.pushOutgoing(out, doneFrame, events)) {
        this.localDone = true;
        this.currentPhase = this.remoteDone ? 'COMPLETE' : 'DONE';
        if (this.currentPhase === 'COMPLETE') {
          events.push({ type: 'COMPLETE' });
        }
      }
    }
  }

  private handleDone(out: Uint8Array[], events: SyncEvent[]): SyncReceiveResult {
    this.remoteDone = true;
    if (this.localDone && this.currentPhase !== 'COMPLETE') {
      this.currentPhase = 'COMPLETE';
      events.push({ type: 'COMPLETE' });
    }
    return { out, events };
  }
}
