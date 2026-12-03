# WifiTalkie Wire Protocol Specification (v1)

This document defines the language-neutral binary wire protocol (version 1) for WifiTalkie. It is the authoritative contract shared across the TypeScript reference implementation (`src/core/protocol`, `src/core/floor`) and the native engines (Kotlin on Android, Swift on iOS).

---

## 1. Conventions & Constants

- **Byte order**: All multi-byte integers are **big-endian** (network byte order).
- **Encoding**: Fixed binary layouts with no implicit padding or struct alignment.
- **Transport**:
  - **UDP voice & floor control port**: `50005` (placeholder constant)
  - **TCP control / chat / file sync port**: `50015` (placeholder constant)
- **Maximum UDP payload**: `1200` bytes (chosen to avoid IPv4/IPv6 fragmentation over Wi-Fi/hotspot MTUs).

### Protocol Constants

| Constant                   | Value          | Description                                               |
| -------------------------- | -------------- | --------------------------------------------------------- |
| `PROTOCOL_MAGIC`           | `0x57` (`'W'`) | 1-byte protocol identifier                                |
| `PROTOCOL_VERSION`         | `1`            | Wire protocol version                                     |
| `UDP_VOICE_FLOOR_PORT`     | `50005`        | Default UDP port for VOICE and FLOOR datagrams            |
| `TCP_CONTROL_PORT`         | `50015`        | Default TCP port for control/sync/file transfer           |
| `MAX_UDP_PAYLOAD_BYTES`    | `1200`         | Maximum total UDP datagram payload size                   |
| `COMMON_HEADER_SIZE`       | `21`           | Common header byte length                                 |
| `VOICE_HEADER_SIZE`        | `32`           | Total VOICE header bytes before audio payload             |
| `MAX_VOICE_PAYLOAD_BYTES`  | `1168`         | Maximum plaintext v1 VOICE payload (`1200 - 32`)          |
| `MAX_SECURE_VOICE_PAYLOAD` | `1152`         | Maximum `SECURE` v1 VOICE payload (`1200 - 32 - 16`)      |
| `FLOOR_PACKET_SIZE`        | `29`           | Exact byte length of a plaintext v1 FLOOR packet          |
| `SECURE_FLOOR_PACKET_SIZE` | `45`           | Exact byte length of a `SECURE` v1 FLOOR packet (`29+16`) |
| `AEAD_TAG_SIZE`            | `16`           | AES-256-GCM authentication tag size                       |

### Packet Types (`type` u8)

| Value | Name       | Description                                              |
| ----- | ---------- | -------------------------------------------------------- |
| `1`   | `VOICE`    | Opus audio frame packet                                  |
| `2`   | `FLOOR`    | Push-to-talk floor control signaling packet              |
| `3`   | `RESERVED` | Reserved for future packet type (rejected by v1 decoder) |

---

## 2. Peer Identity & Short ID Collision Handling

- Each device holds an Ed25519 identity keypair (crypto key generation & signing are defined in the next milestone).
- **`peerId`**: `SHA-256(ed25519PublicKey)` — 32 bytes.
- **`senderShortId`**: First **8 bytes** (`peerId[0..7]`) carried in every UDP packet header to keep per-packet overhead low.
- **Collision handling**:
  - The authoritative peer table in every room is keyed by the full 32-byte `peerId`, never solely by `senderShortId`.
  - Engines maintain a secondary lookup index `senderShortId -> peerId[]`.
  - If two distinct `peerId` values ever map to the same 8-byte `senderShortId` (probability ~2^-64 per pair), the engine **must log a warning** containing both full `peerId` hashes and disambiguate via source IP/port and/or AEAD verification once encryption is active.

---

## 3. Binary Packet Layouts

### 3.1 Common Header (21 bytes)

Present at byte offset `0` of every UDP packet.

