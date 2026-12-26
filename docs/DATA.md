# WifiTalkie Local Persistence Schema & Migration Policy (v1)

This document defines the SQLite storage layer (`src/data`) behind the pure-TypeScript core interfaces (`LogStore`, `MemberDirectory`), plus the migration and own-stream safety policies.

**Storage boundary**: SQLite stores ONLY public or signed protocol artifacts (signed chat log entries, stream heads, equivocation conflicts, root-signed member certificates, root-signed revocations, and non-secret metadata flags). **No private keys, Ed25519/X25519 seeds, admin root seeds, room keys, passphrases, or recovery codes are ever written to SQLite**; all secrets remain exclusively in OS-backed `expo-secure-store` (see ADR-012).

---

## 1. Runtime Adapters & BLOB Encoding

- **Interface (`src/data/sql.ts`)**: `SqlDatabase { exec, run, all, transaction, close }` — pure TypeScript with zero `expo-*` or Node imports.
- **Production / device adapter (`src/services/expoSql.ts`)**: wraps `expo-sqlite` (`~58.0.18`) async API (`openDatabaseAsync`, `execAsync`, `prepareAsync`, `closeAsync`, `deleteDatabaseAsync`). This is the **only** file in the codebase that imports `expo-sqlite`. Immediately on every `openExpoSqlDatabase()`, it applies the per-connection durability PRAGMAs (`CONNECTION_PRAGMAS_SQL`: `synchronous = FULL`, `foreign_keys = ON`, `busy_timeout = 5000`). All operations (`exec`, `run`, `all`, `transaction`, `close`) are serialized through a single in-process FIFO async queue on the primary database handle (executing `BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK` directly on that handle) with a bounded LRU cache (`32` max) of prepared `SQLiteStatement`s finalized on eviction and `close()`.
- **Jest adapter (`src/data/testing/nodeSqliteAdapter.ts`)**: wraps Node.js built-in `node:sqlite` (`DatabaseSync`, available in Node v24.13.1 — zero extra npm dependencies) with the same per-connection PRAGMAs on every open and serialized `transaction()` semantics (`BEGIN IMMEDIATE` / `COMMIT` / `ROLLBACK`).
- **BLOB columns**: binary identifiers (`author`, `entry_hash`, `prev_hash`, `head_hash`, `peer_id`, `cert_hash`, `revoked_peer_id`, `hash_a`, `hash_b`) and binary payloads (`payload`, `raw`) are stored natively as `BLOB` and bound directly as `Uint8Array` (normalized to tight non-sliced `ArrayBuffer` views in the adapter). SQLite orders `BLOB` columns by unsigned `memcmp`, matching `compareBytes()` in `src/core/protocol/helpers.ts` byte-for-byte. Verified on-device on Samsung Galaxy A16 (SM-A165F, Hermes + `expo-sqlite@58.0.18`) via the C1 BLOB probe (`len = 0, 1, 32` with `0x00` bytes & subarray offset, and `4096` — all returned `Uint8Array` with byte-exact equality) and in Jest (`node:sqlite`, with non-null 0-length `Uint8Array(new ArrayBuffer(1), 0, 0)` binding for empty BLOBs).

---

## 2. PRAGMAs

Per-connection PRAGMAs (`CONNECTION_PRAGMAS_SQL` in `src/data/migrations.ts`) are applied immediately on **every** database open inside both adapters (`openExpoSqlDatabase` and `openNodeSqlDatabase`), before any query or migration runs (and perform zero disk writes, preserving the `SCHEMA_TOO_NEW` zero-writes invariant):

```sql
PRAGMA synchronous = FULL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;
```

Persistent WAL mode is enabled during `migrateDatabase(db)` (stored in the SQLite file header, so every subsequent reopen automatically opens in WAL mode):

```sql
PRAGMA journal_mode = WAL;
```

- `WAL` enables concurrent readers with atomic writers and fast commits on flash storage.
- `synchronous = FULL` (value `2`) ensures every committed transaction is fsynced to storage before returning. With WAL + `NORMAL`, a sudden power loss can roll back the most recent committed transactions — potentially losing our own latest entry after it was already broadcast to peers and causing the next local send to reuse its `seq` with different content (author equivocation). `OWN_HEAD_UNKNOWN` protects against a lost database file, not a rolled-back tail commit.
- `foreign_keys = ON` enables referential enforcement for future schema versions.
- `busy_timeout = 5000` avoids transient lock errors across connections.

