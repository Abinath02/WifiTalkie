import { base64UrlEncode, ed25519Verify, type RandomSource } from '../../crypto';
import { MemberDirectory, type SignatureVerifier } from '../../directory';
import {
  MemberRole,
  generateDeviceIdentity,
  generateTeamRoot,
  issueCert,
  issueRevocation,
  type DeviceIdentity,
} from '../../identity';
import {
  EntryKind,
  InMemoryStore,
  LogWriter,
  ZERO_HASH,
  createSignedEntry,
  type LogEntry,
} from '../../log';
import { addLogSink, type Logger } from '../../logger';
import { bytesToHex } from '../../protocol';
import {
  FRAME_HEADER_SIZE,
  FrameType,
  MAX_FRAME_SIZE,
  SyncSession,
  answerWant,
  decodeFrame,
  encodeSummaryFrame,
  encodeSummaryPages,
  entryToFrame,
  ingestLiveFrame,
  type SyncBudget,
  type SyncEvent,
} from '../index';

interface SeededPrng {
  nextU32(): number;
  nextInt(maxExclusive: number): number;
  chance(percent: number): boolean;
  rng: RandomSource;
}

function makePrng(seed: number): SeededPrng {
  let state = seed >>> 0 || 1;
  const nextU32 = (): number => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state;
  };
  return {
    nextU32,
    nextInt: (maxExclusive: number) => nextU32() % maxExclusive,
    chance: (percent: number) => nextU32() % 100 < percent,
    rng: {
      bytes(n: number): Uint8Array {
        const out = new Uint8Array(n);
        for (let i = 0; i < n; i += 1) {
          out[i] = nextU32() & 0xff;
        }
        return out;
      },
    },
  };
}

function makeCountingVerifier(): { verifier: SignatureVerifier; calls: () => number } {
  let count = 0;
  return {
    verifier: {
      verify(sig, msg, pub) {
        count += 1;
        return ed25519Verify(sig, msg, pub);
      },
    },
    calls: () => count,
  };
}

interface SimPeer {
  name: string;
  identity: DeviceIdentity;
  certBytes: Uint8Array;
  directory: MemberDirectory;
  store: InMemoryStore;
  writer: LogWriter;
  localRooms: Set<number>;
}

const SILENT_LOGGER: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

function createSimPeer(
  name: string,
  root: ReturnType<typeof generateTeamRoot>,
  prng: SeededPrng,
  rooms: number[],
  issuedAt = 1000,
  options?: { logger?: Logger; dirVerifier?: SignatureVerifier }
): SimPeer {
  const identity = generateDeviceIdentity(prng.rng);
  const certBytes = issueCert(
    {
      teamId: root.teamId,
      signingPub: identity.signingPublicKey,
      agreementPub: identity.agreementPublicKey,
      role: MemberRole.MEMBER,
      issuedAt,
      notAfter: 0,
      name,
    },
    root.privateKey
  );
  const directory = new MemberDirectory(root.publicKey, {
    logger: options?.logger,
    verifier: options?.dirVerifier,
  });
  directory.addCert(certBytes, issuedAt);
  const store = new InMemoryStore();
  const writer = new LogWriter(store, identity);
  return {
    name,
    identity,
    certBytes,
    directory,
    store,
    writer,
    localRooms: new Set(rooms),
  };
}

interface LoopbackConfig {
  dropPercent: number;
  dupPercent: number;
  maxDelayTicks: number;
  prng: SeededPrng;
}

interface SessionRunStats {
  framesDelivered: number;
  framesEnqueued: number;
  eventsA: SyncEvent[];
  eventsB: SyncEvent[];
  sessionA: SyncSession;
  sessionB: SyncSession;
}

/**
 * Pure loopback network simulator supporting seeded drop, duplicate, reorder, and delay.
 */
