# WifiTalkie Signed Chat Log, Member Directory & Delta Sync (v1)

This document is the language-neutral contract for the signed append-only chat log (`src/core/log`), the member directory (`src/core/directory`), and the transport-agnostic delta-sync protocol (`src/core/sync`). TypeScript is the reference; Kotlin/Swift must produce identical bytes (see `spec/vectors/log.json`).

All multi-byte integers are **big-endian**. Layouts have no implicit padding. Every decoder returns a Result and **never throws** on untrusted bytes.

Scope of this step: pure TypeScript, in-memory storage only (persistence is step 4b), no transport. Sync frames are **not encrypted or authenticated at this layer**; the transport step wraps every frame in a room-key AEAD (see `docs/THREAT_MODEL.md`, section 4).

---

## 1. Design constraints (measured)

Galaxy A16, Hermes release build, pure-JS `@noble/curves`:

| Operation         | Cost    |
| ----------------- | ------- |
| Ed25519 `sign`    | 13 ms   |
| Ed25519 `verify`  | 44 ms   |
| `verifyCert`      | 45 ms   |
| SHA-256 (< 4 KiB) | << 1 ms |

Verifying one signature per synced message would cost 22 s per 500 messages on the JS thread. Therefore bulk ingestion is **chain-based** (section 3): one signature per contiguous run, plus one SHA-256 per entry.

---

## 2. Chat log entry (v1)

A **stream** is `(roomId, authorPeerId)`. `seq` starts at `1` and increases by exactly `1` per author per room. Each entry commits to its predecessor via `prevHash`, forming a hash chain per stream.

### 2.1 Layout

|            Offset | Size (bytes) | Field          | Type        | Description                                                                |
| ----------------: | -----------: | -------------- | ----------- | -------------------------------------------------------------------------- |
|               `0` |          `1` | `version`      | `u8`        | Must be `1`                                                                |
|               `1` |          `1` | `kind`         | `u8`        | `1` = `CHAT_TEXT`; every other value is rejected in v1                     |
|               `2` |          `4` | `roomId`       | `u32`       | Room the entry belongs to                                                  |
|               `6` |         `32` | `authorPeerId` | `bytes[32]` | `SHA-256(author signingPub)`                                               |
|              `38` |          `4` | `seq`          | `u32`       | `1, 2, 3, ...` per stream; `0` is invalid                                  |
|              `42` |         `32` | `prevHash`     | `bytes[32]` | `entryHash` of `seq - 1`; 32 zero bytes iff `seq = 1`                      |
|              `74` |          `4` | `claimedAt`    | `u32`       | Author's clock, Unix seconds. **Display only, never used for validity**    |
|              `78` |          `2` | `payloadLen`   | `u16`       | `1..4096`                                                                  |
|              `80` | `payloadLen` | `payload`      | bytes       | `CHAT_TEXT`: strict UTF-8, no `NUL` (`0x00`)                               |
| `80 + payloadLen` |         `64` | `signature`    | `bytes[64]` | `Ed25519(authorSigningPriv, "WT1/entry" \|\| bytes[0 .. 79 + payloadLen])` |

- **Fixed part before payload**: `1 + 1 + 4 + 32 + 4 + 32 + 4 + 2 = 80` bytes.
- **Total entry size**: `80 + payloadLen + 64 = 144 + payloadLen` bytes (`145..4240`). This matches the expected values.
- **Unsigned bytes** (`U`): `bytes[0 .. 79 + payloadLen]` (`80 + payloadLen` bytes).
- **`entryHash`** = `SHA-256(U)` (32 bytes). The signature is **not** part of the hash, so the chain commits to content, and a run's signature covers the whole run (section 3).
- **`signature`** = `Ed25519(authorSigningPriv, "WT1/entry" || U)`; `"WT1/entry"` is the new domain label (listed in `docs/CRYPTO.md`).

### 2.2 Decoder (`decodeEntry(bytes)`), checks in order

