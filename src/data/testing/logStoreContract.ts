import type { RandomSource } from '../../core/crypto';
import { generateDeviceIdentity } from '../../core/identity';
import {
  EntryKind,
  LogWriter,
  ZERO_HASH,
  createSignedEntry,
  verifyEntrySignature,
  type LogEntry,
  type LogStore,
} from '../../core/log';
import { bytesToHex, compareBytes } from '../../core/protocol';

function makeRng(seed: number): RandomSource {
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

function buildChain(
  roomId: number,
  author: ReturnType<typeof generateDeviceIdentity>,
  count: number,
  claimedAtFn: (seq: number) => number
): LogEntry[] {
  const out: LogEntry[] = [];
  let prev: Uint8Array = ZERO_HASH;
  for (let seq = 1; seq <= count; seq += 1) {
    const entry = createSignedEntry(
      {
        kind: EntryKind.CHAT_TEXT,
        roomId,
        authorPeerId: author.peerId,
        seq,
        prevHash: prev,
        claimedAt: claimedAtFn(seq),
        payload: `msg-r${roomId}-s${seq}`,
      },
      author.signingPrivateKey
    );
    out.push(entry);
    prev = entry.entryHash;
  }
  return out;
}

export interface LogStoreHarness {
  store: LogStore;
  /** Optional hook to fail mid-batch on the Nth write inside `putEntries`. */
  failMidBatchOnNextPut?: () => void;
  /** Optional reopen callback (for persistent stores) returning a fresh store handle on the same DB. */
  reopen?: () => Promise<LogStore>;
  cleanup?: () => Promise<void>;
}

/**
 * Shared contract test suite executed against both `InMemoryStore` and `SqliteLogStore`.
 */
export function runLogStoreContract(name: string, makeStore: () => Promise<LogStoreHarness>): void {
  describe(`LogStore contract: ${name}`, () => {
    it('idempotent duplicate insert skips identical entries and rejects conflicting batch atomically', async () => {
      const h = await makeStore();
      try {
        const rng = makeRng(0x5001);
        const alice = generateDeviceIdentity(rng);
        const chain = buildChain(1, alice, 4, (s) => 1000 + s);

        const r1 = await h.store.putEntries(chain.slice(0, 3));
        expect(r1).toEqual({ ok: true, storedCount: 3, skippedCount: 0 });

        // Re-inserting exact duplicates is idempotent
        const rDup = await h.store.putEntries(chain.slice(0, 3));
        expect(rDup).toEqual({ ok: true, storedCount: 0, skippedCount: 3 });

        // Mix of duplicate + new entry stores only the new entry
        const rMix = await h.store.putEntries([chain[2], chain[3]]);
        expect(rMix).toEqual({ ok: true, storedCount: 1, skippedCount: 1 });

        // Conflicting batch with a valid seq 5 + conflicting seq 2 stores NOTHING
        const seq5 = createSignedEntry(
          {
            kind: EntryKind.CHAT_TEXT,
            roomId: 1,
            authorPeerId: alice.peerId,
            seq: 5,
            prevHash: chain[3].entryHash,
            claimedAt: 1005,
            payload: 'seq5-valid',
          },
          alice.signingPrivateKey
        );
        const seq2Conflict = createSignedEntry(
          {
            kind: EntryKind.CHAT_TEXT,
            roomId: 1,
            authorPeerId: alice.peerId,
            seq: 2,
            prevHash: chain[0].entryHash,
            claimedAt: 1002,
            payload: 'seq2-CONFLICT',
          },
          alice.signingPrivateKey
        );
        const rConflict = await h.store.putEntries([seq5, seq2Conflict]);
        expect(rConflict.ok).toBe(false);
        expect(await h.store.getEntry(1, alice.peerId, 5)).toBeNull();
        expect((await h.store.getHead(1, alice.peerId))?.head).toBe(4);
      } finally {
        await h.cleanup?.();
      }
    });

    it('atomic batch with injected failure mid-batch stores NOTHING', async () => {
      const h = await makeStore();
      try {
        const rng = makeRng(0x5002);
        const alice = generateDeviceIdentity(rng);
        const chain = buildChain(1, alice, 5, (s) => 2000 + s);

        if (h.failMidBatchOnNextPut) {
          h.failMidBatchOnNextPut();
          await expect(h.store.putEntries(chain)).rejects.toThrow(/Injected mid-batch failure/);
          expect(await h.store.getStreams()).toEqual([]);
          for (let s = 1; s <= 5; s += 1) {
            expect(await h.store.getEntry(1, alice.peerId, s)).toBeNull();
          }
        } else {
          // For InMemoryStore, verify atomic rollback on conflicting entry mid-batch.
          const conflictBatch = [
            chain[0],
            chain[1],
            createSignedEntry(
              {
                kind: EntryKind.CHAT_TEXT,
                roomId: 1,
                authorPeerId: alice.peerId,
                seq: 1,
                prevHash: ZERO_HASH,
                claimedAt: 2001,
                payload: 'in-batch-conflict',
              },
              alice.signingPrivateKey
            ),
          ];
          const res = await h.store.putEntries(conflictBatch);
          expect(res.ok).toBe(false);
          expect(await h.store.getStreams()).toEqual([]);
        }
      } finally {
        await h.cleanup?.();
      }
    });

    it('head advances cleanly through out-of-order inserts and gap fills', async () => {
      const h = await makeStore();
      try {
        const rng = makeRng(0x5003);
        const alice = generateDeviceIdentity(rng);
        const chain = buildChain(1, alice, 6, (s) => 3000 + s);

        // Insert seq 4 and 5 first -> head = 0, maxSeq = 5
        await h.store.putEntries([chain[3], chain[4]]);
        let head = await h.store.getHead(1, alice.peerId);
        expect(head?.head).toBe(0);
        expect(head?.maxSeq).toBe(5);
        expect(bytesToHex(head!.headHash)).toBe(bytesToHex(ZERO_HASH));

        // Insert seq 1 and 2 -> head = 2, maxSeq = 5
        await h.store.putEntries([chain[0], chain[1]]);
        head = await h.store.getHead(1, alice.peerId);
        expect(head?.head).toBe(2);
        expect(head?.maxSeq).toBe(5);
        expect(bytesToHex(head!.headHash)).toBe(bytesToHex(chain[1].entryHash));

        // Fill gap at seq 3 -> head jumps straight from 2 to 5!
        await h.store.putEntries([chain[2]]);
        head = await h.store.getHead(1, alice.peerId);
        expect(head?.head).toBe(5);
        expect(head?.maxSeq).toBe(5);
        expect(bytesToHex(head!.headHash)).toBe(bytesToHex(chain[4].entryHash));

        // Append seq 6 -> head = 6, maxSeq = 6
        await h.store.putEntries([chain[5]]);
        head = await h.store.getHead(1, alice.peerId);
        expect(head?.head).toBe(6);
        expect(head?.maxSeq).toBe(6);
        expect(bytesToHex(head!.headHash)).toBe(bytesToHex(chain[5].entryHash));
      } finally {
        await h.cleanup?.();
      }
    });

    it('timeline pagination is stable and deterministic with ties on claimedAt', async () => {
      const h = await makeStore();
      try {
        const rng = makeRng(0x5004);
        const a = generateDeviceIdentity(rng);
        const b = generateDeviceIdentity(rng);
        const c = generateDeviceIdentity(rng);

        // Deliberate ties on claimedAt: every author writes 4 entries at timestamps [100, 100, 200, 200]
        const ts = (seq: number) => (seq <= 2 ? 100 : 200);
        const all = [
          ...buildChain(1, a, 4, ts),
          ...buildChain(1, b, 4, ts),
          ...buildChain(1, c, 4, ts),
        ];
        expect((await h.store.putEntries(all)).ok).toBe(true);

        // Full single-shot order
        const full = await h.store.timeline(1, { limit: 100 });
        expect(full.entries.length).toBe(12);
        expect(full.nextBeforeKey).toBeNull();

        // Paginate 3 at a time -> must match full order byte-for-byte with zero duplicates/skips
        const paged: LogEntry[] = [];
        let beforeKey = undefined;
        for (let pageIdx = 0; pageIdx < 10; pageIdx += 1) {
          const page = await h.store.timeline(1, { beforeKey, limit: 3 });
          paged.push(...page.entries);
          if (page.nextBeforeKey === null) {
            break;
          }
          beforeKey = page.nextBeforeKey;
        }
        expect(paged.length).toBe(12);
        expect(paged.map((e) => bytesToHex(e.entryHash))).toEqual(
          full.entries.map((e) => bytesToHex(e.entryHash))
        );

        // Verify exact descending (claimedAt, authorPeerId, seq) ordering
        for (let i = 1; i < paged.length; i += 1) {
          const prev = paged[i - 1];
          const cur = paged[i];
          if (prev.claimedAt !== cur.claimedAt) {
            expect(prev.claimedAt).toBeGreaterThan(cur.claimedAt);
          } else {
            const cmpAuthor = compareBytes(prev.authorPeerId, cur.authorPeerId);
            if (cmpAuthor !== 0) {
              expect(cmpAuthor).toBeGreaterThan(0);
            } else {
              expect(prev.seq).toBeGreaterThan(cur.seq);
            }
          }
        }
      } finally {
        await h.cleanup?.();
      }
    });

    it('persists conflicts (first wins) and survives DB reopen with identical state', async () => {
      const h = await makeStore();
      try {
        const rng = makeRng(0x5005);
        const alice = generateDeviceIdentity(rng);
        const chain = buildChain(1, alice, 3, (s) => 4000 + s);
        await h.store.putEntries(chain);

        const hashA = chain[1].entryHash;
        const hashB = rng.bytes(32);
        const hashC = rng.bytes(32);

        expect(
          await h.store.addConflict({
            roomId: 1,
            author: alice.peerId,
            seq: 2,
            hashA,
            hashB,
          })
        ).toBe(true);
        // Second conflict at same key is ignored (first wins)
        expect(
          await h.store.addConflict({
            roomId: 1,
            author: alice.peerId,
            seq: 2,
            hashA,
            hashB: hashC,
          })
        ).toBe(false);

        const storeToCheck = h.reopen ? await h.reopen() : h.store;
        const streams = await storeToCheck.getStreams();
        expect(streams.length).toBe(1);
        expect(streams[0].head).toBe(3);
        expect(bytesToHex(streams[0].headHash)).toBe(bytesToHex(chain[2].entryHash));

        const range = await storeToCheck.getRange(1, alice.peerId, 1, 10);
        expect(range.map((e) => e.text)).toEqual(chain.map((e) => e.text));

        const conflicts = await storeToCheck.conflicts();
        expect(conflicts.length).toBe(1);
        expect(conflicts[0].seq).toBe(2);
        expect(bytesToHex(conflicts[0].hashA)).toBe(bytesToHex(hashA));
        expect(bytesToHex(conflicts[0].hashB)).toBe(bytesToHex(hashB));
      } finally {
        await h.cleanup?.();
      }
    });

    it('100 concurrent appendLocal calls produce seq 1..100, no gaps, valid chain', async () => {
      const h = await makeStore();
      try {
        const rng = makeRng(0x5006);
        const alice = generateDeviceIdentity(rng);
        const writer = new LogWriter(h.store, alice);

        const results = await Promise.all(
          Array.from({ length: 100 }, (_, i) =>
            writer.appendLocal(1, EntryKind.CHAT_TEXT, `c-${i}`, 5000 + i)
          )
        );
        expect(results.length).toBe(100);

        const storeToCheck = h.reopen ? await h.reopen() : h.store;
        const head = await storeToCheck.getHead(1, alice.peerId);
        expect(head?.head).toBe(100);
        expect(head?.maxSeq).toBe(100);

        const stored = await storeToCheck.getRange(1, alice.peerId, 1, 200);
        expect(stored.length).toBe(100);
        for (let i = 0; i < 100; i += 1) {
          expect(stored[i].seq).toBe(i + 1);
          const expectedPrev = i === 0 ? ZERO_HASH : stored[i - 1].entryHash;
          expect(bytesToHex(stored[i].prevHash)).toBe(bytesToHex(expectedPrev));
          expect(verifyEntrySignature(stored[i], alice.signingPublicKey)).toBe(true);
        }
      } finally {
        await h.cleanup?.();
      }
    });
  });
}