async function runLoopbackSession(
  peerA: SimPeer,
  peerB: SimPeer,
  options?: {
    net?: LoopbackConfig;
    verifierA?: SignatureVerifier;
    verifierB?: SignatureVerifier;
    budgetA?: Partial<SyncBudget>;
    budgetB?: Partial<SyncBudget>;
    nowSec?: number;
    logger?: Logger;
  }
): Promise<SessionRunStats> {
  const clock = { nowSec: () => options?.nowSec ?? 5000 };
  const sessionA = new SyncSession({
    localRooms: peerA.localRooms,
    directory: peerA.directory,
    store: peerA.store,
    verifier: options?.verifierA,
    clock,
    budget: options?.budgetA,
    logger: options?.logger,
  });
  const sessionB = new SyncSession({
    localRooms: peerB.localRooms,
    directory: peerB.directory,
    store: peerB.store,
    verifier: options?.verifierB,
    clock,
    budget: options?.budgetB,
    logger: options?.logger,
  });

  interface QueuedPacket {
    to: 'A' | 'B';
    deliverAt: number;
    order: number;
    frame: Uint8Array;
  }

  const queue: QueuedPacket[] = [];
  let tick = 0;
  let seqOrder = 0;
  let framesEnqueued = 0;
  let framesDelivered = 0;
  const eventsA: SyncEvent[] = [];
  const eventsB: SyncEvent[] = [];

  const enqueue = (to: 'A' | 'B', frames: Uint8Array[]): void => {
    const net = options?.net;
    for (let i = 0; i < frames.length; i += 1) {
      const frame = frames[i];
      framesEnqueued += 1;
      if (net === undefined) {
        seqOrder += 1;
        queue.push({ to, deliverAt: tick + 1, order: seqOrder, frame });
        continue;
      }
      if (net.dropPercent > 0 && net.prng.chance(net.dropPercent)) {
        continue;
      }
      const delay = 1 + net.prng.nextInt(net.maxDelayTicks);
      seqOrder += 1;
      queue.push({ to, deliverAt: tick + delay, order: seqOrder, frame });

      if (net.dupPercent > 0 && net.prng.chance(net.dupPercent)) {
        const dupDelay = 1 + net.prng.nextInt(net.maxDelayTicks);
        seqOrder += 1;
        queue.push({ to, deliverAt: tick + dupDelay, order: seqOrder, frame: frame.slice() });
      }
    }
  };

  enqueue('B', await sessionA.start());
  enqueue('A', await sessionB.start());

  let guard = 0;
  while (queue.length > 0 && guard < 10_000) {
    guard += 1;
    // Deliver earliest-scheduled packet; tie-break deterministically with seeded jitter when lossy.
    queue.sort((x, y) =>
      x.deliverAt !== y.deliverAt ? x.deliverAt - y.deliverAt : x.order - y.order
    );
    const pkt = queue.shift()!;
    tick = pkt.deliverAt;
    framesDelivered += 1;

    if (pkt.to === 'A') {
      const res = await sessionA.receive(pkt.frame);
      eventsA.push(...res.events);
      enqueue('B', res.out);
    } else {
      const res = await sessionB.receive(pkt.frame);
      eventsB.push(...res.events);
      enqueue('A', res.out);
    }
  }

  return { framesDelivered, framesEnqueued, eventsA, eventsB, sessionA, sessionB };
}

async function snapshotPeer(peer: SimPeer): Promise<string> {
  const dirSummary = peer.directory.summary();
  const streams = await peer.store.getStreams();
  const entriesByStream: Record<string, string[]> = {};
  for (const s of streams) {
    const key = `${s.roomId}:${bytesToHex(s.author)}`;
    const entries = await peer.store.getRange(s.roomId, s.author, 1, s.maxSeq + 10);
    entriesByStream[key] = entries.map((e) => `${e.seq}:${bytesToHex(e.entryHash)}`);
  }
  const conflicts = await peer.store.conflicts();
  return JSON.stringify({
    certs: dirSummary.certs.map((c) => `${bytesToHex(c.peerId)}:${bytesToHex(c.certHash)}`),
    revs: dirSummary.revocations.map((r) => `${bytesToHex(r.revokedPeerId)}:${r.revSeq}`),
    streams: streams.map(
      (s) => `${s.roomId}:${bytesToHex(s.author)}:${s.head}:${bytesToHex(s.headHash)}:${s.maxSeq}`
    ),
    entries: entriesByStream,
    conflicts: conflicts.map(
      (c) =>
        `${c.roomId}:${bytesToHex(c.author)}:${c.seq}:${bytesToHex(c.hashA)}:${bytesToHex(c.hashB)}`
    ),
  });
}

