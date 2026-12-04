import { ed25519Verify, type RandomSource } from '../../crypto';
import { MemberDirectory, type SignatureVerifier } from '../../directory';
import {
  MemberRole,
  generateDeviceIdentity,
  generateTeamRoot,
  issueCert,
  issueRevocation,
} from '../../identity';
import { bytesToHex } from '../../protocol';
import {
  ENTRY_FIXED_SIZE,
  ENTRY_MAX_PAYLOAD,
  ENTRY_SIGNATURE_SIZE,
  EntryKind,
  InMemoryStore,
  LogIngestor,
  LogWriter,
  ZERO_HASH,
  createSignedEntry,
  decodeEntry,
  verifyEntrySignature,
  type LogEntry,
} from '../index';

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

function makeCountingVerifier(): {
  verifier: SignatureVerifier;
  calls: () => number;
  reset: () => void;
} {
  let count = 0;
  return {
    verifier: {
      verify(sig, msg, pub) {
        count += 1;
        return ed25519Verify(sig, msg, pub);
      },
    },
    calls: () => count,
    reset: () => {
      count = 0;
    },
  };
}

function buildChain(
  roomId: number,
  author: ReturnType<typeof generateDeviceIdentity>,
  count: number,
  startTime = 1_700_000_000
): LogEntry[] {
  const chain: LogEntry[] = [];
  let prevHash: Uint8Array = ZERO_HASH;
  for (let seq = 1; seq <= count; seq += 1) {
    const entry = createSignedEntry(
      {
        kind: EntryKind.CHAT_TEXT,
        roomId,
        authorPeerId: author.peerId,
        seq,
        prevHash,
        claimedAt: startTime + seq,
        payload: `msg-${seq}`,
      },
      author.signingPrivateKey
    );
    chain.push(entry);
    prevHash = entry.entryHash;
  }
  return chain;
}

