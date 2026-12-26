# WifiTalkie Architecture Decision Log

Running record of significant architectural, tooling, and platform decisions.

---

## ADR-001: Serverless Local Wi-Fi / Hotspot Peer-to-Peer Model

- **Date**: 2026-12-02
- **Status**: Accepted
- **Decision**: WifiTalkie operates completely offline over local Wi-Fi or mobile hotspots with no central server, no PHP/MySQL backend, and no internet requirement.
- **Rationale**: Field teams must communicate reliably in disconnected environments with zero external infrastructure.

## ADR-002: Android First with Platform-Neutral Core for Future iOS Parity

- **Date**: 2026-12-02
- **Status**: Accepted
- **Decision**: Deliver Android first (`com.abinath.wifitalkie`), while designing the wire protocol, floor control, sync, identity, and room logic in pure platform-neutral TypeScript (`src/core`) so a future iOS implementation speaks the exact same wire protocol.
- **Enforcement**: ESLint `no-restricted-imports` forbids importing `react-native`, `expo`, `expo-*`, `@expo/*`, or `modules/wt-engine` inside `src/core/**`.

## ADR-003: Strict JS/TS vs. Native Engine Boundary

- **Date**: 2026-12-02
- **Status**: Accepted
- **Decision**:
  - **JS/TS** owns UI, Zustand state, protocol logic, sync, identity, and room management.
  - **Native engine (`modules/wt-engine`, Kotlin on Android, Swift later on iOS)** owns Android Foreground Service, peer discovery, UDP/TCP sockets, microphone capture, Opus encode/decode, jitter buffer, and audio playback.
  - **Bridge rule**: Raw audio frames NEVER cross the JS bridge. Only coarse control commands (e.g., `startTalking`) and throttled events (e.g., peer talking state, audio levels at `<= 15 Hz`, periodic stats) cross the bridge.
- **Rationale**: Real-time PTT audio and local UDP/multicast networking cannot tolerate JS thread scheduling jitter or bridge serialization overhead.

## ADR-004: Expo SDK 58 with Development Builds (`expo-dev-client`) and CNG

- **Date**: 2026-12-02
- **Status**: Accepted
- **Decision**: Use Expo SDK 58 (`expo ~58.1.0`, React Native `0.88.1`, React `19.3.0`, TypeScript strict mode, New Architecture + Hermes defaults) with `expo-dev-client` (not Expo Go) and Continuous Native Generation (CNG), keeping generated `android/` and `ios/` folders gitignored.
- **Rationale**: Custom native Kotlin code in `modules/wt-engine` requires a development build. CNG avoids maintaining hand-edited boilerplate native project files across SDK upgrades.

## ADR-005: Local Expo Module (`modules/wt-engine`) via Expo Modules API

- **Date**: 2026-12-02
- **Status**: Accepted
- **Decision**: Implement the native engine as a local Expo module at `modules/wt-engine` targeting `platforms: ["android"]` for now, wrapped behind `src/services/engine.ts`. Start with a minimal stub (`ping(): string` returning `"pong"` and `onEngineEvent` test payload) to validate autolinking, Kotlin compilation, and event delivery before implementing networking or audio.
- **Rationale**: Expo Modules API provides first-class Kotlin DSL, automatic JSI bindings, typed `NativeModule` event emission, and zero-config autolinking with CNG.

## ADR-006: Navigation, State Management, and Dark-First Tactical Theme

- **Date**: 2026-12-02
- **Status**: Accepted
- **Decision**:
  - Use `@react-navigation/native` + `@react-navigation/bottom-tabs` for the 4-tab skeleton (`Channels`, `Chat`, `Members`, `Settings`) housed inside `src/ui/` to keep folder ownership clean (`src/core`, `src/ui`, `src/services`, `src/data`, `src/state`).
  - Use `zustand` for client state stores in `src/state/`.
  - Establish a centralized dark-first tactical theme in `src/ui/theme/index.ts` (dark charcoal surfaces, cyan/emerald accents, amber warnings, red SOS alerts).

## ADR-007: Minimal Incremental Android Permissions

- **Date**: 2026-12-02
- **Status**: Accepted
- **Decision**: Declare only `INTERNET`, `ACCESS_NETWORK_STATE`, `ACCESS_WIFI_STATE`, and `CHANGE_WIFI_MULTICAST_STATE` in `app.json` during the foundation phase. Permissions for microphone, foreground service, and notifications will be added strictly in the milestones that implement those features.
- **Rationale**: Least-privilege posture and transparent permission diffs per milestone.

## ADR-008: Quality Tooling (ESLint 9 Flat Config, Prettier, Jest + RNTL)

- **Date**: 2026-12-02
- **Status**: Accepted
- **Decision**: Standardize on ESLint 9 flat config (`eslint-config-expo/flat` + `eslint-config-prettier`), Prettier, strict TypeScript (`tsc --noEmit`), and Jest (`jest-expo`) + `@testing-library/react-native` v14.

---

## ADR-009: Wire Protocol v1 Validation & Boundary Semantics

- **Date**: 2026-12-03
- **Status**: Accepted
- **Decisions (resolving spec edge cases)**:
  1. **Zero-length VOICE payload**: `payloadLen = 0` is permitted in v1 (valid for DTX/silence frames); `payloadLen` must satisfy `0 <= payloadLen <= 1168` (`1200 - 32`).
  2. **Strict enum validation on decode**: v1 decoder rejects unknown `codec` values (only `1` allowed), reserved `type = 3`, unknown `FLOOR.action` (only `1..3`), and unknown `FLOOR.priority` (only `0..3`).
  3. **`flags` byte forward-compatibility**: v1 decoder accepts and preserves any `u8` value in `flags` (encoders default to `0`) so future crypto/feature flags can be introduced cleanly.
  4. **AEAD budget**: In v1 unencrypted packets, `MAX_VOICE_PAYLOAD_BYTES = 1168` (total UDP payload `<= 1200`). When the 16-byte AEAD tag is added in the crypto milestone, encrypted VOICE plaintext payload cap will be `1152` bytes (`1200 - 32 - 16`).
  5. **Sequence wraparound**: `isNewer(a, b)` (u32) and `isNewerU16(a, b)` (u16) follow RFC 1982 serial number arithmetic (`0 < ((a - b) mod 2^N) < 2^(N-1)`). Exact half-space distance (`2^(N-1)`) returns `false`.

## ADR-010: Floor-Control State Machine Edge-Case Semantics

- **Date**: 2026-12-03
- **Status**: Accepted
- **Decisions (resolving spec edge cases)**:
  1. **Contention symmetry in `RECEIVING`**: Rule (c) (within `contentionWindowMs`, inclusive `<=`, higher priority wins, then lower bytewise `senderShortId`) applies in **both** `TALKING` (local vs. remote) and `RECEIVING` (remote holder vs. remote challenger). This guarantees that passive observers and contending speakers all converge to the same winner regardless of UDP arrival order.
  2. **Boundary inclusivity**:
     - Contention window: `nowMs - holder.startedMs <= contentionWindowMs` is inside the window.
     - Heartbeat cadence: `nowMs - lastHeartbeatSentMs >= heartbeatIntervalMs` triggers a heartbeat.
     - Watchdog timeout: `nowMs - holder.lastHeardMs >= watchdogMs` releases `RECEIVING -> IDLE`.
     - Max talk duration: `nowMs - holder.startedMs >= maxTalkMs` forces `TALKING -> IDLE` (checked before heartbeat on the same tick so a forced `STOP` never also emits a `HEARTBEAT`).
  3. **Stale `floorSeq` tracking across `IDLE`**: The reducer maintains a per-peer map `peerLastFloorSeq[shortIdHex] = { floorSeq, ended }`.
     - Packets with `floorSeq` strictly older than the last seen `floorSeq` for that peer (u16 wraparound) are always ignored.
     - Explicit `STOP` marks `ended = true`, so any delayed UDP duplicate `START`/`HEARTBEAT`/`STOP`/`RX_VOICE` carrying that same finished `floorSeq` is rejected as stale.
     - Watchdog expiration leaves `ended = false` so a peer briefly interrupted mid-burst can be re-adopted cleanly if its `HEARTBEAT`/`RX_VOICE` resumes.
     - Local `floorSeq` starts at `0` and pre-increments modulo 65536 on each new `PTT_DOWN` talk burst (first burst uses `floorSeq = 1`).
  4. **Late-joiner `RX_VOICE` without `floorSeq`**: Because VOICE wire headers do not carry `floorSeq`, adopting a speaker via `RX_VOICE` without `floorSeq` sets `priority = NORMAL (0)` and `floorSeq = null` (unknown). When a subsequent `HEARTBEAT` from that holder arrives, `priority` and `floorSeq` are upgraded to the authoritative values.
  5. **Non-holder `HEARTBEAT` and `RX_VOICE`**: Ignored while `TALKING` or `RECEIVING`; only `IDLE` adopts an unknown speaker (Rule f), and only `START` triggers contention/preemption (Rules c–e).
  6. **Room isolation & `PTT_DOWN` priority**: `RX_FLOOR` packets whose `header.roomId !== config.roomId` are ignored. `PTT_DOWN` accepts an optional `priority` override (e.g., for SOS/emergency), defaulting to `config.localPriority`.
  7. **Deterministic effect ordering**: Every state transition emits effects in a fixed canonical order (`STOP_CAPTURE` before `SEND_FLOOR(STOP)` or `EMIT_FLOOR_LOST`, `STOP_PLAYBACK` before `START_PLAYBACK`) so TypeScript, Kotlin, and Swift pass identical vector assertions.

---

## ADR-011: Crypto Core, Secure Packet Envelope on v1, and Identity Decisions

- **Date**: 2026-12-03
- **Status**: Accepted
- **Decisions**:
  1. **Keep protocol version 1 for Secure Envelope**: Because v1 has not been released yet, `flags` bit 0 (`0x01`) is assigned as `SECURE` and bits 1–7 (`0xFE`) are reserved and must be `0` (`INVALID_FLAGS` on decode). This supersedes ADR-009's temporary open-`flags` rule.
  2. **AES-256-GCM for packet & KeyGrant/backup AEAD**: Chosen over ChaCha20-Poly1305 because both Android (`javax.crypto`) and iOS (`CryptoKit`) ship hardware-accelerated AES-GCM natively for hot-path voice encryption.
  3. **Pure-JS `@noble/*` libraries in `src/core`**: Use `@noble/curves`, `@noble/hashes`, and `@noble/ciphers` with injected `RandomSource` and `nowSec`. ESLint enforces that `src/core` may only import `@noble/*` as external dependencies (blocking `react-native`, `expo-*`, Node `crypto`), and forbids `Math.random`, `Date.now`, and global `crypto`.
  4. **Certificate name & expiration semantics**: `nameLen` must be `1..32` bytes of valid strict UTF-8 with no NUL (`0x00`) or ASCII control characters (`0x00..0x1F`, `0x7F`), returning `BAD_NAME` on violation. Certificates with `notAfter !== 0` are expired when `nowSec >= notAfter` (`EXPIRED`).
  5. **FLOOR AEAD authenticates full 29-byte header+body as AAD**: Secure FLOOR packets have empty plaintext and append a 16-byte tag (`45` bytes total), superseding the earlier draft note in `PROTOCOL.md` that encrypted the 8-byte FLOOR body.
  6. **Backup key derivation combines `scrypt` + HKDF `"WT1/backup"`**: Passphrase is NFKC-normalized UTF-8 (minimum 10 Unicode code points). `scrypt` produces 32 bytes from `(passphraseUtf8, salt, 2^log2N, r, p)`, which feeds `HKDF-SHA256(ikm=scryptOut, salt=salt, info="WT1/backup", len=32)` so every KDF uses a distinct domain label. `importBackup` rejects `log2N` outside `1..20`, `r` outside `1..64`, or `p` outside `1..16` before running scrypt to prevent DoS.
  7. **Session rotation enforcement**: `MAX_SAFE_SESSION_SEQ = 0xFFFFFFF0` is exported alongside `needsSessionRotation(seq)`. Senders must rotate `sessionId` before reaching `0xFFFFFFF0`; `sealPacket` itself still accepts any `u32` `seq` so wraparound/boundary tests and vectors can exercise `0xFFFFFFF0..0xFFFFFFFF`.
  8. **Ghost-holder prevention on `RX_VOICE`**: After an explicit `STOP` from peer X (`ended = true`), delayed `RX_VOICE` frames from X without a newer `floorSeq` are ignored instead of re-adopting X as holder.
  9. **Keyring epoch rollover**: Each room retains at most two epochs (`current` and `previous`) wrapping modulo 256; adding a newer epoch evicts the oldest epoch and purges cached packet subkeys for that evicted `(roomId, keyEpoch)`.

---

## ADR-012: On-Device Identity Service, SecureStore, and Android Backup Policy