---

## 3. Schema Versioning & Migration Policy

- Schema version is stored in SQLite's built-in header integer **`PRAGMA user_version`**.
- Current schema version: **`CURRENT_SCHEMA_VERSION = 1`**.
- On open, `migrateDatabase(db)` reads `PRAGMA user_version`:
  1. If `version === CURRENT_SCHEMA_VERSION`: no migration needed (`{ ok: true, fromVersion, toVersion }`).
  2. If `version > CURRENT_SCHEMA_VERSION`: **refuse to open and perform ZERO writes**, returning typed error `{ ok: false, reason: 'SCHEMA_TOO_NEW', foundVersion, maxSupportedVersion }`. This prevents an older app binary from corrupting a database upgraded by a newer release.
  3. If `version < 0` or non-integer: return `{ ok: false, reason: 'CORRUPT_SCHEMA_VERSION', foundVersion }` with zero writes.
  4. Otherwise apply each migration `v -> v + 1` in order, each inside a single atomic `transaction()` that sets `PRAGMA user_version = v + 1` before committing.

---

## 4. Tables & Indexes (Schema Version 1)

### `meta`

Key-value store for non-secret persistence metadata (e.g., `own_stream_ok`).

| Column  | Type | Constraints            | Description          |
| ------- | ---- | ---------------------- | -------------------- |
| `key`   | TEXT | `PRIMARY KEY NOT NULL` | Metadata key name    |
| `value` | TEXT | `NOT NULL`             | UTF-8 metadata value |

### `entries`

Signed chat log entries (`docs/LOG_AND_SYNC.md` section 2).

| Column       | Type    | Constraints | Description                                              |
| ------------ | ------- | ----------- | -------------------------------------------------------- |
| `room_id`    | INTEGER | `NOT NULL`  | Room identifier (`u32`)                                  |
| `author`     | BLOB    | `NOT NULL`  | 32-byte `authorPeerId` (`SHA-256(signingPub)`)           |
| `seq`        | INTEGER | `NOT NULL`  | Per-stream sequence number (`u32 >= 1`)                  |
| `entry_hash` | BLOB    | `NOT NULL`  | 32-byte `SHA-256(unsignedBytes)`                         |
| `prev_hash`  | BLOB    | `NOT NULL`  | 32-byte previous `entry_hash` (32 zero bytes if `seq=1`) |
| `claimed_at` | INTEGER | `NOT NULL`  | Author-claimed Unix timestamp (`u32`, display only)      |
| `kind`       | INTEGER | `NOT NULL`  | Entry kind (`1 = CHAT_TEXT`)                             |
| `payload`    | BLOB    | `NOT NULL`  | Raw payload bytes (`1..4096`)                            |
| `raw`        | BLOB    | `NOT NULL`  | Exact wire entry bytes (`144 + payloadLen`)              |

- **Primary Key**: `PRIMARY KEY (room_id, author, seq)` — serves `getEntry`, `getRange`, and contiguous-head advancement via B-tree range scan.
- **Timeline Index**:
  ```sql
  CREATE INDEX idx_entries_timeline
    ON entries (room_id, claimed_at DESC, author DESC, seq DESC);
  ```
  Serves keyset pagination (`WHERE room_id = ? AND (claimed_at, author, seq) < (?, ?, ?) ORDER BY claimed_at DESC, author DESC, seq DESC LIMIT ?`) via direct index seek (`SEARCH entries USING INDEX idx_entries_timeline`).

### `streams`

Materialized per-stream contiguous head and max stored sequence, updated **in the same transaction** as every `entries` insert batch.

| Column      | Type    | Constraints | Description                                                         |
| ----------- | ------- | ----------- | ------------------------------------------------------------------- |
| `room_id`   | INTEGER | `NOT NULL`  | Room identifier (`u32`)                                             |
| `author`    | BLOB    | `NOT NULL`  | 32-byte `authorPeerId`                                              |
| `head`      | INTEGER | `NOT NULL`  | Highest `seq` such that `1..head` are all present (`0` if gap at 1) |
| `head_hash` | BLOB    | `NOT NULL`  | 32-byte `entry_hash` at `head` (32 zero bytes when `head = 0`)      |
| `max_seq`   | INTEGER | `NOT NULL`  | Highest stored `seq` (may exceed `head` when gaps exist)            |