| Offset | Size (bytes) | Field           | Type       | Description                                                                     |
| -----: | -----------: | --------------- | ---------- | ------------------------------------------------------------------------------- |
|    `0` |          `1` | `magic`         | `u8`       | Must be `0x57` (`'W'`)                                                          |
|    `1` |          `1` | `version`       | `u8`       | Must be `1`                                                                     |
|    `2` |          `1` | `type`          | `u8`       | `1` = VOICE, `2` = FLOOR, `3` = reserved                                        |
|    `3` |          `1` | `flags`         | `u8`       | Bit 0 (`0x01`) = `SECURE` (AEAD); bits 1–7 reserved and must be `0` in v1       |
|    `4` |          `8` | `senderShortId` | `bytes[8]` | First 8 bytes of `SHA-256(ed25519PublicKey)`                                    |
|   `12` |          `4` | `roomId`        | `u32` (BE) | Unsigned 32-bit room identifier                                                 |
|   `16` |          `1` | `keyEpoch`      | `u8`       | Room encryption key rotation epoch (`0..255`)                                   |
|   `17` |          `4` | `sessionId`     | `u32` (BE) | Random 32-bit ID generated per engine start (used later for unique AEAD nonces) |

**Computed Common Header size**: `1 + 1 + 1 + 1 + 8 + 4 + 1 + 4 = 21 bytes` (offsets `0..20`).

---

### 3.2 VOICE Packet (`type = 1`, 32-byte header + variable payload)

| Offset | Size (bytes) | Field        | Type                | Description                                                                  |
| -----: | -----------: | ------------ | ------------------- | ---------------------------------------------------------------------------- |
|    `0` |         `21` | `header`     | Common Header       | `type = 1`                                                                   |
|   `21` |          `4` | `seq`        | `u32` (BE)          | Monotonic per-sender audio packet sequence number (wraps modulo 2^32)        |
|   `25` |          `4` | `timestamp`  | `u32` (BE)          | 16 kHz sample clock; increments by `320` per 20 ms frame (wraps modulo 2^32) |
|   `29` |          `1` | `codec`      | `u8`                | `1` = Opus 16 kHz mono 20 ms                                                 |
|   `30` |          `2` | `payloadLen` | `u16` (BE)          | Length of `payload` in bytes (`0..1168` in v1 unencrypted)                   |
|   `32` | `payloadLen` | `payload`    | `bytes[payloadLen]` | Encoded audio frame bytes                                                    |

**Computed VOICE header size (before payload)**: `21 + 4 + 4 + 1 + 2 = 32 bytes` (offsets `0..31`).
**Total VOICE packet size**: `32 + payloadLen` bytes (`32..1200` bytes).

#### Supported Codecs (`codec` u8)

| Value | Name                   | Format                                                          |
| ----- | ---------------------- | --------------------------------------------------------------- |
| `1`   | `OPUS_16KHZ_MONO_20MS` | Opus, 16 kHz sample rate, mono, 20 ms frame (320 samples/frame) |

---

### 3.3 FLOOR Packet (`type = 2`, 29 bytes fixed)

| Offset | Size (bytes) | Field      | Type          | Description                                                                   |
| -----: | -----------: | ---------- | ------------- | ----------------------------------------------------------------------------- |
|    `0` |         `21` | `header`   | Common Header | `type = 2`                                                                    |
|   `21` |          `1` | `action`   | `u8`          | `1` = START, `2` = HEARTBEAT, `3` = STOP                                      |
|   `22` |          `1` | `priority` | `u8`          | `0` = normal, `1` = supervisor, `2` = admin, `3` = emergency                  |
|   `23` |          `2` | `floorSeq` | `u16` (BE)    | Increments per local talk burst (wraps modulo 2^16); stale bursts are ignored |
|   `25` |          `4` | `seq`      | `u32` (BE)    | Per-sender floor control packet counter (wraps modulo 2^32)                   |

**Computed FLOOR packet size**: `21 + 1 + 1 + 2 + 4 = 29 bytes` (offsets `0..28`).

#### Floor Actions (`action` u8)