- **Date**: 2026-12-04
- **Status**: Accepted
- **Decisions**:
  1. **Key ownership across the JS / native engine boundary**: JS owns long-term identity secrets (device Ed25519/X25519 seeds, admin root seed, pinned team root, own certificate, and persisted room keyring) in OS-backed `SecureStore` (`expo-secure-store`, key prefix `"wt1."`, base64url-encoded versioned binary values). In the upcoming native-engine milestone, JS will push active room keys `(roomId, keyEpoch, roomKey)` to `modules/wt-engine` over a bridge control command so native code performs hot-path packet AEAD.
     - **Open question for the native-engine step**: Should the native engine also persist active room keys itself (Keystore-wrapped) so the Android foreground service can restart and continue handling traffic without waking JS?
  2. **No biometric gating in v1**: `expo-secure-store` items are stored without `requireAuthentication: true` in v1 so field PTT operation (gloved hands, screen-off / quick resume) is not blocked by OS biometric prompts. Optional biometric gating for high-value admin operations (such as accessing `team.root_seed`) remains a future enhancement.
  3. **Android `allowBackup: false`**: Set via `expo.android.allowBackup = false` in `app.json` (which `@expo/config-plugins`'s `withAllowBackup` writes as `android:allowBackup="false"` in `AndroidManifest.xml`). Android Keystore-wrapped secrets in `expo-secure-store` are hardware-bound to the originating device; enabling Auto Backup would restore undecryptable blobs on another device.
  4. **v1 certificate clock policy (`notAfter = 0`)**: Because offline phones without NTP/cellular sync drift, `IdentityService` issues all v1 member and admin certs with `notAfter = 0` (never expires) while still recording `issuedAt` from `Clock.nowSec()`.
  5. **Fingerprint and text copy/paste formatting**: Team fingerprints render the first 12 bytes of `teamId` as 6 uppercase 4-hex-character groups separated by spaces (`XXXX XXXX XXXX XXXX XXXX XXXX`) for clear out-of-band voice comparison. Text decoders (`WTREQ1:`, `WTINV1:`, `WTWEL1:`) trim leading/trailing ASCII whitespace before validating the exact prefix and unpadded base64url payload so accidental clipboard newlines do not fail manual onboarding.
  6. **Atomic welcome acceptance and strict corruption handling**: `acceptWelcome` validates the cert against the pinned `rootPub`, checks key ownership against the local device keys, and opens every KeyGrant before persisting anything. Any corrupted or undecryptable SecureStore entry is treated as absent with a typed `STORAGE_CORRUPTED` error rather than crashing or partially loading state.
  7. **Dev debug screen vs. release self-test access & Metro JSON resolution**: The manual onboarding debug console (`IdentityDebugScreen`) is rendered strictly when `__DEV__` is true. In release builds (`!__DEV__`), `SettingsScreen` exposes only the read-only `SelfTestPanel` benchmark modal so release-mode Hermes timings can be measured without exposing debug key-management controls. Metro resolves `spec/vectors/{crypto,packets,floor}.json` via standard relative ES JSON imports (`../../spec/vectors/*.json`) with no custom Metro config required because `spec/` lives inside the project root watched by Metro.

---

## ADR-013: Backup Recovery Code (WTB1 kdfId 2) Instead of Slow scrypt

- **Date**: 2026-12-04
- **Status**: Accepted
- **Measurements (Galaxy A16, Hermes release build, pure-JS `@noble/hashes` scrypt, `r = 8, p = 1`)**:
  - `log2N = 15`: **24 s** per export or import.
  - `log2N = 14`: **11 s** per export or import.
- **Problem**: 24 s is too slow for a normal admin flow, and dropping to `log2N = 14` (still 11 s) makes a human passphrase meaningfully weaker against offline brute force.
- **Decision**:
  1. Add `kdfId = 2` ("recovery code") to the WTB1 format in `src/core/crypto/backup.ts`. `kdfId = 1` (scrypt passphrase) stays valid and byte-for-byte unchanged for both export and import.
  2. `recoveryCode` = 16 bytes from `RandomSource` (128 bits). `encKey = HKDF-SHA256(ikm = recoveryCode, salt = file salt (16), info = "WT1/backup" || 0x02, length = 32)`. No work factor: with 128 bits of entropy an offline search is infeasible regardless of KDF cost (reasoning in `CRYPTO.md` section 8.2).
  3. Same 36-byte header as kdfId 1: `"WTB1" | kdfId 2 | 3 reserved zero bytes | salt 16 | nonce 12`, header is the AES-GCM AAD; non-zero reserved bytes are `BAD_PARAMS`.
  4. Text form: 26 Crockford base32 chars + 2 CRC-10/ATM check chars = 28 chars, 7 groups of 4 joined by `-`. Parsing is case-insensitive, maps `O -> 0`, `I/L -> 1`, ignores spaces and dashes, and reports typos (`CHECKSUM_MISMATCH` / `NON_CANONICAL` / `BAD_CHAR` / `BAD_LENGTH`) before any decryption.
  5. `IdentityService.exportRootBackup(mode)` takes `{ kind: 'passphrase', passphrase, params? }` or `{ kind: 'recoveryCode' }` and returns `{ file, recoveryCode? }` (formatted code returned once, never stored or logged). `importRootBackup(file, secret)` accepts a bare string (interpreted by the file's kdfId) or a tagged `BackupSecret`.
- **Choices made where the request was open**:
  - **CRC-10 variant**: CRC-10/ATM (poly `0x233`, init 0, no reflection, xorout 0; check `0x199`) because it is the catalogued "CRC-10" and detects every burst of length <= 10 bits (= any single symbol or adjacent pair).
  - **Base32 pad bits**: the 2 trailing pad bits of the 26th char must be zero (`NON_CANONICAL` otherwise) so each code has exactly one text form.
  - **Group separator**: `-` (spaces are accepted on input).
  - **Debug UI untouched**: the existing passphrase export/import in `IdentityDebugScreen` keeps working; `src/state/useIdentityStore.ts` was minimally adapted to the new `exportRootBackup({ kind: 'passphrase', ... })` signature (no UI change). A bare-string import of a kdfId 2 file is parsed as a recovery code, so the existing import box also accepts a recovery code.
  - **Existing test adjusted (not weakened)**: `crypto.test.ts` previously asserted that `kdfId = 2` is `UNSUPPORTED_KDF`. Since kdfId 2 is now defined, that assertion now uses `kdfId = 3`, and a new assertion checks that a kdfId-1 header relabelled as kdfId 2 is rejected (`BAD_PARAMS`).

---

## ADR-014: Signed Chat Log, Member Directory and Delta Sync (step 4)

- **Date**: 2026-12-04
- **Status**: Accepted
- **Context**: Ed25519 verify costs 44 ms on a Galaxy A16 (Hermes release), so one verification per synced message (22 s / 500 messages) is unacceptable. Spec: `docs/LOG_AND_SYNC.md`.
- **Decisions (choices made where the request left room; simplest option taken)**:
  1. **Entry hash excludes the signature**: `entryHash = SHA-256(unsigned bytes)` exactly as requested; the chain links content, and the signature of the last entry of a run authenticates the whole run.
  2. **A broken hash link inside a contiguous-seq run rejects the whole run**: runs are split only on `seq` gaps; if two consecutive-`seq` entries do not link, the entire run is rejected (`BROKEN_LINK`) without any signature verification. This makes "a tampered middle entry rejects the whole run" hold and costs zero Ed25519 operations for corrupted input. A peer that receives a corrupted batch simply re-requests it from someone else.
  3. **Equivocation detected inside a run stores nothing from that run**: the first stored entry is kept, one `Conflict` (lowest diverging `seq`, first recorded wins) is written only after the run's signature is verified, and the rest of the run (which chains off the fork) is not stored. A forward-link mismatch (stored `seq + 1` does not chain to the run's last entry) is `BROKEN_LINK`.
  4. **Revoked authors**: status `REVOKED` (checked before `NEEDS_CERT`). Already-stored entries stay; nothing new is accepted. No last-valid-seq cutoff in v1 (documented limitation, `THREAT_MODEL.md` 4.3).
  5. **Directory: revocation deletes the cert** and later certs for that peer are rejected, so revocation-before-cert and cert-before-revocation converge to the same state (revocation present, no cert). Multiple revocations for one peer: highest `revSeq` kept.
  6. **Directory: cert replacement** only on strictly greater `issuedAt` (checked on the decoded cert before the 45 ms signature check). Equal `issuedAt` with different bytes keeps the first cert (two different certs for one device in the same second can therefore diverge across peers; `IdentityService` never issues those). Sync requests a cert when we lack it **or** hold a different `certHash`, so newer certs propagate.
  7. **Verified-cert cache** keyed by `certHash`; verification failures are cached (bounded, 1,024 entries) so a repeated forged cert costs one verification.
  8. **Directory pagination and DIR framing**: WANT caps dir wants at 256 and rev wants at 64 so the answering DIR always fits one 64 KiB frame; DIR therefore needs no `more` flag.
  9. **Session robustness model**: no retransmission and no timers. Duplicates are idempotent, late SUMMARY pages are ignored, out-of-phase DIR/ENTRIES are still validated and ingested. A lossy session may stall; convergence is guaranteed after a loss-free session (the simulation's final round runs over a loss-free loopback).
  10. **Summary-level fork claims** emit a `CONFLICT` event and skip the stream but are not stored as conflicts (they are unauthenticated).
  11. **`getRange` skips gaps** and returns up to `limit` stored entries with `seq >= fromSeq`; requests always use `fromSeq = head + 1`, so entries past a gap may be re-sent (deduplicated on ingest with no signature cost when fully stored).
  12. **Timeline** is newest-first with keyset pagination on `(claimedAt, authorPeerId, seq)`; `beforeKey` is exclusive.
  13. **`appendLocal`** lives on `LogWriter` (store + signer) with an async mutex per stream; `seq = maxSeq + 1`.
  14. **Local rooms** are passed as `{ has(roomId): boolean }` (a `ReadonlySet<number>` works); building it from the keyring is the caller's job.
  15. **Budget accounting** counts frames and bytes in both directions and entries sent plus received.
  16. **Time**: `SyncSession` takes a `Clock` (`nowSec`) used only for cert expiry during directory ingestion.

---

## ADR-015: SQLite Persistence Layer, Jest Adapter, Own-Stream Safety & Benchmarks (step 4b)

- **Date**: 2026-12-04
- **Status**: Accepted
- **Decisions**:
  1. **`expo-sqlite` + `expo-asset`**: Installed `expo-sqlite` (`~58.0.18`). Because `expo-sqlite`'s top-level `build/index.js` unconditionally re-exports `build/hooks.js` which imports `expo-asset`, `expo-asset` (`~58.0.21`) was also installed via `npx expo install expo-asset`. `src/services/expoSql.ts` is the only file importing `expo-sqlite`.
  2. **Jest SQLite adapter (`node:sqlite`)**: Node v24.13.1 ships built-in `node:sqlite` (`DatabaseSync`), requiring zero native compilation or extra npm devDependencies on Windows. `src/data/testing/nodeSqliteAdapter.ts` wraps `DatabaseSync` behind the exact same `SqlDatabase` interface and serialized FIFO transaction queue as `src/services/expoSql.ts`.
  3. **Native `BLOB` binding via `Uint8Array`**: Binary IDs, hashes, payloads, and raw wire blobs are stored in SQLite `BLOB` columns and bound directly as tightly backed `Uint8Array` views (`toTightUint8Array`). SQLite orders `BLOB` columns by unsigned `memcmp`, matching `compareBytes()`. Verified on-device on Samsung Galaxy A16 (SM-A165F, Hermes + `expo-sqlite@58.0.18`) via C1 BLOB probe (`0`, `1`, `32` with `0x00`/subarray, `4096` bytes — all returned `Uint8Array`, byte-exact) and in Jest (`node:sqlite`, using `new Uint8Array(new ArrayBuffer(1), 0, 0)` for `len = 0` so V8/Jest empty `ArrayBuffer(0)` does not bind as SQL `NULL`).
  4. **Transaction serialization**: `expoSql.ts` serializes `transaction()` calls through an in-process FIFO queue on top of `withExclusiveTransactionAsync` (plus `PRAGMA busy_timeout = 5000`), avoiding `SQLITE_BUSY` under concurrent writers (100 concurrent `appendLocal` calls).
  5. **LogWriter wiring (no `src/core` edits)**: Per user confirmation, `src/core` remains untouched; `ChatService` calls `identityService.ensureDeviceIdentity()` and passes `DeviceIdentity` into the existing `LogWriter(store, identity)`. `LogWriter` remains private inside `ChatService`, is never exposed to `useChatStore` or UI, and is cleared on `wipe()`.
  6. **Own-stream safety (`meta.own_stream_ok`)**: Set to `'1'` when `createTeam` or `acceptWelcome` completes (`markIdentityBornWithDb()`). If an identity exists in SecureStore without `meta.own_stream_ok = '1'` (e.g., DB cleared while keystore survived), `ChatService.sendText` refuses with typed error `OWN_HEAD_UNKNOWN` until either a `SyncSession` completes (`completeSyncSession()`) or the user explicitly calls `overrideOwnStreamUnknown()`.
  7. **Synthetic late-join benchmark root key**: `runChatBenchmarks()` (benchmark 6a) generates an ephemeral team root keypair in memory to issue the 3 synthetic author certificates rather than extracting `team.root_seed` from `IdentityService`, preserving secret isolation while exercising identical Ed25519 cert/entry verification and SQLite persistence on temporary DBs that are closed and deleted afterward.
  8. **20,000-entry timeline query benchmark (6b)**: Inserts 20,000 structurally valid entries with zeroed 64-byte signatures directly through `SqliteLogStore.putEntries` (skipping ~260 s of Ed25519 signing) and labels the timing strictly as query timing only.

---

## ADR-016: SQLite Batching, In-Memory Stream Cache, and Prepared Statement Reuse (`sqlite-perf`)

- **Date**: 2026-12-07
- **Status**: Accepted
- **Decision**:
  1. **Dynamic bound-variable limit & multi-row `INSERT` chunking (`SqliteLogStore`)**: Query `PRAGMA compile_options` once per `SqlDatabase` handle to read `MAX_VARIABLE_NUMBER` (`32766` on Galaxy A16 SQLite `3.53.3`, conservative fallback `999` if absent). Batch `INSERT INTO entries` into multi-row statements of up to `min(250, floor(maxVariables / 9))` rows per statement inside the single `putEntries` transaction.
  2. **Batched stream lookups, in-memory head calculation, and multi-row `streams` upsert**: Load all streams referenced by a batch in 1 query, skip duplicate-range `SELECT` for streams whose incoming `minSeq > stored maxSeq`, advance contiguous `head` in memory (running a DB tail scan only when `head > prevHead && prevMaxSeq > head` to bridge pre-existing out-of-order suffixes), and upsert all updated `streams` rows in 1 multi-row statement.
  3. **Commit-safe per-`SqlDatabase` stream & latest-entry cache (`WeakMap`)**: Keep an in-memory mirror of `streams` and the latest `LogEntry` per stream, updated only after `putEntries` commits. This lets `getEntry(roomId, author, seq)` return `null` in 0 SQL statements when `seq > maxSeq` (eliminating 2,000+ per-entry SELECTs during `LogIngestor` late-join without modifying `src/core`) and serves `LogWriter.appendLocal`'s `getHead`/`getEntry(maxSeq)` in memory.
  4. **Single-connection serialized transactions + bounded LRU prepared-statement cache (`expoSql.ts`)**: Serialize all `SqlDatabase` methods through one FIFO queue on the primary `expo-sqlite` handle so transactions execute `BEGIN IMMEDIATE`/`COMMIT`/`ROLLBACK` directly on that connection (avoiding `withExclusiveTransactionAsync`'s per-transaction connection creation/teardown) and reuse compiled `SQLiteStatement` handles (LRU max 32, excluding `PRAGMA`, finalized on eviction and `close()`).
  5. **`PRAGMA synchronous` unchanged**: Kept at `NORMAL` (established in `sqlite-store` `migrations.ts`); superseded by ADR-017.
- **Rationale**: On-device Step 1 profiling on Galaxy A16 (Hermes DEV) showed SQL bridge round trips accounted for 90.5% of the 37.2 s late-join sync (2,028 `getEntry` SELECTs = 16.5 s + 2,000 single-row INSERTs = 16.2 s) and 94.9% of 500-entry inserts (512 statements = 4.32 s). Batching + caching + prepared-statement reuse eliminates the per-row round trips without altering schema, atomicity, or `src/core`.

---

## ADR-017: SQLite Crash Durability (`PRAGMA synchronous = FULL` on Every Open)

- **Date**: 2026-12-07
- **Status**: Accepted
- **Decision**:
  1. Set `PRAGMA synchronous = FULL` (numeric value `2`), `PRAGMA foreign_keys = ON`, and `PRAGMA busy_timeout = 5000` via shared `CONNECTION_PRAGMAS_SQL` (`src/data/migrations.ts`) on **every** database open inside both adapters (`openExpoSqlDatabase` and `openNodeSqlDatabase`) as well as in `migrateDatabase()`.
  2. Keep `PRAGMA journal_mode = WAL` inside `migrateDatabase()` (after verifying `user_version <= CURRENT_SCHEMA_VERSION`) because `journal_mode` is persisted in the SQLite file header whereas `synchronous` is per-connection; applying `CONNECTION_PRAGMAS_SQL` on open writes zero bytes to disk, preserving `SCHEMA_TOO_NEW` immutability.
  3. Expose the read-back `PRAGMA synchronous` and `PRAGMA journal_mode` values on `PublicChatState` and display them on `ChatDebugScreen` (`__DEV__`).
- **Rationale**: In SQLite WAL mode with `synchronous = NORMAL`, a sudden power loss can roll back the latest committed transactions. If a device broadcasts a signed chat entry and then loses power before the WAL frame is fsynced, reopening the database without that entry would cause the next local send to reuse the same `seq` with different content, producing permanent author equivocation. `OWN_HEAD_UNKNOWN` only catches a lost database file, not a rolled-back tail commit. Setting `synchronous = FULL` on every connection prevents silent tail-commit loss.

---

## ADR-018: Authenticated Peer Session Channel Choices (`session-channel`, step 4c)

- **Date**: 2026-12-08
- **Status**: Accepted
- **Decisions (resolving open design points; simplest option taken)**:
  1. **Envelope codec kept inside `src/core/session` (`src/core/sync` untouched)**: `src/core/sync/frames.ts` continues to decode sync frame types `1..5` (which now travel inside `RECORD` plaintext messages) with zero changes to `src/core/sync` or `spec/vectors/log.json`. `src/core/session/frames.ts` implements the identical 6-byte big-endian envelope (`type u8 | version u8 (1) | length u32 BE | body`) for session types `16..19` (`HS1`, `HS2`, `HS3`, `RECORD`).
  2. **Session domain labels defined in `src/core/session`**: `"WT1/hs-r"`, `"WT1/hs-i"`, and `"WT1/hs-keys"` are documented in `docs/CRYPTO.md` and declared as constants in `src/core/session/types.ts` (avoiding edits outside `src/core/session`).
  3. **Transcript hash scope (`H2`, `H3`)**: `H2` hashes `hs1Body || hs2Body[0 .. 66 + certLenR - 1]` and `H3` hashes `hs1Body || hs2Body || hs3Body[0 .. 2 + certLenI - 1]` (exact body bytes, excluding the 6-byte outer frame headers).
  4. **Handshake deadline API**: `Handshake` takes an injected `clock: Clock` (`nowSec()`) and an optional `deadlineSec?: number`. Expiration uses `clock.nowSec() >= deadlineSec` (matching `notAfter` in `CRYPTO.md`), is checked on `start()` and `receive()`, and is exposed via `handshake.deadlineSec` and `handshake.isExpired(nowSec?)`.
  5. **Bad flag sequence rules on fragmented records**: Besides rejecting `flag` outside `{0, 1}`, a non-final fragment (`flag = 1`) with an empty chunk (`0` bytes) is rejected (`BAD_FLAG`) so a peer cannot send unbounded empty continuation records, and an empty final fragment (`flag = 0, len = 0`) after prior `flag = 1` fragments is rejected (`BAD_FLAG`). Empty messages (`0` bytes) are encoded as a single `flag = 0`, 0-byte chunk record (`23` wire bytes).
  6. **Atomic counter hard limit (`0xFFFFFFF0`)**: `SecureChannel.seal(message)` checks `sendCounter + neededFragments > 0xFFFFFFF0` before emitting any fragments; if exceeded, it refuses with `COUNTER_LIMIT`, closes the channel, and zeroizes session keys without emitting partial records.
  7. **Zeroization**: `ephPrivI`, `ephPrivR`, `shared`, and closed-channel `sendKey`/`recvKey` are overwritten via `.fill(0)`. Because JS/Hermes cannot guarantee GC/intermediate buffer scrubbing, this is documented as best-effort in `docs/SESSION.md`.

---

## ADR-019: Android Native Engine Skeleton Lifecycle, Locks, and Restart Policy (`engine-skeleton`, step 5a)

- **Date**: 2026-12-08
- **Status**: Accepted
- **Context**: Step 5a introduces the Android native engine skeleton (`modules/wt-engine`) with a microphone foreground service, dedicated `HandlerThread`, power/Wi-Fi/multicast locks, and typed Expo bridge (`docs/ENGINE.md`, `docs/ENGINE_BRIDGE.md`).
- **Decisions**:
  1. **`START_NOT_STICKY`** (replaced by ADR-072): `EngineService.onStartCommand()` returns `Service.START_NOT_STICKY`. If Android kills the process under memory pressure, the system does not silently respawn an empty service with a null intent while JS has not pushed active room state.
  2. **`onTaskRemoved` stops the service (simplest)** (replaced by ADR-072): When the user swipes the app away from Android Recents, `EngineService.onTaskRemoved()` initiates a clean stop (`reason = "task_removed"`), releasing all locks, removing the foreground notification, quitting the engine `HandlerThread`, and transitioning to `STOPPED`.
  3. **Open question carried forward from ADR-012 (deferred)**: _"Should native persist room keys so the service can restart without JS?"_ — Still intentionally **open** and deferred to a later step. Step 5a holds no keys in native; once networking and hot-path packet crypto move into native, we will decide whether Keystore-wrapped room-key persistence and sticky restart are warranted.
  4. **`PARTIAL_WAKE_LOCK` safety timeout (`4 hours` = `14,400,000 ms`)**: `LockManager` acquires `wt:engine` with a 4-hour safety timeout (`acquire(4L * 60L * 60L * 1000L)`) rather than an indefinite untimed acquire, bounding accidental battery drain while still covering long field shifts. Periodic renewal while actively running will be added when continuous audio sessions are implemented.
  5. **`WifiLock` mode**: On API 29+, `LockManager` creates `wt:wifi` with `WifiManager.WIFI_MODE_FULL_LOW_LATENCY` (falling back to `WIFI_MODE_FULL_HIGH_PERF` only on API 24–28). Verified against local Android 36 SDK source (`WifiManager.java:1877–1916`): `WIFI_MODE_FULL_HIGH_PERF` is deprecated and automatically mapped to `WIFI_MODE_FULL_LOW_LATENCY`, which is active only while AP-connected, screen-on, and app-foregrounded.
  6. **Bridge `start()` / `stop()` startup timeout (`5,000 ms`)**: `EngineRuntime.requestStart()` resolves pending JS promises as soon as `EngineService` transitions to `RUNNING` or `STOPPED`. If `EngineService.onStartCommand()` never arrives within `5,000 ms` (e.g., OEM task suppression), the runtime transitions back to `STOPPED` with `SERVICE_START_FAILED` so JS promises never hang indefinitely.
  7. **Android manifest placement**: Engine permissions (`WAKE_LOCK`, `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_MICROPHONE`, `RECORD_AUDIO`, `POST_NOTIFICATIONS`) and the `<service>` entry live strictly in `modules/wt-engine/android/src/main/AndroidManifest.xml` (merged by Gradle) so CNG `android/` is never hand-edited and `app.json` needs no churn.

---

## ADR-020: Kotlin Protocol & Floor Port Choices (`engine-protocol`, step 5b-1)

- **Date**: 2026-12-09
- **Status**: Accepted
- **Context**: Step 5b-1 ports `src/core/protocol` and `src/core/floor` to pure Kotlin/JVM (`engine.core.protocol`, `engine.core.floor`) verified against `spec/vectors/{packets,floor,floor_traces}.json` under `:wt-engine:testDebugUnitTest`.
- **Decisions (simplest options taken)**:
  1. **JSON parser for JVM tests (`kotlinx-serialization-json:1.6.3`)**: Chosen over `org.json:json` because `org.jetbrains.kotlinx:kotlinx-serialization-json:1.6.3` is already cached/resolved in Gradle, has zero collision with `android.jar`'s stub `org.json.*` classes on the Android Library unit-test classpath, and its dynamic tree API (`Json.parseToJsonElement`) requires no Kotlin compiler plugin.
  2. **Working-directory-independent vector loading & source scan**: `modules/wt-engine/android/build.gradle` adds `"$projectDir/../../../spec/vectors"` to `android.sourceSets.test.resources.srcDirs` (matching `spec/vectors/README.md`) and exposes `wt.engineCoreSrcDir` via `testOptions.unitTests.all { systemProperty ... }` so the `import android.` guard test finds `engine/core` regardless of working directory.
  3. **Unsigned integer types in Kotlin**: Use `Long` (`0L..0xFFFFFFFFL`) for `u32` fields (`roomId`, `sessionId`, `seq`, `timestamp`) and `Int` (`0..0xFF` / `0..0xFFFF`) for `u8` / `u16` fields (`flags`, `keyEpoch`, `codec`, `action`, `priority`, `floorSeq`) instead of Kotlin experimental/inline `UInt`/`UShort` so Java interop and Gradle/JUnit test ergonomics stay simple and explicit.
  4. **Golden floor-trace sizing (`spec/vectors/floor_traces.json`)**: Store compact JSON (single-line or minimal whitespace per trace/file) for 300 seeded traces (up to 60 steps each, 3 remote peers + local, including local shortIds with first byte `>= 0x80`), keeping the committed file well under the 1.5 MB budget while preserving full expected state and effects at every step.

---

## ADR-021: Kotlin Crypto & Record-Layer Port Choices (`engine-crypto`, step 5b-2)

- **Date**: 2026-12-09
- **Status**: Accepted
- **Context**: Step 5b-2 ports packet AEAD, `RoomKeyring`, `ReplayWindow`/`ReplayWindowTable`, and `SecureChannel` to pure Kotlin (`engine.core.crypto`, `engine.core.session`), verified against independent Node.js vectors on TS, JVM (SunJCE), and Android (Conscrypt).
- **Decisions (simplest options taken)**:
  1. **Per-call `Cipher.getInstance("AES/GCM/NoPadding")` (no shared/reused GCM `Cipher`)**: Avoids thread-safety bugs and prevents JDK/Conscrypt's same-`(key, iv)` `InvalidAlgorithmParameterException` on repeated deterministic vectors or benchmarks while keeping the API stateless and simple. `HmacSHA256` `Mac` is likewise instantiated per HKDF call (`SubkeyCache` already caches derived packet subkeys).
  2. **Cache and replay-table bounds match TypeScript**: `SubkeyCache` defaults to `maxEntries = 512` and `ReplayWindowTable` defaults to `maxEntries = 1024` (FIFO eviction via synchronized `LinkedHashMap`), matching `src/core/crypto/envelope.ts` and `src/core/crypto/replay.ts` (confirmed TS `ReplayWindowTable` is already bounded at `1024`).
  3. **Synchronized thread safety & best-effort key zeroization**: `RoomKeyring`, `SubkeyCache`, `ReplayWindow`/`ReplayWindowTable`, and `SecureChannel` guard mutable state with internal `synchronized` monitors. Removed/evicted room keys and closed channel keys are overwritten with `0` bytes; `SecretKeySpec`'s internal copy cannot be scrubbed from JVM/Kotlin code and is documented as a known platform limit.
  4. **Independent random vector file (`spec/vectors/envelope_random.json`)**: Generated by `scripts/gen-crypto-vectors.mjs` using Node.js built-in `node:crypto` + explicit seeded PRNG (`mulberry32`, no `Math.random`) in compact 1-entry-per-line JSON (`<= 1 MB`, added to `.prettierignore`).
  5. **DEV-only bridge self-test (`devRunCryptoCases`)**: Exposed on `WtEngineModule` strictly for `__DEV__` verification of Conscrypt parity and native throughput on-device; accepts plain hex strings, accesses zero stored app keys, and never touches live audio or sockets.

---

## ADR-022: Native Room-Key Persistence & Network Core Choices (`engine-net-core`, step 5c-1)

- **Date**: 2026-12-09
- **Status**: Accepted
- **Context**: Step 5c-1 designs and implements the pure-Kotlin network core (`engine.core.net`: `DiscoveryRecord`, `PeerTable`, `FrameAssembler`, `EngineCore`) and resolves the deferred ADR-012/ADR-019 open question on native room-key persistence.
- **Decisions**:
  1. **Native room-key persistence = NO for v1 (resolves ADR-012 / ADR-019 open question)**: `EngineService` uses `START_NOT_STICKY` and `onTaskRemoved -> stop`, so the native service never restarts headlessly without JS. On JS reload within a running process, `EngineRuntime` (process-wide singleton) keeps `RoomKeyring` in memory; on cold start, JS loads room keys from `expo-secure-store` and pushes them via `setRoomKey`. Revisit only if headless service restart is ever introduced.
  2. **Discovery team tag & TXT limits**: `tag = SHA-256("WT1/disc" || teamId)[0..7]` (16 lowercase hex chars). `DiscoveryRecord.decode` enforces strict v1 keys (`v`, `pid`, `udp`, `tcp`, `tag`), rejects unknown or case-colliding duplicate keys, and enforces total DNS TXT size `<= 1,300` bytes.
  3. **`PeerTable` TTL and eviction tie-break**: Default peer expiry TTL is `30,000 ms` (expired when `nowMs - lastSeenMs >= ttlMs`), cap is `64`. When full, `PeerTable` prunes expired entries first, then evicts the least recently seen unauthenticated peer (deterministic tie-break by lexicographically smallest `peerIdHex`); if all 64 peers are authenticated, newcomers are rejected.
  4. **Sender `sessionId` rotation**: When `PacketCrypto.needsSessionRotation(seq)` (`>= 0xFFFFFFF0`) triggers on any room/type before sealing, `EngineCore` draws a new random `u32` `sessionId` guaranteed `!= previous` and resets outbound `seq` counters across all `(roomId, type)` streams to `0L` (counting one `sessionRotations` event).
  5. **Ticking cap & idle sleep**: `EngineCore.nextTickDelayMs(nowMs)` returns `null` when all rooms are `IDLE` (no background wake-ups) and clamps active deadlines (`heartbeatIntervalMs`, `maxTalkMs`, `watchdogMs`) to `0..50 ms`.
  6. **TCP link phase caps**: `FrameAssembler` validates version (`1`), phase-allowed frame type (`16..18` in `HANDSHAKE`, `19` in `ESTABLISHED`), and exact per-type body length bounds (`HS1 = 97`, `HS2 in 302..333`, `HS3 in 238..269`, `RECORD in 17..16,401`) immediately after reading the 6-byte header, rejecting oversized frames before buffering body bytes.

---

## ADR-023: Android Network Adapter, Bridge Encoding & Permission Choices (`engine-android-net`, step 5c-2a)

- **Date**: 2026-12-10
- **Status**: Accepted
- **Context**: Step 5c-2a wires `EngineCore` (`engine.core.net`) to real Android `DatagramSocket`, `ServerSocket`, `NsdManager`, and `Handler` tick scheduling inside `engine.android.net`, verified on a single Galaxy A16 (SDK 36) paired with Node.js PC test peer scripts.
- **Decisions**:
  1. **Hex strings for binary bridge fields**: Although `expo-modules-core` supports `ByteArray` arguments via `UINT8_TYPED_ARRAY`, return values and `sendEvent` maps route `ByteArray` through `FollyDynamicExtensionConverter` (`JSTypeConverter.kt:93–100`). Because control payloads (keys, peer IDs, ~300-byte handshake frames) are small and audio never crosses the bridge, all binary bridge fields use lowercase hex strings.
  2. **`sendEvent` called from `wt-engine` `HandlerThread`**: Verified safe in `expo-modules-core` (`JNIUtils.cpp:183–234` dispatches via `jsInvoker->invokeAsync`), wrapped in `runCatching` for teardown safety. Stats events are throttled to `>= 500 ms` (<= 2/sec) and peer events to `>= 250 ms`.
  3. **Wi-Fi socket binding with hotspot wildcard fallback**: When `ConnectivityManager` reports an active `TRANSPORT_WIFI` `Network`, `UdpAdapter` binds its `DatagramSocket` via `Network.bindSocket(DatagramSocket)` (best-effort) so cellular data never hijacks LAN UDP. When no `TRANSPORT_WIFI` client network exists (e.g., phone is hosting a Wi-Fi hotspot), sockets bind to wildcard `0.0.0.0` with `SO_REUSEADDR` rather than failing startup.
  4. **`NsdManager` dual-path resolution**: Use `NsdManager.registerServiceInfoCallback` + `NsdServiceInfo.getHostAddresses()` on API 34+, and legacy `resolveService` behind a strict single-in-flight retry queue (`FAILURE_ALREADY_ACTIVE` backoff, max 3 retries) on API 24–33. All registered listeners/callbacks are tracked and unregistered on `stop()`.
  5. **Discovery runtime permission gate**: Module manifest declares `INTERNET`, `ACCESS_NETWORK_STATE`, `ACCESS_WIFI_STATE`, `CHANGE_WIFI_MULTICAST_STATE`, `NEARBY_WIFI_DEVICES` (`neverForLocation`, API 33+), and `ACCESS_LOCAL_NETWORK` (API 37+). `startDiscovery()` enforces `NEARBY_WIFI_DEVICES` on API 33+ (`PERMISSION_NEARBY_WIFI_DENIED`) and `ACCESS_LOCAL_NETWORK` on API 37+ (`PERMISSION_LOCAL_NETWORK_DENIED`), returning typed errors without crashing.
  6. **Key retention across `start()` / `stop()`**: Calling `stop()` wipes `EngineCore`'s volatile `RoomKeyring`, `SubkeyCache`, and `ReplayWindowTable` and closes all sockets/NSD/threads deterministically; local identity metadata (public `peerId`/`shortId`/`teamId`) may be pushed before or after `start()`, while room keys are always cleared on every stop path (ADR-022).

---

## ADR-024: Peer Liveness, TCP Link Relay, Keepalive & Role-Priority Choices (`engine-link`, step 5c-2b)

- **Date**: 2026-12-10
- **Status**: Accepted
- **Context**: Step 5c-2b wires two real Android phones end to end over Wi-Fi with real `IdentityService` team provisioning, native TCP link relay + `SecureChannel`, JS SIGMA handshake orchestration, peer liveness across idle periods and Wi-Fi reconnects, and DEV synthetic voice / floor contention tests.
- **Decisions**:
  1. **Peer liveness (replacing standalone 30 s TTL)**: Android NSD does not periodically re-announce idle peers. A peer remains alive in `PeerTable` while `nsdPresent == true` (resolved since last network change and not reported lost), **OR** `linkOpen == true` (an authenticated `ESTABLISHED` TCP link is open), **OR** `nowMs - lastSeenMs < 30_000 ms` (fallback TTL, refreshed by NSD updates and by authenticated UDP packets arriving from the peer's exact `(ip, udpPort)`). On Wi-Fi network loss/change (`ConnectivityManager.NetworkCallback`), `PeerTable` drops all old peer addresses, all TCP links close (`NETWORK_CHANGED`), and NSD restarts so peers re-resolve cleanly.
  2. **60-second idle encrypted keepalive**: Once a link enters `ESTABLISHED`, its reader socket timeout widens from `500 ms` to `60_000 ms` (zero polling wake-ups while idle). Inside `SecureChannel`, `TcpLinkManager` prefixes a 1-byte inner tag (`0x00` = keepalive PING, `0x01 || payload` = application message so 0-byte app payloads roundtrip intact, `0x02` = keepalive PONG). After `60_000 ms` of inactivity, native sends `[0x00]` (`24 bytes` wire); the peer silently replies `[0x02]` (`24 bytes` wire) without waking JS, refreshing both sides' `lastRxMs`. Two missed intervals (`120_000 ms`) or a write error closes the link (`KEEPALIVE_TIMEOUT` / `IO_ERROR`). This stays within the 60 s / few-dozen-bytes battery ceiling (to be measured in 5c-3).
  3. **Deterministic initiator & duplicate-link handling**: The peer with the strictly lower full 32-byte `peerId` (unsigned byte compare) initiates `connectLink`; the higher `peerId` only accepts. If a second link reaches `setSessionKeys` for a `peerId` that already has an `ESTABLISHED` link, native keeps the existing link, closes the newer link (`DUPLICATE_LINK`, counted in `duplicateLinksClosed`), and enqueues an immediate 0-byte keepalive probe on the existing link so any half-open socket after a peer Wi-Fi toggle fails fast via TCP `RST`.
  4. **JS `LinkService` handshake limits & backoff**: Max `2` concurrent JS handshakes (FIFO queue for extras) and per-peer exponential backoff `5 s -> 10 s -> ... -> 300 s` (5 min cap) on connect/handshake/`expectedPeerId` failures, reset on `ESTABLISHED` or peer IP/network change.
  5. **Narrow `IdentityService` handshake-credential accessor**: `IdentityService.getHandshakeCredentials()` exposes a copy of the device's `signingPrivateKey` alongside already-verified `ownCertBytes`, `rootPub`, `peerId`, `teamId`, and `role` strictly to `src/services` (`LinkService` / `EngineIdentitySync`), keeping `PublicIdentityState` and Zustand stores completely secret-free.
  6. **Role-to-priority mapping**: `member -> 0 (NORMAL)`, `supervisor -> 1 (SUPERVISOR)`, `admin -> 2 (ADMIN)` derived from the verified member cert in JS and pushed via `setLocalIdentity`. `EMERGENCY (3)` is reserved for DEV test overrides only.
  7. **4,096-byte `sendMessage` cap in Step 5c-2b**: Enforced natively before `SecureChannel.seal` (`MESSAGE_TOO_LARGE`); larger sync frames and bulk file transfers stay deferred to Step 5c-2c+.

---

## ADR-025: Reconnect Backoff Reset, Absolute Voice Pacing, Voice Accounting & DEV Resource/Logcat Diagnostics (`link-fixes`, step 5c-2c)

- **Date**: 2026-12-10
- **Status**: Accepted
- **Context**: Two-phone verification in Step 5c-2b exposed four concrete gaps: (a) reconnect after a Wi-Fi outage took `47 s` because `PEER_NOT_FOUND` incremented exponential backoff during the outage; (b) the DEV synthetic voice ticker used relative `Handler.postDelayed(20 ms)` after work, drifting to `~24 ms` per frame; (c) receiver voice accounting did not separate `after_stop` / `not_holder_yet` drops or force-flush stats on `FLOOR STOP`; and (d) the 30-cycle leak check lacked per-type FD and per-prefix thread breakdowns.
- **Decisions**:
  1. **Reconnect backoff rules (`LinkService`)**: `PEER_NOT_FOUND` never creates or increments backoff. Backoff resets immediately (and retries at once for the initiator) when a peer appears in the peer list, when its `ip:tcpPort` changes, or when native emits `networkChanged`. When an `ESTABLISHED` link is closed remotely, backoff clears and the initiator retries once after `1 s`, falling back to normal exponential backoff (`5 s -> 300 s`) if that retry fails. Concurrency limits (`max 2` active, `8` queued) are unchanged.
  2. **Absolute synthetic voice scheduler (`AbsoluteVoiceScheduler` in `engine.core.net`)**: Frame `n` is scheduled at `startMs + n * 20 ms` via `Handler.postAtTime` on `SystemClock.uptimeMillis()`, eliminating drift accumulation. Wake-ups more than `2` periods (`40 ms`) late skip missed frames rather than bursting and increment `lateCount`. Sender interval stats (`framesSent`, `intervalMeanMs`, `intervalP95Ms`, `intervalMaxMs`, `lateCount`) are exported in `voiceTxStats`.
  3. **Explicit voice RX accounting (`VoiceRxAccountingTracker` in `engine.core.net`)**: Tracks `framesReceived` (authenticated VOICE), `framesForwarded` (active holder), and `dropsByReason` (`after_stop`, `not_holder_yet`, `self_echo`, `other_not_holder`, plus pre-auth header-identified VOICE drops). `EngineRuntime` force-flushes a `stats` event on `EngineSinkEvent.Idle` so post-`STOP` counts are never stale.
  4. **DEV-only diagnostics**: Added `devResourceSnapshot()` (`FLAG_DEBUGGABLE` only, own-process `/proc/self/fd` & `/proc/self/task/*/comm` classification), `scripts/dev/paste-relay.mjs` (`127.0.0.1:8099`, `64 KiB` max, `__DEV__`-only buttons on `IdentityDebugScreen`), and `scripts/dev/scan-logcat.mjs` (full logcat 64-hex scanner).

---

## ADR-026: Chat Sync Over the Link — 64 KiB Messages, Channel Mux, Live Push & Fire-at-T (`link-sync`, step 5c-2d)

- **Date**: 2026-12-11
- **Status**: Accepted
- **Context**: Step 5c-2d moves chat from manual DEV sync to the real authenticated TCP link: offline catch-up on (re)connect, live push of new messages, and a reproducible two-phone PTT contention trigger. ADR-024 capped app messages at 4,096 B, which is too small for SyncSession frames (up to 64 KiB).
- **Decisions**:
  1. **Native app-message cap 65,535 B**: `TcpLinkManager.MAX_APP_MESSAGE_BYTES = MAX_SESSION_MESSAGE_SIZE (65,536) - 1` (the native inner tag byte). The `SecureChannel` wire format (16 KiB records, max 4 per message) is unchanged. `sendMessage` now checks write-queue room for **every** fragment before sealing, so a large message is queued all-or-nothing and can never desync the record counter.
  2. **JS channel mux**: Every JS app message starts with a 1-byte channel tag: `0x01 DEV` (hello / test batch), `0x02 SYNC`, `0x03 LIVE`, `0x04 CTRL`. Unknown tags and messages on links that are not `ESTABLISHED` are dropped. Body cap = 65,534 B.
  3. **Sync framing on the link**: `SYNC` body = `syncId (u32 BE) || SyncSession frame`. `SyncSession` gained `maxFrameSize` (emit-only; decoders still accept 64 KiB), and the link uses `65,530 B`, so summary/entries pages always fit. Only the link **initiator** (lower peerId) starts sync runs and picks `syncId`; the responder follows any higher `syncId` (fresh session) and drops stale ids. A responder asks for a new run with `CTRL RESYNC_REQ`.
  4. **When sync runs**: once per `ESTABLISHED` link (offline catch-up), and again whenever live ingest finds a gap or an unknown author cert (`needsResync`). Inbound work and outbound sends are serialized per link so frame order is preserved; `WRITE_QUEUE_FULL` is retried (20 ms, max 50 tries).
  5. **Live push**: `ChatService.sendText` publishes the signed entry as a single-entry `ENTRIES` frame; it is sent on `LIVE` to every established link and ingested through the same `LogIngestor` path as sync. The receiver replies `CTRL ACK` with the last 16 B of the entry signature; the sender records send→ACK round-trip time (`ackRtt`), the receiver records ingest time (`ingestMs`).
  6. **Fire-at-T (DEV)**: the leader measures RTT with `CTRL PING/PONG` (median of 5), sends `CTRL FIRE {delayMs = lead - rtt/2, holdMs}`, and presses PTT locally after `lead` ms, so both phones press within about the RTT jitter. Delay is capped at 10 s and hold at 5 s; it uses the DEV PTT bridge only.
  7. **DIR frames**: not paged. WANT caps (256 certs x <= 205 B + 64 revocations) keep one DIR answer well under the 65,530 B link frame cap; a frame that would still be too big ends only that sync run (`FRAME_TOO_LARGE_FOR_LINK`), never the link.
  8. **JS-thread budget (device finding)**: on the A21s, live ingest first measured ~750 ms per message. SQLite was not the cause: the native `stats` event (<= 2/s) rebuilt `linkState` and the events list in the store and re-rendered the whole DEV `ChannelsScreen` (~350 ms), and SQLite awaits waited behind it. Rules now: `stats` events update only the stats fields of `netSnapshot`; fast-changing DEV lines live in small components (`EngineLiveStats.tsx`); `linkMessage` events never touch the store; LinkService tx/rx counter updates are coalesced (250 ms); `ChatService` caches its identity context (no SecureStore reads per message). Result on the A21s: ingest ~200 ms (`putEntries` ~50 ms, the rest is signature verify), slow live ACK p50 ~230–500 ms.

## ADR-027: Newest Link Wins for a Duplicate Peer Link (`link-resilience`, step 5c-3)

- **Date**: 2026-12-11
- **Status**: Accepted (supersedes the "keep existing, close newer" rule of ADR-024 item 3)
- **Context**: In the 5c-2d offline catch-up test, phone B's Wi-Fi went off and on. B (the initiator) opened a new link at once, but A still held the old, half-open link. A kept the old link and closed the new one as `DUPLICATE_LINK`, so recovery waited for the probe/RST and B's retry backoff: about 50–60 s before chat synced again.
- **Decision**:
  1. When a second link for the same authenticated peer reaches `ESTABLISHED`, native closes the **older** link (`REPLACED_BY_NEWER_LINK`) and keeps the **newer** one. This is safe because only the lower peerId initiates, and it opens a link only when it has no live link of its own, so a newer link means the peer has already given up on the old one.
  2. The old link's `linkClosed` is emitted before the new link's `linkEstablished`, so the engine's "peer link open" state ends up `true`; the NSD entry is not cleared for `DUPLICATE_LINK` or `REPLACED_BY_NEWER_LINK`.
  3. JS treats `REPLACED_BY_NEWER_LINK` like `DUPLICATE_LINK`: not a peer failure, no backoff, no retry. LinkSync sees a normal `closed` + `established` pair and runs a catch-up sync on the new link.
  4. If another link wins a race between the two checks, the newer link is closed as `DUPLICATE_LINK` (no loop).
- **Consequences**: Recovery after a peer's Wi-Fi toggle is bounded by the peer's reconnect time, not by the 60–120 s keepalive. A peer that vanishes without reconnecting is still detected only by the keepalive (`KEEPALIVE_TIMEOUT`, 120 s).

## ADR-028: Real PTT Audio With the Platform Opus Codec (`audio-5d`, step 5d slice 1)

- **Date**: 2026-12-11
- **Status**: Accepted
- **Context**: Step 5d replaces synthetic VOICE frames with real microphone audio. VOICE codec `1` is Opus, 16 kHz, mono, 20 ms. There are two ways to get Opus on Android: bundle libopus through the NDK, or use the platform `audio/opus` MediaCodec. Codec2 has shipped a software Opus encoder (`c2.android.opus.encoder`) since Android 10 (API 29), and both test phones (SDK 31 and 36) list it. `wt-engine` has no C/CMake code, and native C builds on the Windows dev machine already need a MAX_PATH workaround.
- **Decision**:
  1. **Codec**: use the platform `audio/opus` MediaCodec (encoder and decoder) and no NDK. The encoder runs at 24 kbps with PCM16 16 kHz mono input, one 20 ms frame per call. Codec-config output buffers are dropped; the receiver builds its own OpusHead (`csd-0`, pre-skip 312 at 48 kHz) plus `csd-1`/`csd-2` (pre-skip and seek pre-roll in ns). Below API 29 audio reports `AUDIO_CODEC_UNAVAILABLE`, and networking and floor control work as before.
  2. **Capture**: `AudioRecord` with the `VOICE_COMMUNICATION` source (platform AEC/AGC/NS), 16 kHz mono PCM16. It runs on its own `THREAD_PRIORITY_URGENT_AUDIO` thread, started on `StartCapture` and stopped on `StopCapture`, `FloorLost` and `Idle`. Each encoded packet is posted to the engine thread and goes through `EngineCore.sendVoiceFrame` only while the floor is still `TALKING`. AudioRecord's blocking read paces the loop; there is no extra timer.
  3. **Playback**: `StartPlayback` creates a fresh `VoiceJitterBuffer` (pure Kotlin, unit-tested) plus a decoder and an `AudioTrack` (`USAGE_MEDIA`, `CONTENT_TYPE_SPEECH`, loudspeaker) on an urgent-audio thread. `VoicePayload` sink events go straight into the jitter buffer and never touch JS. Every 20 ms tick writes one block (a decoded frame, or silence for a missing frame or while buffering), and the blocking `AudioTrack` write paces the loop. `StopPlayback` plays the buffered tail for at most 400 ms.
  4. **Jitter buffer** (fresh for every burst):
     - Playout starts at 4 frames (80 ms). Ordering uses unwrapped u32 seq; duplicates and frames behind the playout point are dropped.
     - A frame missing while later frames are buffered is concealed with silence.
     - An **empty** buffer (a network stall) plays silence without consuming the slot, so the delayed frames still play when they arrive. After 5 empty ticks it re-buffers. A gap larger than 5 frames is skipped.
     - **Latency catch-up**: above 8 buffered frames, one frame per tick is dropped, choosing the smallest packet among the next 4 (usually silence). Above 12, the oldest is dropped. Its slot is skipped, not concealed. Above 25 frames it drops the oldest.
     - At end of burst it flushes even below target. Playback waits (≤ 250 ms) for the AudioTrack to play what was written before releasing it.
     - Adaptive target and Opus PLC/FEC are deferred.
  5. **Stats**: cumulative `audio` counters (tx frames/packets/avg bytes/peak dBFS; rx received/played/decoded/concealed/late/rebuffers/decode errors/peak/sample rate) ride on the existing ≤ 2 Hz `stats` event and the net snapshot. No per-frame logging.
  6. DEV synthetic voice still works: starting it stops the real mic for that burst, because synthetic payloads are not decodable Opus.
  7. **Device result** (A16 SDK 36 ↔ A21s SDK 31 on an iPhone hotspot, 2026-12-11):
     - Both directions work end to end. Mic peak about -53/-67 dBFS (room noise) shows up as decoded peak -54/-69 dBFS on the other phone.
     - No decode errors and no late frames; every received frame is played or trimmed. A 60 s burst lost 0.5% of frames on the network.
     - Each burst writes one `WtAudio` "rx burst end" logcat line (never per frame).
     - The hotspot is very jittery: phone-to-phone ping p50 7 ms, p90 170–186 ms, max 337 ms. The A16 capture HAL also hands frames over in clumps (TX interval p95 42 ms).
     - So on this network a 15 s burst still re-buffers about 11–12 times and trims about 14% of frames (mostly silent packets) to keep delay bounded (depth at end ≤ 12 frames). It needs re-measuring on a normal router before tuning the target.
- **Consequences**: There is no native C toolchain dependency for audio, and APK size and build stay as they were. Codec quality and latency come from the platform's Codec2 software Opus, which is the same libopus but with fewer knobs: no FEC/DTX/complexity control through MediaFormat. If those are needed later, switching to NDK libopus is local to `OpusCodecs.kt`. Loss is concealed with silence, not Opus PLC.

## ADR-029: PTT With the Screen Off / App in Background, and a Warm Capture Rig (`audio-5d-bg`, step 5d slice 2)

- **Date**: 2026-12-12
- **Status**: Accepted
- **Context**: A walkie-talkie is used with the phone locked or in a pocket. Slice 1 was only tested with both screens on. The first test showed two problems. RN JS timers pause when the activity pauses (screen off or HOME), so PTT driven from JS cannot run in the background. And the first microphone frame arrived 0.2–1.4 s after StartCapture, because building the `VOICE_COMMUNICATION` AudioRecord (44–872 ms) and the Opus MediaCodec encoder (37–490 ms) happened on every burst. Speech in that window was lost.
- **Decision**:
  1. Background PTT is native. For DEV testing, `devPttDown` takes optional `delayMs`/`holdMs` (each capped at 60 s), and the press/release is scheduled on the engine thread. A future hardware-key, headset or notification PTT will use the same native path.
  2. **Warm capture rig**: `CaptureRigPool` keeps one constructed-but-stopped AudioRecord plus a started encoder. It is built in the background when the network starts and after every burst. A burst takes the warm rig, calls `startRecording()`, and at the end calls `stop()` and `encoder.flush()` and hands the rig back. A rig that failed is closed and rebuilt. The microphone is only open while recording, so there is no mic indicator while idle.
  3. Each burst writes one `WtAudio` "tx burst end" line: warm, rigMs, startMs, firstFrameMs, frames, zeroFrames (digital-zero frames mean the platform silenced the client), packets, bytes, readErr, max peak, and `isClientSilenced` at the end.
- **Device result** (A16 SDK 36 talker, A21s SDK 31 listener, 2026-12-12):
  - With the `microphone` foreground service, capture and playback ran in every case and were never silenced: listener screen off; talker screen off before the press; talker screen off mid-burst; talker app in background (launcher in front); both screens off.
  - Warm rig: every burst was `warm=true`, the rig was ready in 1–12 ms, and the first frame came 94–485 ms after StartCapture, down from 189–1381 ms. The remaining time is `startRecording()`.
  - AudioRecord `rec start`/`rec stop` events appear only around bursts.
- **Consequences**: One idle AudioRecord and one idle encoder stay allocated while the engine runs; they are released on network teardown. The mic-silencing event seen once in slice 1 (after about 54 s) did not happen again in these runs. The `zeroFrames`/`silencedAtEnd` fields will show it if it does.

## ADR-030: User-Facing Push-to-Talk (`ptt-ui`, step 5d slice 3)

- **Date**: 2026-12-12
- **Status**: Accepted
- **Context**: Real audio worked (ADR-028/029), but only from the DEV panel: `devPttDown` is debug-build only, and tests used vector room keys. The engine already gets the team's real room keys on start (`syncIdentityToEngine`).
- **Decision**:
  1. New non-DEV bridge calls `pttDown({roomId, priority?})` and `pttUp({roomId})`. `pttDown` checks on the engine thread that a current key exists for the room and fails with `NO_ROOM_KEY` otherwise. `EngineCore.hasRoomKey` wipes its key copy at once. Priority defaults to the role's.
  2. `TalkPanel` at the top of Channels shows the team's first room:
     - a "Go online" button that requests permissions, starts the engine, then starts discovery;
     - a press-and-hold button whose text comes from the pure `deriveTalkView`: Offline / Hold to talk (with the nearby member count) / Talking… / `<shortId>` talking / Channel busy / Interrupted / No key for this channel.
     - Busy and floor-lost notices come from floor events (`floorNotice` in the engine store) and show for 2.5 s.
  3. The talker is named by the first 8 hex characters of its short id until the Members directory gives names.
  4. With a team, the old "No Active Channels" card becomes "Developer tools" in DEV builds and is hidden in release builds.
- **Device result** (A16 admin, A21s member, real team key, 2026-12-12):
  - Both phones go online from the panel and show "1 member nearby".
  - Hold-to-talk sends audio: the warm rig gives the first frame in 145–191 ms, and there were no decode errors.
  - The listener shows "5d795f28 talking".
  - A member pressing while the admin talks does not transmit.
  - An admin pressing while the member talks preempts them: the member's burst stops after about 2.8 s and the admin's audio plays on the member's phone.
- **Consequences**: Room selection, member names, haptics/sounds and hardware/headset PTT are still to come.

## ADR-031: Talker Names and PTT Cues (`ptt-feedback`, step 5d slice 4)

- **Date**: 2026-12-12
- **Status**: Accepted
- **Context**: After ADR-030 the listener saw a short-id prefix ("5d795f28 talking"). The talker had no sign that the mic was live, that a press was refused, or that a higher-priority member had cut in. Background PTT (ADR-029) has no visible UI at all.
- **Decision**:
  1. **Names.** The floor holder's engine short id is the member cert's `senderShortId`.
     - `ChatService.getMembers()` returns verified, non-revoked members, public cert fields only.
     - `useMembersStore` indexes them by lowercase short id and refreshes on timeline notifications, which link sync fires as certs arrive.
     - `deriveTalkView` shows the name and falls back to the short-id prefix. A roster failure is logged and ignored, since names are cosmetic.
  2. **Cues are native** (`CuePlayer`: `ToneGenerator` on the media stream plus a haptic), so they work with the screen off. `FloorCueTracker` (pure, unit-tested) turns floor events into cues:
     - **TALK_PERMIT** (beep plus a short buzz) on a transition to TALKING.
     - **TALK_END** (prompt tone) on leaving TALKING.
     - **BUSY** (nack tone plus a double buzz), at most once per 800 ms per room.
     - **FLOOR_LOST** (nack tone plus a double buzz).
     - Floor events repeat, so cues fire only on transitions.
     - One floor step emits several events (a preempt is StopCapture and then FloorLost). Cues are therefore offered per event and flushed once per batch with a post to the engine handler, and the strongest cue wins: FLOOR_LOST > BUSY > PERMIT/END.
  3. The module manifest adds `VIBRATE` (a normal permission with no prompt). Receiving has no cue: the voice itself announces it.
- **Device result** (A16 admin "Cmdr-1", A21s member, 2026-12-12):
  - The listener shows "Cmdr-1 talking".
  - The talker logs `cue TALK_PERMIT` and `cue TALK_END`.
  - A member pressing during the admin's talk logs one `cue BUSY`.
  - An admin preempt gives the member exactly one `cue FLOOR_LOST`, with no TALK_END.
  - Screen-off timed PTT (Dozing) logs PERMIT and END.
  - Audibility and vibration were not judged by ear in this run; they are to be confirmed by hand.
- **Consequences**:
  - An "over" beep for the listener at the end of a burst would need the playback drain, not the floor event (the floor goes IDLE before the jitter tail plays). This is deferred.
  - There is no setting to mute cues yet.

## ADR-032: Members Screen with Live Presence (`members-screen`, step 5d slice 5)

- **Date**: 2026-12-12
- **Status**: Accepted
- **Context**: The Members tab was a placeholder. Since ADR-031 the app has a verified roster (`useMembersStore`), and the engine reports peers (`linkOpen`, `nsdPresent`) and floor holders.
- **Decision**:
  1. `MembersScreen` lists the team roster. Each row shows an initial avatar, the name, the role and the short-id prefix, plus a presence pill. The header gives "N members · X of Y online" and a count of unverified devices nearby (discovered peers not in the roster, never named).
  2. Presence comes from the pure `deriveMembersView`, which matches engine peers to certs by peerId:
     - **talking**: holds the floor in any room;
     - **online**: has an open link (self counts as online while the engine runs);
     - **nearby**: advertised by NSD but not linked;
     - **offline**: everything else.
     - Rows are sorted self first, then by presence, then by name.
  3. `authenticated` is **not** used as a sign of presence: it stays true after a link closes. It is only a fallback when an engine does not report `linkOpen`.
  4. **Engine fix:** peer updates throttled at 250 ms were dropped with no trailing emit. A link close that came right after another peer change (for example NSD lost) never reached JS, so a stopped teammate stayed "Online" for more than 2 minutes. A throttled `PeerChanged` now schedules one trailing `peers` emit at the end of the window.
- **Device result** (A16 "Cmdr-1" admin, A21s "Unit-2", 2026-12-12):
  - B lists both members, with B shown as "You · Online".
  - While A holds PTT, B shows Cmdr-1 as **Talking**, then **Online** again after A releases.
  - When A's engine stops, B shows Cmdr-1 **Offline** within 5 s (before the fix it stayed Online for more than 134 s).
  - When A's engine restarts, B shows **Online** again within 8 s.
- **Consequences**:
  - Presence only covers devices on the same LAN. "Last seen" times are not kept.
  - Tapping a member does nothing yet; the planned use is a direct call or a private room.

## ADR-033: PTT Sound Settings and Listener "Over" Beep (`ptt-sound-settings`, step 5d slice 6)

- **Date**: 2026-12-12
- **Status**: Accepted
- **Context**: ADR-031 added native cues with no way to turn them off. The listener also had no cue when a talker finished. That cue was deferred because the floor goes IDLE before the jitter tail has played.
- **Decision**:
  1. **Settings.** `PttFeedbackOptions {tones, haptics, overBeep}` (all on by default) is stored **natively** in SharedPreferences (`wt_ptt_feedback`). Cues play natively with the screen off and with JS paused, so they must not wait for JS to push options on each start.
     - The bridge has `getPttFeedbackOptions()` (sync) and `setPttFeedbackOptions(patch)`, which merges the patch, saves it and returns the stored options. These are plain flags, not secrets.
     - The Settings tab replaces the old "Settings Not Configured" placeholder with a **Push-to-talk sounds** card with three switches. A save that fails reverts the switch.
  2. **Over beep.** `VoicePlayback` calls `onPlayedOut` after a burst ended normally (drained or deadline) **and** its track tail has played. A burst replaced by a new talker (`stopNow`) never calls it.
     - The runtime plays `FloorCue.RX_OVER` (two short beeps) only if the room's floor is still IDLE, so the beep never lands over a new talker. It has its own switch and does not follow "tones".
  3. `CuePlayer` reads the options on every cue: `tones` gates the PERMIT/END/BUSY/LOST tones, and `haptics` gates vibration.
- **Device result** (A16 + A21s, 2026-12-12):
  - With the defaults, B logs `rx burst end exit=drained` and then `cue RX_OVER` about 150 ms later.
  - After turning off Over beep and Vibration on B, the prefs file shows both false and B logs no RX_OVER.
  - After restarting B's app, the switches are still off and B's own PTT logs `haptics=false`.
  - B was then set back to the defaults.
- **Consequences**: The options are per device, not synced across the team.

## ADR-034: Team Setup in Settings and Peer Certs in the Roster (`team-setup`, step 5d slice 7)

- **Date**: 2026-12-12
- **Status**: Accepted
- **Context**: Creating or joining a team was only possible from the DEV Identity Debug screen. Also, a member who had never sent chat was missing from the admin's roster: its cert only lived in the link layer's handshake directory, so Members showed it as "unverified device nearby".
- **Decision**:
  1. **Team card.** Settings gets a **Team** card above the PTT sounds card. It drives the existing three-code exchange (`WTINV1:` invite, `WTREQ1:` join request, `WTWEL1:` welcome) through `useIdentityStore`:
     - **No team.** Pick Join or Create. Join: paste the invite, check it, compare the fingerprint read aloud by the admin, then confirm. Create: team name and callsign.
     - **Joining** (an invite is pinned but there is no cert yet). Step 1: callsign, then create the join request. Step 2: paste the welcome code, then finish. "Use a different invite" clears the pinned invite.
     - **Admin.** Team info, the invite code, then paste a join request, pick Member or Supervisor, and create the welcome code.
     - **Member.** Team info only.
     - Codes have Copy, Share and Paste. Pasting the wrong kind of code gives a plain message, for example "That is a team invite; expected a join request.", before calling the store.
     - Only public material is shown or shared. The welcome carries key grants wrapped to the joiner's agreement key; no private keys travel.
  2. **"Has a team" means admin or member.** A pinned invite alone is not a team. Channels, TalkPanel and Members now check `status !== 'none'` instead of `publicState !== null`.
  3. **Peer certs reach the roster.** `ChatService.addMemberCert(bytes)` verifies the cert against the pinned root through `MemberDirectory`, then persists it and notifies the roster.
     - LinkSyncService calls it on every new ESTABLISHED link, using `LinkService.getPeerCertBytes(peerIdHex)`. That is the cert the handshake already verified.
     - `issueWelcome` also adds the new member's cert, so the admin's roster names the member before their first link.
- **Device result** (A16 admin + A21s, 2026-12-12):
  - B's identity was wiped (approved) and B rejoined Alpha Team using only the Team card.
  - B's invite preview showed fingerprint `B8F8 2150 43BB 0527 E2F0 3A3C`, matching A. A issued a Member welcome, and B's card then showed "Unit-3 · member".
  - After going online, PTT worked both ways: each side logged TALK_PERMIT, then tx burst end, then on the other side rx burst end (drained) and RX_OVER.
  - Before the cert fix, A's Members showed "0 of 1 online" plus "1 unverified device nearby". After it, both phones showed "3 members · 1 of 2 online", with Unit-3 online by name.
  - Codes were moved between the phones with `adb input text`, not by a person using Share or Paste on two phones.
- **Consequences**:
  - The old Unit-2 cert stays in the roster as an offline member. There is no revoke or remove flow yet.
  - Codes are moved by hand (copy, share or paste). There is no QR yet.

## ADR-035: Admin Removes a Member (Revocation) (`admin-revoke`, step 5d slice 8)

- **Date**: 2026-12-12
- **Status**: Accepted
- **Context**: The core already had signed revocation records, a directory where a revocation always wins, and directory sync that carries revocations. The app had no way to issue one. A lost phone or a stale identity (the old Unit-2) stayed on the roster for good. The link layer built its handshake directory from the device's own cert only, so it never knew about revocations.
- **Decision**:
  1. **Issue.** `IdentityService.revokeMember(peerId)` is admin-only (root seed required) and signs a `RevocationRecord` with revSeq 1. It refuses the admin's own peerId (`CANNOT_REVOKE_SELF`).
  2. **Store.** `ChatService.revokeMember(peerIdHex)` adds the record to the directory (which drops the member's cert), persists it and refreshes the roster. A second revoke is a no-op.
     - `ChatService` also exposes `getRevocationBytes()` and `subscribeRevocations()`. The latter fires once per newly learned revocation, whether issued on this device or received by sync.
  3. **Enforce on links.** `LinkService.applyRevocations(bytes[])` does four things:
     - verifies each record against the team root and adds it to the handshake directory, so a revoked peer's handshake fails with `REVOKED`;
     - remembers the records and re-applies them whenever the directory is rebuilt, for example on an engine restart;
     - closes any open link to the revoked peer (`PEER_REVOKED`);
     - skips auto-connect to that peer.
  4. **Spread.** LinkSyncService pushes all known revocations to the link layer at start and on every change. For a new revocation it also re-syncs every remaining link, so connected teammates learn it at once instead of on their next reconnect.
  5. **UI.** On the admin device, Members shows a red **Remove** action on every row except the admin's own. It asks for confirmation ("cannot be undone; to come back they need a new invite"). Errors show under the summary.
- **Device result** (A16 admin + A21s member, 2026-12-12):
  - A removed the stale Unit-2 (offline). A logged issue, then chat ingest, then link ingest. B logged chat and link ingest **about 0.8 s later**, through the re-sync.
  - Both rosters went from 3 to 2 members.
  - After restarting both apps, both still show 2 members, and PTT A→B still works (TALK_PERMIT, then rx drained, then RX_OVER).
  - B (member) sees no Remove action.
- **Not verified on device**: revoking a member who is **online** (link close and handshake refusal). This is covered by the LinkService unit test only, because doing it on device would lock B out of the test team.
- **Consequences / limits**:
  - **The room key is not rotated.** A revoked device keeps its copy of the room key. While in range it could still decrypt voice and floor traffic that is encrypted with the room key. Revocation stops links, chat sync and roster presence, not eavesdropping. The next slice is key rotation: `IdentityService.rotateRoomKey` exists, but rotated keys are not yet sent to members.
  - A revoked device is not told it was removed, because its links are refused, so its own UI still shows it in the team.
  - A teammate who is offline learns of the revocation on its next sync with anyone who has it.

## ADR-036: Room Key Rotation Delivery over the KEYS Link Channel (`key-rotation`, step 5d slice 9)

- **Date**: 2026-12-12
- **Status**: Accepted
- **Context**: ADR-035 revokes a member but leaves them holding the room key. `IdentityService.rotateRoomKey` already created KeyGrants, but nothing delivered them to members. KeyGrants are root-signed and encrypted to one recipient's agreement key, so they are safe to pass through any teammate.
- **Decision**:
  1. **Wire.** A new link channel `KEYS` (0x05) carries `version(1) | count(1) | count × KeyGrant(214)`, with at most 250 grants per message. The chat log format is unchanged.
  2. **Core.** `inspectKeyGrant` checks length, version, team and the root signature without decrypting, so relays can verify grants. `IdentityService` adds:
     - `createCurrentKeyGrants(certs)` (admin): grants of the current epochs.
     - `rotateAllRoomKeys(certs)` (admin): rotates every room key and returns grants of the new epochs. Self and invalid certs are skipped.
     - `acceptKeyGrant(bytes)` (member): opens a grant and stores the key. The old epoch is kept as previous, so talk from teammates still on it decodes. A repeat or older grant is a no-op.
  3. **KeyDistributionService.** Every phone keeps an in-memory mailbox holding the latest epoch per (room, recipient).
     - **New link:** the phone sends its whole mailbox.
     - **New grant learned:** forwarded to every other link.
     - **Grant addressed to this device:** accepted, then `LinkService.refreshRoomKeys()` pushes the held epochs to the native engine.
     - **Admin, on every link-up:** refills the mailbox with current-epoch grants for the whole roster, so an admin restart loses nothing.
     - Work is serialized on one queue.
  4. **Triggers.** Settings → Team (admin) gets a **Rotate room key** button with a confirm. **Removing a member rotates automatically.** The Team card shows the room key epoch and refreshes when a grant arrives.
  5. **Native.** No change. Packets already carry `keyEpoch`, RX looks keys up by epoch, and TX uses the current one.
- **Device result** (A16 admin + A21s member, 2026-12-12):
  - **Live:** A rotated 1→2. B logged `Accepted room key grant {epoch 2}` and pushed it about 1.7 s later. Both showed key fingerprint `dc551f8d`. PTT worked both ways on epoch 2 (A→B played=116, B→A played=124). A later 2→3 rotation also reached B live.
  - **Offline:** B's app was force-stopped, and A rotated 3→4. On relaunch B still showed epoch 3. After going online, B accepted epoch 4 from A's refilled mailbox (fingerprint `33031a96`).
  - Voice decoded on epoch 4 whenever the floor bug below did not interfere (B→A rcv=140 after A restarted; A→B rcv=131 after B restarted).
- **Bug found (pre-existing, not caused by this slice)**:
  - `FloorReducer.localFloorSeq` restarts at 0 on every engine start, but peers remember each sender's last floorSeq as "ended".
  - So after **one** phone restarts its app, the other phone ignores its FLOOR START as stale and drops its voice as `after_stop`. This lasts until the restarted phone's floorSeq passes the remembered one.
  - Seen as `VOICE RX ACCT drops=after_stop=253` on A after B relaunched. It goes away when both phones restart. This needs an engine fix (next slice).
- **Limits**:
  - Relaying needs a path through teammates who are online. A member who meets nobody who holds its grant cannot hear new-epoch talk.
  - The mailbox is in memory. Only the admin can rebuild it after a restart; relays lose theirs.
  - A key epoch is one byte and wraps after 255 rotations (`isNewerEpoch` handles the wrap).
  - Grants for a member go to every link, which is fine for small teams.

## ADR-037: Keep the Local floorSeq Increasing Across Engine Restarts (`floor-seq-restart`, step 5d slice 10)

- **Date**: 2026-12-12
- **Status**: Accepted
- **Context**: ADR-036's device test found the bug. `FloorReducer` started `localFloorSeq` at 0 on every engine start, while every peer keeps each sender's last floorSeq (and whether it ended) to ignore stale or replayed FLOOR packets. After **one** phone restarted its app, its FLOOR START (floorSeq 1, 2, …) looked stale to a phone that kept running. That phone then dropped the restarted phone's voice as `after_stop` until its floorSeq passed the remembered value.
- **Options**:
  - (a) The receiver forgets a sender's floorSeq when its `sessionId` changes. Rejected: a replayed FLOOR START from an old session would also reset it, which weakens the stale/replay guard.
  - (b) The sender never goes backwards. **Chosen.**
- **Decision**:
  - A `FloorSeqStore` (core interface) remembers the last floorSeq sent per (shortId, room). `PrefsFloorSeqStore` keeps it in SharedPreferences `wt_floor_seq`. It is a public counter, not a secret.
  - `EngineCore` saves on every local FLOOR **START** (not on heartbeats). When it creates a room's floor state, it seeds from `saved + 16`, wrapped to u16. The gap covers a save that never reached disk before a crash.
  - `FloorReducer.createInitialState(config, initialLocalFloorSeq)` takes the seed.
  - A store that fails never blocks the floor.
  - A new identity (wipe or rejoin) gets a new shortId, so there is nothing stale.
- **Tests**:
  - `FloorSeqRestartTest` in SimNetwork, using a new `restartNode` helper:
    - B talks 3 times, restarts, and talks again. A hears all 3 frames with the store, and **0 without it** (the bug, reproduced).
    - Saves happen only on START.
    - The seed wraps correctly at u16.
  - Kotlin suite: 99 tests across 17 suites pass. jest is unchanged.
- **Device result** (A16 + A21s, fresh install of this build, 2026-12-12):
  - B talked 3 times; its prefs file held 3. After force-stopping and relaunching B, its next START used floorSeq 20, and A played the burst (rcv=114, played=100).
  - A talked twice, restarted, and started at floorSeq 19. B played it (rcv=113, played=100).
  - Before this fix, the same steps gave A `after_stop=253` drops.
- **Consequences**:
  - Restarting a peer that has a different, older build still has the old behaviour, until that peer runs this build.
  - Clearing app data also clears the identity, so nothing goes stale.

## ADR-038: Channels — Admin Adds Rooms, Each Phone Listens and Talks on One (`channels`, step 5d slice 11)

- **Date**: 2026-12-12
- **Status**: Accepted
- **Context**: The keyring, KeyGrants (ADR-036), native packets and floor state are already per room, but a team only ever had room 1. A radio team needs separate channels, and one phone should not play two channels over each other: `AudioPipeline` has one playback, and a START on another room replaced it.
- **Decision**:
  - **Creating a channel.**
    - `IdentityService.createRoom()` is admin-only. It adds room `max + 1` with a fresh random key at epoch 1. A team has at most `MAX_ROOMS = 8` channels (error `TOO_MANY_ROOMS`).
    - `KeyDistributionService.addChannelNow()` creates the room and puts the new room's grants in the mailbox. It then pushes keys to the engine and sends the grants to every link.
    - Delivery reuses ADR-036 unchanged: relay, the admin refill on link-up (its signature includes the room list), and welcome bundles, which carry the whole keyring.
    - `rotateNow` (and so a revoke) rotates every channel.
  - **Listen channel (native).**
    - `EngineRuntime` keeps `listenRoomId`, stored in SharedPreferences `wt_channel` (`ListenRoomPrefs`) and applied at engine start. Bridge: `getListenRoom()` and `setListenRoom({roomId})`.
    - `ListenRoomFilter.isHeard` gates StartPlayback, VoicePayload and floor cues. Floor state for every room is still tracked.
    - A chosen room the engine has no key for hears every room, so a stale choice never goes silent.
    - Switching stops a burst playing on the old room and picks up a burst in progress on the new one.
  - **UI.**
    - The Talk panel shows channel chips ("Ch N", with a dot while someone talks there) when the phone holds more than one channel. Chips are disabled while talking.
    - The selection is `resolveSelectedRoom`: the stored choice if the phone still holds that room, else the first. A fallback is written back to native.
    - Settings > Team has an admin **Add channel** button. The info line lists each channel's key epoch.
  - **Channel names** are numbers only (no name distribution needed).
- **Tests**:
  - keyDist channels test:
    - `NOT_ADMIN`.
    - A live member gets room 2 with the same key, and channel 1 is untouched.
    - An offline member gets it through a relay.
    - After an admin restart, a never-seen member gets it from the refill.
    - A rotation then covers both rooms.
    - The `MAX_ROOMS` cap.
  - `channelsView` tests.
  - Kotlin `ListenRoomFilterTest`.
  - Totals: jest 224/224, Kotlin 102 tests / 18 suites, tsc, lint and prettier clean.
- **Device result** (A16 admin + A21s, 2026-12-12):
  - A added channel 2. B logged `Accepted room key grant {roomId 2, keyEpoch 1}` about 1.5 s later, and both showed chips Ch 1 / Ch 2.
  - Listen filter checks:

    | Talker (channel) | Listener (channel) | Result                                        |
    | ---------------- | ------------------ | --------------------------------------------- |
    | A (Ch 2)         | B (Ch 1)           | B tracked floor r=2 RECEIVING, played nothing |
    | A (Ch 2)         | B (Ch 2)           | B played the burst                            |
    | B (Ch 2)         | A (Ch 2)           | A played the burst                            |
    | B (Ch 1)         | A (Ch 2)           | A tracked floor r=1, played nothing           |

  - After restarting A, Ch 2 stayed selected (prefs), Ch 1 talk was not played, and Ch 2 talk was played.
  - Once, right after an A restart, the first two Ch 2 bursts from B arrived nearly empty (rcv=0, then 1) although their floor START arrived. A second restart did not reproduce it (rcv=114, 117; drops only `REPLAY_DUPLICATE=6`). This is likely the jittery hotspot; it is not yet explained.
- **Not covered / consequences**:
  - Chat stays on channel 1 for now.
  - There is no scan mode (hearing several channels).
  - Channels cannot be deleted.
  - Adding a channel while a member is offline was tested in unit tests only (relay and refill paths); on device it rides the same mailbox path that ADR-036 verified for rotation.

## ADR-039: Release-Ready App — Link Services at Start, Chat Screen, Release Signing (`release-ready`, v1 part 1)

- **Date**: 2026-12-12
- **Status**: Accepted
- **Context**: v1 = a release APK the team can install, plus QR onboarding (next slice). The first release build showed what only the DEV build had been hiding:
  - `startLinkServices()` (chat sync, key delivery) ran only inside the DEV `LinkSyncPanel`, so a release build would never sync or receive keys.
  - The Chat tab was a placeholder.
  - There was no way to go offline.
  - On edge-to-edge Android (RN 0.8x, Android 16) the keyboard covered the chat composer, because the window no longer resizes.
- **Decision**:
  - **App start.** `AppNavigator` calls `startLinkServices()` once. It also invalidates the chat identity context whenever key distribution changes, so a new channel becomes writable (ADR-038).
  - **Chat screen.**
    - It follows the selected channel (shared `useSelectedChannel`).
    - It uses an inverted list with load-older, live refresh (coalesced to 250 ms) and a composer capped at `ENTRY_MAX_PAYLOAD` UTF-8 bytes.
    - The keyboard inset is computed as screen height − keyboard `screenY` (the reported height can leave out toolbars) minus the tab bar.
    - Pure helpers live in `chatView`.
  - **Talk panel.** Adds a **Go offline** link that stops the engine and foreground service.
  - **Release signing.**
    - Config plugin `plugins/withReleaseSigning.js` adds a `release` signing config driven by `WT_UPLOAD_*` Gradle properties, kept in the user's `~/.gradle/gradle.properties` and never in the repo. Release builds fall back to the debug key when the properties are not set.
    - `scripts/new-release-key.ps1` creates the key outside the repo. The user runs it and types the passwords.
    - `android/` stays generated; locally the plugin's transform was applied to the existing `build.gradle`.
  - **Smoke test.** `scripts/dev/smoke-2phones.ps1`: relaunch, go online, PTT both ways, chat A → B.
- **Tests**:
  - New `chatView` and `withReleaseSigning` tests (idempotent, no secret, fails loudly if the template changes, registered in `app.json`).
  - jest 231/231; tsc, lint and prettier clean.
- **Device result** (release APK, debug-key signed, A16 + A21s, 2026-12-12):
  - The first release build took 29 min; incremental rebuilds take 1.3 min. The APK is 83.8 MB, all ABIs.
  - Smoke: go online on both. PTT A→B played=99 and B→A played=103. Chat A→B arrived.
  - The composer sits above the keyboard on both phones (screenshots checked). Go offline stops the service.
- **Not covered / consequences**:
  - The release key has not been created yet; that is the user's step.
  - The APK carries every ABI; an arm64-only split would roughly halve it.
  - Chat has no unread badges, and no delivery or read marks.

## ADR-040: QR Onboarding and Admin Key Backup in the App (`qr-onboarding`, roadmap step 6 + rest of step 3)

- **Date**: 2026-12-12
- **Status**: Accepted
- **Context**: Team onboarding (ADR-034) moved three text codes by copy/paste. That is slow in the field, and a long code is easy to send to the wrong place. Admin key backup and restore were only in the DEV identity screen, so a release build had no way to recover a team if the admin phone was lost.
- **Decision**:
  - **QR display.**
    - Every onboarding code box (invite, join request, welcome) shows its code as a QR by default, with Hide/Show, Copy and Share kept.
    - The matrix comes from `qrcode-generator` (MIT, pure JS) with byte mode and error-correction level L, for the most capacity on a screen.
    - The QR is drawn with plain RN views, one view per same-colour run in each row, so it needs no SVG dependency.
    - A code too long for version 40 falls back to Copy/Share with a message. Even the largest welcome code (8 channels, about 2.8k chars) fits.
  - **QR scan.**
    - Paste fields get a **Scan** button that opens `QrScanner`, a full-screen `expo-camera` `CameraView` limited to QR.
    - The scanner accepts only the expected prefix (`WTINV1:`, `WTREQ1:`, `WTWEL1:`, `WTB1:`) and names the wrong kind otherwise.
    - The scanned text goes into the same field as a pasted code, so verification is unchanged: a QR is only a transport.
    - Camera is a runtime permission, asked when the scanner opens. When it is denied, the user can still paste the code.
    - `app.json`: adds `CAMERA` and the expo-camera plugin with microphone and record-audio turned off.
  - **Admin key backup (admin).**
    - Settings → Team has **Create backup**: an encrypted root-key backup (`WTB1:`, recovery-code KDF, existing backup crypto) shown as QR/text, plus the one-time recovery code.
    - The recovery code lives only in component state. It is cleared on **Done** and is never in zustand, logs or storage.
  - **Restore (member).**
    - **Restore admin key from a backup** takes the backup (paste or scan) and the recovery code.
    - A backup from another team is refused, because the identity service checks it against the pinned root.
- **Tests**: new `qrView` tests (matrix shape and finder corners, 8-channel welcome fits, oversize refused, row runs, scan kind check). jest 235/235, tsc and lint clean.
- **Device check** (release APK, A16 + A21s):
  - The invite QR renders. A screenshot decoded on the PC gives the exact invite text (QR version 4, contains the team name).
  - The backup QR decodes to the `WTB1:` text (version 6).
  - The recovery code is shown, then gone after Done.
  - On B, a wrong kind of code and a bad backup are both refused, and B stays a member.
  - Scan opens the camera permission prompt.
- **Not verified**:
  - A real camera scan phone-to-phone (the camera permission was not granted from the PC).
  - A full successful restore on a phone, which would have made B an admin. That path is covered by the identity service tests.
  - `npx expo prebuild` with the new plugin entry.

## ADR-041: Background Message Alerts, Radio Etiquette Guide, Battery Saver (`alerts-guide-saver`, roadmap steps 14 + part of 11)

- **Date**: 2026-12-12
- **Status**: Accepted
- **Context**: With the app in the background (screen off, phone in a pocket), voice still plays but new chat messages went unnoticed. New users did not know how to talk on a shared channel. The engine always held a low-latency Wi-Fi lock, which keeps the radio out of power save the whole time it is online.
- **Decision**:
  - **Message alerts.**
    - `MessageNotifier` (`src/services/messageNotifier.ts`) is wired once by `startLinkServices`. It follows `AppState` and the chat timeline.
    - On going to the background it marks what is already in the timeline as read. Every later message from someone else raises or updates **one alert per channel**: "Ch N · Sender", the text, or "K new messages · latest".
    - Coming to the foreground clears the alerts. Checks are coalesced, one at a time.
    - Native `NotificationHelper.postMessage` / `cancelMessages` use a new `wt_messages` channel (importance high). Lock-screen visibility is private: the public version says only "New message".
    - Alerts are not posted when notifications are off. Message text is never logged.
  - **Radio etiquette guide.** A static `ETIQUETTE_TOPICS` list (before you talk, calling, while you talk, useful words, emergencies, channels and chat), shown as a collapsible card in Settings.
  - **Battery saver.**
    - `PowerSaverPrefs` (SharedPreferences `wt_power`). When on, `LockManager` does not take the low-latency Wi-Fi lock and keeps the wake and multicast locks.
    - It applies at once while online: release, or re-acquire, the Wi-Fi lock.
    - Bridge: `getPowerSaver` / `setPowerSaver`. Settings has a Battery saver switch.
- **Tests**: `messageNotifier` tests (foreground silent, only others' new messages, one alert per channel with count, clear on foreground, coalescing, snippet length). jest 240/240, tsc and lint clean.
- **Device check** (release APK, A16 + A21s):
  - Smoke passes: PTT both ways, chat.
  - B in the background, A sends: B shows "Ch 1 · Cmdr-1 / notif1", then "2 new messages · notif2". Opening B clears the alerts (active list checked, not the archive).
  - Saver on: A holds no `wt:wifi` lock while online, and PTT still works both ways (played 107/105). Turning it off re-acquires the lock at once.
  - The etiquette card renders. Fixed a clipped topic title on Samsung (flex + simple break strategy).
- **Not verified**:
  - Battery use, which was not measured.
  - Alerts with the screen locked for a long time (Doze).
  - Android 12 and lower.

## ADR-042: SOS, Man-Down and Fall Detection (`sos-mandown`, roadmap step 11)

- **Date**: 2026-12-12
- **Status**: Accepted
- **Context**: A walkie-talkie team needs a way to call for help that reaches everyone, including members who are offline at that moment. It also needs an automatic call when someone falls or stops moving and cannot press a button.
- **Decision**:
  - **Transport: the signed chat log.**
    - An SOS, or its cancel, is a CHAT_TEXT entry sent to every channel the phone holds. It is signed by the device, synced to members who come online later, and kept in history.
    - The text has a readable first line ("🆘 SOS: Fall detected") and a last marker line `U+2063 WTSOS1:<sos|clear>:<manual|mandown|fall>`.
    - The composer strips U+2063 (`sendableText`), so typed text can never look like an SOS. Older app versions show the readable line.
    - A new entry kind was rejected for now: it would break hash chains on phones that do not know it.
  - **Active SOS** (`activeSosAlerts`): a member's newest SOS signal, by claimed time then seq, across all rooms is an SOS younger than 6 h.
  - **`SosWatcher`.** It runs in the foreground and in the background, on each timeline and key change, coalesced. It publishes `useSosStore`.
    - A new SOS from another member raises one loud alarm per member: channel `wt_safety`, alarm sound, vibration, visible on the lock screen.
    - Their cancel removes it.
    - Background message alerts (ADR-041) skip SOS messages.
  - **Emergency talk.** While this phone's SOS is active, `pttDown` uses `FloorPriority.EMERGENCY`, which preempts a talker of lower priority.
  - **Man-down / fall (native).**
    - `ManDownLogic` is pure Kotlin.
      - Man down: no movement for 90 s. Movement means the magnitude differs from g, or from the previous sample, by more than 1.2 m/s².
      - Fall: free fall (< 3 m/s² for ≥ 60 ms), an impact (> 24 m/s²) within 1 s, then no movement for 5 s.
    - `ManDownMonitor` samples the accelerometer at about 50 Hz on the engine thread, only while the engine is online and the switch is on. The engine's wake lock keeps samples coming with the screen off.
    - When the logic fires, a 30 s countdown notification with an **I'm OK** action starts (`EngineService.ACTION_IM_OK`). If nobody answers, a `safety` engine event (`trigger`) makes JS send the SOS. Native timers are used because JS timers pause in the background.
    - A diagnostic log line (`WtSafety`, seconds still and magnitude) is written every 30 s.
  - **UI.**
    - `SosPanel` on the Channels screen shows team alerts, the countdown with **I'm OK**, your active SOS with **Cancel SOS — I'm OK**, and **Hold 2 s for SOS**.
    - The hold button stays mounted until the finger lifts. Swapping it out mid-press left a stale touch responder that swallowed the next tap.
    - SOS messages are red in chat.
    - Settings → Safety has a **Man-down alarm** switch, off by default.
- **Tests**:
  - `sosText` tests (round trip, look-alikes, marker stripped, active per member, max age).
  - `SosWatcher` / `sendSosSignal` and `sosView` tests.
  - `ManDownLogicTest` (Kotlin, 4).
  - jest 249/249, tsc and lint clean.
- **Device check** (release APK, A16 + A21s):
  - Smoke passes.
  - Manual SOS both ways: the other phone shows the red banner and the "SOS: <name>" alarm. One cancel tap clears both (3 rounds).
  - Emergency priority: with B's SOS active, B's PTT preempted A mid-talk (A played 99 frames). Control without SOS: B was refused.
  - Man-down on B lying still: the countdown at 90 s, then an automatic SOS at 120 s that reached A. **I'm OK** in the app stopped the countdown, no SOS was sent, and the monitor restarted.
  - Turning the switch off unregisters the sensor.
- **Not verified**:
  - A real fall. Only unit tests with synthetic samples cover it.
  - The notification's **I'm OK** action (the in-app button was tested).
  - Long Doze or screen-off periods.
  - DND behaviour of the alarm channel.
  - Battery cost of 50 Hz sensing.
  - The SOS carries no location yet; that comes with the map step.

## ADR-043: Link HUD, Team Radar and Channels Polish (`hud-radar`, roadmap steps 12–13)

- **Date**: 2026-12-12
- **Status**: Accepted
- **Context**: Users need to know whether a problem is their Wi-Fi, lost voice, or a teammate who is not reachable, without opening the developer panel.
- **Decision**:
  - **Wi-Fi facts.** A native `WifiInfoReader` returns `{connected, rssi, frequencyMhz, linkSpeedMbps}`, exposed as `getWifiInfo()`.
    - No SSID or BSSID, so no location permission is needed.
    - A phone that is itself the hotspot is not a Wi-Fi client and shows "No Wi-Fi".
    - The HUD polls it every 5 s, only while the app is in front.
  - **Voice loss** (`LossTracker`):
    - It sums the engine's cumulative per-sender `framesReceived` and `seqGaps`.
    - The reading is the gap share over the last 15 s, once at least 20 frames have arrived.
    - When the channel goes quiet, the last value is kept and labelled "Loss, last talk".
    - A counter reset (engine restart) starts the tracker over.
    - This is network loss (sequence gaps). Jitter-buffer concealment is not counted.
  - **HUD strip** (`LinkHud`): signal bars, level and dBm/band/speed; voice loss; linked teammates.
  - **Team radar** (`TeamRadar`, `radarBlips`):
    - Teammates sit on three rings: linked (authenticated, open link), seen (in the peer table, not linked) and not seen. The card says the rings show the link, not distance.
    - The talker is cyan with a halo, and a member with an active SOS is red.
    - It is static, with no sweep animation, to avoid a constant render loop on a radio that runs for hours.
  - **Polish.**
    - With a team, the Channels screen stacks its cards from the top, with side margins.
    - `VIBRATE` is no longer in `blockedPermissions`. It had been stripped from release builds since the foundation, so the PTT haptic cue never fired.
- **Tests**:
  - `hudView` (levels, bands, window, quiet, reset, multiple senders) and `radarView` (rings, angles, talker, SOS).
  - jest 266/266, tsc and lint clean.
- **Device check** (release APK, A16 + A21s):
  - Smoke passes (played 99/100).
  - The HUD shows real dBm/band/speed on both phones, "1 Linked" and 0.0% loss after a talk.
  - Radar: alone, the teammate is on the "Not seen" ring. With both phones online, each shows the other on the inner ring. While B talks, A shows Unit-3 cyan.
  - The PTT press now vibrates (vibrator history shows a TOUCH effect from the app).
  - The layout fits on 720 px and 1080 px screens.
- **Not verified**:
  - A non-zero loss reading on a device (unit tests only).
  - The hotspot-owner view.
  - 5/6 GHz labels on real hardware (both phones were on 2.4 GHz).
  - Radar with more than two members.

## ADR-044: Photo and File Transfer in Chat (`file-transfer`, roadmap step 15)

- **Date**: 2026-12-12
- **Status**: Accepted
- **Context**: Teams want to send a photo of a gate, a map or a document to the channel. Chat entries are small signed log entries, so the bytes cannot travel inside them.
- **Decision**:
  - **Content-addressed blobs.** A file is named by the SHA-256 of its bytes.
    - The chat entry is a normal CHAT_TEXT with an invisible marker line `U+2063 WTFILE1:kind:hash:size:mime:w:h:name` (name base64url, max 80 chars) and an optional caption. It is signed by its author like any message, so the hash cannot be swapped.
    - Old app versions show the caption and the marker text, nothing breaks.
  - **FILES link channel (0x06).** Body `version | op | hash(32) | ...`, ops GET(offset, length), DATA(offset, total, bytes) and MISSING.
    - 48 KiB chunks, a window of 4 requests, at most 2 downloads at once.
    - Any linked teammate holding the complete file can serve it, the author first. MISSING, a closed link or 3 lost chunks in a row move to another link. A lost chunk is asked again on the same link, since a busy link drops one now and then.
    - With no source left the download waits. A new link, or a retry every 5 s while linked, starts it again.
    - Only complete files are served, at chunk-aligned offsets.
  - **Integrity.** The native store (`BlobStore`) writes `<hash>.part` and accepts it only when the whole file hashes to its name. A mismatch deletes it and the download restarts from another source (3 tries).
  - **Limits.** 10 MB per file. Photos and files up to 3 MB download on their own; bigger ones wait for a tap.
  - **Photos.** Picked from the system photo picker or the camera, then decoded with EXIF orientation applied, scaled to 1600 px on the long edge and re-encoded as JPEG 80. The re-encode carries no EXIF, so GPS and camera data are not sent.
  - **Files.** Picked with the system document picker and copied byte for byte.
  - **Storage.** Blobs live in app-private storage (`filesDir/wt_blobs`), not encrypted at rest; the link layer encrypts them in transit. Share copies the file to `cacheDir/wt_share` and hands it out through a `FileProvider` (`<package>.wtblobs`).
  - **UI.** An attach button in the chat composer opens a sheet (gallery, camera, file); the draft becomes the caption. Photos show inline with a full-screen viewer and Share; files show as a card (tap to download or share). Progress and "Waiting for a teammate who has it" show in the bubble.
  - **New dependencies:** `expo-image-picker`, `expo-document-picker`. No new Android permissions (no storage permission; CAMERA was already declared).
- **Tests**:
  - `fileRef` (marker round-trip, bad input), `fileTransfer` (codec, multi-chunk download, failover, corrupt source, lost chunk on one link, retry after waiting, link drop, MISSING), `files` (watcher), `fileView`.
  - Kotlin `BlobStoreTest` (put/read/stat, a download accepted only with the matching hash, bad names and sizes).
  - jest 294/294, tsc and lint clean.
- **Device check** (release APK, A16 + A21s):
  - Smoke passes.
  - Photo A to B with a caption: a 2000x1200 JPEG with EXIF orientation 6 arrives upright (portrait) on both phones within about 10 s. The full-screen viewer and Share (system chooser) work.
  - A 60 B text file B to A downloads on its own; its hash matches the SHA-256 computed on the PC.
  - A 4.2 MB file B to A shows "Tap to download" and finishes in about 13 s after the tap. Share opens the system chooser.
  - Two bugs found and fixed on the device: every photo import failed because the bounds-only decode returns null by design and was treated as an error; and one lost chunk left a download stuck at 98% (now asked again on the same link).
- **Not verified**:
  - That GPS data is gone from the sent photo (blobs are in app-private storage of a release build); it follows from the re-encode, not from a device check.
  - The lost-chunk retry on a device: after the fix no chunk was lost (unit tests only).
  - Taking a photo with the camera, the 10 MB limit, and getting a file from a third teammate after the author goes offline (two phones only).
  - Old blobs are never deleted yet; storage grows with every file seen. (Changed by ADR-068.)

## ADR-045: Blackbox Recording (`blackbox`, roadmap step 13)

- **Date**: 2026-12-13
- **Status**: Accepted
- **Context**: After an incident a team lead wants to hear what was said on the radio, including talk that was missed. The voice path never crosses the JS bridge, so recording has to be native.
- **Decision**:
  - **What is kept.** Every talk burst on every channel this phone has a key for: its own talk (TX) and teammates' talk (RX), heard or not. The Opus packets are stored exactly as sent or received; nothing is decoded or re-encoded while recording, so it adds almost no CPU on a radio that runs for hours.
  - **Where.** `filesDir/wt_blackbox`, one file per burst (`BlackboxStore`, pure JVM): a 44-byte header (direction, room, start time, talker short id, duration, packet count) and records `seq | offsetMs | len | packet`. A burst cut short by the app being killed has no length in its header; listing counts its records instead.
  - **Hooks** (engine thread, `EngineRuntime`): StartCapture/StartPlayback begin a burst; sent mic packets and received `VoicePayload`s are appended; StopCapture, FloorLost, StopPlayback and Idle end it; going offline ends all. A new talker on the same channel ends the old burst first.
  - **Off by default.** The "Record talk" switch (Settings > Blackbox) is stored natively (`wt_blackbox` prefs), so recording works with JS paused. Turning it off ends the burst in progress and keeps what was recorded.
  - **Retention.** At most 64 MB and 7 days (about 6 hours of talk at 24 kbps); after each burst the oldest files go first. One burst is capped at 10 minutes.
  - **Playback.** Settings > Blackbox > Recordings lists bursts newest first ("You" or the member name, channel, time, length). Tap plays through the platform Opus decoder and a media AudioTrack; lost packets play as silence (at most 0.5 s per gap); tap again stops. Starting to talk stops playback. "Delete all" asks first.
  - **Privacy.** Recordings stay on this phone unless its user shares them (ADR-075), in app-private storage, not encrypted at rest (like ADR-044 blobs). Nothing is sent to teammates. Logs carry only an end reason and a packet count.
- **Tests**:
  - Kotlin `BlackboxStoreTest`: seq order and duplicates, empty bursts, a new talker ending the old burst, bursts cut short, retention by size and age, bad ids/sizes, foreign files. Kotlin suite 114/114.
  - `blackboxView` (durations, usage, row labels and order). jest 296/296, tsc and lint clean.
- **Device check** (release APK, A16 + A21s):
  - With the switch on, a smoke run (PTT both ways) leaves two bursts on each phone: "You" (TX) and the teammate by name (RX), with channel, time and length.
  - Recordings survive an app reinstall/restart, and the switch stays on.
  - Playback: "Playing 0:01 / 0:02" one second in, then `playback end: done`; tapping again stops it (`stopped`).
  - Delete all (with confirmation) empties the list on both phones. With the switch off, a smoke run records nothing.
  - No new Android permissions.
- **Not verified**:
  - How the playback sounds (both phones were muted; checked by state and logs only).
  - Retention limits on a device (unit tests only), long bursts, and a burst cut short by a crash on a device.
  - Recording a channel this phone does not listen to (only one channel was used).
  - Export or share of a recording is not built (built in ADR-075).

## ADR-046: Offline Team Map (`offline-map`, roadmap step 14)

- **Date**: 2026-12-13
- **Status**: Accepted
- **Context**: In the field a team needs to see where its members are and agree on places ("meet at Gate B") without internet. The map must work offline, positions must stay inside the team, and nothing may need an account or an API key.
- **Decision**:
  - **Map engine.** MapLibre Native through `@maplibre/maplibre-react-native` 11.5 (native 13.6). A new Map tab sits between Chat and Members.
  - **Base maps (both kinds):**
    - _Online + downloaded areas._ OpenFreeMap "liberty" style (OpenMapTiles schema, no key). "Download the area on screen" stores the visible area as a MapLibre offline pack under the same style URL, so it shows with no internet later. Each download follows OpenFreeMap's terms: at most 3,000 tiles (zoom 8 up to the deepest zoom that fits, at most 14; an area that cannot reach zoom 13 is refused as too big), paused past 50 MB, and at most 4 parallel requests. MapLibre's own User-Agent names the app package and version.
    - _Imported files._ `.mbtiles` or `.pmtiles` (vector or raster), picked with the system file picker, copied to `filesDir/wt_maps` and checked natively (`MapFileProbe`: SQLite magic and `metadata`/`tiles` tables, or the PMTiles v3 header; up to 2 GB). Raster files get a one-layer style. Vector files get a plain OpenMapTiles style (water, land, parks, buildings, roads, boundaries) with no text labels, because labels need glyph files that may not be on the phone.
  - **4 requests per host.** `MapHttp` gives MapLibre an OkHttp client capped at 4 requests per host. JS calls `mapInit` at start. It runs on the main thread after `MapLibre.getInstance`: touching MapLibre's HTTP classes earlier breaks their static init for good, and the first tile request then aborts the process (seen on the A21s). The JS `TransformRequestManager` must not be used: it swaps in a client that allows 20.
  - **Team positions (opt-in).** "Share location" on the Map tab, off by default. Turning it on asks for location (precise or approximate both count). The location permissions come from the MapLibre library manifest; they are only requested here.
    - While sharing, the latest fix goes to every directly linked teammate on a new `GEO` link channel (`0x07`): 15 bytes (lat/lon ×1e7, accuracy, fix time). It is sent once at the first fix, then every 15 s, and at once to a new link.
    - Received positions live in memory only, per peer, and are hidden after 5 minutes. They are never written to the log or to disk, and never relayed.
    - Sharing only runs while the app runs. There is no background location permission.
    - The switch is stored natively (`wt_map` prefs). On start, sharing resumes only if the permission is still granted; the app never asks on start.
    - A re-check (on return to the app and every 10 s while sharing) turns sharing off if the permission is gone. It also restarts MapLibre's location when the phone's Location setting comes back on: started with Location off, MapLibre listens passively only.
    - While Location is off, the Map tab says so.
  - **Pins.** Long-press the map, add a label (40 characters), "Send to team". A pin is a signed chat entry in the selected channel, like SOS (ADR-042) and files (ADR-044): a readable line ("📍 Gate B") plus a marker line (`⁣WTPIN1:lat:lon:label`). It syncs to teammates who were offline when it was sent. Chat shows it as "📍 label" with coordinates and "Show on map", which opens the map on it. Notifications show only the readable line. The map shows the channel's last 100 pins (from its last 200 messages). Pins cannot be deleted: the log is append-only.
- **Tests**:
  - Kotlin `MapFileProbeTest` (PMTiles header and tile types, bad zooms, MBTiles metadata, SQLite magic). Kotlin suite 117/117.
  - jest `geo` (pin round trip and rejects, GEO message round trip and rejects, tile counts and zoom choice, distance, map styles), `mapPins` (order, limit, labels, formats) and `geoShare` (sharing off sends nothing, interval, new link, per-peer positions, staleness). jest 311/311, tsc, lint and prettier clean.
- **Device check** (release APK, A16 + A21s):
  - The online map renders. A pin dropped on A reaches B's chat as "📍 Gate B · Show on map"; tapping it opens B's map on the pin (this was the A21s crash, fixed above).
  - A download asks first ("About 18 tiles … zoom 14") and finishes as "Saved · 6.7 MB" (style, fonts and sprites included).
  - A generated raster `.mbtiles` imports from the file picker and becomes the base map.
  - Location: precise permission by the user, Location setting on. Each phone shows the other ("Unit-3 · now" on A, "Cmdr-1" on B) with its own dot. Location off then on, on A: sharing restarts with an active provider.
  - The two-phone smoke (PTT both ways, chat) passed after each build. One run failed a check and passed on an immediate rerun.
  - Test data removed afterwards: area, imported file, the pushed test file. Sharing is off on both phones.
- **Not verified**:
  - A downloaded area shown with no internet (internet was not turned off).
  - Vector `.mbtiles` / `.pmtiles` on a device (unit tests only), and a 50 MB download stop.
  - Battery use while sharing: MapLibre asks for a fix every second (balanced power) and the app sends every 15 s. The interval is not configurable without patching the library.
  - More than two phones, or positions across a relay (positions are direct links only).
- **Known issue**: with the app offline, opening a system picker (map file or photo) can let Android kill the app to free memory, and the pick is lost. Online, the foreground service keeps it alive.

## ADR-047: Neural Noise Suppression, Silence Trim and Hands-Free Talk (`ml-audio`, roadmap step 15)

- **Date**: 2026-12-14
- **Status**: Accepted
- **Context**: Radios are used outdoors (wind, traffic, crowds). Before this, the only noise suppression was whatever the phone's VOICE_COMMUNICATION source applies. Every frame of a held PTT went on the air, silence included. Talking needed a hand on the button.
- **Decision**:
  - **RNNoise v0.2** (xiph, BSD-3, `modules/wt-engine/android/src/main/cpp/rnnoise`, licence in `COPYING`) is built with the NDK as `libwt_rnnoise.so` for all four ABIs (42–72 KB each), behind a small JNI bridge.
    - _Model._ The trained model `0b50c45` ships as a 1.4 MB asset blob instead of RNNoise's 29 MB generated C file. `scripts/dev/rnnoise_blob.py` rebuilds the blob from `rnnoise_data.c`: it writes RNNoise's own `write_weights` record format and leaves out the debug float copies of int8 weights. The build defines `USE_WEIGHTS_FILE` and loads the blob once with `rnnoise_model_from_buffer`.
    - _Vendored changes._ `rnnoise_data.c` keeps only the layer setup. `os_support.h` is a two-line shim: the release's NEON code includes it, but the file is missing from the release.
  - **Capture path.** The mic runs at 48 kHz when the phone allows it, which both test phones do. RNNoise processes 2 × 10 ms per 20 ms frame and returns a voice probability. A 95-tap low-pass (`Decimator3`) takes the audio to 16 kHz for the Opus encoder. Without the model, or on a 16 kHz-only phone, audio passes through unchanged and every frame counts as speech.
  - **Voice detection.** `VadHysteresis`: speech on after 2 frames at ≥ 0.6, off below 0.3.
  - **Skip silence** (on by default, `TxGate`). While PTT is held, after 0.4 s without speech, frames are not sent. When speech returns, the last 3 frames (60 ms) go out first, so word starts are not cut. Sequence numbers are given per sent packet, so trimmed silence does not count as loss. The listener's jitter buffer rebuffers over the gap. The floor is held by heartbeats, so silence does not end the talk.
  - **Hands-free talk (VOX)** (off by default).
    - The mic stays open while online. `VoxController` presses the selected channel after 60 ms of speech, if the channel is idle and nothing was played for 0.7 s, so a teammate on the speaker does not key the mic.
    - About 300 ms said before the floor was granted is sent first.
    - Release comes after 1.5 s without speech. VOX only releases what it pressed. A manual PTT works as before while VOX is on.
  - Switches live in native prefs (`wt_voice`, like ADR-033) and apply at once while online: Settings > Voice. The Talk panel shows "Hands-free on" while VOX is on.
  - Logs: one line per capture (`rate`, `ml`, `nsUsPer20ms`, speech/noise frames, noise floor before/after) and one per burst (`tx gate end … trimmedFrames`). `zeroFrames` (mic silenced by the platform) is now counted on the raw mic input, because suppression can output true silence.
- **Tests**:
  - Kotlin `Decimator3Test` (flat 200 Hz–5 kHz within 0.5 dB, ≥ 40 dB down at 9/12/20 kHz, DC, PCM16 clamp) and `VoiceGateTest` (hysteresis, trim with hangover and pre-roll, VOX pre-roll, trimmed count, VOX press/release, busy channel and receive guard). Kotlin suite 128/128.
  - jest voice options (normalize, no module, patch, bridge error). jest 315/315; tsc, lint and prettier clean.
  - Smoke threshold lowered to 15 played frames: with skip silence, a hold in a quiet room plays about 20.
- **Device check** (release APK, A16 + A21s):
  - A standalone NDK bench on both phones loaded the blob. Per 10 ms frame: A16 0.45 ms, A21s 1.66 ms. Voice probability 0.03 on noise and 1.00 on a synthetic voiced signal.
  - In the app, the A21s capture runs at 48 kHz with the model: about 3.5 ms per 20 ms frame. The non-speech noise floor went from −72 to −89 dBFS. A quiet 2.3 s hold trimmed 57 of 115 frames, and A played 54.
  - VOX on A: mic open at 48 kHz, not silenced. No trigger in 20 s and 25 s of quiet, and none from its own talk tones after a manual PTT. The user spoke hands-free and B heard it. The user's PTT with a 3 s pause was heard in full on B. During about 8 minutes of VOX on A16: 1.6 ms per 20 ms frame, about 22 VOX bursts. The bursts were not all attributed: VOX keys on any nearby voice by design.
  - Smoke passed on each build. VOX was turned off again on A after the test.
- **Not verified**:
  - Listening quality with and without suppression (only measured noise floors; on A16 in a room with voices the non-speech floor moved only −55 → −57 dBFS, as RNNoise keeps speech-like sound).
  - Battery over hours with VOX on (RNNoise runs all the time: about 8 % of one core on A16, 17 % on A21s).
  - Phones without 48 kHz capture (the 16 kHz fallback path).
  - Fall detection: step 15 also names it. It stays the sensor rules from ADR-042; there is no labelled data to train a model.

## ADR-048: Laptop Hub With Web Console (`hub-console`, roadmap step 16, first slice)

- **Date**: 2026-12-14
- **Status**: Accepted
- **Context**: A team lead or base station wants to see the whole team on a bigger screen: who is on, who is talking, channel chat, SOS and positions. Step 16 is split into two slices. This first slice is the console. Voice listening, browser PTT and the internet bridge come later. The setup answers asked for both "phone hub mode" and a laptop Node.js hub; the detailed answer chose the laptop hub, so phone hub mode is a later slice.
- **Decision**:
  - **The hub is a team member, not a server.** `hub/` is a Node.js 24 process that joins a team like a phone does: invite → join request → welcome, with fingerprint check. It holds its own device key and certificate, links over the same TCP session protocol, and syncs the same signed chat log. Phones need no change: they find it over mDNS and link to it like any teammate. A hub joined as a member can't issue welcomes or rotate keys.
  - **Reuse, not a port.** Node runs the repo's TypeScript directly with type stripping. `hub/register.mjs` resolves extensionless imports and maps `expo-*`, `react-native` and `wt-engine` to small shims in `hub/src/shims`. The hub reuses, unchanged:
    - the `src/core` codecs and crypto;
    - `IdentityService` (secrets in `secrets.json` in the data folder: file mode 0600, atomic writes, values never logged);
    - `LinkService`, `ChatService` (`node:sqlite`), `LinkSyncService`, `KeyDistributionService`, `GeoShareService`, `SosWatcher` and the members view.
  - **What `NodeEngine` replaces (the Kotlin engine's role, `LinkNativeBridge`):**
    - `hub/src/net/linkManager.ts`: TCP links with the same framing, handshake relay, SecureChannel records, keepalive and "newest link wins" rules (ADR-027). Limits: 16 links, 4 in handshake.
    - `hub/src/net/mdns.ts` + `dnsPacket.ts`: a small RFC 6762/6763 responder and browser for `_wifitalkie._tcp`, with the same strict TXT rules as Android. It must both advertise and browse, because only the lower peerId dials.
    - `hub/src/net/floorWatch.ts`: listens on the floor UDP port. It opens FLOOR packets with the room keys (replay window and subkey cache from core) to show who is talking. Voice packets are ignored in this slice.
  - **Web console** (`hub/src/http/server.ts`, `hub/web/`), plain HTML/JS with no framework or build step:
    - Listens on `0.0.0.0:7300`, so a laptop or phone browser on the LAN can open it.
    - Access needs a random 6-digit PIN shown in the hub terminal, with a QR of the URL. Session: HttpOnly SameSite=Strict cookie, 12 h. Login: 5 tries per minute. POSTs need a same-origin check and a JSON body of at most 16 KB.
    - CSP `default-src 'self'`; images may also come from `tile.openstreetmap.org`.
    - Live updates come over Server-Sent Events. The API returns only public fields (names, roles, short ids, presence).
    - Tabs: **Team** (online / talking / offline, unknown nearby), **Chat** (channel chips, read and send; SOS, pin and file messages shown as their display text; those formats can't be sent from the console), **Map** (OSM tiles, teammates' last GEO positions and the pins shared in chat). Plus a red **SOS banner** while an alert is active, and the join steps while the hub has no team.
  - Run: `npm run hub -- [--ip …] [--web 7300] [--tcp 50015] [--udp 50005] [--data DIR] [--verbose]`. Data lives in `%LOCALAPPDATA%\WifiTalkieHub` (or `~/.wifitalkie-hub`). The mDNS instance name is kept in the data folder, so a restart replaces the old record.
  - Shared code fix: `ChatService` now shares one open between concurrent first callers. Two connections to the same SQLite file made "database is locked" errors in the hub. The app was not seen hitting this, but the same race exists there.
- **Tests**: hub jest suites:
  - DNS codec (compression, pointer loops) and discovery TXT rules;
  - mDNS advertise/browse/goodbye over an in-memory bus;
  - TCP links on 127.0.0.1 (handshake relay, 40 KB fragmented message, keepalive, newest-link-wins, garbage frame);
  - floor watch (START/HEARTBEAT/STOP, wrong key, replay, expiry);
  - an end-to-end stack: two hubs, team join, real handshake, chat sync both ways, console API PIN / origin / path checks.
  - jest 327/327; `tsc` for app and hub, lint and prettier clean.
- **Device check** (laptop on the phones' hotspot, A16 admin + A21s member):
  - Joined Alpha Team from the console: invite pasted, fingerprint matched the admin phone, join request typed into the admin phone, welcome pasted back.
  - The hub linked to both phones (hub dialled, as the lower peerId). Roster showed Cmdr-1 (admin) and Unit-3 online. During a 5 s PTT on A it showed "Cmdr-1 is talking on Ch 1", which cleared after release.
  - Chat history synced. A console message reached B; a B message reached the console, also after a hub restart (links came back by themselves).
  - SOS from B showed the banner; cancelling cleared it.
  - Map showed Unit-3's shared position and the existing "Gate B" pin on OSM tiles.
  - From B over Wi-Fi, `/api/session` answered and `/api/state` returned 401 without the PIN.
  - Two-phone smoke passed after the hub test.
- **Not verified**:
  - Logging into the console from a phone browser (reachability was checked from B; the PIN was only entered in the laptop browser).
  - A's own position: Location is off in A's phone settings.
  - Hosts other than this Windows laptop (Linux / macOS / Raspberry Pi), and more than two phones.
  - Running for hours (memory, SSE reconnects, Wi-Fi changes). The hub does not follow a change of IP; restart it.
  - Members removed or keys rotated while the hub is offline (it uses the same key-distribution path as phones, but this was not tried with the hub).

## ADR-049: Hub Voice — Listen and Push-to-Talk From the Console (`hub-voice`, roadmap step 16, second slice)

- **Date**: 2026-12-18
- **Status**: Accepted
- **Context**: ADR-048 showed who is talking but carried no audio. A base station should hear the team and talk back from a laptop or a phone browser.
- **Decision**:
  - **The hub is a full floor participant.** `hub/src/net/voiceEngine.ts` replaces the floor watcher. It does what `EngineCore.kt` does on a phone, using the shared TS floor reducer (PROTOCOL.md section 7):
    - one floor state per room;
    - START/STOP sent 3× (sealed once), heartbeats every 500 ms, receive watchdog, contention, preemption and max talk time;
    - seq per (room, packet type), and a random sessionId per start that rotates before seq could repeat;
    - floorSeq saved per room in `floorseq.json`, plus a 16 skip-ahead on restart (as ADR-037);
    - fan-out to every discovered team peer's UDP port.
    - The hub talks with its role's priority. A member hub can be preempted by supervisors and admins.
  - **Voice stays Opus end to end.** The hub forwards the holder's raw Opus frames and does not decode or mix. Browsers decode and encode with WebCodecs (`AudioDecoder` / `AudioEncoder`, Opus 48 kHz mono, 20 ms, 24 kbps, `voip`). Phones decode any Opus packet, so no new npm package or native codec is needed.
  - **Browser ↔ hub transport.** A WebSocket at `/api/voice`. `hub/src/http/websocket.ts` is a minimal RFC 6455 server: masked client frames, fragments, ping, 64 KB cap. The connection needs the console session cookie and a same-origin `Origin`.
    - Text messages carry `listen` / `ptt`.
    - Binary messages carry `0x01 room opus` (talk) and `0x02 room seq holder opus` (listen).
    - Only one console talks per channel at a time.
    - A talker is released when it disconnects or sends no frames for 2 s.
    - A client more than 32 KB behind gets no voice until it catches up.
  - **Secure page for voice.** The microphone and WebCodecs only work on https or localhost. The hub now also serves the console over HTTPS on the next port (default 7301). It uses a self-signed certificate (`selfCert.ts`): ECDSA P-256, SAN = hub IP + 127.0.0.1 + localhost, built as DER by hand, since Node can sign but not build X.509. The certificate is kept in the data folder and remade when the IP changes or it nears expiry.
    - The terminal prints its SHA-256 fingerprint, and the QR now opens the HTTPS URL.
    - Plain http still works for everything except voice. A non-secure page shows the HTTPS link.
  - **Console Voice card** (Team tab): channel chips, Listen, and a Hold to talk button (pointer or Space bar).
    - Playback has a 100 ms cushion on each burst. More than 0.5 s of delay is dropped. Lost frames are kept as silence.
    - The mic is opened on the first PTT and closed 30 s after the last one.
    - The last frames are flushed before STOP.
    - Busy and floor-lost notices name the teammate. The roster shows "Hub" as talking while the console holds the floor.
- **Tests**:
  - `voiceEngine`: START ×3 with identical bytes, voice in order, STOP; busy, heartbeats, watchdog; preemption by an admin reported as "lost"; wrong key, replay and late joiner; floorSeq skip-ahead; no key.
  - WebSocket: accept key, fragments, ping, unmasked frame, half-open close.
  - Voice socket: PTT, voice, second console busy, release on disconnect, listen routing.
  - Certificate: parse, IP/host checks, self-signature, TLS accepted by a client that trusts it.
  - jest 337/337; tsc, lint and prettier clean.
- **Device check** (laptop hub at http://localhost, A16 admin + A21s member):
  - Listen: a 4 s PTT on A reached the console as 63 frames; all were decoded and scheduled for playback. With skip silence on A, a quiet hold sends about this many.
  - Talk: a 4 s console hold sent 192 browser-encoded frames, with a 440 Hz test tone in place of the microphone (`getUserMedia` stubbed in the page for the test). A played 190 of 192 and B 165 of 183 received, with `decErr=0` on both.
  - Busy while A talked; the console sent nothing.
  - A (admin) preempted the console: it stopped and showed "Cmdr-1 took the channel."
  - After a hub restart, floorSeq went 3 → 20 and B played the hub's next burst (96 of 112).
  - HTTPS on 172.20.10.2:7301 verified against the hub's own certificate from a Node client. Smoke passed afterwards.
- **Not verified**:
  - A real microphone, and hearing the console's playback: the test used a tone and frame counters, and nobody listened to the laptop speaker.
  - A phone browser on the HTTPS port: the certificate warning flow, mic permission, and WebCodecs on Android Chrome.
  - Ch 2, more than one console at once in a live test (covered by unit tests only), Safari / Firefox, and long sessions.

## ADR-050: Internet Bridge Between Hubs (`hub-bridge`, roadmap step 16, third slice)

- **Date**: 2026-12-18
- **Status**: Accepted
- **Context**: A team spread over two sites (two buildings, two towns) has two Wi-Fi networks. Phones only find each other on the same LAN. Each site can run a laptop hub; the hubs should join the sites into one team. The setup answer chose "both" (hub-to-hub and remote console) with "direct, one hub reachable" as the transport. This slice is hub-to-hub; the remote console (certificate names for public hosts, PIN rate limit) is the next slice.
- **Decision**:
  - **Transport: the normal team link.** One hub is reachable (router port forward of its TCP team-link port, or a VPN such as Tailscale). It prints a bridge code `<peerId>@host:port`; the other hub starts with `--bridge CODE` and dials it, redialling every 5 s. The link is the same TCP link the phones use: team-cert handshake, SecureChannel, keepalive. A stranger who finds the port cannot complete the handshake. Only one TCP port is needed; voice rides inside the link.
  - **Static peers.** `NodeEngine.addStaticPeer` lists the remote hub in the peer snapshot with its host and port, and UDP port 0 so LAN floor fan-out never sends datagrams to it.
  - **Hub channel `LinkChannel.HUB = 0x10`** (added to the app's channel list; phones register no listener). Only the dialling hub opens with hello and the other answers, so phones never receive hub messages. Older app builds would count an unknown channel as a link failure.
  - **Team log: resync instead of relaying live frames.** The first version relayed LIVE frames. It failed in the test: a phone at the far site had never seen the author's member cert, so the entry was dropped as an unknown author and nothing asked again. Now, when the hub's log grows (from any link or written by the hub), it waits 250 ms and starts a delta sync on every established link. The sync carries member certs, and a sync that finds nothing new stores nothing, so the ripple stops by itself.
  - **Floor and voice: sealed datagrams tunnelled unchanged.** `VoiceEngine` taps every packet it accepts as fresh (authentic, not a replay) and every packet it sends. The bridge forwards those over the hub channel. A tunnelled packet is fed to the receiving hub's engine first. Only if that engine accepts it is it sent on to the LAN phones (floor packets 3× like their author, voice once) and to other hubs. Replay windows therefore stop loops and duplicates. Room keys and floor arbitration stay end to end. An engine drops its own packets coming back (`OWN_PACKET`). Phones only count the different source address (ADR-024 `addressMismatches`); they do not drop.
  - **Presence.** Each hub sends the other the peerIds linked to it directly. The console shows those teammates as "Online via bridge", and the header shows "bridged to <hub> (n online there)".
  - Not carried: live map positions (GEO is per link and names the sender by link) and file contents (the chat entry arrives; the blob stays at its site).
- **Tests**:
  - Bridge codes: round trip and rejects.
  - End to end in one process: two fake-mDNS sites, each with a hub and a bridge-off hub standing in for a phone.
    - Chat both ways, with the author's name.
    - Presence shown as "Online via bridge".
    - Floor holder and 5 voice frames in order, both directions.
    - Each packet tunnelled once.
  - Engine tap: the 3× START is tapped once, own packets are dropped, and `relayToLan` does not re-tap.
  - jest 341/341; tsc, lint and prettier clean.
- **Device check** (one laptop as both sites: hub A on Wi-Fi with A16 + A21s; Hub-B on 127.0.0.1 so it cannot see the phones, dialling A with the bridge code):
  - Hub-B joined the team with the A16 admin's welcome code.
  - Hub-B's console showed Cmdr-1 and Unit-3 as "Online via bridge".
  - A held PTT for 4 s; the Hub-B console decoded 82 frames.
  - The Hub-B console talked for 4 s (a 440 Hz tone stood in for the mic): both phones received 193 of 193 frames. A played 190 and B 174, with dup=0 and decErr=0.
  - Hub-B chat appeared on the A16 within about 4 s (including UI polling). A21s chat reached Hub-B in 0.8 s, named "Unit-3".
  - After hub A was restarted, the bridge was back 7 s after the drop. Smoke passed.
- **Not verified**:
  - A real internet path: router port forward, NAT, Tailscale, or real latency and loss. Both hubs ran on one laptop over 127.0.0.1.
  - Phones at both sites (site B had no phones), and more than two hubs.
  - SOS and pins across the bridge: they travel the same log path as chat, but were not tried on devices.
  - Long runs and many teammates.
- **Known issue (pre-existing)**: jest runs of `hubStack` and `bridge` do not exit on their own (also on `main`). Only stdio handles remain after the hubs stop. The full run passes and force-exits the worker.

## ADR-051: Console Reachable From Outside the Site (`hub-remote`, roadmap step 16, fourth slice)

- **Context**: ADR-050 linked two sites through their hubs. The second half of the "both" answer is opening one hub's web console from somewhere else: another site, or a phone on mobile data. The console was built for the LAN: a 6-digit PIN with one shared limit of 5 wrong tries a minute (about 7,200 guesses a day, so a 6-digit PIN would fall in months), and a certificate that only names the LAN IP, so a browser opening it by a public or VPN name gets a name mismatch on top of the self-signed warning.
- **Decision**:
  - **`--public-host NAME` goes into the certificate.** NAME (an IPv4 address or a DNS name, e.g. a dynamic-DNS name or a Tailscale MagicDNS name) is added to the subjectAltName next to the LAN IP, 127.0.0.1 and localhost. The saved certificate is remade when it does not cover every name; dropping the flag keeps it. Anything else (IPv6, wildcards, junk) is refused at start. The terminal prints the outside URL and says to forward only the HTTPS port.
  - **8-digit PIN when `--public-host` is set** (6 on a LAN as before). Still new on every start.
  - **Login limits (`LoginGuard`)**:
    - Per address: 5 wrong PINs in a minute block that address for the rest of the minute.
    - Whole hub: every 10th wrong PIN locks login for everyone for 1 min, doubling each time up to 1 h. Many addresses then still get about 10 guesses an hour: about 0.1% of 10^8 PINs a year.
    - The laptop itself (loopback) is never locked by the hub-wide lock and does not count toward it, so an attacker cannot lock the operator out. It still has the per-address limit.
    - In memory only: the PIN changes on restart, so the counts start over with it. The address table is capped (4,096, halved when full).
  - **No PIN over plain HTTP from outside.** A login on the HTTP port from an address that is not loopback, private LAN, link-local, 100.64/10 (Tailscale) or IPv6 ULA is refused with a pointer to the HTTPS port. A session cookie issued over HTTPS is marked `Secure`.
  - **The terminal logs** each wrong PIN with its address, each lock, and each login. The PIN itself is never logged.
  - Not done: trusted certificates (Let's Encrypt), so remote browsers still show the self-signed warning and should compare the fingerprint; accounts or per-user PINs; listening on IPv6 for the outside name.
- **Tests**: `LoginGuard` per-address block and recovery; hub-wide lock 1, 2, 4 … 60 min with loopback exempt and not counted; bounded address table; address classes; DNS-name check; certificate carries DNS and IP names; saved certificate remade only when a name is missing; over real HTTP/HTTPS: 8-digit PIN, prefix refused, 429 with `Retry-After`, PIN never in the log, `Secure` cookie on HTTPS only.
- **Flaky bridge test fixed**: the ADR-050 end-to-end test expected exactly 3 tunnelled packets for Y's talk. On a busy machine (1 failure in 3 runs) the hold outlasted a heartbeat interval and a 4th, legitimate floor packet went through. The test now checks that B tunnelled each packet Y sealed exactly once (5 of 5 runs pass).
- **Checks**: jest 368/368; tsc, lint and prettier clean. Live hub with `--public-host hub-remote.example.test`: 8-digit PIN and outside URL printed; the saved certificate was remade with the name (`localhost, 127.0.0.1, hub-remote.example.test`); curl over HTTPS by that name verified against the hub certificate, and a different name was refused; browser login at localhost (one wrong PIN, then the right one) opened the console; five wrong PINs from one address gave 429 with the wait time; a plain-HTTP login from the LAN address (172.20.10.2) reached the PIN check; the terminal logged each attempt without the PIN.
- **Not verified**: a real outside path (router port forward, mobile data, Tailscale); the plain-HTTP refusal from a public address (tests run on loopback, which is allowed; covered by the address-class unit test only); phone browsers opening the console by the public name.

## ADR-052: Phone Hub Mode, Bridge (`phone-hub`, roadmap step 16, fifth slice)

- **Context**: A site without a laptop still wants to join a team at another site. The setup answer for phone hub mode was "both, two PRs": first a phone that bridges its site to a hub, then a phone that serves the web console. This is the bridge.
- **Decision**:
  - **A phone dials a hub's bridge code.** Settings > Hub bridge takes the `<peerId>@host:port` code a laptop hub prints (ADR-050), saves it (SecureStore, not a secret) and dials that hub every 5 s while the link is down. The phone is the dialling side, so it opens with hello and the hub answers, as between two laptop hubs. Only the phone with the code acts as the site's hub; other phones are unchanged.
  - **Static peer in the engine.** `setStaticPeers` gives the native engine the hub's host and port. `connectLink` uses it when the peer is not on the LAN. That socket is **not bound to Wi-Fi**, so it uses the default network: mobile data when the site Wi-Fi has no internet (Android keeps an unvalidated Wi-Fi from being the default route). DNS names resolve on the link's own thread. LAN links stay bound to Wi-Fi as before.
  - **One bridge implementation.** The ADR-050 `Bridge` moved to `src/services/hubBridge.ts` and is shared by the laptop hub (which re-exports it) and the phone. New: `floor` is optional; `onHubLinksChanged` reports which links are hub links; `setTargets` changes the code at run time; a hello now also starts a catch-up sync on that link.
  - **Voice is tunnelled natively.** `HubRelay.kt` does on the phone what the laptop hub does in JS: every packet the engine accepts as fresh from the LAN, or seals itself, goes once to each hub link as `[0x10][0x01][sealed bytes]`. A tunnelled packet goes into `EngineCore.onDatagram` first and is relayed only when the engine accepts it as fresh: to the LAN peers (floor 3×, voice once) and to other hub links. Tunnelled messages are taken in the engine's message handler and never cross the JS bridge (50 packets/s). JS tells the engine the hub link ids after hello (`setHubLinks`); a link that closes stops being one at once. Own packets that come back are dropped (`OWN_PACKET`); tunnelled packets skip the source-address check. The phone also plays what it relays.
  - **Roster.** Members shows the hub as "Online · hub link" and teammates the hub reports at its site as "Online via bridge". The laptop console shows the phone's LAN teammates as "Online via bridge", as for a laptop hub.
  - **Failure-safe.** A missing native function or a bridge error never breaks app start or the link layer; tap errors never break the floor.
- **Tests**: Kotlin `HubRelayTest` (EngineCore + HubRelay wired like the runtime): a tunnelled START plays, goes to the LAN 3× unchanged and to the other hub once, never back; tunnelled voice plays and goes to the LAN once; a duplicate via another hub stops at the replay window; no address mismatches; LAN and own packets go to the hub once, repeats are not resent; own packets coming back are dropped; only hub links and the UDP op are consumed; closing a link stops forwarding; counters survive `setHubLinks`, list capped at 8. JS `phoneHub.test.ts`: code checks (bad code, own code), save/load/clear, dial and redial, hello only to the hub, hub link on hello, presence out and in, catch-up and debounced sync, link drop, corrupt saved code. `membersView` bridged rows. The ADR-050 hub tests pass unchanged on the shared code. Kotlin 132/132, jest 373/373, tsc, lint and prettier clean.
- **Device check** (release APK on both phones, smoke 5/5). Hub-B ran on the laptop with mDNS on 127.0.0.1 only, so the phones could not see it ("the other site"); its bridge code named the laptop's hotspot address (`--public-host 172.20.10.2`). A21s (Unit-3) pasted the code in Settings > Hub bridge; A16 (Cmdr-1) was an ordinary phone on the same Wi-Fi, linked only to the A21s.
  - The A21s showed "Linked to hub dabc8c1e" within 8 s; its Members screen showed Hub-B as "Online · hub link".
  - Hub-B's console showed Unit-3 "Online" and Cmdr-1 "Online via bridge", and the header "bridged to Unit-3 (1 online there)".
  - The Hub-B console talked 4 s (tone in place of the mic, 197 frames): the A21s received 197 over the tunnel and played 173; the A16 received 197 relayed by the A21s and played 168. dup=0, decErr=0 on both.
  - The A16 held PTT 3 s (135 packets): the Hub-B console decoded and played 134.
  - Hub-B chat appeared on the A16 within 6 s (UI polling included); A16 chat reached Hub-B with author "Cmdr-1" within 5 s.
  - Hub-B stopped: the A21s showed "Connecting…"; after Hub-B restarted, the link was back 5 s after it came online. Turn off removed the code.
- **Not verified**:
  - Mobile data and a real internet path: the A21s reached the laptop over the same hotspot Wi-Fi. The unbound socket choosing mobile data when Wi-Fi has no internet is Android's default-network behaviour and was not exercised.
  - A long run, battery use and Doze with the bridge up; two phone hubs at one site; more than two sites.
  - SOS and pins through a phone hub (same log path as chat).
  - Only one A16 frame of 135 was missing at the console. Likely the first frame racing the tunnel's floor START, but not investigated.

## ADR-053: Phone Hub Mode, Web Console (`phone-console`, roadmap step 16, sixth slice)

- **Context**: The second half of phone hub mode ("both, two PRs"). A site without a laptop wants the hub web console (ADR-048) on a laptop or tablet: roster, chat, map, SOS, and, as the user chose, **voice too** ("Console + voice" in one PR).
- **Decision**:
  - **Same page, served by the phone.** The laptop hub's `hub/web` files are copied into the engine module's assets at build time (`copyConsoleAssets`, with `qrcode.js`), so the phone serves exactly the page the laptop serves. Settings > **Web console** switches it on (saved, starts again with the app); it shows the https and http addresses, the PIN and the end of the certificate fingerprint. The login page now also says the PIN may be on the phone.
  - **Access stays native.** `ConsoleServer.kt` (engine `android/console`, plain JVM sockets, one thread per connection, 32 at most) is the Kotlin twin of `hub/src/http/server.ts`: 6-digit PIN made at start, the ADR-051 guess limit (`LoginGuard.kt`, same rules), 12 h sessions in an HttpOnly SameSite=Strict cookie (Secure on HTTPS), same-origin checks on POST and the voice socket, the same CSP, no join steps (the phone is already a member). It listens on the phone's **Wi-Fi address** only (not mobile data) on 7400 (HTTP) and 7401 (HTTPS), plus 127.0.0.1:7400 for the phone's own browser. It follows Wi-Fi changes and engine restarts with the same PIN; Turn off closes the ports.
  - **HTTPS for voice.** Browsers allow the microphone and WebCodecs only on a secure origin, so `SelfCert.kt` builds a self-signed ECDSA P-256 certificate the same way as `selfCert.ts` (SAN: the Wi-Fi IP, 127.0.0.1, localhost), kept in the app's private files and remade when the IP changes or it nears expiry.
  - **Data comes from JS, through one shared builder.** The logged-in API calls (`/api/state`, `/api/map`, `/api/chat`) go to JS as `onConsoleEvent` request events with an id; `PhoneConsoleService` answers with `consoleRespond` (10 s timeout, then 504). The answers come from `ConsoleData` (`src/services/consoleData.ts`), moved out of the laptop hub and shared by both, fed on the phone by its own services (identity, chat log, engine peers and floors, SOS store, GeoShare, the ADR-052 bridge). Change hints (chat, state, map) go to native, which coalesces them (250 ms) onto the event stream. The PIN reaches JS only through `getConsoleInfo` for the Settings card; it is never in events, app state or logs.
  - **Voice natively, same wire format.** `ConsoleVoice.kt` is the twin of `voiceSocket.ts`, so `voice.js` works unchanged. It runs on the engine thread: browser Opus frames go straight to `EngineCore.sendVoiceFrame`, and every voice frame the engine accepts goes to browsers listening on that channel. The console talks **with the phone's identity**, so one talker per channel: while a console holds a channel the phone's mic stays off (no `StartCapture` to the audio pipeline), the phone's own PTT press there is refused (`CONSOLE_TALKING`) and its release does not end the console's talk; a console asking while the phone itself talks gets "busy" with the phone's name. Teammate names for those notices come from JS (`setConsoleNames`, public).
  - **Laptop hub unchanged in behaviour**, apart from also showing a linked hub as "Online · hub link" (shared builder).
- **Tests**: Kotlin `ConsoleServerTest` (real sockets: page and CSP, path traversal, API refused without login, right/wrong PIN, session and logout, requests reach the app with query and body, join steps 404, cross-site POST refused, per-address guess limit, event stream, voice socket needs login and same origin, RFC 6455 accept key, echo over the socket, HTTPS with the self-signed certificate, certificate covers the IP and is reused, base64 and frames), `ConsoleVoiceTest` (talk and frames, busy names, another console refused, no key, idle release, socket close, frames only to listeners of that room and not to a backlogged client, bad messages, JSON escaping), `LoginGuardTest`. JS `phoneConsole.test.ts` (phone roster with hub link, far site and talker; own messages labelled; API answers and errors; request ids; saved switch and restart; PIN not in state; waiting for the engine and Wi-Fi). Hub tests pass unchanged on the shared builder. Kotlin 149/149, jest 379/379, tsc, lint and prettier clean.
- **Device check** (release APK on both phones; smoke 5/5 before and after, one first run right after install failed to go online on the A16 and passed on the rerun). The A21s (Unit-3, 172.20.10.6) served the console; the A16 (Cmdr-1) was an ordinary phone.
  - Over the Wi-Fi from the laptop, without a PIN: the page loads (200), `/api/state` and the voice socket answer 401, HTTPS on 7401 negotiates TLS 1.3 with a certificate for `CN=WifiTalkie Phone`, SAN localhost, 127.0.0.1, 172.20.10.6, whose fingerprint ends as the phone shows.
  - Logged in through `adb forward` to the phone's loopback (`http://localhost`, a secure origin, so the browser could use the mic path): the roster came from the phone ("as Unit-3 · 1 link").
  - Console talked 4 s (tone in place of the mic): the A16 received 194 of 194 and played 171; the A21s opened no mic.
  - A16 PTT: the console decoded every frame the A21s received (20 of 20; a quiet room, so "skip silence" sent 20).
  - Chat both ways: console to A16 within 3 s, shown as Unit-3; A16 to console with author Cmdr-1, and the event stream sent `chat` events (the Chat view showed it).
  - A21s talking, console PTT: "Busy: Unit-3 is talking on Ch 1.", no frames sent.
  - Console talking 9 s, A21s pressed and released PTT in the middle: the console kept the channel (floor TALKING 8.8 s, ended at the console's release), the A16 received 440 of 440, the A21s opened no mic. The first try of this check found the bug where the phone's release ended the console's talk; fixed and checked again.
  - With the app restarted (reinstall), the saved switch served the console again (new PIN, old cookie refused). Turn off closed both ports.
- **Not verified**:
  - Logging in with the PIN over the Wi-Fi address itself (the agent may type test PINs only on localhost); the same server code answered the LAN requests above.
  - A real microphone in the browser (a tone was used) and browsers other than the built-in Chromium one; the browser's certificate warning flow on the https address.
  - The map view and SOS on the phone-served console (same data builder as the laptop, not exercised here).
  - A long run, battery use with the console open, several consoles at once.
  - The phone's own Talk panel shows "talking" while a console talks with its identity; no separate notice yet.

## ADR-054: iOS Engine Core in Swift (`ios-core`, roadmap step 17, first slice)

- **Context**: iOS is the last roadmap step. The user chose full parity, **code only for now** (no Mac, no EAS build, no iPhone test yet), and a Swift toolchain on Windows so the platform-free part can be compiled and tested. Five PRs are planned: `ios-core` (this one), `ios-runtime` (Network.framework, Expo module), `ios-audio`, `ios-features`, and the JS / `app.json` side.
- **Decision**:
  - **A Swift package, `modules/wt-engine/ios/WtEngineCore`**, is the twin of the Kotlin `engine/core`: packet codec, HKDF / AES-GCM envelope, replay window, room keyring, session records, floor reducer, jitter buffer and voice gate, discovery record, peer table, TCP frame assembler, `EngineCore`, hub relay, voice scheduler and statistics, engine state machine, man-down, console login guard and voice, blackbox and blob stores, map file probe. It imports Foundation and the crypto library only: no UIKit, AVFoundation or Network.
  - **CryptoKit on Apple, swift-crypto elsewhere.** Sources use `#if canImport(CryptoKit)`. `apple/swift-crypto` (3.x, pinned in `Package.resolved`) has the same API and is linked only on Windows and Linux.
  - **Errors are values.** Swift traps on a bad index or an overflow and the app dies, where Kotlin could catch. So decoders return `Result`, counters use wrapping arithmetic, and the tests feed random and mutated input to every parser of network bytes.
  - **Sockets stay out.** `WsFraming.swift` is only the RFC 6455 framing half of `WsConnection.kt`; its socket half, `SelfCert.kt` and the console server belong to later slices.
  - The module is **not wired into the app**: `expo-module.config.json` still lists Android only, so this changes nothing in the Android build.
- **Running the tests on Windows**: Swift 6.4.4 plus the Visual Studio "Desktop development with C++" workload, from a VS x64 environment: `swift test`. VS 2026 (MSVC 14.52) headers refuse Swift's Clang 21, so there it also needs Microsoft's override: `-Xcxx -D_ALLOW_COMPILER_AND_STL_VERSION_MISMATCH -Xcc -D_ALLOW_COMPILER_AND_STL_VERSION_MISMATCH`. It matters only to BoringSSL's C++ files in swift-crypto.
- **Tests**: XCTest 66/66 on Windows x64 (debug). Against the shared `spec/vectors`: `packets.json` (9 valid, 22 malformed), `crypto.json` packet AEAD, `envelope_random.json` (300 sealed, 100 negative, 40 records), `session.json` records, `floor.json` (11 scenarios), `floor_traces.json` (310 traces). Three engines on a simulated network, 200 seeds each: in-order voice with duplicates, contention with 20% loss (both press orders), every STOP lost; no (subkey, nonce) pair sealed twice. 15,000 random or mutated datagrams, 5,000 junk streams, a 5,000-packet flood against the table caps. Ports of the Kotlin jitter buffer, voice gate, decimator and cue tests; shorter tests for the other parts. jest 379/379 and tsc unchanged.
- **Not verified**:
  - **Nothing was built for iOS.** The `CryptoKit` branch has never been compiled, and no code ran on an iPhone, a simulator or a Mac.
  - No iPhone to Android exchange. The same bytes as the shared vectors is the evidence for compatibility so far.
  - `EngineSimTest` scenarios 4 to 8 (late joiner, drop reasons, rotation near the limit with old replays, repeat-3) are not ported as simulations; unit tests cover parts of them.
  - Speed and memory on a phone; HS1/HS2/HS3 handshake vectors (the handshake runs in JS).

## ADR-055: iOS Runtime, Sockets and Bridge (`ios-runtime`, roadmap step 17, second slice)

- **Context**: ADR-054 put the platform-free engine in Swift. This slice adds what Kotlin keeps in `engine/android`: sockets, discovery, the link manager, the runtime that connects them, and the Expo module. Still code only: no Mac, no EAS build, no iPhone.
- **Decision**:
  - **Runtime logic is platform-free too.** `WtEngineCore/Runtime` holds `EngineRuntime`, `TcpLinkManager`, `TcpLinkPolicy` and helpers, written against small interfaces (`Ports.swift`: queue, UDP, TCP, discovery, network watch, settings, audio). So start, stop, links, talking, Wi-Fi changes and suspension run in tests on Windows with whole phones on an in-memory LAN. The Apple code (`ios/WtEngine`) is thin adapters behind those interfaces.
  - **One serial queue** runs the whole engine. Bridge calls are posted to it; there are no threads per link as on Android.
  - **UDP is one BSD socket**, not Network.framework: teammates check that packets come from the announced port, and Network.framework wants a connection per teammate.
  - **TCP is Network.framework.** Connections to teammates may not use mobile data; connections to hubs at other sites (ADR-052) may.
  - **Discovery is the dnssd C API.** `NWBrowser` gives no addresses, and voice needs a teammate's IPv4 address before any connection exists. Denied Local Network access is reported as `LOCAL_NETWORK_DENIED`.
  - **Suspension.** iOS takes sockets from a suspended app. When the app is in front again, or when a socket reports that it died, the engine opens UDP, TCP and Bonjour again and links redial. There are no wake or multicast locks on iOS; the background audio session comes with `ios-audio`.
  - **The bridge has the same names, arguments and answers as Android.** JS numbers are range-checked before conversion, because Swift traps where Kotlin would wrap. `start` asks for the microphone the first time. `dev*` functions answer `DEV_ONLY` outside debug builds.
  - **Two differences from the Kotlin link manager, on purpose.** (1) The side that dialled also stops reading after HS2 until JS has installed the keys, so a quick peer's first record cannot be taken for a handshake frame. (2) A ping is sent after 60 s without hearing the peer, even while this side keeps sending. By reading the code, Android and the laptop hub skip the ping in that case and would close a link with one-way traffic after 120 s (`KEEPALIVE_TIMEOUT`); it then redials. Not reproduced, not changed here.
  - **Still not wired into the app**: `expo-module.config.json` lists Android only. `iosBridgeParity.test.ts` compares the JS facade with both native modules and lists what iOS still lacks; the list has to be empty before iOS is switched on.
- **Tests**: XCTest 106/106 on Windows x64 (40 new): start and stop with every failure, stop while starting, bad arguments, discovery with junk records, handshake relay and messages of 0 to 65,535 bytes both ways, records arriving before the keys, link caps, deadlines, keepalive, replaced links, tampered, repeated and skipped records, full write queue, junk streams and datagrams, talking, listen channel, developer bursts, Wi-Fi loss and a new address, dead sockets, hub link with tunnelled voice, no key bytes in events or snapshots, no timers left when idle. Eight deliberate bugs were put in: six were caught; the other two (own Bonjour record, tick timer at stop) are harmless because of a second safeguard (the peer table refuses this phone, timers hold weak references). jest 383/383, tsc, lint and prettier clean.
- **Not verified**:
  - **Nothing was built for iOS and no code ran on an iPhone, a simulator or a Mac.** The Apple adapters and the Expo module were only type-checked on Windows, together with the core, against **hand-written stand-ins** for Network, dnssd, AVFoundation, UserNotifications, Darwin sockets and ExpoModulesCore. That finds typos and wrong types, not a mistake in the stand-ins, and nothing about behaviour. The podspec was never read by CocoaPods.
  - Everything the adapters do at run time: Bonjour between iPhone and Android, the Local Network prompt, how sockets really die on suspension, the listener port being free at once after a stop.
  - No sound: there is no audio on iOS before `ios-audio`.
  - As on Android, a link that closes marks the teammate as gone from Bonjour; if the teammate's record never changes and no redial succeeds within the peer timeout, they come back only with a new announcement.

## ADR-056: Keepalive Pings Follow What the Peer Sends (`keepalive-one-way`)

- **Context**: An encrypted TCP link sent its idle ping only when nothing was sent **or** received for 60 s, but closed when nothing was **received** for 120 s. If one side kept sending at least once a minute and the other had nothing to say, no ping went out, nobody answered, and a healthy link was closed with `KEEPALIVE_TIMEOUT` and redialled. Found by reading the code while porting to iOS (ADR-055); reproduced on Android's `TcpLinkManager.kt` and the hub's `linkManager.ts` by tests with a short idle time.
- **Decision**:
  - A ping goes out when nothing was heard from the peer for 60 s and no ping was sent in that time. What this side sends no longer counts, because it says nothing about the peer. This amends point 2 of ADR-024. The iPhone link manager already works this way, so the second difference listed in ADR-055 is gone.
  - The close rule is unchanged: 120 s without hearing the peer. A dead peer gets one ping before that.
  - **Cost**: an idle link still has one exchange of 48 B per 60 s. A link with one-way traffic now has the same exchange on top. The wire format is unchanged, so old and new versions work together; the side that sends needs the fix.
- **Tests**: on both sides, a link with messages in one direction only stays up for five idle periods (before: closed); a peer that never answers gets exactly one ping while messages are being sent, then `KEEPALIVE_TIMEOUT` (before: no ping); an idle link is pinged at most once per idle period (same before and after). Kotlin 152/152, jest 386/386, tsc, lint and prettier clean.
- **Not verified**: nothing was run on a phone, and the hub was not run against one. The tests use idle times of 0.2 to 0.4 s on the PC, not the real 60 s. Battery use with one-way traffic was not measured.

## ADR-057: iPhone Test Builds Without a Mac (`ios-build`, roadmap step 17)

- **Context**: The user has an iPhone and wants to test on it now, before audio exists ("build first"), with a free Apple ID. There is no Mac. ADR-055 kept iOS unwired until every function existed.
- **Decision**:
  - **A GitHub Mac builds the app.** `.github/workflows/ios.yml` runs on `ios-**` branches and by hand: the Swift tests on macOS, then `expo prebuild`, `pod install` and a Release `xcodebuild`, packed as an **unsigned** `.ipa` (kept 14 days). The repository is public, so the minutes are free. The workflow has read access only and holds no secrets; nobody's Apple ID is ever given to it.
  - **Signing happens on the user's PC** with their own Apple ID (Sideloadly, `docs/IOS.md`). A free Apple ID means 7 days per install.
  - **iOS is wired in early**: `expo-module.config.json` lists the iOS module, `app.json` has the Bonjour service and the permission texts. This replaces the ADR-055 rule. Functions still missing on iOS stay listed in `iosBridgeParity.test.ts`, and the same test now calls every wrapper in `engine.ts` against a module that has only the iOS functions: none may throw.
  - The camera plugin now sets the microphone text, because iOS ends an app that asks for the microphone without one. Android still gets no extra permission from that plugin.
  - `scripts/ci/annotate.sh` puts the error lines of a failed step on the run page, readable without signing in.
- **Tests**: On the GitHub Mac (macOS 26): `swift test` passed, so the **CryptoKit** branch now compiles and matches the shared vectors. The app, with the Apple adapters, the Expo module and the podspec, compiled and linked for iPhone against the real SDKs at the first try. jest 384/384 and tsc on the PC.
- **Not verified**:
  - The app has not been started on an iPhone yet; installing it with a free Apple ID has not been tried.
  - Bonjour, the Local Network prompt, links and chat between an iPhone and an Android phone.
  - No sound on iOS: pressing talk there takes the channel but sends nothing until `ios-audio`.
  - The simulator and App Store builds.

## ADR-058: iPhone Voice (`ios-audio`, roadmap step 17)

- **Context**: The iPhone app could take the channel but neither send nor play sound. The Android pipeline (ADR-028 to ADR-033, ADR-047) is the reference.
- **Decision**:
  - **The logic is platform-free Swift** in `WtEngineCore/Audio`: `AudioPipeline` (bursts, skip silence, VOX, cues, statistics), `CaptureChain` and `PlaybackChain` (one burst each way), `SpeakerPump` (keeps three 20 ms blocks queued), `MicFramer` (any microphone rate to 48 kHz) and `CueTones`. The phone sits behind one protocol, `AudioDevice`, which `AppleAudio.swift` implements.
  - **Opus comes from iOS** (`AVAudioConverter`), with the same settings as Android: 16 kHz, mono, 20 ms, 24 kbit/s. No library is added.
  - **RNNoise is the same C code and the same weights** as on Android. The podspec copies them from the Android folder on every `pod install`, so there is one copy in git.
  - **Audio session**: `playAndRecord`, loud speaker, mixes with other apps. Bluetooth is output only, as on Android; the headset microphone would lower all other sound to call quality while online.
  - **Background**: the session and a silent speaker engine stay on while the engine is online, with the `audio` background mode. Apple's PushToTalk framework needs a paid account and their approval. The microphone has an engine of its own and is open only during a talk, or always with VOX.
  - **VOX stays off without the noise model.** Every sound would count as speech and key the channel. Android does not check this.
  - A burst whose speaker is lost (phone call) is given up after 2 s, so VOX and the statistics do not wait for it.
  - The Battery saver switch is hidden on iOS: it controls Android's Wi-Fi lock. It and the battery settings button are listed as `ANDROID_ONLY` in `iosBridgeParity.test.ts`.
- **Tests**: On Windows, `swift test` 130/130; 24 of them are new and run the voice path on simulated sound hardware, two whole phones included. Ten deliberate bugs: eight caught, two harmless. On the GitHub Mac:
  - The app compiles and links for iPhone, with the noise weights and the background mode in the `.ipa`.
  - **Apple's Opus and libopus understand each other.** iOS decodes packets made by libopus (both SILK and CELT; kept as a test). Packets made by Apple's encoder on the Mac were decoded once by hand with libopus in Chromium: right pitch, level and length.
  - jest 384/384 and tsc on the PC.
- **Not verified**: everything that needs a phone.
  - The microphone and the speaker have never been opened by this code. Start delay, loudness and voice quality are unknown.
  - Staying reachable in the background and with the screen locked; battery use while online.
  - Phone calls, headphones going in and out, haptics.
  - RNNoise is compiled into the app, but has not processed a sample on iOS.

## ADR-059: iPhone Files, Alarms, Map and Web Console (`ios-features`, roadmap step 17)

- **Context**: After ADR-058 the iPhone could talk. Files, the black box, map files, man-down, SOS alarms, notifications and the phone's web console were missing.
- **Decision**:
  - **Same split as before**: the behaviour is platform-free Swift in `WtEngineCore`, with the Kotlin code as the model. CoreMotion, notifications, the share sheet and the sockets sit behind small protocols.
  - **Web console**: our own small HTTP server on Network.framework, with the rules of ADR-053 (PIN, guess limit, sessions, same-origin checks, the hub's page). It runs on the engine queue, stays wanted across Wi-Fi changes and engine restarts, and keeps its PIN.
  - **HTTPS**: iOS hands out a TLS identity only from the keychain, so the key and the certificate are stored there, for this device only.
  - **Certificates last 821 days**, also on Android and the laptop hub. Apple's browsers refuse more than 825, and ours covered 826. Saved ones that are too long are made again, so browsers warn once more after the update.
  - **Siren**: played through the engine's own audio session, so the silent switch should not mute it. It needs the engine to be online. Apple's "critical alerts" need their approval.
  - **Maps**: OpenFreeMap allows four requests at a time. MapLibre on iOS has no such limit, so its network session gets a protocol handler that passes requests on four at a time.
  - **Picked files** are copied by the iOS picker first, since only the picker may read them. The copy is deleted after the import. Photos are scaled and rewritten without metadata, as on Android.
  - **Signal strength** needs a paid entitlement. The HUD says "On Wi-Fi" instead.
  - `LATER_ON_IOS` is gone. Two debug checks joined `ANDROID_ONLY`, because the only iPhone build is a release build.
  - CI starts the app in an iPhone simulator and fails if it ends within 45 seconds.
- **Tests**:
  - Windows: `swift test` 151/151, 21 of them new: two phones with a browser made of raw bytes, 400 connections of garbage, recordings, alarms, files. Fifteen deliberate bugs: twelve caught, the other three now have tests.
  - GitHub Mac: photos (turned upright, GPS position gone), MBTiles, the map limit, the console over real sockets with HTTP and WebSocket, and Apple's own check of the certificate.
  - iPhone simulator: the app starts and stays running. The console's HTTPS works with a key from the iOS keychain.
  - Android: Kotlin 157/157. Hub and app: jest 387/387.
- **Not verified**: nothing here has run on an iPhone.
  - Notifications and the "I'm OK" button, the siren with the silent switch on, the movement sensor, man-down with a locked screen.
  - The console while the app is in the background, and from Safari.
  - The share sheet, the pickers, offline maps on the screen, playing recorded talks.

## ADR-060: Last iPhone Differences in the App (`ios-finish`, roadmap step 17)

- **Context**: The iPhone engine is complete (ADR-059), but the screens and settings were written for Android. Reading them against the iOS behaviour of React Native and Expo showed several places that would fail on an iPhone.
- **Decision**:
  - **Keys on a locked phone**: the default keychain class cannot be read while the screen is locked, and the app works in the background. Keys now use "after first unlock, this device only". They stay out of backups.
  - **Deleting the app**: iOS deletes the app's data but keeps the keychain, so a new install is the same member of the same team. We keep that, because a free Apple ID makes reinstalling common, and an admin would lose the team's root key otherwise. Two things follow:
    - The floorSeq counters (ADR-037) moved to the keychain. Without them teammates would take the first talks after a reinstall for old ones and stay silent.
    - Chat already refuses to write until it has synced with a teammate once. The message now says so in plain words.
  - **Pickers**: iOS cannot open a picker while a sheet is still closing. Choosing a photo, a file or a map file now waits for the sheet (`useAfterSheet`).
  - **Keyboard**: Settings and the pin dialog move out of its way, and dragging the chat closes it.
  - **Holding the talk button** stops the page from scrolling, so a moving finger does not end the talk. This is on Android too.
  - **Texts**: what to do when the microphone or the camera is switched off; the reasons iOS shows when it asks; a font for codes that iOS has. The Face ID reason is gone, because nothing uses it.
  - **Plain http** is allowed only on the local network.
  - CI checks the finished app's settings file (`scripts/ci/ios-plist.py`), because a missing reason text ends the app without a warning.
- **Tests**:
  - Windows: `swift test` 152/152; a reinstalled phone is heard, and is not when the counters are put back in the deleted part. jest 393/393.
  - iPhone simulator: the counters survive in the keychain. The app starts.
- **Not verified**: nothing here has run on an iPhone. The scroll, keyboard and Settings changes have not run on an Android phone either.

## ADR-061: First-Time Questions, Field Guides and Headcount (`field-profiles`)

- **Context**: The app looked the same for everyone, and a new user had to find the right switches in Settings. Teams use it in very different places: mines, forests, polar camps, ships, events. Each has its own dangers, jobs and words. `docs/FIELDS.md` has the research.
- **Decision**:
  - **Questions at the first start**: place, job, noise, how to talk, working alone, charging. One question per page, each with the field's usual answer marked. The answers set existing switches (noise filter, hands-free, man-down, battery saver) and choose the guide. They can be skipped and opened again from the guide. Sync and SOS alarms already run while the questions are open.
  - **The job is not a right.** It changes the guide only. Rights still come from the admin's certificate.
  - **Twelve fields as plain data** in `src/core/fields`: actors, checklist, dangers, survival tips, first aid order, quick messages, Wi-Fi limits, colour and icon. Everything is inside the app, so it works without a network. First aid cards name their source.
  - **Guide tab**: Today, First aid, Survive, Notes. It is the sixth tab.
  - **Headcount and site info are chat entries**, like SOS and pins: readable lines plus a marker line (`U+2063 WTFLD1:<roll|end|in|site>:…`). So they are signed, encrypted and synced with no change to the protocol, and an older app shows readable text and the raw marker line.
    - `roll:<id>`, `end:<id>` and `site:<base64url JSON>` count only from an admin or supervisor. Every phone checks that itself. `in:<ok|help>:<roll id or ->` counts from anyone, for themselves only.
    - A roll call ends after 12 hours, or when a newer one starts. Asking for help counts as an answer, and so does starting the roll call.
    - The state is worked out from the last 200 messages of the first channel. Older site info is searched once, up to 2000 messages back.
  - **"Need help" is not an SOS**: it is a chat entry with no siren. The card says so.
  - **SOS light**: the screen flashes Morse with a 300 ms unit. That is under two flashes a second, below the three that can trigger seizures.
  - **Quick messages** only fill the text field, because a sent message cannot be taken back.
  - **Own small database** for the answers (`wifitalkie_prefs.db`), because leaving a team deletes the chat database. If it cannot be read, the app opens without questions.
- **Limits**:
  - The reminder to check in shows only while the app is open. A late person is marked on the others' phones only with their app open too.
  - Times come from each phone's clock.
  - A teammate out of Wi-Fi range shows as "No answer", which is not the same as in danger.
  - The texts are English only, and no medical professional has checked them.
  - A laptop hub is a team member too, so it shows as "No answer" in a headcount.
- **Found on the phones and fixed**: on Android the keyboard covered the lower fields in Guide and Settings, because an edge-to-edge window no longer shrinks. `KeyboardSpace` ends the page above the keyboard.
- **Tests**:
  - jest 430/430: content of all fields, forged and broken markers, headcount, stored answers, the questions and the guide as screens.
  - Galaxy A21s and A16, release build: the questions, a roll call and its answer over Wi-Fi, site info that reached the other phone after it had been offline, a first aid card, quick messages, the SOS light (it opens and stops; its flashing was not measured). `smoke-2phones.ps1` passes (talk both ways, chat). Moving the finger while talking does not end the talk (open from ADR-060); a finger that slides at once still scrolls the page.
- **Not verified**: nothing here has run on an iPhone. The tap-to-call link was not used. No team has used it at work.

## ADR-062: Login Page, and Accounts Made by the Admin (`ios-accounts`)

- **Context**: Joining a team took three codes in both directions. Users asked for a login page, where only the admin can create accounts. There is no server and no internet that could check a login.
- **Decision**:
  - **An account is a login card**: the member's private keys, certificate and room keys, encrypted with the username and password (`docs/CRYPTO.md` 9.5). It is shown as a QR code or sent as text, and works for 7 days.
  - **Only the admin can make one**, and not just because the button is hidden: a certificate needs the team's root key, which only that phone has.
  - **Login page** at the first start: log in with a card, create a team as admin, or look around without a team. First aid is there too. Phones that already have a team never see it.
  - **Admin dashboard**, from Settings and Members: name, username, field, role and password for a new account; who is online, whose card is unused or too old, who needs help. It also lists members who joined with codes. The card and password are shown once and not kept.
  - **The field of the account** starts the first-time questions at the job, and sets the guide even when they are skipped.
  - **"New login card"** is the answer to a new phone, a forgotten password and another role. It removes the old member first, which also changes the room key, and then makes a new one.
  - **"Log out" locks the phone and goes offline.** Messages and keys stay. SOS and first aid work on the locked page. After five wrong passwords every try waits 30 seconds. If the password check cannot be read, the phone opens: a damaged setting must not keep someone from the SOS button.
  - **A login never deletes a team's root key**: the admin's phone refuses login cards.
  - **scrypt runs natively** (Kotlin, Swift), because JavaScript needs 11 to 24 seconds for it on a Galaxy A16 (ADR-013).
  - The three codes stay, behind a link in Settings. The laptop hub joins with them, and they keep the private key on the phone that made it.
- **Drawbacks**, also in `docs/THREAT_MODEL.md`: the admin's phone has seen the member's private key; one card used on two phones clones one member; the time limit is only enforced by the app; after a first login the member can write only after one sync with a teammate.
- **Found on the phones and fixed**:
  - Native events reached the app only while the Channels screen existed. An SOS from the login page would have gone nowhere. `startEngineEvents` now runs for the whole app.
  - On Android 13 and older, a teammate whose app was killed could stop the search for everyone else: Android never answered the request for the vanished phone. It is now given up after 8 seconds, or as soon as the service disappears, and the next request uses a new `NsdManager`.
- **Tests**:
  - jest 468/468. Cards with wrong passwords, changed bytes, mixed keys and bad parameters; the admin's phone; replacing and removing; the lock.
  - Kotlin 161/161 and Swift 156/156: scrypt with the RFC 7914 vectors and one from Node.
  - Galaxy A21s and A16, a separate test copy of the release build: create a team, make an account, log in with a wrong and the right password, link, chat, a supervisor replacing a member, removing, log out, an SOS while logged out, changing the password, looking around. Then the real app over the installed one: both phones kept their team and saw no login page; `smoke-2phones.ps1` passes (talk both ways, chat).
- **Not verified**:
  - Scanning the QR code with a camera. The card was copied as text between the phones.
  - The give-up after 8 seconds: the vanished phone was not in the way again when the fix was tested. The queue has a unit test.
  - Once, right after an update, one phone showed a link and the other did not. Six further tries were fine; the cause is unknown.
  - An iPhone. Screen readers.

## ADR-063: In/Out Board and Field Tools (`ios-field-tools`)

- **Context**: The guide (ADR-061) tells people to use a tag board, a float plan or a trip plan, and to be back before dark. The app could not do any of that. A headcount shows who answers now, not who should have been back an hour ago.
- **Decision**:
  - **One board for all fields**, with the field's own words: "Who is below", "Who is out at sea", "Teams inside". A person says where they go, how many people go with them, and when they will be back. People without a phone are counted too.
  - **Trips are chat entries**, like the roll call: `trip:<id>:<back time>:<base64url JSON [place, people]>`, `back:<id>` from the person, `closed:<id>` from a leader. Signed, encrypted and synced with no protocol change. A person has one open trip. The same id with a new time means more time.
  - **Only the person or a leader can end a trip.** Every phone checks that itself. Coming back counts as a check-in; a leader's word for someone else does not.
  - **The order of one person's entries comes from their number**, not from the clock, because a wrong clock must not bring an old trip back.
  - **Reminders come from the system, not from JavaScript**, whose timers stop in the background. The person gets one at the return time, leaders 10 minutes later. JS sends the whole list on every change; the phone shows each one once and removes it when the trip ends.
    - Android: a timer in the app, exact while the engine is online, and system alarms that still come after the app was closed. An exact alarm needs a permission that this kind of app does not get. So after closing the app a reminder can be 10 minutes late, or up to an hour while the phone sleeps deeply.
    - iOS: planned local notifications.
    - The lock screen does not show names or places.
  - **Open trips are kept** when newer messages push them out of the 200 that are read. Up to 2000 older messages are searched at the start and every 10 minutes, because a late sync adds messages in the middle.
  - **Tools tab** in the guide: lightning distance and the 30 minute wait, daylight with the time to turn round, heat, cold and wind. Pure arithmetic in `src/core/fields/weather.ts`, sources in `docs/FIELDS.md`. Every field has all four, its own first. Buttons instead of a keyboard, for gloves.
- **Limits**:
  - A trip reaches the others only while there is a link. Whoever leaves the Wi-Fi range first is not on the board. The card says so.
  - "Late" means that this phone has not heard "back". The person may be back without Wi-Fi.
  - A late trip starts no SOS and no siren.
  - After a phone restart, Android reminders come only once the app was opened. (Changed by ADR-064.)
  - A trip leaves the board a week after its return time.
  - An older app shows a trip as readable text without the board.
- **Tests**:
  - jest 506/506: forged and broken markers, wrong clocks, messages in another order, late sync, 600 newer messages; the NWS examples; sunrise in Greenwich, Sydney and Tromsø; both screens.
  - Kotlin 164/164 and Swift 157/157: each reminder once, removed when the trip ends.
  - Galaxy A21s, release build: the tools, starting a trip, and the reminder with the app in the background and the screen off. It came within 10 seconds of the time.
  - Galaxy A21s and A16 on one Wi-Fi: a trip shows on both boards, "30 min more" and "I'm up" work, a leader ends a member's late trip with two taps, and the leader's notice disappears with it. Sunrise and sunset with a real position.
  - Galaxy A16 with the app's process gone: the owner of the phone found both the reminder for the own trip and the leader's notice for the trip of the A21s.
  - `smoke-2phones.ps1`: chat passed in all 4 runs. The talk check failed in 3 of them with 14 frames instead of 15. In the last run the log shows that all 20 frames arrived and that the phone dropped 4 to 6 of them to catch up. The room was silent, and this branch changes no audio code.
  - GitHub Mac: the iPhone app compiles and starts in the simulator. The Swift tests did not run there, because GitHub had no Mac free; they ran on Windows.
- **Not verified**:
  - How late the two notices on the A16 came. The laptop that watched the phones was asleep at that time.
  - An iPhone. No team has used it at work.

## ADR-064: Check-In Reminders and "Off Duty" (`ios-checkin-reminders`)

- **Context**: The admin can ask everyone to check in every 30 or 60 minutes (ADR-061). The app asked only while it was open, and nobody was told when a person working alone went quiet. The reminders of ADR-063 already come with the app closed, but Android forgot them when the phone restarted.
- **Decision**:
  - **The clock of a person starts with their last "I'm OK"**, or with "back" from a trip. When the check-in is due, their phone reminds them. 10 minutes later the phones of leaders say "Ravi has not checked in", with the time of the last check-in and the place of an open trip.
  - **"Off duty" stops it** until the next "I'm OK". Without it, everybody would be called late every evening, and people would learn to ignore the notice. It is one more check-in state, `in:off:-`. An older app shows the text "Off duty".
  - Off duty is no answer to a roll call: someone who just left the shift can still be on the site.
  - "Need help" plans nothing. The person is already at the top of the headcount.
  - **A phone that is offline calls nobody late**, because it has not heard the check-ins. JS leaves teammates out of the list then. On Android a list from before the app was closed or the phone restarted is not used for teammates either; the ids start with `team:`. The own reminder always comes.
  - **A notice that was shown is not repeated** when the phone goes offline and online again. Both platforms remember the last 100.
  - **After a restart and after an update Android plans the reminders again** (`BOOT_COMPLETED`, `MY_PACKAGE_REPLACED`). iOS keeps its own.
  - The newest check-in of each person, and a running roll call with its answers, are now kept when newer messages push them out of the 200 that are read. Before, a roll call vanished in a busy chat.
  - `smoke-2phones.ps1` now asks for 15 received and 10 played frames instead of 15 played ones. The player drops frames to catch up, and the old limit failed in a silent room (ADR-063).
- **Limits**:
  - A person who never checked in gets no reminder. They show as late in the headcount.
  - A leader who is online but out of reach of a teammate sees a wrong "has not checked in". The notice says that this can happen.
  - On an iPhone the notice about a teammate can come while the app is suspended and has missed the check-in.
  - A phone plans 32 notices at most. In a larger team with everyone late, some are missing; the headcount shows all.
  - A phone that was restarted plans again only after it was unlocked once.
  - Times come from each phone's clock.
- **Tests**:
  - jest 519/519, Kotlin 166/166, Swift 157/157 on Windows: who is reminded when, off duty, offline, 12 hours, too many people, a busy chat, no repeats.
  - Galaxy A16 with the app updated and not opened: "Time to check in" came 13 seconds after its time. "Off duty" removed the prompt and the planned notice.
  - Galaxy A21s and A16 in the background, connected to power: the reminder on the A21s came 1 second after its time, the leader's notice on the A16 3 seconds after its time. Going offline and online did not repeat it.
  - `smoke-2phones.ps1` passed 3 of 3 times. All 20 frames arrived each time, 14 to 20 were played.
- **Not verified**:
  - A real restart of a phone. Android lists the receiver for it, and the same code ran after an update.
  - Lateness on battery in deep sleep. An iPhone.

## ADR-065: Danger Board and Shift Report (`ios-danger-board`)

- **Context**: The site info has one text about dangers, and only leaders write it (ADR-061). The person who sees loose rock or smells gas could only say so in the chat, where it scrolls away. Whoever goes there two hours later does not know. Shifts also hand over by memory.
- **Decision**:
  - **Anyone can report a danger**: what, where, and "Take care" or "Keep out". Every field has its usual dangers to tap, so gloves are enough for most of it. No place means the whole site.
  - **Dangers are chat entries**, like trips: `danger:<id>:<care|stop>:<base64url JSON [what, place]>` and `safe:<id>`. Signed, encrypted and synced with no protocol change. An older app shows them as text.
  - **Only the reporter or a leader can say that a danger is over.** Every phone checks that itself. A member cannot open a place that a leader has closed, and cannot replace the report of someone else.
  - **The board works together with the trips** (ADR-063). Whoever plans a trip to that place sees the danger before leaving. The board shows who is there now. A person who is out at a "Keep out" place sees it on the talk screen, above everything else in that card.
  - **Places are compared by whole words**, without capitals and punctuation: "Level 3" fits "level 3, north" but not "Level 30".
  - **A danger does not end by itself.** It stays until someone closes it, and shows its age.
  - **Shift report** for leaders: open dangers, dangers that are over, who is still out, the last check-ins, SOS and calls for help, and a note for the next shift, for the last 8, 12 or 24 hours. It is made on the phone from the chat log and is plain text to share or copy. The card says that WifiTalkie does not protect it after that.
- **Limits**:
  - An empty board does not mean that a place is safe. The card says so.
  - A place in another spelling or language is not recognised. The board still shows the danger.
  - A danger raises no siren. In the background it comes as a normal chat notification.
  - A leader's "is over" counts only while that person is a leader in the team. After they get a new login card (ADR-062) or are removed, a danger that they closed for someone else is open again, until a leader closes it once more.
  - After a restart the app looks back 2000 messages. An older open danger is then missing from the board.
  - The report reads the main channel only, and at most about 2000 messages. It says so when that was not enough.
- **Tests**:
  - jest 542/542: forged and broken markers, who may close, order and clocks, places, 2000 newer messages, the report, both screens. No Kotlin or Swift code changed.
  - Galaxy A16, release build, one phone without Wi-Fi: report a danger, see it after a restart of the app, the warning while planning a trip to "shaft_2_east", "There now" on the board, "Keep out" on the talk screen, closing with two taps, the report with a note.
  - Galaxy A21s (member) and A16 (leader) on one Wi-Fi: dangers reach the other phone both ways, also as a notification in the background. The leader sees that the member is there now, the member sees "Keep out" on the talk screen and has no button to close it. Two dangers that the leader closed while the app on the A21s was stopped were gone there about a minute after it went online again.
  - `smoke-2phones.ps1` passed.
- **Not verified**:
  - Sending the report with the share sheet. An iPhone. Use by a real team.

## ADR-066: Site Board on the Web Console (`ios-console-board`)

- **Context**: The headcount, trips, dangers and shift report (ADR-061 to ADR-065) were only on phones. The person at the base sits at a laptop, and that is where someone should notice who is late. The console showed these messages only as chat lines. A laptop hub is also a team member: once the team checks in regularly, every phone called it late, and nobody could answer for it.
- **Decision**:
  - **A Site part on the console**: dangers, who is out, people, site info and the shift report. It is a fourth tab on a narrow screen and a full row below the other parts on a wide one.
  - **A yellow bar** on every tab says what somebody should look at now: who needs help, who is not back, who did not answer the roll call, whose check-in is late. The laptop hub itself is never in it.
  - **The hub reads the same log with the same code** as the phones (`FieldWatcher`), so both show the same.
  - **The person at the browser acts as the serving device**, as in the chat. Anyone with the PIN can warn the team. Roll calls, "Is back", closing the dangers of others and the report need a hub or phone that is an admin or supervisor. The server checks this, and other phones check who wrote it as before.
  - **"I am at the hub, OK" and "Nobody at the hub"** on a laptop hub only. The owner of a phone may be somewhere else than the person at the browser, so nobody can check in or end a trip for them from there.
  - **`/api/field`** (GET the board, POST one action) and the event topic `field`, on the laptop hub, Android and iPhone. The login, same-origin check and size limit are those of the chat.
  - Actions that others notice need a second press. Only the parts that changed are drawn again.
- **Limits**:
  - The bar makes no sound. Somebody has to look at the screen.
  - Times on the board and in the report are in the time zone of the hub, those in the chat in the time zone of the browser.
  - The report button is missing on a hub that is only a member, which is how most hubs join.
  - The limits of ADR-065 (main channel, look-back of 2000 messages, spelling of places) are the same here.
- **Tests**:
  - jest 550/550: what the board shows, who may do what, bad input, the routes, and two hubs over a real TCP link (danger both ways, closing refused for a member, roll call, report). Kotlin 166/166 and Swift 157/157 with the new route.
  - Laptop hub (member) with a Galaxy A21s (member) and an A16 (admin) on one Wi-Fi: "Keep out" from the laptop showed on both phones, in the trip form and on the talk screen of the A21s. A trip from the A21s showed on the laptop with its danger. "Nobody at the hub" made it off duty on the board.
  - The console served by the A16: roll call, a call for help from the A21s in the yellow bar, ending the roll call, closing the trip and the danger, and the report with a note. The danger was gone on the A21s too.
  - `smoke-2phones.ps1` passed.
- **Not verified**:
  - Copy and "Save as file". The console served by an iPhone in a browser. Firefox and Safari. Use by a real team.

## ADR-067: Job Board (`ios-job-board`)

- **Context**: "Bring water to Shaft 2" was only a voice call or a chat line. Nobody saw whether someone was doing it, two people went or nobody did, and the next shift did not hear of it.
- **Decision**:
  - **Anyone can ask for something**: what, where, and "When possible" or "Now". Every field has its usual requests to tap.
  - **"I do it"** puts the name on the job, one tap. "Give it back" takes it off. More than one person may be on a job: two phones that were offline can both say "I do it", and then both names show. No phone has to decide who was first.
  - **A leader can choose a person.** That person sees the job on the talk screen and answers "I do it" or "I cannot". After "I cannot" it is open for everybody. A choice by someone who is not a leader is ignored.
  - **An urgent job that nobody does** is on the talk screen of everybody except the asker and those who are off duty. A roll call, a check-in and a late return come first, so the card stays small.
  - **Closing**: "Done" by the asker, a leader, the chosen person or whoever took it. "Not needed" only by the asker or a leader. Every phone checks this itself.
  - **Jobs are chat entries** like trips and dangers: `job:<id>:<now|later>:<base64url JSON [what, place, peer id or ""]>`, and `take`, `drop`, `done` and `cancel` with the id. Signed, encrypted and synced with no protocol change. An older app shows them as text.
  - **It works together with the danger board** (ADR-065): a job at a "Keep out" place says so in the form, on the board, on the talk screen and on the console.
  - **Shift report**: open jobs with who is on them, and jobs that were done.
  - **Web console**: the same board. The person at the browser can ask and close, but not take a job, because the serving device is not the person. The yellow bar names urgent jobs that nobody does.
- **Limits**:
  - It is for work, not for emergencies. The card says so. A job raises no siren; in the background it comes as a normal chat notification.
  - A job does not end by itself and has no time limit. It shows its age.
  - A leader can choose a laptop hub by mistake. It is a team member, but it cannot answer.
  - Any member can take a job and then say that it is done. The chat log shows who did.
  - The limits of ADR-065 (main channel, look-back of 2000 messages, spelling of places, a leader who is no leader any more) are the same here.
- **Tests**:
  - jest 574/574: forged and broken markers, who may close or choose, giving back with a wrong clock, people who left the team, who is asked on the talk screen, 2000 newer messages, the report, both screens, the console rules, and two hubs over a real TCP link.
  - Console in a browser, wide and at 375 px, with a throwaway team of two hubs on one laptop: ask, choose a person, "I do it" from the other side, closing with two presses, the yellow bar, the "Keep out" warning, the report, a member without the leader buttons, and HTML in a job shown as plain text.
  - Galaxy A16 (admin), release build, with a laptop hub (member) on one Wi-Fi: an urgent job from the phone in the yellow bar of the laptop; one from the laptop on the talk screen of the phone with "Keep out"; "I do it", then the name on the laptop; both jobs still there after a restart of the app; "Done", "Not needed" and the report. While the phone was off duty it did not ask, as intended.
  - No Kotlin or Swift code changed.
- **Not verified**:
  - Two phones with this version. A person chosen by a leader on a real phone ("For you", "I cannot"): only in jest. An iPhone. Use by a real team.

## ADR-068: Clean-up of Photos and Files (`ios-storage`)

- **Context**: Every photo and file that a phone saw stayed on it for good (ADR-044). After months in the field the storage is full. "Replace the account on this phone" also promised to delete the files of the old team, but only its messages went.
- **Decision**:
  - **Files from teammates are deleted after a time**: 7, 30 or 90 days, or never. 90 days is the default. The time counts from when the file came to this phone.
  - **The message stays.** The bubble shows "Tap to download" with the size, and a tap gets the file again from any linked teammate who has it.
  - **Files that this phone sent are never deleted by the clock.** They may be the only copy, and teammates can get theirs back from here. A file that no readable message names stays too, because nobody could bring it back.
  - **Nothing that was deleted comes back by itself.** A phone only fetches the files of messages that are newer than the chosen time and newer than the last "Delete all". Older ones wait for a tap, also when they arrive late.
  - **"Delete all"** asks first, then deletes everything, sent files too. It says that a file no teammate has is gone for good.
  - **Unfinished downloads** go after a day, unless they still run. What an import that was cut off left behind goes at the next start.
  - **A change of team deletes the files** of the old team.
  - **Settings, "Photos and files"**: how many files, how much space, the time to keep them, "Delete all". A shorter time asks first, because it deletes at once.
  - The clean-up runs when the app starts, and with new messages at most every 6 hours. If the settings or a channel cannot be read, it deletes nothing.
  - No protocol change. The native stores of Android and iPhone got `blobList`, `blobRemove` and `blobClear`.
- **Limits**:
  - There is no limit by size. A team that sends very many photos should choose a shorter time.
  - Sent files stay until "Delete all".
  - The time of a message comes from the clock of its author. With a wrong clock a file may wait for a tap, or be fetched once more after it was deleted.
  - "Deleted" means the normal delete of the system. The files were never encrypted at rest (ADR-044).
  - Recordings (ADR-045) and maps (ADR-046) have their own settings. A change of team does not delete them.
- **Tests**:
  - jest 586/586: what is deleted and what stays, the whole log and not only its newest page, a channel or settings that cannot be read, late messages, "Delete all", a running download that is deleted, and the same file fetched again.
  - Kotlin 168/168 and Swift 158/158 (on Windows) with the new calls of the stores.
  - Galaxy A16, a separate copy of the release build with its own data (made debuggable, to see and age its files), with a laptop teammate on one Wi-Fi: a photo in a message from 100 days ago waited for a tap and came with it. After the files were aged and the app restarted, the teammate's old photo and an unfinished download were gone, and the file this phone had sent was still there. "30 days" asked first and deleted a photo aged to 67 days. After "Delete all" nothing came back by itself, one tapped photo did, and a new photo came without a tap. After "Replace the account" no file of the old team was left.
  - The normal build was then installed over the older version on the A16: its 4 files were still there.
- **Not verified**:
  - An iPhone: the Swift store ran only in tests on Windows, the calls from the app never.
  - Two phones with this version. A phone with thousands of messages: how long the look through the log takes. Files that got old by real time.

## ADR-069: Photos and Files on the Web Console (`ios-console-photos`)

- **Context**: The web console showed a photo as one line of text ("Photo (240 KB)"). The person at the laptop, who often runs the site, could neither see nor send one. The laptop hub did not keep files at all, so a bridged site got the message of a photo but never the photo (ADR-050).
- **Decision**:
  - **The laptop hub is a full member for files.** `FileStore` is the Node twin of the phones' store: `<hash>`, `<hash>.part`, checked by SHA-256, names checked. The app's own `FileTransferService`, `FileWatcher` and `FileStorage` run on it unchanged. So the hub also hands files to teammates who were apart from the sender, and to a bridged site.
  - **The clean-up of ADR-068 counts for the hub too**: 90 days, or `--keep-files 7|30|90|0`.
  - **Chat**: photos are shown, a click makes one large. Other files are links to save. A file that is not on the serving device says so, with "Get it" or "Try again". The size and the author come from the signed message, not from the browser.
  - **Sending**: paperclip, drop, or paste. The browser makes a photo at most 1600 px and a new JPEG, as the phones do, which drops EXIF and with it the place. Anything else goes unchanged, and the page says "sent unchanged".
  - **API**, the same on the laptop, Android and iPhone: `GET /api/file?hash=`, `POST /api/file` (the bytes as body, `X-File-Meta` = base64url JSON with channel, kind, name, type, size in pixels and caption), `POST /api/file/get`. On a phone the bytes go straight between the browser and the native store. JS only sends the message.
  - **A teammate's file never runs in the console.** Only JPEG, PNG, GIF and WebP, recognised by their first bytes, are shown. Everything else is `application/octet-stream` and `attachment`. Every file has `default-src 'none'; sandbox` and `nosniff`.
  - **Uploads need the login first.** The 10 MB limit counts only for this route, and only after the PIN session and the same-origin check. For all others it stays 16 KB.
  - Consoles are told when a file starts, waits or arrives, not for every part of it. Photos that are on the page are not loaded again with each new message.
  - `hub/tsconfig.json` has `erasableSyntaxOnly`: Node runs the TypeScript as it is, and one shared file used syntax that jest accepts and Node does not. The hub did not start.
- **Limits**:
  - The hub's files are not encrypted on the laptop, like its chat.
  - A picture that the browser cannot read (HEIC in most browsers) goes as a file, with the place stored in it.
  - Everyone with the PIN can save every file of the channels.
  - One file per message. No upload progress.
- **Tests**:
  - jest 600/600: the store, uploads and what is refused, login and same-origin, a page from a teammate that is only saved, a photo from the browser over a real link to another hub, and a photo that crosses the bridge between two sites.
  - Kotlin 170/170 and Swift 159/159 (on Windows): files in both directions, limits, refusals; on Kotlin also an upload that breaks off.
  - Laptop hub and Galaxy A21s on one Wi-Fi, with a browser on the laptop: a 3000 px photo with an EXIF block arrived on the phone at 1600 px without it; a 5 MB file waited for a tap and came; 11 MB was refused. Two files deleted from the hub's folder came back from the phone after a restart.
  - Console served by the A21s, opened on the laptop through adb (USB): a photo with a Tamil caption and a 10 MB file went up, the file came back the same byte for byte, and "Get it" on the laptop hub fetched it from the phone over Wi-Fi in 23 seconds.
- **Not verified**:
  - An iPhone: the Swift server ran only in tests. Its new code around the store has not run at all.
  - The phone's console over Wi-Fi with files, over HTTPS, or on a slow network. Firefox and Safari.
  - The file dialog of the paperclip by hand: the test put the file into the field, dropped and pasted it by script.

## ADR-070: Casualty Card (`ios-casualty`)

- **Context**: When someone is hurt, the team sees an SOS or a call for help. What happened, when, how the person was ten minutes ago and what was done stayed in the head of one first aider. The ambulance crew asks exactly this, and the next helper does not know it.
- **Decision**:
  - **A card for a hurt person**: what happened, when, where, what is hurt, and "Man, about 40". The form asks for no name, because the whole team can read it and a written handover should hold nothing that identifies the person (docs/FIELDS.md).
  - **Checks**: reaction (awake and clear, newly confused, voice only, pain only, no reaction), breathing, what you see, what you did. Every check has its time and the name of who made it. Anyone in the team can add one.
  - **Nothing is changed later.** The first card counts, and a check is added, never edited.
  - **"Check again"** after 15 minutes without a check. The card says that children, older people and bad injuries need it sooner.
  - **First aid**: "Not breathing" names the CPR card, "no reaction, breathing normally" the recovery position.
  - **Handover**: one tap makes the text for the ambulance crew in the ATMIST order. What nobody wrote down says "not written down".
  - **Closing**: "Ambulance has them" or "No more help needed", two taps, by the writer, anyone who made a check, or a leader. Every phone checks this itself.
  - **Where**: Guide → First aid. While a card is open also on top of Today. A badly hurt person is named on the talk screen of everybody.
  - **Cards are chat entries** like jobs: `hurt:<id>:<seconds>:<base64url JSON>`, `check:<id>:<base64url JSON>`, `handed:<id>` and `well:<id>`. Signed, encrypted and synced with no protocol change. An older app shows them as text.
  - **Web console**: open cards with their state and the handover text, first in the yellow bar. The laptop can close a card if its hub leads the team, but not write one: the card belongs to the person who is there.
  - **Shift report**: what happened, where and how it ended, without the details of the person.
  - The Mac check of the console's HTTPS (`scripts/ci/console-check`) did not compile since ADR-069: the server had new parameters. It is repaired, and now also sends a 3 MB file and gets it back.
- **Limits**:
  - The card calls nobody and raises no alarm. It says so, and names SOS and the emergency number.
  - The whole team can read the card, in the chat for good. There is no private card for first aiders.
  - "Check again" is only on the screen. The phone does not remind anyone when the app is closed.
  - A wrong card cannot be corrected, only closed and written again.
  - The times come from the clock of each phone.
  - The limits of ADR-065 (main channel, look-back of 2000 messages) are the same here.
- **Tests**:
  - jest 617/617: broken markers and values of a newer app, the longest Tamil texts in one entry, who may close, a second card with the same id, checks in the order of time, the order of the board, which first aid card is named, the handover, 2000 newer messages, the report, both screens and the console rules.
  - Galaxy A21s, release build, with a laptop hub on one Wi-Fi and its console in a browser, wide and at 375 px: a card written offline came to the laptop after "Go online", a second check with "Not breathing" was there at once, with the CPR hint on the phone and the handover on both. The card was still there after a restart of the app. "Ambulance has them" took it off both boards.
  - The phone test showed that a closing button moved when it asked "Sure?", so the second tap could hit its neighbour. The two buttons now keep their place.
  - No Kotlin or Swift code of the app changed.
- **Not verified**:
  - Two phones with this version: a check by a second person and closing by a leader only ran in jest. An iPhone.
  - The repaired Mac check: it can only run on GitHub's Mac, after the push.
  - Use by a real first aider. Nobody with medical training has looked at the questions.

## ADR-071: "Everybody Out" Alarm (`ios-evacuate`)

- **Context**: Gas in a mine, a fire in a factory, a storm over a festival: one person knows it first and everybody has to leave. SOS says "I need help", a roll call asks "are you safe?" without a sound, and a chat message is read later. Nothing in the app said "leave now", and nobody could see who is still inside.
- **Decision**:
  - **One call**: why (may be empty) and where to meet, filled in from the site info. It takes a hold of two seconds, like SOS.
  - **Anyone in the team can call it**, like a fire alarm: whoever smells the gas must not look for a leader first. Leaders can end it, and the caller, after a mistake. Every phone checks this itself.
  - **Every phone sounds** on the alarm channel until its person answers "I'm out" or "Need help", stops the sound, or the evacuation ends, ten minutes at most. On Android the system repeats the sound (`FLAG_INSISTENT`). iOS has no such sound, so the alert comes again every 30 seconds, 20 times.
  - **A page over the whole app**, also over the login page, with the reason, the meeting point, the two answers and the emergency number. "Leave first. Answer when you are out." After "Stop the sound" the question stays on the talk screen.
  - **Who is not out yet**, with the place and the number of people from the in/out board. Whoever was off duty is listed last and only counted on the talk screen: probably not there, but nobody knows.
  - **It is a roll call with an alarm**, so the headcount, the answers and older messages work the same way. It goes before a running roll call, and an answer to the roll call does not count as "out". Two calls at the same time are one evacuation: an answer to either counts, and both have to be ended.
  - **The caller is not counted as out**: they may still be inside. Their own phone shows the page without the sound.
  - **Chat entries** as before: `out:<id>:<base64url JSON>` and `outEnd:<id>`. Signed, encrypted and synced with no protocol change. An older app shows the text without an alarm.
  - **Web console**: a red bar with who is missing. "Everybody out" with two presses, "I am out" for the laptop, and "End the evacuation" when its hub leads the team or called it.
  - **Shift report**: listed with SOS and calls for help.
- **Limits**:
  - It reaches only phones that run WifiTalkie online and are in Wi-Fi reach. It does not replace the alarm of the site and calls nobody. The card says so.
  - A phone that was away sounds when it gets the message while the evacuation runs, up to 12 hours after the call. After a restart of the app it sounds again until it is answered.
  - The laptop makes no sound.
  - The list knows only people with a phone in the team. Visitors are only in the number of a trip.
  - "I'm out" is what a person says. The app cannot check it.
  - Anyone in the team can raise a false alarm. The name of the caller is on every screen.
  - The limits of ADR-065 (main channel, look-back of 2000 messages) are the same here.
- **Tests**:
  - jest 637/637: broken markers, who may call and end it, a call from someone who left the team, a running roll call, two calls at once, an old "I'm OK", where the missing went, one sound per evacuation, 2000 newer messages, no second chat notification, the screens and the console. Kotlin 170/170. Swift 159/159 on Windows, with the repeated alert.
  - Galaxy A21s and A16, release build, with a laptop hub on one Wi-Fi. With the app in the background the A16 had the alarm within four seconds, as a repeating notification on the alarm channel. "I'm out", "Stop the sound" and the end of the evacuation took it away. A tap or a short hold sends nothing. A leader ended the call of a member. A phone that restarted showed the page again. A phone that came online after the end stayed quiet.
  - The alarm while the A21s was talking: the page came up, the talk stopped when the finger lifted, and the first tap worked.
  - The laptop's console at 1211 and 375 px: the red bar, calling, "I am out", "Need help" from a phone, and ending its own call.
  - The phone test found that the first tap after calling was lost, because the hold button went away under the finger. That tap can be "I'm out". The button now stays until the finger lifts, like the one for SOS.
- **Not verified**:
  - How loud it is: both phones were in silent mode, and only the notification and its settings were read, not heard.
  - An iPhone: the repeated alert, and the page while another sheet is open.
  - The page over the login page, and the stop after ten minutes.
  - During the test the A16 was once found offline after about half an hour in the background, while the laptop slept. The log no longer showed why. An offline phone gets no alarm.
  - A real drill with many phones.

## ADR-072: Online Until You Go Offline (`ios-stay-online`)

- **Context**: In the test of ADR-071 the A16 was found offline without a reason. The system log had it: somebody had cleared the recent apps, and the engine stopped by its own rule from ADR-019 ("`onTaskRemoved` stops the service"). That rule is older than SOS and the alarms. Clearing the recent apps is a habit, and nobody expects to be out of reach for an SOS afterwards.
- **Decision**:
  - **Swiping the app away on Android does not stop the engine.** Talk, chat, SOS and alarms go on. "Go offline" in the app or on the notification stops it. This replaces decisions 1 and 2 of ADR-019. Room keys still stay out of native storage (ADR-022).
  - **The microphone closes at the swipe.** A held talk button is released, because no finger can release it any more. Hands-free talk is paused until the app is opened again, and the notification says so. A web console that talks for this phone goes on.
  - **The notification says what it means**: "WifiTalkie is online", with the button "Go offline" instead of "Stop".
  - **The services in JavaScript start once per process** and are not stopped with the screen. The next screen finds them running.
  - **An offline warning.** When the system ended the app, or the phone restarted, a notification says "WifiTalkie is offline" and what to do. Android lets an app open the microphone only from the screen, so it cannot go online again by itself. The engine keeps an alarm five minutes ahead and moves it every two minutes. It only comes when the engine is dead. `START_STICKY` alone was not enough: after a crash, Android 16 on the A16 did not start the service again and left "WifiTalkie is online" on the screen.
  - **The wake lock is renewed while online.** It had a timeout of four hours and nothing renewed it, so after that a phone could sleep with the engine on.
- **Limits**:
  - "Force stop" in the settings of the phone also deletes the alarm, so there is no warning. Some makers do the same when the app is swiped away or to save battery.
  - The warning comes five to nine minutes after the app died, because Android may delay such an alarm, and later when the phone sleeps deeply.
  - It costs battery to stay online. That was so before, but a swipe no longer ends it.
  - On an iPhone swiping the app away still ends it, and nothing says so.
- **Tests**:
  - jest 637/637, Kotlin 170/170. The new Kotlin code has no unit tests: it is Android services, alarms and notifications, so it was tested on phones.
  - Galaxy A16 (Android 16) and A21s, release build, one Wi-Fi. The app was removed from the recent apps with the system's own command, not with a finger. After that the A16 kept its process and its link, played the voice of the A21s, showed its SOS and a check-in reminder. Opening the app again showed it online.
  - Closing the app while the talk button was held: the A16 stopped talking at once, with the finger still down, and the A21s saw the channel free.
  - Hands-free: Android's log shows the microphone stopped at the swipe and started again when the app was opened.
  - A forced crash with the app closed: with `START_STICKY` alone "WifiTalkie is online" was still there eight minutes later. With the alarm the warning came after eight minutes and the wrong notification was gone. An update of the app showed the warning too.
  - "Go offline" in the app deleted the alarm and gave no warning.
- **Not verified**:
  - The button on the notification was not pressed; only its new name was read. Its code did not change.
  - The wake lock after more than four hours, a restart of the phone, deep sleep, and a real end by the system for lack of memory.
  - Phones of other makers, and an iPhone.
- **Found, not fixed here**: a phone that accepts a link before it discovers the other phone shows "0 linked", although talk and SOS work. `PeerTable` drops the mark for a phone that it does not know yet. This is older than this change (fixed by ADR-073).

## ADR-073: Links That Come Before Discovery (`ios-linked-count`)

- **Context**: The phone with the lower id dials. When both phones came online together, the other one often accepted the link before its own discovery had found the caller. `PeerTable` knew no such phone and dropped the marks "authenticated" and "link open". The screen showed "0 linked" for as long as the link lasted, although talk and SOS worked. It could also cost more than a wrong number: only an open link keeps a phone in the table when discovery loses it (ENGINE_NET), so after 30 seconds without voice it could be dropped, and voice goes only to phones in the table.
- **Decision**: `PeerTable` keeps the two marks for a phone that it does not know yet and gives them to the entry when discovery adds it. A link that closes earlier takes its mark back, a network change clears all, and each list holds at most as many as the table (64). The same in Kotlin and Swift. The laptop hub reads its links directly and never had this.
- **Not changed**: addresses still come only from discovery (ADR-024), and a phone that discovery never finds is still not in the list.
- **Tests**:
  - A new test in Kotlin (171/171) and Swift (160/160 on Windows): marks before discovery, a link closed before it, and a network change.
  - Galaxy A21s and A16, release build, both apps started fresh and the A21s online first. Before: "0 linked" on the A21s three times out of three. After: "1 linked" three times out of three. It went to 0 when the A16 went offline and back to 1 afterwards.
- **Not verified**: an iPhone, more than two phones, and the loss of voice described above. That one comes from reading the code and was not seen.

## ADR-074: Supplies Board (`ios-supplies`)

- **Context**: Water, lamps, fuel and first aid material run out without anybody saying so, and the next group finds the empty box. The job board can ask for something, but nobody saw what was there in the first place.
- **Decision**: a list of supplies for the whole team in Guide → Today and on the web console.
  - **An item is what, where, how much, and "Enough", "Low" or "Nothing left".** The amount is free text ("20 l", "3 boxes"), so the app does not count or add. Empty items come first, then low ones.
  - **Anyone in the team can add, change or remove an item**, also a hub's console. Whoever takes the last bottle must be able to say so. The row shows who said it last, and when.
  - **"Ask for more"** puts the job "Bring more: Water" with its place on the job board (ADR-067), urgent when nothing is left. The row then shows who is on it, and nobody can ask a second time while that job is open.
  - **It never rings.** The yellow bar of the console names what has run out, and the shift report lists what is low or empty.
  - **On the wire** it is one more chat entry with a readable text, `stock`. Each entry holds the whole item and the newest wins on every phone in the same way. It also names the order of the entry it replaces, so a change counts as newer although the clock of the other phone was ahead. The same name at the same place becomes the same item, not a second one.
- **Limits**:
  - The board shows what people wrote, not what is in the box. The card says so.
  - Two people who change one item while they cannot reach each other: one of the changes wins, and nothing says so.
  - Two phones that write down the same new thing before they hear of each other make two items.
  - No expiry dates. An amount in the text can name one.
  - A phone with an older version shows only the chat text.
  - The limits of ADR-065 (main channel, look-back of 2000 messages) are the same here.
- **Tests**:
  - jest 654/654: broken markers, long Tamil texts, the newest word in any order of arrival, a clock that was ahead, taking an item off, the same thing written down twice, newer messages that push an item out of the first 200, asking for more only once, the shift report, the screen, the console, and two hubs that change one item.
  - Galaxy A21s and A16, release build, with a laptop hub on one Wi-Fi. An item was written down on the laptop and on the A16, and changed on the A21s. "Ask for more" from the laptop was on both talk screens as an urgent job, and the row named who took it. The A16 was offline during two changes and had both after it came back. Items were taken off on the A16 and on the laptop with two presses.
  - The laptop's console at 1211 and 375 px, with markup in a name shown as text.
  - The phone test found that "Update" opened its form below the whole list, out of sight. It now opens below its item.
- **Not verified**:
  - An iPhone, and the web console of a phone. The phone build holds the same page files as the laptop.
  - A long list on a phone, and a real store with many people.

## ADR-075: Sharing Recordings (`ios-recording-export`)

- **Context**: After an incident the blackbox (ADR-045) held what was said, but only the phone that recorded it could play it. A safety officer or the police cannot take that phone away for a week, and after seven days the recordings are gone.
- **Decision**: Settings → Blackbox → Recordings → **Share…**
  - **Choose some or all, get one file.** The recordings go into it oldest first, with half a second of silence between two. One file is easier to pass on than thirty, and it can be played like a conversation. At most 200 recordings at once.
  - **Ogg Opus (`.ogg`).** The recorded packets are put into the file as they are, so nothing is lost and a file of an hour takes no time to encode. Lost packets are silence, as in the app.
  - **Who and when.** Every recording is a chapter in the file: "2026-12-26 14:05:12 Ravi, Ch 1". The user of the phone appears by name, not as "You". The name of the file has the day and the time of the first one.
  - **The system's share sheet sends it.** The app itself sends it to nobody. Before that the screen says that whoever gets the file can listen to it, and to ask the people in it if the rules say so.
  - **The copy** made for sharing lies in the app's cache, readable only for the app that the user picks. It goes with the next share, with "Delete all" and with the storage clean-up (ADR-068).
  - The same writer in Kotlin and Swift.
- **Limits**:
  - The file is not encrypted and not signed. It does not prove that nobody changed it.
  - Times come from the clock of the phone that recorded. Two talks at the same time on two channels follow each other in the file.
  - Not every player shows chapters, and some do not open Ogg Opus.
  - Only what this phone recorded. Recordings of several phones are not joined.
  - Long pauses while somebody holds the talk button are never sent (ADR-047), so they are missing in the recording and in the file. A talk can be shorter there than its length in the list.
- **Tests**:
  - Kotlin 176/176, Swift 164/164 on Windows, jest 657/657. Both writers give the same bytes as a third one in Python, for loss, a broken packet, long packets, full pages and a Tamil name.
  - A file of the Python writer with real Opus packets of two tones, made and opened in Chrome: both tones, silence for ten lost packets, the half second between, and the right length.
  - Galaxy A21s and A16, release build: three talks between them. All three and a single one went to the system's share sheet under the right file name. Playing in the app, "Delete all" and leaving the choice worked.
- **Not verified**:
  - A file from a phone was not opened in another app: the test stopped at the share sheet and sent nothing.
  - An iPhone: its writer ran only in tests, its share sheet and the call from the app never.
  - Which players show the chapters. Hundreds of recordings at once.
