import { ed25519Verify, hashSha256, utf8ToBytes, type RandomSource } from '../core/crypto';
import { MemberDirectory, type SignatureVerifier } from '../core/directory';
import { MemberRole, generateDeviceIdentity, generateTeamRoot, issueCert } from '../core/identity';
import {
  ENTRY_FIXED_SIZE,
  ENTRY_SIGNATURE_SIZE,
  ENTRY_VERSION,
  EntryKind,
  LogWriter,
  ZERO_HASH,
  compareTimelineKeys,
  createSignedEntry,
  decodeEntry,
  entryToTimelineKey,
  type LogEntry,
  type TimelineKey,
} from '../core/log';
import { createLogger, type Logger } from '../core/logger';
import { bytesEqual } from '../core/protocol';
import { SyncSession } from '../core/sync';
import {
  SqliteDirectoryStorage,
  SqliteLogStore,
  fromSqlBlob,
  measureDatabaseSizeBytes,
  migrateDatabase,
  readConnectionPragmas,
  type SqlDatabase,
  type SqliteConnectionPragmas,
} from '../data';

const log = createLogger('services/chatBenchmarks');

const SILENT_LOGGER: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

function nowMs(): number {
  const perf = (globalThis as { performance?: { now?: () => number } }).performance;
  if (perf && typeof perf.now === 'function') {
    return perf.now();
  }
  return Date.now();
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

function makeSeededRng(seed: number): RandomSource {
  let state = seed >>> 0 || 1;
  return {
    bytes(n: number): Uint8Array {
      const out = new Uint8Array(n);
      for (let i = 0; i < n; i += 1) {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        state >>>= 0;
        out[i] = state & 0xff;
      }
      return out;
    },
  };
}

/**
 * Builds an unvalidated structurally-valid LogEntry (dummy 64-byte signature) for
 * benchmark 6b (20,000-row timeline query timing ONLY — avoids 260 s of Ed25519 signing).
 */
function buildUnvalidatedEntry(
  roomId: number,
  authorPeerId: Uint8Array,
  seq: number,
  prevHash: Uint8Array,
  claimedAt: number,
  text: string
): LogEntry {
  const payload = utf8ToBytes(text);
  const unsignedLen = ENTRY_FIXED_SIZE + payload.byteLength;
  const rawBytes = new Uint8Array(unsignedLen + ENTRY_SIGNATURE_SIZE);
  const view = new DataView(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength);
  view.setUint8(0, ENTRY_VERSION);
  view.setUint8(1, EntryKind.CHAT_TEXT);
  view.setUint32(2, roomId, false);
  rawBytes.set(authorPeerId, 6);
  view.setUint32(38, seq, false);
  rawBytes.set(prevHash, 42);
  view.setUint32(74, claimedAt, false);
  view.setUint16(78, payload.byteLength, false);
  rawBytes.set(payload, ENTRY_FIXED_SIZE);

  const entryHash = hashSha256(rawBytes.subarray(0, unsignedLen));
  const signature = rawBytes.slice(unsignedLen); // 64 zero bytes (unvalidated)
  return {
    version: ENTRY_VERSION,
    kind: EntryKind.CHAT_TEXT,
    roomId,
    authorPeerId: authorPeerId.slice(),
    seq,
    prevHash: prevHash.slice(),
    claimedAt,
    payload,
    text,
    signature,
    entryHash,
    rawBytes,
  };
}

export interface LateJoinBenchmarkResult {
  entryCount: number;
  authorCount: number;
  seedBuildMs: number;
  syncTotalMs: number;
  frames: number;
  entryVerifications: number;
  certVerifications: number;
  targetDbBytes: number;
  uiTickDelta: number;
  uiTickIntervalMs: number;
  uiTickExpected: number;
}

function isStrictlyDescendingTimeline(entries: readonly LogEntry[]): boolean {
  for (let i = 1; i < entries.length; i += 1) {
    const cmp = compareTimelineKeys(
      entryToTimelineKey(entries[i - 1]),
      entryToTimelineKey(entries[i])
    );
    if (cmp <= 0) {
      return false;
    }
  }
  return true;
}

async function fetchKeyAtOffset(
  db: SqlDatabase,
  roomId: number,
  offset: number
): Promise<TimelineKey | undefined> {
  const rows = await db.all<{ raw: unknown }>(
    'SELECT raw FROM entries WHERE room_id = ? ORDER BY claimed_at DESC, author DESC, seq DESC LIMIT 1 OFFSET ?',
    [roomId, offset]
  );
  if (rows.length === 0) {
    return undefined;
  }
  const decoded = decodeEntry(fromSqlBlob(rows[0].raw, 'raw'));
  return decoded.ok ? entryToTimelineKey(decoded.entry) : undefined;
}

export interface TimelineQueryBenchmarkResult {
  smallCount: number;
  largeCount: number;
  pageSize: number;
  entries2kPage1Count: number;
  entries2kPage2Count: number;
  entries2kDeepOffset: number;
  entries2kDeepPageCount: number;
  entries2kOrdered: boolean;
  entries2kPage1Ms: number;
  entries2kPage2Ms: number;
  entries2kDeepPageMs: number;
  entries2kAvgMs: number;
  entries20kInsertMs: number;
  entries20kPage1Count: number;
  entries20kPage2Count: number;
  entries20kDeepOffset: number;
  entries20kDeepPageCount: number;
  entries20kOrdered: boolean;
  entries20kPage1Ms: number;
  entries20kPage2Ms: number;
  entries20kDeepPageMs: number;
  entries20kAvgMs: number;
  entries20kDbBytes: number;
}

export interface SendTextBenchmarkResult {
  sequentialCount: number;
  singleSendMs: number;
  fiftySendsTotalMs: number;
  fiftySendsAvgMs: number;
}

export interface StandaloneSendTextReport {
  runtime: string;
  devMode: boolean;
  pragmas: SqliteConnectionPragmas;
  sendText: SendTextBenchmarkResult;
  tempDbDeleted: boolean;
}

export interface RunSendTextBenchmarkOptions {
  openDatabase: (name: string) => Promise<SqlDatabase>;
  deleteDatabase: (name: string) => Promise<void>;
  onProgress?: (stage: string) => void;
  sequentialSendCount?: number;
}

export interface ChatBenchmarksReport {
  runtime: string;
  devMode: boolean;
  blobUint8ArrayVerified: boolean;
  lateJoin: LateJoinBenchmarkResult;
  timelineQuery: TimelineQueryBenchmarkResult;
  sendText: SendTextBenchmarkResult;
  tempDbsDeleted: boolean;
}

export interface RunChatBenchmarksOptions {
  /** Injected SqlDatabase factory (no expo-sqlite import in chatBenchmarks.ts). */
  openDatabase: (name: string) => Promise<SqlDatabase>;
  deleteDatabase: (name: string) => Promise<void>;
  onProgress?: (stage: string) => void;
  getTickCount?: () => number;
  /** Interval in ms of the UI tick counter (default: 100 ms). */
  uiTickIntervalMs?: number;
  /** Per-author entry counts for 6a (default: [667, 667, 666] = 2,000 entries). */
  lateJoinCounts?: readonly number[];
  /** Unvalidated row count for 6b large timeline query (default: 20,000). */
  largeTimelineCount?: number;
  /** Page size for 6b timeline queries (default: 50). */
  timelinePageSize?: number;
  /** Sequential sendText count for 6c (default: 50). */
  sequentialSendCount?: number;
}

function detectRuntime(): string {
  const g = globalThis as { HermesInternal?: unknown };
  return g.HermesInternal ? 'Hermes' : 'JS (non-Hermes)';
}

/**
 * Runs on-device persistence & sync benchmarks (6a, 6b, 6c) using temporary SQLite DBs
 * that are always closed and deleted afterward. Yields to the event loop between frames
 * and insert chunks in this driver (never inside `src/core`).
 */
export async function runChatBenchmarks(
  options: RunChatBenchmarksOptions
): Promise<ChatBenchmarksReport> {
  const openDb = options.openDatabase;
  const deleteDb = options.deleteDatabase;
  const progress = options.onProgress ?? (() => undefined);
  const getTicks = options.getTickCount ?? (() => 0);
  const uiTickIntervalMs = options.uiTickIntervalMs ?? 100;
  const authorCounts = options.lateJoinCounts ?? [667, 667, 666];
  const expectedLateJoinTotal = authorCounts.reduce((acc, n) => acc + n, 0);
  const largeTimelineCount = options.largeTimelineCount ?? 20_000;
  const timelinePageSize = options.timelinePageSize ?? 50;
  const sequentialSendCount = options.sequentialSendCount ?? 50;

  const seedDbName = 'wt_bench_seed_tmp.db';
  const targetDbName = 'wt_bench_target_tmp.db';
  const q20kDbName = 'wt_bench_20k_tmp.db';
  const sendDbName = 'wt_bench_send_tmp.db';
  const tempNames = [seedDbName, targetDbName, q20kDbName, sendDbName];

  const openHandles = new Map<string, SqlDatabase>();
  const openTemp = async (name: string): Promise<SqlDatabase> => {
    try {
      await deleteDb(name);
    } catch {
      // Ignore if temp DB does not exist yet.
    }
    const db = await openDb(name);
    openHandles.set(name, db);
    const mig = await migrateDatabase(db);
    if (!mig.ok) {
      throw new Error(`Temp DB migration failed (${name}): ${mig.reason}`);
    }
    return db;
  };
  const closeAndDeleteTemp = async (name: string): Promise<void> => {
    const handle = openHandles.get(name);
    if (handle) {
      openHandles.delete(name);
      await handle.close();
    }
    await deleteDb(name);
  };

  let tempDbsDeleted = false;

  try {
    const rng = makeSeededRng(0x4b01);

    // ------------------------------------------------------------------
    // 0. Verify native Uint8Array BLOB binding roundtrip (including subarray)
    // ------------------------------------------------------------------
    progress('Verifying Uint8Array BLOB binding...');
    await yieldToEventLoop();
    const seedDb = await openTemp(seedDbName);
    const blobFull = new Uint8Array(64);
    for (let i = 0; i < 64; i += 1) {
      blobFull[i] = i === 0 ? 0x00 : i === 31 ? 0xff : (i * 37) & 0xff;
    }
    const blobSlice = blobFull.subarray(16, 48); // non-zero byteOffset (32 bytes)
    await seedDb.run(
      'INSERT INTO conflicts (room_id, author, seq, hash_a, hash_b) VALUES (?, ?, ?, ?, ?)',
      [999, blobSlice, 1, blobSlice, blobSlice]
    );
    const seedLogCheck = new SqliteLogStore(seedDb);
    const checkConflicts = await seedLogCheck.conflicts();
    const blobUint8ArrayVerified =
      checkConflicts.length === 1 &&
      bytesEqual(checkConflicts[0].author, blobSlice) &&
      bytesEqual(checkConflicts[0].hashA, blobSlice);
    await seedDb.run('DELETE FROM conflicts WHERE room_id = ?', [999]);
    if (!blobUint8ArrayVerified) {
      throw new Error('Uint8Array BLOB roundtrip verification failed');
    }

    // ------------------------------------------------------------------
    // 6a. Synthetic late join: 3 authors, 2,000 signed entries (667/667/666)
    // ------------------------------------------------------------------
    progress('6a: Generating 3 synthetic authors & 2,000 signed entries...');
    await yieldToEventLoop();

    const root = generateTeamRoot(rng);
    const seedStore = new SqliteLogStore(seedDb);
    const seedDir = new MemberDirectory(root.publicKey, { logger: SILENT_LOGGER });
    const seedDirStore = new SqliteDirectoryStorage(seedDb);

    const seedBuildStart = nowMs();
    for (let a = 0; a < authorCounts.length; a += 1) {
      const author = generateDeviceIdentity(rng);
      const cert = issueCert(
        {
          teamId: root.teamId,
          signingPub: author.signingPublicKey,
          agreementPub: author.agreementPublicKey,
          role: MemberRole.MEMBER,
          issuedAt: 1000 + a,
          notAfter: 0,
          name: `Synth-${a + 1}`,
        },
        root.privateKey
      );
      seedDir.addCert(cert, 2000);

      let prevHash: Uint8Array = ZERO_HASH;
      const chunk: LogEntry[] = [];
      for (let seq = 1; seq <= authorCounts[a]; seq += 1) {
        const entry = createSignedEntry(
          {
            kind: EntryKind.CHAT_TEXT,
            roomId: 1,
            authorPeerId: author.peerId,
            seq,
            prevHash,
            claimedAt: 1_700_000_000 + a * 1000 + seq,
            payload: `Bench author ${a + 1} message #${seq}`,
          },
          author.signingPrivateKey
        );
        chunk.push(entry);
        prevHash = entry.entryHash;
        if (chunk.length >= 25) {
          await seedStore.putEntries(chunk);
          chunk.length = 0;
          progress(`6a: Signing seed DB (author ${a + 1}/3, seq ${seq}/${authorCounts[a]})...`);
          await yieldToEventLoop();
        }
      }
      if (chunk.length > 0) {
        await seedStore.putEntries(chunk);
      }
    }
    await seedDirStore.persistFromDirectory(seedDir);
    const seedBuildMs = nowMs() - seedBuildStart;

    // Now sync seedDb -> fresh targetDb using two SyncSessions wired in memory
    progress('6a: Syncing 2,000 entries into fresh SQLite DB...');
    await yieldToEventLoop();

    const targetDb = await openTemp(targetDbName);
    const targetStore = new SqliteLogStore(targetDb);
    const targetDirStore = new SqliteDirectoryStorage(targetDb);

    let certVerifications = 0;
    const targetCertVerifier: SignatureVerifier = {
      verify(sig, msg, pub) {
        certVerifications += 1;
        return ed25519Verify(sig, msg, pub);
      },
    };
    let entryVerifications = 0;
    const targetEntryVerifier: SignatureVerifier = {
      verify(sig, msg, pub) {
        entryVerifications += 1;
        return ed25519Verify(sig, msg, pub);
      },
    };

    const targetDir = new MemberDirectory(root.publicKey, {
      verifier: targetCertVerifier,
      logger: SILENT_LOGGER,
    });
    const localRooms = new Set([1]);
    const clock = { nowSec: () => 5000 };

    const sessionSeed = new SyncSession({
      localRooms,
      directory: seedDir,
      store: seedStore,
      clock,
      budget: { maxFrames: 512, maxBytes: 8 * 1024 * 1024, maxEntries: 10_000 },
      logger: SILENT_LOGGER,
    });
    const sessionTarget = new SyncSession({
      localRooms,
      directory: targetDir,
      store: targetStore,
      verifier: targetEntryVerifier,
      clock,
      budget: { maxFrames: 512, maxBytes: 8 * 1024 * 1024, maxEntries: 10_000 },
      logger: SILENT_LOGGER,
    });

    const startTicks = getTicks();
    const syncStart = nowMs();

    const toTarget: Uint8Array[] = [];
    const toSeed: Uint8Array[] = [];
    toTarget.push(...(await sessionSeed.start()));
    toSeed.push(...(await sessionTarget.start()));

    let frames = 0;
    while (toTarget.length > 0 || toSeed.length > 0) {
      if (toTarget.length > 0) {
        const frame = toTarget.shift()!;
        frames += 1;
        const res = await sessionTarget.receive(frame);
        toSeed.push(...res.out);
        await yieldToEventLoop();
      }
      if (toSeed.length > 0) {
        const frame = toSeed.shift()!;
        frames += 1;
        const res = await sessionSeed.receive(frame);
        toTarget.push(...res.out);
        await yieldToEventLoop();
      }
    }

    await targetDirStore.persistFromDirectory(targetDir);
    const syncTotalMs = nowMs() - syncStart;
    const uiTickDelta = getTicks() - startTicks;

    if (sessionSeed.phase !== 'COMPLETE' || sessionTarget.phase !== 'COMPLETE') {
      throw new Error(
        `6a late join did not complete: seed=${sessionSeed.phase}, target=${sessionTarget.phase}`
      );
    }
    const targetStreams = await targetStore.getStreams();
    const syncedCount = targetStreams.reduce((acc, s) => acc + s.head, 0);
    if (syncedCount !== expectedLateJoinTotal) {
      throw new Error(`6a synced ${syncedCount} entries, expected ${expectedLateJoinTotal}`);
    }
    const targetDbBytes = await measureDatabaseSizeBytes(targetDb);
    await closeAndDeleteTemp(seedDbName);

    // ------------------------------------------------------------------
    // 6b. Timeline page query with small (lateJoin) and large entry counts
    // ------------------------------------------------------------------
    progress(`6b: Measuring timeline(${timelinePageSize}) on ${expectedLateJoinTotal} entries...`);
    await yieldToEventLoop();

    const t2kP1Start = nowMs();
    const page2k1 = await targetStore.timeline(1, { limit: timelinePageSize });
    const entries2kPage1Ms = nowMs() - t2kP1Start;

    const t2kP2Start = nowMs();
    const page2k2 = await targetStore.timeline(1, {
      beforeKey: page2k1.nextBeforeKey ?? undefined,
      limit: timelinePageSize,
    });
    const entries2kPage2Ms = nowMs() - t2kP2Start;
    const entries2kDeepOffset = Math.floor(expectedLateJoinTotal / 2);
    const deepCursor2k = await fetchKeyAtOffset(targetDb, 1, entries2kDeepOffset);
    const t2kDeepStart = nowMs();
    const page2kDeep = await targetStore.timeline(1, {
      beforeKey: deepCursor2k,
      limit: timelinePageSize,
    });
    const entries2kDeepPageMs = nowMs() - t2kDeepStart;
    const entries2kOrdered =
      isStrictlyDescendingTimeline([...page2k1.entries, ...page2k2.entries]) &&
      isStrictlyDescendingTimeline(page2kDeep.entries);

    const t2kLoopStart = nowMs();
    for (let i = 0; i < 10; i += 1) {
      await targetStore.timeline(1, { limit: timelinePageSize });
    }
    const entries2kAvgMs = (nowMs() - t2kLoopStart) / 10;
    await closeAndDeleteTemp(targetDbName);

    progress(`6b: Inserting ${largeTimelineCount} unvalidated entries (query timing only)...`);
    await yieldToEventLoop();

    const q20kDb = await openTemp(q20kDbName);
    const q20kStore = new SqliteLogStore(q20kDb);
    const dummyAuthors = [rng.bytes(32), rng.bytes(32), rng.bytes(32), rng.bytes(32)];
    const prevHashes: Uint8Array[] = dummyAuthors.map(() => ZERO_HASH.slice());
    const seqs = [0, 0, 0, 0];

    const ins20kStart = nowMs();
    const CHUNK_SIZE = 1000;
    for (let inserted = 0; inserted < largeTimelineCount; inserted += CHUNK_SIZE) {
      const remaining = largeTimelineCount - inserted;
      const chunkLen = remaining < CHUNK_SIZE ? remaining : CHUNK_SIZE;
      const batch: LogEntry[] = [];
      for (let j = 0; j < chunkLen; j += 1) {
        const idx = (inserted + j) % dummyAuthors.length;
        seqs[idx] += 1;
        const entry = buildUnvalidatedEntry(
          1,
          dummyAuthors[idx],
          seqs[idx],
          prevHashes[idx],
          1_700_000_000 + inserted + j,
          `Query-only message #${inserted + j + 1}`
        );
        prevHashes[idx] = entry.entryHash;
        batch.push(entry);
      }
      await q20kStore.putEntries(batch);
      progress(`6b: Inserted ${inserted + chunkLen}/${largeTimelineCount} rows...`);
      await yieldToEventLoop();
    }
    const entries20kInsertMs = nowMs() - ins20kStart;

    progress(`6b: Measuring timeline(${timelinePageSize}) on ${largeTimelineCount} entries...`);
    await yieldToEventLoop();

    const t20kP1Start = nowMs();
    const page20k1 = await q20kStore.timeline(1, { limit: timelinePageSize });
    const entries20kPage1Ms = nowMs() - t20kP1Start;

    const t20kP2Start = nowMs();
    const page20k2 = await q20kStore.timeline(1, {
      beforeKey: page20k1.nextBeforeKey ?? undefined,
      limit: timelinePageSize,
    });
    const entries20kPage2Ms = nowMs() - t20kP2Start;
    const entries20kDeepOffset = Math.floor(largeTimelineCount / 2);
    const deepCursor20k = await fetchKeyAtOffset(q20kDb, 1, entries20kDeepOffset);
    const t20kDeepStart = nowMs();
    const page20kDeep = await q20kStore.timeline(1, {
      beforeKey: deepCursor20k,
      limit: timelinePageSize,
    });
    const entries20kDeepPageMs = nowMs() - t20kDeepStart;
    const entries20kOrdered =
      isStrictlyDescendingTimeline([...page20k1.entries, ...page20k2.entries]) &&
      isStrictlyDescendingTimeline(page20kDeep.entries);

    const t20kLoopStart = nowMs();
    for (let i = 0; i < 10; i += 1) {
      await q20kStore.timeline(1, { limit: timelinePageSize });
    }
    const entries20kAvgMs = (nowMs() - t20kLoopStart) / 10;
    const entries20kDbBytes = await measureDatabaseSizeBytes(q20kDb);
    await closeAndDeleteTemp(q20kDbName);

    // ------------------------------------------------------------------
    // 6c. Single sendText latency (sign + insert) and sequential sends
    // ------------------------------------------------------------------
    progress(`6c: Measuring single sendText and ${sequentialSendCount} sequential sends...`);
    await yieldToEventLoop();

    const sendDb = await openTemp(sendDbName);
    const sendStore = new SqliteLogStore(sendDb);
    const senderId = generateDeviceIdentity(rng);
    const writer = new LogWriter(sendStore, senderId);

    const singleStart = nowMs();
    await writer.appendLocal(1, EntryKind.CHAT_TEXT, 'Single send benchmark', 1_700_000_001);
    const singleSendMs = nowMs() - singleStart;
    await yieldToEventLoop();

    const fiftyStart = nowMs();
    for (let i = 1; i <= sequentialSendCount; i += 1) {
      await writer.appendLocal(1, EntryKind.CHAT_TEXT, `Sequential send #${i}`, 1_700_000_010 + i);
    }
    const fiftySendsTotalMs = nowMs() - fiftyStart;
    const fiftySendsAvgMs = sequentialSendCount > 0 ? fiftySendsTotalMs / sequentialSendCount : 0;

    // Close & delete any remaining temporary DBs before reporting.
    progress('Cleaning up temporary benchmark DBs...');
    await closeAndDeleteTemp(sendDbName);
    for (const [name, handle] of openHandles.entries()) {
      openHandles.delete(name);
      await handle.close();
      await deleteDb(name);
    }
    tempDbsDeleted = true;

    const report: ChatBenchmarksReport = {
      runtime: detectRuntime(),
      devMode: typeof __DEV__ !== 'undefined' ? __DEV__ : true,
      blobUint8ArrayVerified,
      lateJoin: {
        entryCount: expectedLateJoinTotal,
        authorCount: authorCounts.length,
        seedBuildMs,
        syncTotalMs,
        frames,
        entryVerifications,
        certVerifications,
        targetDbBytes,
        uiTickDelta,
        uiTickIntervalMs,
        uiTickExpected: uiTickIntervalMs > 0 ? syncTotalMs / uiTickIntervalMs : 0,
      },
      timelineQuery: {
        smallCount: expectedLateJoinTotal,
        largeCount: largeTimelineCount,
        pageSize: timelinePageSize,
        entries2kPage1Count: page2k1.entries.length,
        entries2kPage2Count: page2k2.entries.length,
        entries2kDeepOffset,
        entries2kDeepPageCount: page2kDeep.entries.length,
        entries2kOrdered,
        entries2kPage1Ms,
        entries2kPage2Ms,
        entries2kDeepPageMs,
        entries2kAvgMs,
        entries20kInsertMs,
        entries20kPage1Count: page20k1.entries.length,
        entries20kPage2Count: page20k2.entries.length,
        entries20kDeepOffset,
        entries20kDeepPageCount: page20kDeep.entries.length,
        entries20kOrdered,
        entries20kPage1Ms,
        entries20kPage2Ms,
        entries20kDeepPageMs,
        entries20kAvgMs,
        entries20kDbBytes,
      },
      sendText: {
        sequentialCount: sequentialSendCount,
        singleSendMs,
        fiftySendsTotalMs,
        fiftySendsAvgMs,
      },
      tempDbsDeleted,
    };

    log.info('Chat persistence benchmarks completed', {
      reportText: formatChatBenchmarksReport(report),
    });

    progress('Benchmarks complete');
    return report;
  } finally {
    for (const [name, handle] of openHandles.entries()) {
      openHandles.delete(name);
      try {
        await handle.close();
      } catch {
        // Ignore cleanup close error.
      }
      try {
        await deleteDb(name);
      } catch {
        // Ignore cleanup delete error.
      }
    }
    for (let i = 0; i < tempNames.length; i += 1) {
      try {
        await deleteDb(tempNames[i]);
      } catch {
        // Ignore cleanup delete error.
      }
    }
  }
}

export function formatChatBenchmarksReport(r: ChatBenchmarksReport): string {
  const kb = (bytes: number) => `${(bytes / 1024).toFixed(1)} KiB (${bytes} B)`;
  return [
    `WifiTalkie SQLite & Sync Benchmarks (${r.runtime}, ${r.devMode ? 'DEV' : 'RELEASE'})`,
    `Uint8Array BLOB roundtrip verified: ${r.blobUint8ArrayVerified ? 'PASS' : 'FAIL'}`,
    '',
    `6a) Synthetic Late Join (${r.lateJoin.entryCount} entries, ${r.lateJoin.authorCount} authors)`,
    `  Seed DB build (Ed25519 signs + inserts): ${r.lateJoin.seedBuildMs.toFixed(1)} ms`,
    `  Late-join sync total: ${r.lateJoin.syncTotalMs.toFixed(1)} ms`,
    `  Frames exchanged: ${r.lateJoin.frames}`,
    `  Entry Ed25519 verifications: ${r.lateJoin.entryVerifications}`,
    `  Cert Ed25519 verifications: ${r.lateJoin.certVerifications}`,
    `  Target DB file size: ${kb(r.lateJoin.targetDbBytes)}`,
    `  UI tick counter delta during sync: ${r.lateJoin.uiTickDelta} (interval: ${r.lateJoin.uiTickIntervalMs} ms, expected: ~${r.lateJoin.uiTickExpected.toFixed(1)})`,
    '',
    `6b) Timeline Page Query (${r.timelineQuery.pageSize} rows)`,
    `  ${r.timelineQuery.smallCount} entries — first page: ${r.timelineQuery.entries2kPage1Ms.toFixed(2)} ms | deep page (offset ${r.timelineQuery.entries2kDeepOffset}): ${r.timelineQuery.entries2kDeepPageMs.toFixed(2)} ms | 10x avg: ${r.timelineQuery.entries2kAvgMs.toFixed(2)} ms`,
    `  ${r.timelineQuery.largeCount} entries (unvalidated insert, query timing only) — insert: ${r.timelineQuery.entries20kInsertMs.toFixed(0)} ms | DB: ${kb(r.timelineQuery.entries20kDbBytes)}`,
    `  ${r.timelineQuery.largeCount} entries — first page: ${r.timelineQuery.entries20kPage1Ms.toFixed(2)} ms | deep page (offset ${r.timelineQuery.entries20kDeepOffset}): ${r.timelineQuery.entries20kDeepPageMs.toFixed(2)} ms | 10x avg: ${r.timelineQuery.entries20kAvgMs.toFixed(2)} ms`,
    '',
    '6c) sendText Latency (Ed25519 sign + SQLite insert)',
    `  Single sendText: ${r.sendText.singleSendMs.toFixed(2)} ms`,
    `  ${r.sendText.sequentialCount} sequential sends: ${r.sendText.fiftySendsTotalMs.toFixed(1)} ms total (${r.sendText.fiftySendsAvgMs.toFixed(2)} ms/send)`,
    `Temp DBs deleted: ${r.tempDbsDeleted ? 'YES' : 'NO'}`,
  ].join('\n');
}

/**
 * Standalone 6c benchmark (single sendText + 50 sequential sends) on a temporary SQLite DB
 * deleted immediately afterwards. Reads back PRAGMA synchronous and journal_mode on the DB.
 */
export async function runSendTextBenchmark(
  options: RunSendTextBenchmarkOptions
): Promise<StandaloneSendTextReport> {
  const { openDatabase, deleteDatabase } = options;
  const progress = options.onProgress ?? (() => undefined);
  const sequentialSendCount = options.sequentialSendCount ?? 50;
  const sendDbName = 'wt_bench_6c_only_tmp.db';
  let handle: SqlDatabase | null = null;
  let tempDbDeleted = false;

  try {
    try {
      await deleteDatabase(sendDbName);
    } catch {
      // Ignore if temp DB does not exist yet.
    }

    progress(`6c: Opening temp DB & running single + ${sequentialSendCount}x sendText...`);
    await yieldToEventLoop();

    handle = await openDatabase(sendDbName);
    const mig = await migrateDatabase(handle);
    if (!mig.ok) {
      throw new Error(`Temp DB migration failed (${sendDbName}): ${mig.reason}`);
    }
    const pragmas = await readConnectionPragmas(handle);

    const rng = makeSeededRng(0x6c01);
    const sendStore = new SqliteLogStore(handle);
    const senderId = generateDeviceIdentity(rng);
    const writer = new LogWriter(sendStore, senderId);

    const singleStart = nowMs();
    await writer.appendLocal(1, EntryKind.CHAT_TEXT, 'Single send benchmark', 1_700_000_001);
    const singleSendMs = nowMs() - singleStart;
    await yieldToEventLoop();

    const fiftyStart = nowMs();
    for (let i = 1; i <= sequentialSendCount; i += 1) {
      await writer.appendLocal(1, EntryKind.CHAT_TEXT, `Sequential send #${i}`, 1_700_000_010 + i);
    }
    const fiftySendsTotalMs = nowMs() - fiftyStart;
    const fiftySendsAvgMs = sequentialSendCount > 0 ? fiftySendsTotalMs / sequentialSendCount : 0;

    const toClose = handle;
    handle = null;
    await toClose.close();
    await deleteDatabase(sendDbName);
    tempDbDeleted = true;

    const report: StandaloneSendTextReport = {
      runtime: detectRuntime(),
      devMode: typeof __DEV__ !== 'undefined' ? __DEV__ : true,
      pragmas,
      sendText: {
        sequentialCount: sequentialSendCount,
        singleSendMs,
        fiftySendsTotalMs,
        fiftySendsAvgMs,
      },
      tempDbDeleted,
    };

    log.info('6c sendText benchmark completed', {
      reportText: formatSendTextBenchmarkReport(report),
    });
    progress('6c complete');
    return report;
  } finally {
    if (handle !== null) {
      try {
        await handle.close();
      } catch {
        // Ignore cleanup close error.
      }
    }
    try {
      await deleteDatabase(sendDbName);
    } catch {
      // Ignore cleanup delete error.
    }
  }
}

export function formatSendTextBenchmarkReport(r: StandaloneSendTextReport): string {
  return [
    `WifiTalkie 6c sendText Benchmark (${r.runtime}, ${r.devMode ? 'DEV' : 'RELEASE'})`,
    `PRAGMAs: synchronous=${r.pragmas.synchronous} (${r.pragmas.synchronousName}) | journal_mode=${r.pragmas.journalMode}`,
    `  Single sendText: ${r.sendText.singleSendMs.toFixed(2)} ms`,
    `  ${r.sendText.sequentialCount} sequential sends: ${r.sendText.fiftySendsTotalMs.toFixed(1)} ms total (${r.sendText.fiftySendsAvgMs.toFixed(2)} ms/send)`,
    `Temp DB deleted: ${r.tempDbDeleted ? 'YES' : 'NO'}`,
  ].join('\n');
}
