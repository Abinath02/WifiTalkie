import logVectors from '../../../../spec/vectors/log.json';
import { MemberDirectory } from '../../directory';
import { deviceIdentityFromSeeds, teamRootFromSeed } from '../../identity';
import {
  EntryKind,
  InMemoryStore,
  LogIngestor,
  ZERO_HASH,
  createSignedEntry,
  decodeEntry,
  getEntryUnsignedBytes,
  verifyEntrySignature,
} from '../../log';
import { bytesToHex, hexToBytes } from '../../protocol';
import {
  FrameType,
  decodeFrame,
  encodeEntriesFrame,
  encodeSummaryFrame,
  encodeWantFrame,
} from '../index';

describe('spec/vectors/log.json (independent Node crypto cross-implementation check)', () => {
  const root = teamRootFromSeed(hexToBytes(logVectors.identities.rootSeedHex));
  const author = deviceIdentityFromSeeds(
    hexToBytes(logVectors.identities.authorSigningSeedHex),
    new Uint8Array(32).fill(0x40)
  );

  it('reproduces the 3-entry signed chain byte for byte and ingests it with chain verification', async () => {
    expect(bytesToHex(root.publicKey)).toBe(logVectors.identities.rootPubHex);
    expect(bytesToHex(root.teamId)).toBe(logVectors.identities.teamIdHex);
    expect(bytesToHex(author.signingPublicKey)).toBe(logVectors.identities.authorSigningPubHex);
    expect(bytesToHex(author.peerId)).toBe(logVectors.identities.authorPeerIdHex);

    let prevHash: Uint8Array = ZERO_HASH;
    const decodedEntries = [];
    for (const vec of logVectors.chain) {
      const created = createSignedEntry(
        {
          kind: EntryKind.CHAT_TEXT,
          roomId: vec.roomId,
          authorPeerId: hexToBytes(vec.authorPeerIdHex),
          seq: vec.seq,
          prevHash,
          claimedAt: vec.claimedAt,
          payload: vec.text,
        },
        author.signingPrivateKey
      );

      expect(bytesToHex(getEntryUnsignedBytes(created))).toBe(vec.unsignedHex);
      expect(bytesToHex(created.entryHash)).toBe(vec.entryHashHex);
      expect(bytesToHex(created.signature)).toBe(vec.signatureHex);
      expect(bytesToHex(created.rawBytes)).toBe(vec.wireHex);

      const decoded = decodeEntry(hexToBytes(vec.wireHex));
      expect(decoded.ok).toBe(true);
      if (!decoded.ok) {
        throw new Error(`decode failed: ${decoded.reason}`);
      }
      expect(decoded.entry.text).toBe(vec.text);
      expect(bytesToHex(decoded.entry.entryHash)).toBe(vec.entryHashHex);
      expect(verifyEntrySignature(decoded.entry, author.signingPublicKey)).toBe(true);

      decodedEntries.push(decoded.entry);
      prevHash = created.entryHash;
    }

    // Ingest full chain via LogIngestor
    const dir = new MemberDirectory(root.publicKey);
    expect(dir.addCert(hexToBytes(logVectors.identities.authorCertWireHex), 1_750_000_000).ok).toBe(
      true
    );
    const store = new InMemoryStore();
    const ingestor = new LogIngestor({
      localRooms: new Set([logVectors.chain[0].roomId]),
      directory: dir,
      store,
    });
    const res = await ingestor.ingestRun(decodedEntries);
    expect(res.totalStored).toBe(3);
    expect(res.runs[0].status).toBe('ACCEPTED');
  });

  it('rejects both forged variants from log.json', async () => {
    const dir = new MemberDirectory(root.publicKey);
    dir.addCert(hexToBytes(logVectors.identities.authorCertWireHex), 1_750_000_000);
    const store = new InMemoryStore();
    const ingestor = new LogIngestor({
      localRooms: new Set([logVectors.chain[0].roomId]),
      directory: dir,
      store,
    });

    // 1. Bad signature variant
    const badSig = decodeEntry(hexToBytes(logVectors.forged.badSignatureWireHex));
    expect(badSig.ok).toBe(true);
    if (badSig.ok) {
      expect(verifyEntrySignature(badSig.entry, author.signingPublicKey)).toBe(false);
      const res = await ingestor.ingestRun([badSig.entry]);
      expect(res.runs[0].status).toBe('BAD_SIGNATURE');
      expect(res.totalStored).toBe(0);
    }

    // 2. Tampered middle entry in 3-entry chain -> entire chain rejected (BROKEN_LINK)
    const e1 = decodeEntry(hexToBytes(logVectors.chain[0].wireHex));
    const e2Bad = decodeEntry(hexToBytes(logVectors.forged.tamperedMiddleWireHex));
    const e3 = decodeEntry(hexToBytes(logVectors.chain[2].wireHex));
    if (!e1.ok || !e2Bad.ok || !e3.ok) {
      throw new Error('Expected structural decode to succeed');
    }
    expect(verifyEntrySignature(e2Bad.entry, author.signingPublicKey)).toBe(false);
    const chainRes = await ingestor.ingestRun([e1.entry, e2Bad.entry, e3.entry]);
    expect(chainRes.runs[0].status).toBe('BROKEN_LINK');
    expect(chainRes.totalStored).toBe(0);
  });

  it('reproduces SUMMARY, WANT, and ENTRIES sync frame encodings byte for byte', () => {
    // SUMMARY
    const sVec = logVectors.frames.summary;
    const summaryFrame = encodeSummaryFrame({
      teamId: hexToBytes(sVec.teamIdHex),
      dirItems: sVec.dirItems.map((d) => ({
        peerId: hexToBytes(d.peerIdHex),
        certHash: hexToBytes(d.certHashHex),
      })),
      revItems: sVec.revItems.map((r) => ({
        revokedPeerId: hexToBytes(r.revokedPeerIdHex),
        revSeq: r.revSeq,
      })),
      streamItems: sVec.streamItems.map((s) => ({
        roomId: s.roomId,
        author: hexToBytes(s.authorHex),
        head: s.head,
        headHash: hexToBytes(s.headHashHex),
        maxSeq: s.maxSeq,
      })),
      more: sVec.more,
    });
    expect(bytesToHex(summaryFrame)).toBe(sVec.frameHex);
    const decodedSummary = decodeFrame(hexToBytes(sVec.frameHex));
    expect(decodedSummary.ok && decodedSummary.frame.type === FrameType.SUMMARY).toBe(true);

    // WANT
    const wVec = logVectors.frames.want;
    const wantFrame = encodeWantFrame({
      dirWants: wVec.dirWantsHex.map(hexToBytes),
      revWants: wVec.revWants.map((r) => ({
        revokedPeerId: hexToBytes(r.revokedPeerIdHex),
        revSeq: r.revSeq,
      })),
      streamWants: wVec.streamWants.map((s) => ({
        roomId: s.roomId,
        author: hexToBytes(s.authorHex),
        fromSeq: s.fromSeq,
        maxCount: s.maxCount,
      })),
    });
    expect(bytesToHex(wantFrame)).toBe(wVec.frameHex);
    const decodedWant = decodeFrame(hexToBytes(wVec.frameHex));
    expect(decodedWant.ok && decodedWant.frame.type === FrameType.WANT).toBe(true);

    // ENTRIES
    const eVec = logVectors.frames.entries;
    const entriesFrame = encodeEntriesFrame({
      entries: logVectors.chain.map((c) => hexToBytes(c.wireHex)),
      more: eVec.more,
    });
    expect(bytesToHex(entriesFrame)).toBe(eVec.frameHex);
    const decodedEntries = decodeFrame(hexToBytes(eVec.frameHex));
    expect(
      decodedEntries.ok &&
        decodedEntries.frame.type === FrameType.ENTRIES &&
        decodedEntries.frame.body.entries.length === 3
    ).toBe(true);
  });
});