describe('core/sync protocol, SyncSession, live push, simulation, and security', () => {
  it('converges across 3 peers after A<->B, B<->C, and a second A<->B (directory + logs)', async () => {
    const prng = makePrng(0x3001);
    const root = generateTeamRoot(prng.rng);
    const peerA = createSimPeer('Alpha', root, prng, [1, 2]);
    const peerB = createSimPeer('Bravo', root, prng, [1, 2]);
    const peerC = createSimPeer('Charlie', root, prng, [1, 2]);

    await peerA.writer.appendLocal(1, EntryKind.CHAT_TEXT, 'A1', 100);
    await peerA.writer.appendLocal(2, EntryKind.CHAT_TEXT, 'A2', 101);
    await peerB.writer.appendLocal(1, EntryKind.CHAT_TEXT, 'B1', 102);
    await peerC.writer.appendLocal(1, EntryKind.CHAT_TEXT, 'C1', 103);
    await peerC.writer.appendLocal(2, EntryKind.CHAT_TEXT, 'C2', 104);

    // 1. A <-> B
    const r1 = await runLoopbackSession(peerA, peerB);
    expect(r1.sessionA.phase).toBe('COMPLETE');
    expect(r1.sessionB.phase).toBe('COMPLETE');

    // 2. B <-> C
    const r2 = await runLoopbackSession(peerB, peerC);
    expect(r2.sessionA.phase).toBe('COMPLETE');
    expect(r2.sessionB.phase).toBe('COMPLETE');

    // 3. Second A <-> B
    const r3 = await runLoopbackSession(peerA, peerB);
    expect(r3.sessionA.phase).toBe('COMPLETE');
    expect(r3.sessionB.phase).toBe('COMPLETE');

    const snapA = await snapshotPeer(peerA);
    const snapB = await snapshotPeer(peerB);
    const snapC = await snapshotPeer(peerC);
    expect(snapA).toBe(snapB);
    expect(snapB).toBe(snapC);
  });

  it('ignores unknown rooms, detects forks in SUMMARY, and handles SUMMARY pagination (>256 streams)', async () => {
    const prng = makePrng(0x3002);
    const root = generateTeamRoot(prng.rng);
    const peerA = createSimPeer('Alpha', root, prng, [1, 2]);
    const peerB = createSimPeer('Bravo', root, prng, [1]); // B does NOT hold room 2

    await peerA.writer.appendLocal(1, EntryKind.CHAT_TEXT, 'room1-msg', 100);
    await peerA.writer.appendLocal(2, EntryKind.CHAT_TEXT, 'room2-secret', 101);

    await runLoopbackSession(peerA, peerB);
    expect(await peerB.store.getEntry(1, peerA.identity.peerId, 1)).not.toBeNull();
    expect(await peerB.store.getEntry(2, peerA.identity.peerId, 1)).toBeNull();

    // Fork detection: Peer X and Peer Y hold different entries for the same (room, author, seq=1)
    const author = generateDeviceIdentity(prng.rng);
    const authorCert = issueCert(
      {
        teamId: root.teamId,
        signingPub: author.signingPublicKey,
        agreementPub: author.agreementPublicKey,
        role: MemberRole.MEMBER,
        issuedAt: 1000,
        notAfter: 0,
        name: 'Forker',
      },
      root.privateKey
    );
    const peerX = createSimPeer('X', root, prng, [1]);
    const peerY = createSimPeer('Y', root, prng, [1]);
    peerX.directory.addCert(authorCert, 2000);
    peerY.directory.addCert(authorCert, 2000);

    const e1A = createSignedEntry(
      {
        kind: EntryKind.CHAT_TEXT,
        roomId: 1,
        authorPeerId: author.peerId,
        seq: 1,
        prevHash: ZERO_HASH,
        claimedAt: 100,
        payload: 'branch-A',
      },
      author.signingPrivateKey
    );
    const e1B = createSignedEntry(
      {
        kind: EntryKind.CHAT_TEXT,
        roomId: 1,
        authorPeerId: author.peerId,
        seq: 1,
        prevHash: ZERO_HASH,
        claimedAt: 100,
        payload: 'branch-B',
      },
      author.signingPrivateKey
    );
    const e2B = createSignedEntry(
      {
        kind: EntryKind.CHAT_TEXT,
        roomId: 1,
        authorPeerId: author.peerId,
        seq: 2,
        prevHash: e1B.entryHash,
        claimedAt: 101,
        payload: 'branch-B-2',
      },
      author.signingPrivateKey
    );

    await peerX.store.putEntries([e1A]);
    await peerY.store.putEntries([e1B, e2B]);

    // Sync X <-> Y: Y has head=2 while X has head=1 (different hash at seq=1).
    // On Y's side, X's remote.head=1 differs from Y's seq=1 -> Y emits CONFLICT and does not request.
    // On X's side, X requests seq=2 from Y -> e2B has wrong prevHash against X's e1A -> BROKEN_LINK, not stored.
    const forkRun = await runLoopbackSession(peerX, peerY);
    expect(forkRun.eventsB.some((e) => e.type === 'CONFLICT' && e.source === 'SUMMARY')).toBe(true);
    expect((await peerX.store.getEntry(1, author.peerId, 1))?.text).toBe('branch-A');
    expect(await peerX.store.getEntry(1, author.peerId, 2)).toBeNull();

    // Equal-seq fork: both at head=1 with different hashes -> BOTH emit CONFLICT and request nothing.
    const peerY2 = createSimPeer('Y2', root, prng, [1]);
    peerY2.directory.addCert(authorCert, 2000);
    await peerY2.store.putEntries([e1B]);
    const eqForkRun = await runLoopbackSession(peerX, peerY2);
    expect(eqForkRun.eventsA.some((e) => e.type === 'CONFLICT' && e.source === 'SUMMARY')).toBe(
      true
    );
    expect(eqForkRun.eventsB.some((e) => e.type === 'CONFLICT' && e.source === 'SUMMARY')).toBe(
      true
    );

    // SUMMARY pagination test: 300 streams must paginate into 2 frames (256 + 44) with more=1 then more=0.
    const fakeStreams = Array.from({ length: 300 }, (_, i) => ({
      roomId: 1,
      author: prng.rng.bytes(32),
      head: i + 1,
      headHash: prng.rng.bytes(32),
      maxSeq: i + 1,
    }));
    const pages = encodeSummaryPages(root.teamId, { certs: [], revocations: [] }, fakeStreams);
    expect(pages.length).toBe(2);
    const p0 = decodeFrame(pages[0]);
    const p1 = decodeFrame(pages[1]);
    expect(
      p0.ok &&
        p0.frame.type === FrameType.SUMMARY &&
        p0.frame.body.streamItems.length === 256 &&
        p0.frame.body.more
    ).toBe(true);
    expect(
      p1.ok &&
        p1.frame.type === FrameType.SUMMARY &&
        p1.frame.body.streamItems.length === 44 &&
        !p1.frame.body.more
    ).toBe(true);
  });

  it('live push: entryToFrame + ingestLiveFrame handles gaps and requests the missing range', async () => {
    const prng = makePrng(0x3003);
    const root = generateTeamRoot(prng.rng);
    const sender = createSimPeer('Sender', root, prng, [1]);
    const receiver = createSimPeer('Receiver', root, prng, [1]);
    receiver.directory.addCert(sender.certBytes, 2000);

    // Sender appends seq 1..5
    const entries: LogEntry[] = [];
    for (let i = 1; i <= 5; i += 1) {
      entries.push(await sender.writer.appendLocal(1, EntryKind.CHAT_TEXT, `live-${i}`, 100 + i));
    }

    // Receiver gets seq 1 in-order -> no gap want
    const r1 = await ingestLiveFrame(entryToFrame(entries[0]), {
      localRooms: receiver.localRooms,
      directory: receiver.directory,
      store: receiver.store,
    });
    expect(r1.ok && r1.gapWants.length === 0 && r1.wantFrame === null).toBe(true);
    expect((await receiver.store.getHead(1, sender.identity.peerId))?.head).toBe(1);

    // Receiver gets seq 5 out-of-order (seq > head + 1): stored with gap, head remains 1, requests 2..5
    const r5 = await ingestLiveFrame(entryToFrame(entries[4]), {
      localRooms: receiver.localRooms,
      directory: receiver.directory,
      store: receiver.store,
    });
    expect(r5.ok).toBe(true);
    if (!r5.ok) {
      throw new Error('live ingest failed');
    }
    expect(await receiver.store.getEntry(1, sender.identity.peerId, 5)).not.toBeNull();
    const headWithGap = await receiver.store.getHead(1, sender.identity.peerId);
    expect(headWithGap?.head).toBe(1);
    expect(headWithGap?.maxSeq).toBe(5);
    expect(r5.gapWants.length).toBe(1);
    expect(r5.gapWants[0].fromSeq).toBe(2);
    expect(r5.gapWants[0].maxCount).toBe(4);
    expect(r5.wantFrame).not.toBeNull();

    // Sender answers the WANT frame and receiver ingests the response -> gap filled, head jumps to 5!
    const decodedWant = decodeFrame(r5.wantFrame!);
    if (!decodedWant.ok || decodedWant.frame.type !== FrameType.WANT) {
      throw new Error('Expected WANT frame');
    }
    const answered = await answerWant(
      decodedWant.frame.body,
      sender.directory,
      sender.store,
      sender.localRooms
    );
    expect(answered.frames.length).toBe(1);

    const fillRes = await ingestLiveFrame(answered.frames[0], {
      localRooms: receiver.localRooms,
      directory: receiver.directory,
      store: receiver.store,
    });
    expect(fillRes.ok && fillRes.gapWants.length === 0).toBe(true);
    const headFilled = await receiver.store.getHead(1, sender.identity.peerId);
    expect(headFilled?.head).toBe(5);
    expect(headFilled?.maxSeq).toBe(5);
  });

  it('late joiner pulls 2,000 entries from 3 authors with chain-based verification (<< 2,000 sig verifies)', async () => {
    const prng = makePrng(0x3004);
    const root = generateTeamRoot(prng.rng);
    const seedPeer = createSimPeer('Seeder', root, prng, [1], 1000, { logger: SILENT_LOGGER });
    const dirVerifier = makeCountingVerifier();
    const lateJoiner = createSimPeer('LateJoiner', root, prng, [1], 1000, {
      logger: SILENT_LOGGER,
      dirVerifier: dirVerifier.verifier,
    });
    const initialDirVerifies = dirVerifier.calls();

    // 3 authors: 667 + 667 + 666 = 2,000 entries
    const counts = [667, 667, 666];
    const authors = counts.map((_, idx) => {
      const id = generateDeviceIdentity(prng.rng);
      const cert = issueCert(
        {
          teamId: root.teamId,
          signingPub: id.signingPublicKey,
          agreementPub: id.agreementPublicKey,
          role: MemberRole.MEMBER,
          issuedAt: 1000 + idx,
          notAfter: 0,
          name: `Author-${idx + 1}`,
        },
        root.privateKey
      );
      seedPeer.directory.addCert(cert, 2000);
      return id;
    });

    for (let a = 0; a < authors.length; a += 1) {
      const author = authors[a];
      let prev: Uint8Array = ZERO_HASH;
      const batch: LogEntry[] = [];
      for (let seq = 1; seq <= counts[a]; seq += 1) {
        const entry = createSignedEntry(
          {
            kind: EntryKind.CHAT_TEXT,
            roomId: 1,
            authorPeerId: author.peerId,
            seq,
            prevHash: prev,
            claimedAt: 1_700_000_000 + a * 1000 + seq,
            payload: `Author ${a + 1} message #${seq}`,
          },
          author.signingPrivateKey
        );
        batch.push(entry);
        prev = entry.entryHash;
      }
      const put = await seedPeer.store.putEntries(batch);
      expect(put.ok).toBe(true);
    }

    const entryVerifier = makeCountingVerifier();
    const run = await runLoopbackSession(seedPeer, lateJoiner, {
      verifierB: entryVerifier.verifier,
      budgetA: { maxFrames: 512, maxBytes: 4 * 1024 * 1024, maxEntries: 10_000 },
      budgetB: { maxFrames: 512, maxBytes: 4 * 1024 * 1024, maxEntries: 10_000 },
      logger: SILENT_LOGGER,
    });

    expect(run.sessionA.phase).toBe('COMPLETE');
    expect(run.sessionB.phase).toBe('COMPLETE');

    let totalReceived = 0;
    for (let a = 0; a < authors.length; a += 1) {
      const head = await lateJoiner.store.getHead(1, authors[a].peerId);
      expect(head?.head).toBe(counts[a]);
      totalReceived += head?.head ?? 0;
    }
    expect(totalReceived).toBe(2000);

    const sigVerifies = entryVerifier.calls();
    const dirVerifies = dirVerifier.calls() - initialDirVerifies;
    // Chain verification: expect ~1 verification per run/frame (~10-20), NOT 2,000!
    expect(sigVerifies).toBeGreaterThan(0);
    expect(sigVerifies).toBeLessThanOrEqual(30);
    expect(dirVerifies).toBe(4); // Seeder + 3 authors

    console.info(
      `[METRICS] 2,000-entry 3-author late join: frames=${run.framesDelivered}, entrySigVerifications=${sigVerifies}, dirCertVerifications=${dirVerifies}`
    );
  });

  it('3-peer LoopbackNetwork simulation with drop/duplicate/reorder/delay converges across 200 seeds', async () => {
    const SEEDS = 200;

    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const prng = makePrng(0x90000 + seed * 7919);
      const root = generateTeamRoot(prng.rng);
      const peers = [
        createSimPeer('A', root, prng, [1, 2], 1000, { logger: SILENT_LOGGER }),
        createSimPeer('B', root, prng, [1, 2], 1000, { logger: SILENT_LOGGER }),
        createSimPeer('C', root, prng, [1, 2], 1000, { logger: SILENT_LOGGER }),
      ];

      // Optional 4th peer who gets revoked on one random peer mid-simulation
      const fourth = generateDeviceIdentity(prng.rng);
      const fourthCert = issueCert(
        {
          teamId: root.teamId,
          signingPub: fourth.signingPublicKey,
          agreementPub: fourth.agreementPublicKey,
          role: MemberRole.MEMBER,
          issuedAt: 1000,
          notAfter: 0,
          name: 'D',
        },
        root.privateKey
      );
      const fourthRev = issueRevocation(
        { teamId: root.teamId, revokedPeerId: fourth.peerId, revSeq: 1, issuedAt: 1500 },
        root.privateKey
      );
      peers[prng.nextInt(3)].directory.addCert(fourthCert, 1100);
      if (seed % 2 === 0) {
        peers[prng.nextInt(3)].directory.addRevocation(fourthRev);
      }

      // Random appends + random lossy sessions
      const rounds = 2 + prng.nextInt(3);
      for (let round = 0; round < rounds; round += 1) {
        for (let p = 0; p < peers.length; p += 1) {
          const appends = prng.nextInt(4); // 0..3 appends per peer per round
          for (let a = 0; a < appends; a += 1) {
            const roomId = prng.chance(50) ? 1 : 2;
            await peers[p].writer.appendLocal(
              roomId,
              EntryKind.CHAT_TEXT,
              `s${seed}-r${round}-p${p}-${a}`,
              2000 + round * 10 + a
            );
          }
        }

        // 2 random lossy pair sessions with drop/dup/reorder/delay
        for (let s = 0; s < 2; s += 1) {
          const i = prng.nextInt(3);
          const j = (i + 1 + prng.nextInt(2)) % 3;
          await runLoopbackSession(peers[i], peers[j], {
            net: {
              dropPercent: 15,
              dupPercent: 20,
              maxDelayTicks: 4,
              prng,
            },
            logger: SILENT_LOGGER,
          });
        }
      }

      // Final clean full round: A<->B, B<->C, A<->B
      await runLoopbackSession(peers[0], peers[1], { logger: SILENT_LOGGER });
      await runLoopbackSession(peers[1], peers[2], { logger: SILENT_LOGGER });
      await runLoopbackSession(peers[0], peers[1], { logger: SILENT_LOGGER });

      const snap0 = await snapshotPeer(peers[0]);
      const snap1 = await snapshotPeer(peers[1]);
      const snap2 = await snapshotPeer(peers[2]);
      expect(snap0).toBe(snap1);
      expect(snap1).toBe(snap2);
    }
  }, 60_000);

  it('aborts cleanly on budget exceeded, oversize frame, wrong teamId, and hostile SUMMARY with huge counts', async () => {
    const prng = makePrng(0x3005);
    const rootA = generateTeamRoot(prng.rng);
    const rootB = generateTeamRoot(prng.rng);
    const peerA = createSimPeer('Alpha', rootA, prng, [1]);
    const peerB = createSimPeer('Bravo', rootB, prng, [1]);

    // 1. Wrong teamId aborts immediately
    const teamRun = await runLoopbackSession(peerA, peerB);
    expect(teamRun.sessionA.phase).toBe('ABORTED');
    expect(teamRun.sessionA.abortedReason).toBe('TEAM_MISMATCH');
    expect(teamRun.sessionB.phase).toBe('ABORTED');
    expect(teamRun.sessionB.abortedReason).toBe('TEAM_MISMATCH');

    // 2. Oversize frame (> 64 KiB) aborts with FRAME_TOO_LARGE
    const sessionOversize = new SyncSession({
      localRooms: peerA.localRooms,
      directory: peerA.directory,
      store: peerA.store,
    });
    await sessionOversize.start();
    const huge = new Uint8Array(MAX_FRAME_SIZE + 1);
    const oversizeRes = await sessionOversize.receive(huge);
    expect(sessionOversize.phase).toBe('ABORTED');
    expect(sessionOversize.abortedReason).toBe('FRAME_TOO_LARGE');
    expect(oversizeRes.out).toEqual([]);

    // 3. Hostile SUMMARY with huge counts (dirCount = 65535, revCount = 65535, streamCount = 65535)
    //    Must fail immediately before any huge allocation and never throw!
    for (const [dirCount, revCount, streamCount] of [
      [65535, 0, 0],
      [0, 65535, 0],
      [0, 0, 65535],
      [0, 0, 257],
    ]) {
      const body = new Uint8Array(39);
      body.set(rootA.teamId, 0);
      const bv = new DataView(body.buffer);
      bv.setUint16(32, dirCount, false);
      bv.setUint16(34, revCount, false);
      bv.setUint16(36, streamCount, false);
      body[38] = 0;

      const frame = new Uint8Array(FRAME_HEADER_SIZE + body.byteLength);
      const fv = new DataView(frame.buffer);
      fv.setUint8(0, FrameType.SUMMARY);
      fv.setUint8(1, 1);
      fv.setUint32(2, body.byteLength, false);
      frame.set(body, FRAME_HEADER_SIZE);

      const dec = decodeFrame(frame);
      expect(dec.ok).toBe(false);

      const s = new SyncSession({
        localRooms: peerA.localRooms,
        directory: peerA.directory,
        store: peerA.store,
      });
      await s.start();
      const res = await s.receive(frame);
      expect(s.phase).toBe('ABORTED');
      expect(s.abortedReason).toBe('BAD_FRAME');
      expect(res.out).toEqual([]);
    }

    // 4. Budget abort: maxFrames, maxBytes, maxEntries
    const peerA2 = createSimPeer('Alpha2', rootA, prng, [1]);
    for (let i = 0; i < 10; i += 1) {
      await peerA.writer.appendLocal(1, EntryKind.CHAT_TEXT, `budget-msg-${i}`, 100 + i);
    }

    const frameBudgetRun = await runLoopbackSession(peerA, peerA2, {
      budgetB: { maxFrames: 2 },
    });
    expect(frameBudgetRun.sessionB.abortedReason).toBe('BUDGET_FRAMES');

    const peerA3 = createSimPeer('Alpha3', rootA, prng, [1]);
    const byteBudgetRun = await runLoopbackSession(peerA, peerA3, {
      budgetB: { maxBytes: 400 },
    });
    expect(byteBudgetRun.sessionB.abortedReason).toBe('BUDGET_BYTES');

    const peerA4 = createSimPeer('Alpha4', rootA, prng, [1]);
    const entryBudgetRun = await runLoopbackSession(peerA, peerA4, {
      budgetB: { maxEntries: 3 },
    });
    expect(entryBudgetRun.sessionB.abortedReason).toBe('BUDGET_ENTRIES');

    // 5. Excess SUMMARY pages (> 64) aborts with SUMMARY_TOO_LARGE
    const sessionManyPages = new SyncSession({
      localRooms: peerA.localRooms,
      directory: peerA.directory,
      store: peerA.store,
      budget: { maxFrames: 200, maxBytes: 1_000_000, maxEntries: 1000 },
    });
    await sessionManyPages.start();
    const morePage = encodeSummaryFrame({
      teamId: rootA.teamId,
      dirItems: [],
      revItems: [],
      streamItems: [],
      more: true,
    });
    for (let i = 0; i < 64; i += 1) {
      await sessionManyPages.receive(morePage);
      expect(sessionManyPages.phase).toBe('AWAIT_SUMMARY');
    }
    await sessionManyPages.receive(morePage);
    expect(sessionManyPages.phase).toBe('ABORTED');
    expect(sessionManyPages.abortedReason).toBe('SUMMARY_TOO_LARGE');
  });

  it('secret hygiene: no seed or private key bytes appear in any log line during simulation', async () => {
    const loggedLines: string[] = [];
    const unsubscribe = addLogSink((entry) => {
      loggedLines.push(`${entry.scope} ${entry.message} ${JSON.stringify(entry.meta ?? {})}`);
    });

    try {
      const prng = makePrng(0x3006);
      const root = generateTeamRoot(prng.rng);
      const peerA = createSimPeer('Alpha', root, prng, [1]);
      const peerB = createSimPeer('Bravo', root, prng, [1]);

      await peerA.writer.appendLocal(1, EntryKind.CHAT_TEXT, 'hygiene-test-1', 100);
      await peerB.writer.appendLocal(1, EntryKind.CHAT_TEXT, 'hygiene-test-2', 101);

      // Also trigger a revocation and an equivocation warning log so warn/info paths are exercised
      const rev = issueRevocation(
        { teamId: root.teamId, revokedPeerId: prng.rng.bytes(32), revSeq: 1, issuedAt: 200 },
        root.privateKey
      );
      peerA.directory.addRevocation(rev);

      await runLoopbackSession(peerA, peerB);

      const secrets = [
        root.privateKey,
        peerA.identity.signingPrivateKey,
        peerA.identity.agreementPrivateKey,
        peerB.identity.signingPrivateKey,
        peerB.identity.agreementPrivateKey,
      ];

      expect(loggedLines.length).toBeGreaterThan(0);
      const allRaw = loggedLines.join('\n');
      const allLower = allRaw.toLowerCase();

      for (const secret of secrets) {
        expect(allLower).not.toContain(bytesToHex(secret).toLowerCase());
        expect(allRaw).not.toContain(base64UrlEncode(secret));
      }
    } finally {
      unsubscribe();
    }
  });
});