- **Primary Key**: `PRIMARY KEY (room_id, author)`.
- When gap-filling entries are inserted, `SqliteLogStore.putEntries` scans `entries` with `seq > head` inside the same transaction to advance `head` and `head_hash` across all newly contiguous entries.

### `conflicts`

Authenticated author equivocation evidence (first conflict per `(room_id, author, seq)` preserved via `INSERT OR IGNORE`).

| Column    | Type    | Constraints | Description                                    |
| --------- | ------- | ----------- | ---------------------------------------------- |
| `room_id` | INTEGER | `NOT NULL`  | Room identifier (`u32`)                        |
| `author`  | BLOB    | `NOT NULL`  | 32-byte `authorPeerId`                         |
| `seq`     | INTEGER | `NOT NULL`  | Conflicting sequence number (`u32`)            |
| `hash_a`  | BLOB    | `NOT NULL`  | 32-byte `entry_hash` of the first (kept) entry |
| `hash_b`  | BLOB    | `NOT NULL`  | 32-byte `entry_hash` of the conflicting entry  |

- **Primary Key**: `PRIMARY KEY (room_id, author, seq)`.

### `certs`

Persisted root-verified member certificates. Loaded at startup via `MemberDirectory.loadTrusted()` without re-verifying Ed25519 signatures (trust assumption: the SQLite file lives in app-private storage protected by the OS sandbox, Android `allowBackup="false"`, and is only written after signature verification; a compromised device/filesystem is out of scope per `docs/THREAT_MODEL.md`).

| Column      | Type    | Constraints            | Description                                |
| ----------- | ------- | ---------------------- | ------------------------------------------ |
| `peer_id`   | BLOB    | `PRIMARY KEY NOT NULL` | 32-byte `peerId` (`SHA-256(signingPub)`)   |
| `cert_hash` | BLOB    | `NOT NULL`             | 32-byte `SHA-256(raw)`                     |
| `issued_at` | INTEGER | `NOT NULL`             | Certificate `issuedAt` (`u32`)             |
| `raw`       | BLOB    | `NOT NULL`             | Exact serialized MemberCert (`172..203` B) |

### `revocations`

Persisted root-verified revocation records. Loaded before `certs` at startup via `MemberDirectory.loadTrusted()` so revocation always wins.

| Column            | Type    | Constraints            | Description                                 |
| ----------------- | ------- | ---------------------- | ------------------------------------------- |
| `revoked_peer_id` | BLOB    | `PRIMARY KEY NOT NULL` | 32-byte revoked `peerId`                    |
| `rev_seq`         | INTEGER | `NOT NULL`             | Monotonic revocation sequence (`u32`)       |
| `issued_at`       | INTEGER | `NOT NULL`             | Revocation `issuedAt` (`u32`)               |
| `raw`             | BLOB    | `NOT NULL`             | Exact serialized RevocationRecord (`137` B) |

---

## 5. Own-Stream Equivocation Safety (`meta.own_stream_ok`)

- When a device creates a team (`createTeam`) or accepts a welcome bundle (`acceptWelcome`), the device identity and SQLite DB are born together for that team, so `meta['own_stream_ok'] = '1'` is set.
- If a device still holds its team identity in `SecureStore` but the SQLite DB was lost or cleared (e.g., app cache/DB wiped while OS keystore survived), `meta['own_stream_ok']` is absent (`!== '1'`).
- In that state (`OWN_HEAD_UNKNOWN`), `ChatService.sendText` refuses to call `appendLocal` and returns typed error `OWN_HEAD_UNKNOWN`, preventing the device from restarting at `seq = 1` and accidentally equivocating against its own prior history held by peers.
- `own_stream_ok` is restored to `'1'` only after:
  1. One `SyncSession` with a peer completes (`COMPLETE`), recovering the device's own stream head from peers, **or**
  2. The user explicitly invokes the override (`overrideOwnStreamUnknown()`).

---

## 6. On-Device Measurements (DEV Build)