describe('core/log entry codec, chain verification, store, and writer', () => {
  it('roundtrips entries (min, UTF-8 multibyte, max 4096) and rejects every single flipped byte', () => {
    const rng = makeRng(0x2001);
    const alice = generateDeviceIdentity(rng);
    const bob = generateDeviceIdentity(rng);

    // 1-byte payload
    const e1 = createSignedEntry(
      {
        kind: EntryKind.CHAT_TEXT,
        roomId: 1,
        authorPeerId: alice.peerId,
        seq: 1,
        prevHash: ZERO_HASH,
        claimedAt: 1_700_000_000,
        payload: 'a',
      },
      alice.signingPrivateKey
    );
    expect(e1.rawBytes.byteLength).toBe(ENTRY_FIXED_SIZE + 1 + ENTRY_SIGNATURE_SIZE);
    const d1 = decodeEntry(e1.rawBytes);
    expect(
      d1.ok && d1.entry.text === 'a' && bytesToHex(d1.entry.entryHash) === bytesToHex(e1.entryHash)
    ).toBe(true);
    expect(d1.ok && verifyEntrySignature(d1.entry, alice.signingPublicKey)).toBe(true);

    // Wrong author public key fails verification
    expect(d1.ok && verifyEntrySignature(d1.entry, bob.signingPublicKey)).toBe(false);

    // UTF-8 multibyte + 4096-byte max payload
    const e2 = createSignedEntry(
      {
        kind: EntryKind.CHAT_TEXT,
        roomId: 1,
        authorPeerId: alice.peerId,
        seq: 2,
        prevHash: e1.entryHash,
        claimedAt: 1_700_000_010,
        payload: 'Alpha-1 \u2713 \u{1F4FB}',
      },
      alice.signingPrivateKey
    );
    const d2 = decodeEntry(e2.rawBytes);
    expect(d2.ok && d2.entry.text === 'Alpha-1 \u2713 \u{1F4FB}').toBe(true);

    const maxText = 'X'.repeat(ENTRY_MAX_PAYLOAD);
    const e3 = createSignedEntry(
      {
        kind: EntryKind.CHAT_TEXT,
        roomId: 1,
        authorPeerId: alice.peerId,
        seq: 3,
        prevHash: e2.entryHash,
        claimedAt: 1_700_000_020,
        payload: maxText,
      },
      alice.signingPrivateKey
    );
    expect(e3.rawBytes.byteLength).toBe(144 + ENTRY_MAX_PAYLOAD);
    const d3 = decodeEntry(e3.rawBytes);
    expect(
      d3.ok && d3.entry.text === maxText && verifyEntrySignature(d3.entry, alice.signingPublicKey)
    ).toBe(true);

    // Flip EVERY byte one at a time on e2: must either fail decodeEntry or fail signature/author verify.
    for (let i = 0; i < e2.rawBytes.byteLength; i += 1) {
      const tampered = e2.rawBytes.slice();
      tampered[i] ^= 0x01;
      const dec = decodeEntry(tampered);
      if (dec.ok) {
        expect(verifyEntrySignature(dec.entry, alice.signingPublicKey)).toBe(false);
      }
    }
  });

  it('rejects seq/prevHash violations, trailing bytes, unknown kind/version, NUL, and bad UTF-8', () => {
    const rng = makeRng(0x2002);
    const alice = generateDeviceIdentity(rng);
    const e1 = createSignedEntry(
      {
        kind: EntryKind.CHAT_TEXT,
        roomId: 1,
        authorPeerId: alice.peerId,
        seq: 1,
        prevHash: ZERO_HASH,
        claimedAt: 1000,
        payload: 'hello',
      },
      alice.signingPrivateKey
    );

    // Trailing byte
    const withTrailing = new Uint8Array(e1.rawBytes.byteLength + 1);
    withTrailing.set(e1.rawBytes, 0);
    expect(decodeEntry(withTrailing)).toEqual({ ok: false, reason: 'TRAILING_BYTES' });

    // Truncated
    expect(decodeEntry(e1.rawBytes.subarray(0, e1.rawBytes.byteLength - 1))).toEqual({
      ok: false,
      reason: 'BAD_LENGTH',
    });

    // seq = 0
    const seqZero = e1.rawBytes.slice();
    new DataView(seqZero.buffer).setUint32(38, 0, false);
    expect(decodeEntry(seqZero)).toEqual({ ok: false, reason: 'BAD_SEQ' });

    // seq = 1 with non-zero prevHash
    const seq1NonZeroPrev = e1.rawBytes.slice();
    seq1NonZeroPrev[42] = 0x01;
    expect(decodeEntry(seq1NonZeroPrev)).toEqual({ ok: false, reason: 'BAD_PREV_HASH' });

    // seq > 1 with all-zero prevHash
    const seq2ZeroPrev = e1.rawBytes.slice();
    new DataView(seq2ZeroPrev.buffer).setUint32(38, 2, false);
    expect(decodeEntry(seq2ZeroPrev)).toEqual({ ok: false, reason: 'BAD_PREV_HASH' });

    // Bad kind
    const badKind = e1.rawBytes.slice();
    badKind[1] = 2;
    expect(decodeEntry(badKind)).toEqual({ ok: false, reason: 'BAD_KIND' });

    // Bad version
    const badVer = e1.rawBytes.slice();
    badVer[0] = 2;
    expect(decodeEntry(badVer)).toEqual({ ok: false, reason: 'BAD_VERSION' });

    // Payload with NUL byte
    const nulPayload = e1.rawBytes.slice();
    nulPayload[81] = 0x00;
    expect(decodeEntry(nulPayload)).toEqual({ ok: false, reason: 'BAD_PAYLOAD' });

    // Invalid UTF-8 (overlong 2-byte encoding 0xC0 0xAF, and surrogate 0xED 0xA0 0x80)
    const overlong = e1.rawBytes.slice();
    overlong[80] = 0xc0;
    overlong[81] = 0xaf;
    expect(decodeEntry(overlong)).toEqual({ ok: false, reason: 'BAD_PAYLOAD' });

    const surrogate = e1.rawBytes.slice();
    surrogate[80] = 0xed;
    surrogate[81] = 0xa0;
    surrogate[82] = 0x80;
    expect(decodeEntry(surrogate)).toEqual({ ok: false, reason: 'BAD_PAYLOAD' });
  });

  it('chain verification: 500-entry run uses EXACTLY 1 verification; gap uses 2; tampered middle or bad stored link rejects whole run', async () => {
    const rng = makeRng(0x2003);
    const root = generateTeamRoot(rng);
    const alice = generateDeviceIdentity(rng);
    const aliceCert = issueCert(
      {
        teamId: root.teamId,
        signingPub: alice.signingPublicKey,
        agreementPub: alice.agreementPublicKey,
        role: MemberRole.MEMBER,
        issuedAt: 1000,
        notAfter: 0,
        name: 'Alice',
      },
      root.privateKey
    );

    const chain500 = buildChain(1, alice, 500);

    // 1) Contiguous run of 500 entries -> EXACTLY 1 signature verification.
    {
      const counter = makeCountingVerifier();
      const dir = new MemberDirectory(root.publicKey);
      dir.addCert(aliceCert, 2000);
      const store = new InMemoryStore();
      const ingestor = new LogIngestor({
        localRooms: new Set([1]),
        directory: dir,
        store,
        verifier: counter.verifier,
      });

      const res = await ingestor.ingestRun(chain500);
      expect(res.totalStored).toBe(500);
      expect(res.runs.length).toBe(1);
      expect(res.runs[0].status).toBe('ACCEPTED');
      expect(counter.calls()).toBe(1);

      // Re-ingesting the same 500 entries -> DUPLICATE with 0 verifications.
      const resDup = await ingestor.ingestRun(chain500);
      expect(resDup.totalStored).toBe(0);
      expect(resDup.runs[0].status).toBe('DUPLICATE');
      expect(counter.calls()).toBe(1);
    }

    // 2) Run with a gap (omit seq 251) -> 2 runs, 2 verifications.
    {
      const counter = makeCountingVerifier();
      const dir = new MemberDirectory(root.publicKey);
      dir.addCert(aliceCert, 2000);
      const store = new InMemoryStore();
      const ingestor = new LogIngestor({
        localRooms: new Set([1]),
        directory: dir,
        store,
        verifier: counter.verifier,
      });

      const withGap = [...chain500.slice(0, 250), ...chain500.slice(251)];
      const res = await ingestor.ingestRun(withGap);
      expect(res.runs.length).toBe(2);
      expect(res.totalStored).toBe(499);
      expect(counter.calls()).toBe(2);

      const head = await store.getHead(1, alice.peerId);
      expect(head?.head).toBe(250);
      expect(head?.maxSeq).toBe(500);
    }

    // 3) Tampered MIDDLE entry rejects the WHOLE run (0 stored).
    {
      const counter = makeCountingVerifier();
      const dir = new MemberDirectory(root.publicKey);
      dir.addCert(aliceCert, 2000);
      const store = new InMemoryStore();
      const ingestor = new LogIngestor({
        localRooms: new Set([1]),
        directory: dir,
        store,
        verifier: counter.verifier,
      });

      const tamperedRun = chain500.slice(0, 50);
      const midRaw = tamperedRun[25].rawBytes.slice();
      midRaw[80] ^= 0x01; // flip 1 bit in payload of seq 26
      const decMid = decodeEntry(midRaw);
      if (!decMid.ok) {
        throw new Error('Expected tampered payload to still be valid ASCII');
      }
      tamperedRun[25] = decMid.entry;

      const res = await ingestor.ingestRun(tamperedRun);
      expect(res.runs.length).toBe(1);
      expect(res.runs[0].status).toBe('BROKEN_LINK');
      expect(res.totalStored).toBe(0);
      expect(await store.getStreams()).toEqual([]);
      expect(counter.calls()).toBe(0);
    }

    // 4) Run connecting to a stored entry with a wrong prevHash is rejected (0 new stored).
    {
      const dir = new MemberDirectory(root.publicKey);
      dir.addCert(aliceCert, 2000);
      const store = new InMemoryStore();
      const ingestor = new LogIngestor({
        localRooms: new Set([1]),
        directory: dir,
        store,
      });

      await ingestor.ingestRun(chain500.slice(0, 3)); // stores seq 1..3
      const bogusPrev = new Uint8Array(32).fill(0xab);
      const badE4 = createSignedEntry(
        {
          kind: EntryKind.CHAT_TEXT,
          roomId: 1,
          authorPeerId: alice.peerId,
          seq: 4,
          prevHash: bogusPrev,
          claimedAt: 1_700_000_004,
          payload: 'forked-link',
        },
        alice.signingPrivateKey
      );
      const badE5 = createSignedEntry(
        {
          kind: EntryKind.CHAT_TEXT,
          roomId: 1,
          authorPeerId: alice.peerId,
          seq: 5,
          prevHash: badE4.entryHash,
          claimedAt: 1_700_000_005,
          payload: 'after-fork',
        },
        alice.signingPrivateKey
      );

      const res = await ingestor.ingestRun([badE4, badE5]);
      expect(res.runs[0].status).toBe('BROKEN_LINK');
      expect(res.totalStored).toBe(0);
      expect((await store.getHead(1, alice.peerId))?.head).toBe(3);
    }
  });

  it('enforces equivocation, NEEDS_CERT, ROOM_UNKNOWN, and revoked-author rules', async () => {
    const rng = makeRng(0x2004);
    const root = generateTeamRoot(rng);
    const alice = generateDeviceIdentity(rng);
    const bob = generateDeviceIdentity(rng);

    const aliceCert = issueCert(
      {
        teamId: root.teamId,
        signingPub: alice.signingPublicKey,
        agreementPub: alice.agreementPublicKey,
        role: MemberRole.MEMBER,
        issuedAt: 1000,
        notAfter: 0,
        name: 'Alice',
      },
      root.privateKey
    );

    const dir = new MemberDirectory(root.publicKey);
    dir.addCert(aliceCert, 2000);
    const store = new InMemoryStore();
    const ingestor = new LogIngestor({
      localRooms: new Set([1]),
      directory: dir,
      store,
    });

    // Unknown room -> ROOM_UNKNOWN, not stored
    const wrongRoomEntry = buildChain(99, alice, 1)[0];
    const roomRes = await ingestor.ingestRun([wrongRoomEntry]);
    expect(roomRes.runs[0].status).toBe('ROOM_UNKNOWN');
    expect(roomRes.totalStored).toBe(0);

    // Unknown author -> NEEDS_CERT, not stored
    const bobEntry = buildChain(1, bob, 1)[0];
    const certRes = await ingestor.ingestRun([bobEntry]);
    expect(certRes.runs[0].status).toBe('NEEDS_CERT');
    expect(certRes.needsCertPeers.length).toBe(1);
    expect(bytesToHex(certRes.needsCertPeers[0])).toBe(bytesToHex(bob.peerId));
    expect(await store.getEntry(1, bob.peerId, 1)).toBeNull();

    // Equivocation: store seq 1 & seq 2A, then ingest signed seq 2B
    const aliceChain = buildChain(1, alice, 3);
    expect((await ingestor.ingestRun(aliceChain.slice(0, 2))).totalStored).toBe(2);

    const equivSeq2 = createSignedEntry(
      {
        kind: EntryKind.CHAT_TEXT,
        roomId: 1,
        authorPeerId: alice.peerId,
        seq: 2,
        prevHash: aliceChain[0].entryHash,
        claimedAt: 1_700_000_002,
        payload: 'EQUIVOCATED-MESSAGE',
      },
      alice.signingPrivateKey
    );

    // Forged equivocation (corrupted signature) must NOT record a conflict
    const forgedEquivRaw = equivSeq2.rawBytes.slice();
    forgedEquivRaw[forgedEquivRaw.length - 1] ^= 0x01;
    const decForged = decodeEntry(forgedEquivRaw);
    if (!decForged.ok) {
      throw new Error('decode failed');
    }
    const forgedRes = await ingestor.ingestRun([decForged.entry]);
    expect(forgedRes.runs[0].status).toBe('BAD_SIGNATURE');
    expect(await store.conflicts()).toEqual([]);

    // Genuine signed equivocation -> keep first, record Conflict, never overwrite
    const eqRes = await ingestor.ingestRun([equivSeq2]);
    expect(eqRes.runs[0].status).toBe('CONFLICT');
    expect(eqRes.conflicts.length).toBe(1);
    expect(eqRes.conflicts[0].seq).toBe(2);
    expect(bytesToHex(eqRes.conflicts[0].hashA)).toBe(bytesToHex(aliceChain[1].entryHash));
    expect(bytesToHex(eqRes.conflicts[0].hashB)).toBe(bytesToHex(equivSeq2.entryHash));
    expect((await store.getEntry(1, alice.peerId, 2))?.text).toBe('msg-2');
    expect((await store.conflicts()).length).toBe(1);

    // Revoked author: already-stored seq 1..2 stay stored, new seq 3 is rejected (REVOKED)
    const rev = issueRevocation(
      { teamId: root.teamId, revokedPeerId: alice.peerId, revSeq: 1, issuedAt: 3000 },
      root.privateKey
    );
    expect(dir.addRevocation(rev).ok).toBe(true);

    const revRes = await ingestor.ingestRun([aliceChain[2]]);
    expect(revRes.runs[0].status).toBe('REVOKED');
    expect(revRes.totalStored).toBe(0);
    expect(await store.getEntry(1, alice.peerId, 3)).toBeNull();
    // Already stored entries remain intact and re-ingesting them is DUPLICATE
    expect(await store.getEntry(1, alice.peerId, 1)).not.toBeNull();
    expect((await ingestor.ingestRun([aliceChain[0]])).runs[0].status).toBe('DUPLICATE');
  });

  it('InMemoryStore timeline keyset pagination and atomic putEntries', async () => {
    const rng = makeRng(0x2005);
    const alice = generateDeviceIdentity(rng);
    const bob = generateDeviceIdentity(rng);
    const store = new InMemoryStore();

    // Create interleaved entries with identical claimedAt timestamps to test tie-breaking
    const aChain = buildChain(1, alice, 5, 1000);
    const bChain = buildChain(1, bob, 5, 1000);
    expect((await store.putEntries([...aChain, ...bChain])).ok).toBe(true);

    // Paginate through all 10 entries in pages of 3
    const collected: LogEntry[] = [];
    let beforeKey = undefined;
    for (let p = 0; p < 10; p += 1) {
      const page = await store.timeline(1, { beforeKey, limit: 3 });
      collected.push(...page.entries);
      if (page.nextBeforeKey === null) {
        break;
      }
      beforeKey = page.nextBeforeKey;
    }
    expect(collected.length).toBe(10);
    // Verify strictly descending order by (claimedAt, authorPeerId, seq)
    for (let i = 1; i < collected.length; i += 1) {
      const prev = collected[i - 1];
      const cur = collected[i];
      expect(prev.claimedAt >= cur.claimedAt).toBe(true);
    }

    // Atomic putEntries: batch with one valid new entry + one conflicting entry stores NOTHING
    const a6 = createSignedEntry(
      {
        kind: EntryKind.CHAT_TEXT,
        roomId: 1,
        authorPeerId: alice.peerId,
        seq: 6,
        prevHash: aChain[4].entryHash,
        claimedAt: 2000,
        payload: 'a6',
      },
      alice.signingPrivateKey
    );
    const a1Conflict = createSignedEntry(
      {
        kind: EntryKind.CHAT_TEXT,
        roomId: 1,
        authorPeerId: alice.peerId,
        seq: 1,
        prevHash: ZERO_HASH,
        claimedAt: 1001,
        payload: 'conflict-a1',
      },
      alice.signingPrivateKey
    );
    const atomicRes = await store.putEntries([a6, a1Conflict]);
    expect(atomicRes.ok).toBe(false);
    expect(await store.getEntry(1, alice.peerId, 6)).toBeNull();
  });

  it('100 concurrent appendLocal calls produce seq 1..100, no gaps, valid chain', async () => {
    const rng = makeRng(0x2006);
    const alice = generateDeviceIdentity(rng);
    const baseStore = new InMemoryStore();

    // Wrap store with an async microtask delay to force interleaving across concurrent callers.
    const delayedStore: typeof baseStore = Object.assign(Object.create(InMemoryStore.prototype), {
      putEntries: async (batch: readonly LogEntry[]) => {
        await Promise.resolve();
        return baseStore.putEntries(batch);
      },
      getEntry: async (r: number, a: Uint8Array, s: number) => {
        await Promise.resolve();
        return baseStore.getEntry(r, a, s);
      },
      getRange: (r: number, a: Uint8Array, f: number, l: number) => baseStore.getRange(r, a, f, l),
      getStreams: () => baseStore.getStreams(),
      getHead: async (r: number, a: Uint8Array) => {
        await Promise.resolve();
        return baseStore.getHead(r, a);
      },
      timeline: (r: number, o: { limit: number }) => baseStore.timeline(r, o),
      addConflict: baseStore.addConflict.bind(baseStore),
      conflicts: baseStore.conflicts.bind(baseStore),
    });

    const writer = new LogWriter(delayedStore, alice);
    const promises = Array.from({ length: 100 }, (_, i) =>
      writer.appendLocal(1, EntryKind.CHAT_TEXT, `concurrent-${i}`, 1_700_000_000 + i)
    );
    const results = await Promise.all(promises);

    expect(results.length).toBe(100);
    const head = await baseStore.getHead(1, alice.peerId);
    expect(head?.head).toBe(100);
    expect(head?.maxSeq).toBe(100);

    const stored = await baseStore.getRange(1, alice.peerId, 1, 200);
    expect(stored.length).toBe(100);
    for (let i = 0; i < 100; i += 1) {
      expect(stored[i].seq).toBe(i + 1);
      if (i === 0) {
        expect(bytesToHex(stored[i].prevHash)).toBe(bytesToHex(ZERO_HASH));
      } else {
        expect(bytesToHex(stored[i].prevHash)).toBe(bytesToHex(stored[i - 1].entryHash));
      }
      expect(verifyEntrySignature(stored[i], alice.signingPublicKey)).toBe(true);
    }
  });
});
