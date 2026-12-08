# WifiTalkie Peer-to-Peer Authenticated Session Channel (v1)

This document defines the authenticated, forward-secret, encrypted session channel (`src/core/session`) used for TCP peer-to-peer traffic (sync, chat, and future file transfers) between two members of the same WifiTalkie team. TypeScript is the reference; Kotlin and Swift must produce identical bytes (see `spec/vectors/session.json`).

All multi-byte integers are **big-endian**. Layouts have no implicit padding. Every decoder returns a typed Result and **never throws** on untrusted bytes. Time (`nowSec`) and randomness (`RandomSource`) are injected; the core module has no sockets, no timers, and no storage.

---

## 1. Placement & Architecture Boundary

- **What uses this channel**: Peer-to-peer **TCP** traffic — delta sync (`src/core/sync`), live chat delivery, and future bulk/file transfers.
- **What does NOT use this channel**: **UDP** voice (`VOICE`) and floor-control (`FLOOR`) datagrams keep the low-latency room-key AES-256-GCM envelope defined in [CRYPTO.md](CRYPTO.md) and do **not** run over this session channel.
- **JS vs. native engine split**:
  - The **handshake** runs in JS/TS (`src/core/session`) because long-term member identity keys (`signingPrivateKey`, `ownCert`) live in JS/SecureStore (ADR-012).
  - The derived bidirectional session keys (`kI2R`, `kR2I`) are **plain 32-byte `Uint8Array` values**, exposed once the handshake completes so a native engine (`modules/wt-engine`) can later take over the AES-256-GCM record layer for high-throughput bulk transfers without exposing long-term identity keys to native code.

---

## 2. Shared 6-Byte Frame Envelope

Session frames reuse the same 6-byte big-endian envelope as [LOG_AND_SYNC.md](LOG_AND_SYNC.md) (where sync frames use types `1..5`), assigning types `16..19`:

| Offset | Size (bytes) | Field     | Type       | Description                                                |
| -----: | -----------: | --------- | ---------- | ---------------------------------------------------------- |
|    `0` |          `1` | `type`    | `u8`       | `16` = `HS1`, `17` = `HS2`, `18` = `HS3`, `19` = `RECORD`  |
|    `1` |          `1` | `version` | `u8`       | Must be `1`                                                |
|    `2` |          `4` | `length`  | `u32` (BE) | Exact byte length of `body` (`frame.length == 6 + length`) |
|    `6` |     `length` | `body`    | bytes      | Frame-type-specific payload                                |

- **Header size**: `6` bytes (`SESSION_FRAME_HEADER_SIZE = 6`).
- Any truncated frame, length mismatch / trailing bytes, unsupported version (`!= 1`), unknown type, or oversized body is rejected cleanly without throwing.

---

## 3. Handshake (SIGMA-Style, 3 Messages)