Measured on **Samsung Galaxy A16 (`SM-A165F`, arm64-v8a)** running an **Expo dev-client `__DEV__` build (Hermes)** with `expo-sqlite@58.0.18` (SQLite `3.53.3`, `MAX_VARIABLE_NUMBER=32766`, `journal_mode=wal`, `synchronous=NORMAL`) using temporary databases deleted immediately after each stage (`runChatBenchmarks` in `src/services/chatBenchmarks.ts`). Release-build timings were not measured.

| Metric (Hermes DEV, Galaxy A16)                                 |      Baseline (`sqlite-store`) | Optimized (`sqlite-perf`, NORMAL) | Durable (`sqlite-durability`, FULL) |
| --------------------------------------------------------------- | -----------------------------: | --------------------------------: | ----------------------------------: |
| Uint8Array BLOB roundtrip                                       |                         `PASS` |                            `PASS` |                              `PASS` |
| **6a)** Seed DB build (2,000 Ed25519 signs + inserts)           |                   `68980.5 ms` |                      `43166.6 ms` |                                   — |
| **6a)** Late-join sync total (2,000 entries, 3 authors)         |                   `40108.2 ms` |                   **`3970.1 ms`** |                                   — |
| **6a)** Frames / Entry verifications / Cert verifications       |                  `15 / 11 / 3` |                     `15 / 11 / 3` |                                   — |
| **6a)** Target DB file size                                     |         `968.0 KiB (991232 B)` |            `968.0 KiB (991232 B)` |                                   — |
| **6a)** UI tick delta (`100 ms` interval)                       |      `345` (expected `~401.1`) |           `34` (expected `~39.7`) |                                   — |
| **6b)** 2,000 entries — first / deep (offset 1,000) / 10x avg   | `62.80` / `72.83` / `45.84 ms` |    `68.08` / `35.11` / `45.40 ms` |                                   — |
| **6b)** 20,000 unvalidated inserts (query timing only)          |                    `170673 ms` |                    **`16059 ms`** |                                   — |
| **6b)** 20,000 entries DB size                                  |       `8632.0 KiB (8839168 B)` |          `8632.0 KiB (8839168 B)` |                                   — |
| **6b)** 20,000 entries — first / deep (offset 10,000) / 10x avg | `70.89` / `35.44` / `47.08 ms` |    `59.32` / `33.21` / `44.05 ms` |                                   — |
| **6c)** Single `sendText` (Ed25519 sign + SQLite insert)        |                    `145.28 ms` |                   **`107.84 ms`** |                      **`97.34 ms`** |
| **6c)** 50 sequential sends total (avg/send)                    |      `6054.6 ms` (`121.09 ms`) |      **`4287.2 ms` (`85.74 ms`)** |        **`2860.5 ms` (`57.21 ms`)** |
| Temp DB cleanup (`files/SQLite` verified)                       |                          `YES` |                             `YES` |                               `YES` |

## 7. Screen Settings (`wifitalkie_prefs.db`)

A second small database holds the answers to the first-time questions and today's checklist (ADR-061): one table `prefs(key TEXT PRIMARY KEY, value TEXT NOT NULL)`, values are JSON. It is separate because leaving a team deletes the chat database. It never holds keys, PINs or messages. If it cannot be read, the app starts without the questions.

Login and accounts (ADR-062) added three keys:

| Key                | Value                                                                                                                                                                                                |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `login_entered_v1` | `1` once the login page was passed. Without it, and without a team, the app opens on the login page                                                                                                  |
| `login_locked_v1`  | `1` after "Log out", removed by the right password. If the password check is missing or unreadable, the app opens                                                                                    |
| `accounts_v1`      | Admin's phone only: `{ teamId, accounts: [{ peerIdHex, username, name, field, role, createdAt, expiresAt, seenAt }] }`. No password, key or card. Lost with the phone: a restored admin starts empty |

Clean-up of photos and files (ADR-068) added two keys:

| Key                 | Value                                                                                                                         |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `files.keepDays`    | `7`, `30`, `90` or `0` (always). Without it, 90                                                                               |
| `files.clearedAtMs` | When "Delete all" was used last. Files of messages up to then are fetched only on a tap. Removed when the phone leaves a team |