| #   | Check                                                                             | Reason            |
| --- | --------------------------------------------------------------------------------- | ----------------- |
| 1   | `bytes.length >= 145`                                                             | `BAD_LENGTH`      |
| 2   | `version === 1`                                                                   | `BAD_VERSION`     |
| 3   | `kind === 1`                                                                      | `BAD_KIND`        |
| 4   | `1 <= payloadLen <= 4096`                                                         | `BAD_PAYLOAD_LEN` |
| 5   | `bytes.length >= 144 + payloadLen`                                                | `BAD_LENGTH`      |
| 6   | `bytes.length === 144 + payloadLen` (no trailing bytes)                           | `TRAILING_BYTES`  |
| 7   | `seq !== 0`                                                                       | `BAD_SEQ`         |
| 8   | `seq = 1` requires all-zero `prevHash`; `seq > 1` requires non-zero `prevHash`    | `BAD_PREV_HASH`   |
| 9   | payload is strict UTF-8 (RFC 3629, no overlongs/surrogates) and contains no `NUL` | `BAD_PAYLOAD`     |

The decoder is structural; it computes `entryHash` but does not verify the signature. Signature and author binding are checked by `verifyEntry` (single entry) or `LogIngestor.ingestRun` (chain).

---

## 3. Chain-based verification (`LogIngestor.ingestRun(entries)`)

### 3.1 Run construction

1. Group decoded entries by stream `(roomId, authorPeerId)`.
2. Within a stream, stable-sort by `seq`. Exact duplicates (same `seq`, same `entryHash`) are dropped. A second entry with the same `seq` but a different `entryHash` is set aside and ingested afterwards as its own single-entry run (it will be detected as equivocation, section 3.3).
3. Split into **runs** of consecutive `seq` (`seq + 1`). A `seq` gap starts a new run.
4. Inside a run every link must hold: `entry[i].prevHash == entryHash(entry[i-1])`. If any link is broken the **whole run** is rejected (`BROKEN_LINK`) without verifying any signature (ADR-014.2).

### 3.2 Per-run checks (a run is accepted or rejected as a whole)

| #   | Check                                                                                                                                                               | Status on failure                                               |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| 1   | `roomId` is a room this device holds a key for (`localRooms.has(roomId)`)                                                                                           | `ROOM_UNKNOWN`                                                  |
| 2   | Author is not revoked in the directory                                                                                                                              | `REVOKED`                                                       |
| 3   | Author cert is in the directory (verified, not revoked, `SHA-256(signingPub) == authorPeerId`)                                                                      | `NEEDS_CERT` (nothing stored; caller triggers a directory sync) |
| 4   | Compare with stored entries at the same `seq`: identical entries are skipped; if every entry is already stored the run is `DUPLICATE` (no signature check)          | -                                                               |
| 5   | **One** Ed25519 verification: the signature of the **last** entry of the run, via the injected `SignatureVerifier.verify(sig, "WT1/entry" \|\| U_last, signingPub)` | `BAD_SIGNATURE`                                                 |
| 6   | Equivocation: a stored entry at some `seq` of the run has a different `entryHash` -> record `Conflict`, keep the stored entry, store nothing from this run          | `CONFLICT`                                                      |
| 7   | Backward link: if `seq - 1` of the first entry is stored, `first.prevHash` must equal its `entryHash`                                                               | `BROKEN_LINK`                                                   |
| 8   | Forward link: if `seq + 1` of the last entry is stored, its `prevHash` must equal `entryHash(last)`                                                                 | `BROKEN_LINK`                                                   |
| 9   | Store all not-yet-stored entries of the run in one atomic `putEntries`                                                                                              | `ACCEPTED`                                                      |

**Why one signature suffices**: the last entry's signature covers its unsigned bytes, which contain `prevHash = entryHash(previous)`, which is `SHA-256` of the previous unsigned bytes, and so on back to the first entry of the run. Forging or altering any earlier entry requires a SHA-256 second preimage. Cost per run: `1 x 44 ms + n x SHA-256`.