| Value | Name        | Description                                                     |
| ----- | ----------- | --------------------------------------------------------------- |
| `1`   | `START`     | Claim floor / start talk burst (sent with `repeat: 3` over UDP) |
| `2`   | `HEARTBEAT` | Maintain floor while talking (sent every `heartbeatIntervalMs`) |
| `3`   | `STOP`      | Release floor / end talk burst (sent with `repeat: 3` over UDP) |

#### Floor Priorities (`priority` u8)

| Value | Name         |
| ----- | ------------ |
| `0`   | `NORMAL`     |
| `1`   | `SUPERVISOR` |
| `2`   | `ADMIN`      |
| `3`   | `EMERGENCY`  |

---

## 4. Packet AEAD ("Secure Envelope")

When `flags & 0x01` (`SECURE`) is set on a v1 packet (bits 1–7 must be `0`), AES-256-GCM protects the packet (full derivation details in [CRYPTO.md](CRYPTO.md)):

- **VOICE (`flags = 0x01`)**:
  - **AAD**: Bytes `0..31` (Common Header + VOICE header fields).
  - **Ciphertext**: Bytes `32..(32 + payloadLen - 1)`. `payloadLen` counts ciphertext bytes only (`0..1152`).
  - **Tag**: 16-byte AES-256-GCM tag at `(32 + payloadLen)..(47 + payloadLen)`. Total size = `48 + payloadLen` bytes (`<= 1200`).
- **FLOOR (`flags = 0x01`)**:
  - **AAD**: Bytes `0..28` (Common Header + FLOOR body; empty plaintext).
  - **Tag**: 16-byte AES-256-GCM tag at `29..44`. Total size = `45` bytes fixed.
- **Nonce uniqueness**: Per-tuple HKDF-SHA256 subkey (`"WT1/pkt" || type || roomId || keyEpoch || senderShortId || sessionId`) + 12-byte nonce (`8 zero bytes || seq u32 BE`). Senders must start a new `sessionId` before `seq` reaches `0xFFFFFFF0`.
- **Plaintext rejection**: Receivers drop plaintext packets (`flags = 0x00`) by default unless `allowPlaintext` is explicitly enabled (tests only).

---

## 5. Sequence Number Wraparound Comparison

Sequence numbers (`u32` for `seq` and `timestamp`, `u16` for `floorSeq`) wrap silently at overflow. Comparisons use **RFC 1982 serial number arithmetic**:

- **32-bit unsigned (`isNewer(a, b)`)**:
  - `a` is strictly newer than `b` if and only if `a !== b` and `((a - b) & 0xffffffff) >>> 0 < 0x80000000`.
  - Equal values (`a === b`) return `false`.
  - Exact half-space distance (`0x80000000`) is ambiguous and returns `false`.
- **16-bit unsigned (`isNewerU16(a, b)`)**:
  - `a` is strictly newer than `b` if and only if `a !== b` and `((a - b) & 0xffff) < 0x8000`.

---

## 6. Decoder Validation Rules

Decoders **must never throw** on untrusted or malformed byte arrays. Instead, `decode(bytes)` returns a discriminated result (`{ ok: true, packet }` or `{ ok: false, reason }`).

Reject the packet if **any** of the following checks fail (evaluated in order):

1. **Packet too large**: `bytes.length > 1200` (`PACKET_TOO_LARGE`).
2. **Truncated common header**: `bytes.length < 21` (`TRUNCATED_HEADER`).
3. **Invalid magic**: `bytes[0] !== 0x57` (`INVALID_MAGIC`).
4. **Unsupported version**: `bytes[1] !== 1` (`UNSUPPORTED_VERSION`).
5. **Invalid packet type**: `bytes[2]` is not `1` (`VOICE`) or `2` (`FLOOR`) — including reserved type `3` (`INVALID_TYPE`).
6. **Reserved flags**: `(bytes[3] & 0xfe) !== 0` (`INVALID_FLAGS`). `secure = (bytes[3] & 0x01) !== 0`.
7. **For `VOICE` (`type = 1`)**:
   - `bytes.length < 32` -> `TRUNCATED_VOICE_HEADER`.
   - `codec !== 1` -> `INVALID_CODEC`.
   - `maxPayload = secure ? 1152 : 1168`; `payloadLen > maxPayload` -> `PAYLOAD_TOO_LARGE`.
   - `expectedLen = 32 + payloadLen + (secure ? 16 : 0)`.
   - `bytes.length < expectedLen` -> `TRUNCATED_VOICE_PAYLOAD`.
   - `bytes.length > expectedLen` -> `TRAILING_BYTES`.