The handshake provides mutual authentication via team-root-signed Member Certificates (proof of possession of each peer's Ed25519 signing key) and forward secrecy via fresh per-session X25519 ephemeral keypairs.

### 3.1 HS1 (`type = 16`, Initiator -> Responder)

Fixed body size: **97 bytes** (`1 + 32 + 32 + 32`). Whole wire frame: **103 bytes** (`6 + 97`).

| Offset (in body) | Size (bytes) | Field     | Type        | Description                             |
| ---------------: | -----------: | --------- | ----------- | --------------------------------------- |
|              `0` |          `1` | `version` | `u8`        | Handshake protocol version; must be `1` |
|              `1` |         `32` | `teamId`  | `bytes[32]` | `SHA-256(rootPublicKey)`                |
|             `33` |         `32` | `ephPubI` | `bytes[32]` | Initiator ephemeral X25519 public key   |
|             `65` |         `32` | `nonceI`  | `bytes[32]` | 32 random bytes from `RandomSource`     |

### 3.2 HS2 (`type = 17`, Responder -> Initiator)

Body size: **`130 + certLenR` bytes** (`302..333` bytes for valid v1 certs of `172..203` bytes). Whole wire frame: **`136 + certLenR` bytes** (`308..339` bytes).

| Offset (in body) | Size (bytes) | Field      | Type        | Description                                      |
| ---------------: | -----------: | ---------- | ----------- | ------------------------------------------------ |
|              `0` |         `32` | `ephPubR`  | `bytes[32]` | Responder ephemeral X25519 public key            |
|             `32` |         `32` | `nonceR`   | `bytes[32]` | 32 random bytes from `RandomSource`              |
|             `64` |          `2` | `certLenR` | `u16` (BE)  | Byte length of `certR` (`172..203`)              |
|             `66` |   `certLenR` | `certR`    | bytes       | Exact serialized Member Certificate of responder |
|  `66 + certLenR` |         `64` | `sigR`     | `bytes[64]` | `Ed25519(signingPrivR, "WT1/hs-r" \|\| H2)`      |

- `H2 = SHA-256(hs1Body || hs2Body[0 .. 66 + certLenR - 1])` (i.e., full HS1 body concatenated with HS2 body up to but excluding `sigR`).

### 3.3 HS3 (`type = 18`, Initiator -> Responder)

Body size: **`66 + certLenI` bytes** (`238..269` bytes for valid v1 certs of `172..203` bytes). Whole wire frame: **`72 + certLenI` bytes** (`244..275` bytes).

| Offset (in body) | Size (bytes) | Field      | Type        | Description                                      |
| ---------------: | -----------: | ---------- | ----------- | ------------------------------------------------ |
|              `0` |          `2` | `certLenI` | `u16` (BE)  | Byte length of `certI` (`172..203`)              |
|              `2` |   `certLenI` | `certI`    | bytes       | Exact serialized Member Certificate of initiator |
|   `2 + certLenI` |         `64` | `sigI`     | `bytes[64]` | `Ed25519(signingPrivI, "WT1/hs-i" \|\| H3)`      |

- `H3 = SHA-256(hs1Body || hs2Body || hs3Body[0 .. 2 + certLenI - 1])` (i.e., full HS1 body concatenated with full HS2 body including `sigR` concatenated with HS3 body up to but excluding `sigI`).

### 3.4 Shared Secret & Key Derivation

- `shared = X25519(ephPrivI, ephPubR)` (initiator) / `X25519(ephPrivR, ephPubI)` (responder).
- **Low-order check**: If `shared` is 32 all-zero bytes (low-order Curve25519 public key), the handshake **MUST abort immediately** (`LOW_ORDER_KEY`).
- **Session key derivation**:
  ```text
  keys = HKDF-SHA256(ikm = shared, salt = H3, info = "WT1/hs-keys", length = 64)
  kI2R = keys[0..31]   (32 bytes: initiator -> responder)
  kR2I = keys[32..63]  (32 bytes: responder -> initiator)
  ```
- Initiator seals with `kI2R` and opens with `kR2I`; responder seals with `kR2I` and opens with `kI2R`.
- Ephemeral private keys (`ephPrivI`, `ephPrivR`) and `shared` are **zeroized** (`.fill(0)`) as soon as they are no longer needed (and on any abort).
  - **JS memory limitation**: JavaScript / Hermes does not guarantee that garbage-collected intermediate buffers, typed-array copies inside third-party JS math, or JIT/GC-relocated heap pages are scrubbed before reuse. `.fill(0)` is best-effort defense-in-depth.

### 3.5 Verification Rules (Both Sides)

Every peer certificate is verified through `MemberDirectory.addCert(certBytes, nowSec)` so previously verified certs hit the directory's `certHash` cache and are **not** verified twice:

1. **Deadline check**: If `deadlineSec !== undefined && clock.nowSec() >= deadlineSec` -> abort `TIMED_OUT` (timeouts and socket closing belong to the caller; the handshake exposes `deadlineSec` and `isExpired(nowSec?)`).
2. **`teamId` check**: `HS1.teamId` (responder) and peer cert `teamId` (both sides) must equal our pinned `teamId` (`TEAM_MISMATCH`). Checked **before** any X25519/Ed25519 work on HS1.
3. **Cert validation & revocation**: `directory.addCert(peerCertBytes, clock.nowSec())` checks structural validity, `teamId`, revocation list (`REVOKED`), root Ed25519 signature (`BAD_CERT`), staleness (`STALE_CERT`), and expiration (`notAfter !== 0 && nowSec >= notAfter` -> `EXPIRED`; v1 issues `notAfter = 0`, but non-zero `notAfter` is strictly enforced).
4. **Peer identity binding**: `peerId = SHA-256(cert.signingPub)` (derived by `decodeCert`):
   - Reject if `peerId == ownPeerId` (`SELF_CONNECTION`).
   - If caller supplied `expectedPeerId` (e.g. from peer discovery), reject on mismatch (`PEER_MISMATCH`).
5. **Transcript signature**: Verify `sigR` (`"WT1/hs-r" || H2`) or `sigI` (`"WT1/hs-i" || H3`) against `cert.signingPub` (`BAD_SIGNATURE`).
6. **Responder resource hygiene**: One in-flight handshake per `Handshake` object; allocates no large buffers before HS3 is verified.

### 3.6 State Machine

```mermaid
stateDiagram-v2
  [*] --> INIT
  INIT --> AWAIT_HS2 : Initiator.start() / emit HS1
  INIT --> AWAIT_HS1 : Responder.start() / emit []
  AWAIT_HS1 --> AWAIT_HS3 : receive(HS1) ok / emit HS2
  AWAIT_HS2 --> COMPLETE : receive(HS2) ok / emit HS3, derive keys
  AWAIT_HS3 --> COMPLETE : receive(HS3) ok / derive keys
  AWAIT_HS1 --> ABORTED : bad frame / teamId / low-order / timeout
  AWAIT_HS2 --> ABORTED : bad frame / cert / sig / peer / low-order / timeout
  AWAIT_HS3 --> ABORTED : bad frame / cert / sig / peer / timeout
```

| Role      | Current Phase | Input                    | Action / Output                                                           | Next Phase  |
| --------- | ------------- | ------------------------ | ------------------------------------------------------------------------- | ----------- |
| Initiator | `INIT`        | `start()`                | Generate `ephI`, `nonceI`; emit `[HS1]`                                   | `AWAIT_HS2` |
| Initiator | `AWAIT_HS2`   | `receive(HS2)`           | Verify `certR`, `sigR`, X25519; emit `[HS3]`; derive keys; zeroize        | `COMPLETE`  |
| Responder | `INIT`        | `start()`                | No-op; emit `[]`                                                          | `AWAIT_HS1` |
| Responder | `AWAIT_HS1`   | `receive(HS1)`           | Check `teamId`, generate `ephR`/`nonceR`, X25519, sign `H2`; emit `[HS2]` | `AWAIT_HS3` |
| Responder | `AWAIT_HS3`   | `receive(HS3)`           | Verify `certI`, `sigI`; derive keys; zeroize; emit `[]`                   | `COMPLETE`  |
| Either    | Any           | Invalid / late / expired | Zeroize ephemeral secrets; emit `ABORTED` event                           | `ABORTED`   |

---

## 4. Record Layer (`RECORD`, `type = 19`)

Once the handshake reaches `COMPLETE`, all application messages (such as 64 KiB sync frames) are framed, fragmented, and authenticated/encrypted by `SecureChannel`.

### 4.1 Wire Layout & Size Math

A single `SyncSession` frame can be up to **65,536 bytes**, which exceeds the per-record chunk cap (`16,384` bytes). `SecureChannel.seal(message)` therefore splits messages of `0..65,536` bytes into **1 to 4** `RECORD` frames (`0` bytes -> 1 final record with empty chunk).

**Wire `RECORD` frame (`type = 19`)**:

|         Offset |   Size (bytes) | Field        | Type        | Description                                         |
| -------------: | -------------: | ------------ | ----------- | --------------------------------------------------- |
|            `0` |            `1` | `type`       | `u8`        | `19` (`RECORD`)                                     |
|            `1` |            `1` | `version`    | `u8`        | Must be `1`                                         |
|            `2` |            `4` | `length`     | `u32` (BE)  | `body` length: `17 .. 16,401` (`1 + chunkLen + 16`) |
|            `6` | `1 + chunkLen` | `ciphertext` | bytes       | AES-256-GCM ciphertext of `plaintext`               |
| `7 + chunkLen` |           `16` | `tag`        | `bytes[16]` | AES-256-GCM 128-bit authentication tag              |

**Decrypted `plaintext` layout**:

| Offset (in plaintext) | Size (bytes) | Field   | Type  | Description                                       |
| --------------------: | -----------: | ------- | ----- | ------------------------------------------------- |
|                   `0` |          `1` | `flag`  | `u8`  | `0` = final fragment, `1` = more fragments follow |
|                   `1` |  `0..16,384` | `chunk` | bytes | Fragment payload bytes                            |

**Exact size math**:

- `SESSION_FRAME_HEADER_SIZE` = `6` bytes (`type u8 + version u8 + length u32`)
- `RECORD_FLAG_SIZE` = `1` byte
- `MAX_RECORD_CHUNK` = `16,384` bytes (`16 KiB`)
- `AES_GCM_TAG_SIZE` = `16` bytes
- **Minimum RECORD body** (empty final message): `1 + 0 + 16 = 17` bytes -> **whole frame = `6 + 17 = 23` bytes**
- **Maximum RECORD body**: `1 + 16,384 + 16 = 16,401` bytes -> **whole frame = `6 + 16,401 = 16,407` bytes**
- **Maximum application message**: `MAX_SESSION_MESSAGE_SIZE = 65,536` bytes (`4 * 16,384` -> at most **4** records)

### 4.2 AEAD Parameters

- **Cipher**: AES-256-GCM (`key` = 32 bytes: `kI2R` for initiator->responder, `kR2I` for responder->initiator).
- **Nonce (12 bytes)**: `0x00000000 || u64_be(counter)` where `counter` starts at `0` per direction and is strictly `< 2^32` (so the top 4 bytes of the u64 are always `0`, i.e., `8 zero bytes || u32_be(counter)`).
- **AAD (6 bytes)**: Exact 6-byte `RECORD` frame header (`type || version || length`).
- **Counter hard limit (`0xFFFFFFF0`)**:
  - `RECORD_COUNTER_LIMIT = 0xFFFFFFF0` (4,294,967,280 records per direction, matching `MAX_SAFE_SESSION_SEQ` in ADR-011).
  - If sealing a message would use any counter `>= 0xFFFFFFF0` (or if `sendCounter >= 0xFFFFFFF0`), `seal()` **refuses** (`COUNTER_LIMIT`), **closes** the channel, and zeroizes session keys; caller must establish a fresh handshake.
  - On `open()`, if `recvCounter >= 0xFFFFFFF0`, the channel **refuses** (`COUNTER_LIMIT`) and closes.

### 4.3 Ordering, Reassembly, and Fatal Error Semantics

- TCP delivers frames strictly in order. The receiver decrypts every incoming `RECORD` using its exact expected `recvCounter`, incrementing `recvCounter` by `1` only after authentication succeeds.
- Any **reordered**, **duplicated**, **dropped**, or **tampered** record fails AES-256-GCM authentication (`DECRYPT_FAILED`).
- **Fragment validation**:
  - `flag` must be `0` (final) or `1` (more). Any other value is `BAD_FLAG`.
  - A non-final fragment (`flag = 1`) must carry at least 1 byte (`chunk.length >= 1`); an empty `flag = 1` fragment is `BAD_FLAG` (prevents unbounded empty continuation loops).
  - A final fragment (`flag = 0`) following one or more `flag = 1` fragments must carry at least 1 byte; an empty trailing `flag = 0` fragment after `flag = 1` is `BAD_FLAG`.
  - Accumulated reassembly buffer is strictly capped at `65,536` bytes; exceeding it is `REASSEMBLY_OVERFLOW`.
  - `open(frame)` returns `{ ok: true, message: null }` for intermediate `flag = 1` fragments and `{ ok: true, message: Uint8Array }` only when the final `flag = 0` fragment arrives.
- **Fail-closed**: **Every** error on `open()` (`BAD_FRAME`, `DECRYPT_FAILED`, `BAD_FLAG`, `REASSEMBLY_OVERFLOW`, `COUNTER_LIMIT`) is **fatal**: the channel transitions to `closed = true`, clears the reassembly buffer, zeroizes `sendKey` and `recvKey`, and rejects all subsequent `seal()` and `open()` calls with `CHANNEL_CLOSED`.

---

## 5. On-Device Cost Estimate (Galaxy A16, Hermes Release)

Using previously measured pure-JS `@noble/*` timings on a Samsung Galaxy A16 (Hermes release build):

| Operation                          | Unit Cost |                                                                                                                  Initiator |   Responder |
| ---------------------------------- | --------: | -------------------------------------------------------------------------------------------------------------------------: | ----------: |
| `x25519GetPublicKey` + `X25519`    |    ~35 ms |                                                                                                                     ~70 ms |      ~70 ms |
| `verifyCert` (Ed25519, uncached)   |     45 ms |                                                                                                                      45 ms |       45 ms |
| Transcript Ed25519 `verify`        |     44 ms |                                                                                                                      44 ms |       44 ms |
| Transcript Ed25519 `sign`          |     13 ms |                                                                                                                      13 ms |       13 ms |
| SHA-256 / HKDF-SHA256              |   << 1 ms |                                                                                                                     < 2 ms |      < 2 ms |
| **Per-side CPU total**             |           |                                                                                                                **~174 ms** | **~174 ms** |
| **End-to-end handshake wall time** |           | **~250 ms** (partially sequential across HS1 -> HS2 -> HS3; ~205 ms when peer cert is already cached in `MemberDirectory`) |             |

- **Unauthenticated DoS floor**: Because the responder checks `HS1.teamId` **before** generating ephemeral X25519 keys or signing HS2, an attacker who does not know `teamId` triggers ~0 ms of crypto. An attacker who knows `teamId` can force the responder to generate an ephemeral X25519 keypair, compute one X25519 shared secret, and sign HS2 (~85–90 ms CPU per bogus HS1).