Revocation (ADR-014.4): entries of a revoked author that are already stored stay stored; any entry not yet stored is rejected (`REVOKED`). There is no "last valid seq" cutoff in v1 revocation records, so a revoked author's entries that a peer stored before learning of the revocation remain on that peer, and peers that learned of the revocation first never accept them. Convergence is guaranteed only for non-revoked authors.

### 3.3 Equivocation

Same `(roomId, author, seq)` with a different `entryHash`, where the new entry is authenticated (its run's last signature is valid): keep the first stored entry, never overwrite, record `Conflict { roomId, author, seq, hashA (stored), hashB (new) }`. One conflict is recorded per `(roomId, author, seq)` (the first). Conflicts are exposed via `LogStore.conflicts()`.

---

## 4. Member directory (`src/core/directory`)

- Pinned `rootPub` (`teamId = SHA-256(rootPub)`).
- `addCert(bytes, nowSec)`: structural decode; if the peer is revoked -> `REVOKED`; if a cert for the same `peerId` exists and the new `issuedAt` is not strictly greater -> `STALE` (no signature check); if the exact bytes (`certHash = SHA-256(bytes)`) were verified before -> cached result; otherwise `verifyCert` (45 ms) **once**, then cache. A newer cert (strictly greater `issuedAt`) replaces the old one.
- `addRevocation(bytes)`: `verifyRevocation` against `rootPub`; keeps the highest `revSeq` per `revokedPeerId`. **A revocation always wins**: it deletes any stored cert for that peer, and later certs for that peer are rejected. Both arrival orders end in the same state (revocation present, no cert).
- `loadTrusted(certs, revocations)`: objects loaded from local storage are **trusted and not re-verified** (assumption: local storage is integrity-protected by the OS sandbox / step-4b storage layer; a device whose storage is compromised is out of scope, see `THREAT_MODEL.md`).
- `getCert(peerId)`, `isRevoked(peerId)`, `listMembers()` (non-revoked certs sorted by `peerId`).
- `summary()`: `certs` = sorted (bytewise by `peerId`) list of `{ peerId 32, certHash 32 }`; `revocations` = sorted list of `{ revokedPeerId 32, revSeq u32 }`.

---

## 5. Storage interface (`src/core/log/store.ts`)

All methods are async. `InMemoryStore` is the step-4 implementation.

| Method                                     | Semantics                                                                                                                                                                            |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `putEntries(batch)`                        | Atomic: either every entry is stored or none (`CONFLICTING_ENTRY` if a different entry exists at a key). Identical duplicates are skipped.                                           |
| `getEntry(roomId, author, seq)`            | Entry or `null`                                                                                                                                                                      |
| `getRange(roomId, author, fromSeq, limit)` | Stored entries with `seq >= fromSeq`, ascending, at most `limit` (gaps skipped)                                                                                                      |
| `getStreams()`                             | `{ roomId, author, head, headHash, maxSeq }` for every stream                                                                                                                        |
| `getHead(roomId, author)`                  | Same record for one stream, or `null`                                                                                                                                                |
| `timeline(roomId, { beforeKey?, limit })`  | Entries of a room ordered by key `(claimedAt, authorPeerId, seq)`, **newest first**; returns entries with key strictly less than `beforeKey` (keyset pagination) and `nextBeforeKey` |
| `addConflict(c)` / `conflicts()`           | Record (first per `(roomId, author, seq)`) / list conflicts                                                                                                                          |

- `head` = highest `seq` such that `1..head` are all present (`0` if `seq 1` is missing); `headHash` = `entryHash(head)` (32 zero bytes if `head = 0`); `maxSeq` = highest stored `seq`. Gaps are allowed in storage.
- `LogWriter.appendLocal(roomId, kind, payload, nowSec)`: builds `seq = maxSeq + 1`, `prevHash = entryHash(maxSeq)`, signs, `putEntries`. Calls are serialized by an **async mutex per stream**, so concurrent calls produce `1..n` with no gaps and a valid chain.

---

## 6. Sync protocol (`src/core/sync`)

### 6.1 Frame

| Offset | Size (bytes) | Field     | Type  | Description                                           |
| -----: | -----------: | --------- | ----- | ----------------------------------------------------- |
|    `0` |          `1` | `type`    | `u8`  | `1` SUMMARY, `2` WANT, `3` DIR, `4` ENTRIES, `5` DONE |
|    `1` |          `1` | `version` | `u8`  | Must be `1`                                           |
|    `2` |          `4` | `length`  | `u32` | Body length `L`                                       |
|    `6` |          `L` | `body`    | bytes | Type-specific                                         |

- Header 6 bytes. **Max frame = 64 KiB = 65,536 bytes** including the header, so `L <= 65,530`.
- `decodeFrame` checks in order: `length >= 6` (`BAD_LENGTH`), total `<= 65,536` (`FRAME_TOO_LARGE`), `version == 1` (`BAD_VERSION`), `type in 1..5` (`BAD_TYPE`), `6 + L == bytes.length` (`BAD_LENGTH` if shorter, `TRAILING_BYTES` if longer).
- Every body decoder validates each declared count against protocol caps **and** against the remaining bytes before allocating anything (`BAD_COUNT`, `BAD_LENGTH`), so a hostile count cannot cause large allocations.

### 6.2 SUMMARY (`type = 1`)

|                 Offset |   Size | Field                      | Type           |
| ---------------------: | -----: | -------------------------- | -------------- |
|                    `0` |   `32` | `teamId`                   | `bytes[32]`    |
|                   `32` |    `2` | `dirCount` d               | `u16`          |
|                   `34` | `64·d` | dir items                  | see below      |
|             `34 + 64d` |    `2` | `revCount` r               | `u16`          |
|             `36 + 64d` | `36·r` | rev items                  | see below      |
|       `36 + 64d + 36r` |    `2` | `streamCount` s (`<= 256`) | `u16`          |
|       `38 + 64d + 36r` | `76·s` | stream items               | see below      |
| `38 + 64d + 36r + 76s` |    `1` | `more`                     | `u8` (`0`/`1`) |

Body size = `39 + 64d + 36r + 76s`.

| Item        | Offset | Size | Field           | Type        |
| ----------- | -----: | ---: | --------------- | ----------- |
| dir (64)    |    `0` | `32` | `peerId`        | `bytes[32]` |
|             |   `32` | `32` | `certHash`      | `bytes[32]` |
| rev (36)    |    `0` | `32` | `revokedPeerId` | `bytes[32]` |
|             |   `32` |  `4` | `revSeq`        | `u32`       |
| stream (76) |    `0` |  `4` | `roomId`        | `u32`       |
|             |    `4` | `32` | `author`        | `bytes[32]` |
|             |   `36` |  `4` | `head`          | `u32`       |
|             |   `40` | `32` | `headHash`      | `bytes[32]` |
|             |   `72` |  `4` | `maxSeq`        | `u32`       |

Pagination: the sender fills pages in order (dir items, then rev items, then stream items, at most 256 stream items per page) until the next item would exceed the body limit; every page but the last has `more = 1`. Every page repeats `teamId`. The receiver accumulates pages (deduplicated by key) until `more = 0`; it caps accumulation at 64 pages (`SUMMARY_TOO_LARGE`).

### 6.3 WANT (`type = 2`)

|          Offset |   Size | Field                                 | Type        |
| --------------: | -----: | ------------------------------------- | ----------- |
|             `0` |    `2` | `dirWantCount` a (`<= 256`)           | `u16`       |
|             `2` | `32·a` | `peerId` each                         | `bytes[32]` |
|       `2 + 32a` |    `2` | `revWantCount` b (`<= 64`)            | `u16`       |
|       `4 + 32a` | `36·b` | `revokedPeerId` 32, `revSeq` u32 each |             |
| `4 + 32a + 36b` |    `2` | `streamWantCount` c (`<= 256`)        | `u16`       |
| `6 + 32a + 36b` | `42·c` | stream wants                          | see below   |

Body size = `6 + 32a + 36b + 42c` (max `21,254`).

| Stream want (42) | Offset | Size | Field      | Type             |
| ---------------- | -----: | ---: | ---------- | ---------------- |
|                  |    `0` |  `4` | `roomId`   | `u32`            |
|                  |    `4` | `32` | `author`   | `bytes[32]`      |
|                  |   `36` |  `4` | `fromSeq`  | `u32` (`>= 1`)   |
|                  |   `40` |  `2` | `maxCount` | `u16` (`1..512`) |

The caps (256 / 64) guarantee that the answering DIR fits in one frame: `256 x (2 + 203) + 64 x (2 + 137) + 4 = 61,380 <= 65,530`.

### 6.4 DIR (`type = 3`)

| Field       | Type                    | Notes                                           |
| ----------- | ----------------------- | ----------------------------------------------- |
| `certCount` | `u16`                   | `<= 256`                                        |
| cert item   | `len u16 \| bytes[len]` | `172 <= len <= 203` (cert with 1..32-byte name) |
| `revCount`  | `u16`                   | `<= 64`                                         |
| rev item    | `len u16 \| bytes[len]` | `len = 137`                                     |

Exactly one DIR frame answers one WANT that has dir or rev wants (possibly with zero items).

### 6.5 ENTRIES (`type = 4`)

| Field     | Type                    | Notes                                          |
| --------- | ----------------------- | ---------------------------------------------- |
| `count` n | `u16`                   | `<= 512`                                       |
| entry     | `len u16 \| bytes[len]` | `145 <= len <= 4240`, exactly one entry        |
| `more`    | `u8`                    | `1` = more ENTRIES frames follow for this WANT |

The responder answers a WANT's stream wants in request order, `getRange(fromSeq, maxCount)` per want (ascending `seq` per stream), packing as many entries as fit (body `<= 65,530`, `n <= 512`). Every frame but the last of the response has `more = 1`. A WANT with stream wants always gets at least one ENTRIES frame (possibly `n = 0`, `more = 0`).

### 6.6 DONE (`type = 5`)

Empty body (`L = 0`): the sender has nothing more to ask. It still answers incoming WANTs.

### 6.7 Session state machine (`SyncSession`)

Pure: no timers, no I/O; time is injected via `Clock.nowSec()` (used for cert expiry). `start() -> frames`; `receive(frameBytes) -> { out: frames, events }` (calls are serialized internally). Both peers run the same symmetric session.

```mermaid
stateDiagram-v2
  [*] --> AwaitSummary: start() sends SUMMARY pages
  AwaitSummary --> AwaitDir: last SUMMARY page and dir/rev wants exist / send WANT(dir)
  AwaitSummary --> AwaitEntries: no dir wants, stream wants exist / send WANT(streams)
  AwaitDir --> AwaitEntries: DIR ingested, stream wants exist
  AwaitEntries --> AwaitEntries: last ENTRIES and progress made / send WANT(remaining)
  AwaitSummary --> Done: nothing to ask / send DONE
  AwaitDir --> Done: nothing to ask / send DONE
  AwaitEntries --> Done: nothing to ask / send DONE
  Done --> Complete: DONE received from peer
  AwaitSummary --> Aborted: TEAM_MISMATCH / bad frame / budget
```

Requester rules:

1. **Team check**: the first SUMMARY page whose `teamId` differs from ours aborts immediately (`TEAM_MISMATCH`), no frame is sent.
2. **Directory first**: `dirWants` = remote cert `peerId`s that are not revoked locally and for which we have no cert or a cert with a different `certHash`; `revWants` = remote revocations we lack or hold with a lower `revSeq`. Sent in chunks of 256/64; each answered by one DIR. Revocations are ingested before certs.
3. **Streams**: remote streams whose `roomId` we do not hold are **ignored**. Streams whose author is revoked or still has no cert after the directory phase are skipped (`NEEDS_CERT` event).
4. **Fork detection**: if we hold an entry at `seq = remote.head` (or the remote holds our head, `remote.head == ourHead`) and its `entryHash` differs from the remote `headHash` (resp. ours), emit `CONFLICT` and do not request that stream. (Summary-level conflicts are unauthenticated claims and are not written to the conflict store; only authenticated equivocation is, section 3.3.)
5. **Request**: if `remote.maxSeq > ourHead`, want `{ fromSeq = ourHead + 1, maxCount = min(512, remote.maxSeq - ourHead) }`.
6. Every ENTRIES frame is ingested immediately through `LogIngestor.ingestRun` (so verification cost is about one signature per stream per frame). After the last frame (`more = 0`) streams that advanced and are still behind are re-requested; streams that made no progress are dropped (loop guard).
7. Nothing left to ask -> send DONE. `COMPLETE` when DONE was sent and received.

Responder rules: answer every WANT (also after DONE) with DIR and/or ENTRIES as above; truncate hostile WANTs to what fits; never exceed 64 KiB.

**Robustness**: duplicate frames are idempotent (summary items are deduplicated, ingestion is idempotent); SUMMARY pages arriving after the summary was finalized are ignored; DIR/ENTRIES arriving outside the expected phase are still validated and ingested. There is no retransmission at this layer: a session over a lossy transport may stall; the next session resumes from the contiguous heads.

**Budget** (`SyncBudget { maxFrames, maxBytes, maxEntries }`, counted over frames/bytes sent + received and entries sent + received): exceeding any limit aborts with `BUDGET_FRAMES` / `BUDGET_BYTES` / `BUDGET_ENTRIES`. Other abort reasons: `TEAM_MISMATCH`, `FRAME_TOO_LARGE`, `BAD_FRAME` (with the decoder reason), `BAD_ENTRY`, `SUMMARY_TOO_LARGE`. After an abort, `receive` returns no frames.

### 6.8 Live push

- `entryToFrame(entry)` = ENTRIES frame with that single entry and `more = 0`.
- `LiveIngest.receive(frame)` ingests ENTRIES through the same `LogIngestor` (same validation). If after ingestion a stream has `maxSeq > head` (a gap), it returns a WANT `{ fromSeq = head + 1, maxCount = min(512, maxSeq - head) }` for the pusher; `answerWant(want, store, directory)` (the responder used by `SyncSession`) produces the answer.

### 6.9 Convergence

After `A <-> B`, `B <-> C`, and a second `A <-> B` (each session completed without loss), all three peers hold identical entries, directory summaries and conflict lists (tested, plus a 200-seed lossy simulation followed by a clean final round).

---

## 7. Constants

| Name                    | Value        |
| ----------------------- | ------------ |
| `ENTRY_FIXED_SIZE`      | 80           |
| `ENTRY_SIGNATURE_SIZE`  | 64           |
| `ENTRY_MIN_SIZE`        | 145          |
| `ENTRY_MAX_PAYLOAD`     | 4096         |
| `ENTRY_MAX_SIZE`        | 4240         |
| `FRAME_HEADER_SIZE`     | 6            |
| `MAX_FRAME_SIZE`        | 65,536       |
| `MAX_FRAME_BODY`        | 65,530       |
| `MAX_SUMMARY_STREAMS`   | 256 per page |
| `MAX_SUMMARY_PAGES`     | 64           |
| `MAX_DIR_WANTS`         | 256 per WANT |
| `MAX_REV_WANTS`         | 64 per WANT  |
| `MAX_STREAM_WANTS`      | 256 per WANT |
| `MAX_WANT_COUNT`        | 512          |
| `MAX_ENTRIES_PER_FRAME` | 512          |