8. **For `FLOOR` (`type = 2`)**:
   - `expectedLen = secure ? 45 : 29`.
   - `bytes.length < expectedLen` -> `TRUNCATED_FLOOR_BODY`.
   - `bytes.length > expectedLen` -> `TRAILING_BYTES`.
   - `action` not in `{1, 2, 3}` -> `INVALID_FLOOR_ACTION`.
   - `priority` not in `{0, 1, 2, 3}` -> `INVALID_FLOOR_PRIORITY`.

---

## 7. Floor-Control State Machine Contract

Per-room pure reducer: `reduce(state, event, nowMs) -> { state, effects }`.

- **States**: `IDLE`, `TALKING`, `RECEIVING`.
- **Defaults**:
  - `heartbeatIntervalMs = 500`
  - `watchdogMs = 1500`
  - `contentionWindowMs = 200`
  - `maxTalkMs = 60000`
- **Rules**:
  - **(a)** `PTT_DOWN` in `IDLE` -> `TALKING` immediately (`SEND_FLOOR(START, repeat:3)`, `START_CAPTURE`). While `TALKING`, emit `SEND_FLOOR(HEARTBEAT, repeat:1)` every `heartbeatIntervalMs`. `PTT_UP` -> `STOP_CAPTURE`, `SEND_FLOOR(STOP, repeat:3)`, `EMIT_IDLE`, transition to `IDLE`.
  - **(b)** `PTT_DOWN` in `RECEIVING` -> `EMIT_BUSY { holder }` unless local priority is strictly higher than the current holder's priority, in which case local preempts (`STOP_PLAYBACK`, `SEND_FLOOR(START, repeat:3)`, `START_CAPTURE`, transition to `TALKING`).
  - **(c)** **Contention**: Two `START` claims within `contentionWindowMs` (`nowMs - holder.startedMs <= contentionWindowMs`) resolve deterministically: higher `priority` wins; if equal priority, **lower `senderShortId` (unsigned bytewise lexicographical order)** wins. Applied symmetrically in both `TALKING` and `RECEIVING` so all peers converge to the exact same winner regardless of packet arrival order. If local loses, emit `STOP_CAPTURE`, `EMIT_FLOOR_LOST { winner }`, `START_PLAYBACK { holder: winner }`.
  - **(d)** A strictly higher priority `START` always preempts the current holder even after `contentionWindowMs`.
  - **(e)** An equal-or-lower priority `START` arriving after `contentionWindowMs` while the floor is held is ignored.
  - **(f)** `RX_VOICE` or `RX_FLOOR(HEARTBEAT)` from the current holder refreshes `lastHeardMs`. If received while `IDLE`, adopt the sender as `RECEIVING` (late joiner) and emit `START_PLAYBACK { holder }`.
  - **(g)** In `RECEIVING`, `nowMs - holder.lastHeardMs >= watchdogMs` releases to `IDLE` (`STOP_PLAYBACK`, `EMIT_IDLE`). In `TALKING`, `nowMs - holder.startedMs >= maxTalkMs` forces stop (`STOP_CAPTURE`, `SEND_FLOOR(STOP, repeat:3)`, `EMIT_IDLE`, transition to `IDLE`).
  - **(h)** `RX_FLOOR(STOP)` from the current holder releases to `IDLE` (`STOP_PLAYBACK`, `EMIT_IDLE`). `STOP` from non-holders, packets with a stale `floorSeq`, packets for a different `roomId`, and packets from our own `localShortId` are ignored. Duplicate `START` packets (`repeat: 3`) with the same `floorSeq` from the current holder are idempotent (refresh `lastHeardMs`, emit no duplicate effects).
