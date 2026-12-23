# WifiTalkie Cryptographic & Identity Specification (v1)

This document defines the language-neutral cryptographic primitives, binary layouts, key derivations, packet AEAD envelope, replay protection, and admin backup format for WifiTalkie v1. It is the authoritative contract shared across the TypeScript reference (`src/core/crypto`, `src/core/identity`) and the native engines (Kotlin on Android, Swift on iOS).

All multi-byte integers are **big-endian**. All structures use exact binary layouts with no implicit padding.

---

## 1. Primitives & Rationale

| Purpose                        | Algorithm                           | Parameters                                                         |
| ------------------------------ | ----------------------------------- | ------------------------------------------------------------------ |
| Digital signatures             | **Ed25519** (RFC 8032)              | 32-byte private seed, 32-byte public key, 64-byte signature        |
| Key agreement                  | **X25519** (RFC 7748)               | 32-byte private scalar, 32-byte public key, 32-byte shared secret  |
| Cryptographic hash             | **SHA-256** (FIPS 180-4)            | 32-byte digest                                                     |
| Key derivation                 | **HKDF-SHA256** (RFC 5869)          | Extract-and-expand with domain-separated `info`                    |
| Authenticated encryption       | **AES-256-GCM** (NIST SP 800-38D)   | 32-byte key, 12-byte nonce, 16-byte authentication tag             |
| Passphrase KDF (backup, login) | **scrypt** (RFC 7914) + HKDF-SHA256 | Default `log2N = 15` (`N = 32768`), `r = 8`, `p = 1`, 16-byte salt |

**Why AES-256-GCM**: Both Android (`javax.crypto.Cipher` / BoringSSL) and iOS (`CryptoKit.AES.GCM`) provide native hardware-accelerated AES-GCM implementations. Voice and floor packet AEAD runs inside the native engines on hot audio paths.

### Domain Separation Labels (ASCII)

Every Ed25519 signature and HKDF expansion uses a unique ASCII domain prefix:

| Label                    | Used For                                                              |
| ------------------------ | --------------------------------------------------------------------- |
| `"WT1/cert"`             | Ed25519 signature prefix for Member Certificates                      |
| `"WT1/joinreq"`          | Ed25519 signature prefix for JoinRequests (proof of possession)       |
| `"WT1/revoke"`           | Ed25519 signature prefix for Revocation Records                       |
| `"WT1/keygrant"`         | Ed25519 signature prefix for KeyGrants                                |
| `"WT1/keywrap"`          | HKDF `info` for X25519 KeyGrant wrapping key + nonce                  |
| `"WT1/pkt"`              | HKDF `info` prefix for per-tuple VOICE/FLOOR AEAD subkey              |
| `"WT1/backup"`           | HKDF `info` for deriving the AES-256-GCM key from scrypt output       |
| `"WT1/backup" \|\| 0x02` | HKDF `info` (11 bytes) for the WTB1 kdfId 2 recovery-code key         |
| `"WT1/account"`          | HKDF `info` prefix for the login card key (section 9.5)               |
| `"WT1/login"`            | HKDF `info` prefix for the stored password check (section 9.5)        |
| `"WT1/entry"`            | Ed25519 signature prefix for chat log entries (`LOG_AND_SYNC.md`)     |
| `"WT1/hs-r"`             | Ed25519 signature prefix for session handshake HS2 (`SESSION.md`)     |
| `"WT1/hs-i"`             | Ed25519 signature prefix for session handshake HS3 (`SESSION.md`)     |
| `"WT1/hs-keys"`          | HKDF `info` for deriving session keys `kI2R \|\| kR2I` (`SESSION.md`) |
| `"WT1/disc"`             | SHA-256 prefix for 8-byte NSD discovery team tag (`ENGINE_NET.md`)    |

### Pure Core Requirements

- `src/core` never calls Node `crypto`, global `crypto`, `Math.random()`, or `Date.now()`.
- All randomness is injected via `RandomSource { bytes(n: number): Uint8Array }`.
- All time checks accept an injected `nowSec: number` (Unix epoch seconds).
- Constant-time byte comparison (`constantTimeEqual`) is used for MAC/ID/digest comparisons.
- Base64url encoding/decoding (RFC 4648 Section 5, unpadded) is provided without Node `Buffer`.

---

## 2. Identities

- **DeviceIdentity**: `{ signingPrivateKey (32B), signingPublicKey (32B), agreementPrivateKey (32B), agreementPublicKey (32B), peerId (32B), senderShortId (8B) }`.
  - Generated from `RandomSource` (32 bytes for Ed25519 seed, 32 bytes for X25519 secret).
  - `peerId = SHA-256(signingPublicKey)` (32 bytes).
  - `senderShortId = peerId[0..7]` (8 bytes, matches `docs/PROTOCOL.md`).
- **TeamRootIdentity**: Ed25519 keypair held by the team admin.
  - `teamId = SHA-256(rootPublicKey)` (32 bytes).

---

## 3. Member Certificate (Binary Layout)

Ed25519 signatures always cover the **exact serialized bytes** (never re-serialized from parsed fields).

|          Offset | Size (bytes) | Field          | Type        | Description                                                    |
| --------------: | -----------: | -------------- | ----------- | -------------------------------------------------------------- |
|             `0` |          `1` | `version`      | `u8`        | Must be `1`                                                    |
|             `1` |         `32` | `teamId`       | `bytes[32]` | `SHA-256(rootPublicKey)`                                       |
|            `33` |         `32` | `signingPub`   | `bytes[32]` | Member Ed25519 public key                                      |
|            `65` |         `32` | `agreementPub` | `bytes[32]` | Member X25519 public key                                       |
|            `97` |          `1` | `role`         | `u8`        | `0` = member, `1` = supervisor, `2` = admin                    |
|            `98` |          `4` | `issuedAt`     | `u32` (BE)  | Issue timestamp (Unix seconds)                                 |
|           `102` |          `4` | `notAfter`     | `u32` (BE)  | Expiration timestamp (Unix seconds; `0` = never expires)       |
|           `106` |          `1` | `nameLen`      | `u8`        | Display name UTF-8 byte length (`1..32`)                       |
|           `107` |    `nameLen` | `name`         | `UTF-8`     | Valid UTF-8 display name (no NUL or ASCII control chars)       |
| `107 + nameLen` |         `64` | `signature`    | `bytes[64]` | `Ed25519(rootPriv, "WT1/cert" \|\| bytes[0 .. 106 + nameLen])` |

- **Fixed header before `name`**: `1 + 32 + 32 + 32 + 1 + 4 + 4 + 1 = 107` bytes.
- **Total size**: `171 + nameLen` bytes (`172..203` bytes for valid `nameLen` in `1..32`).
- **Verification (`verifyCert(bytes, rootPub, nowSec)`)**: Never throws. Validates in order:
  1. Length bounds (`>= 171` and `bytes.length === 171 + nameLen`) -> `BAD_LENGTH`
  2. `version === 1` -> `BAD_VERSION`
  3. `constantTimeEqual(teamId, SHA-256(rootPub))` -> `TEAM_ID_MISMATCH`
  4. `role in {0, 1, 2}` -> `BAD_ROLE`
  5. `1 <= nameLen <= 32`, strict valid UTF-8, no control characters -> `BAD_NAME`
  6. Ed25519 signature over `"WT1/cert" || bytes[0 .. 107 + nameLen - 1]` -> `BAD_SIGNATURE`
  7. Expiration: if `notAfter !== 0 && nowSec >= notAfter` -> `EXPIRED`

---

## 4. Revocation Record (Binary Layout)

Fixed **137 bytes**.

| Offset | Size (bytes) | Field           | Type        | Description                                         |
| -----: | -----------: | --------------- | ----------- | --------------------------------------------------- |
|    `0` |          `1` | `version`       | `u8`        | Must be `1`                                         |
|    `1` |         `32` | `teamId`        | `bytes[32]` | `SHA-256(rootPublicKey)`                            |
|   `33` |         `32` | `revokedPeerId` | `bytes[32]` | `peerId` (`SHA-256(signingPub)`) of revoked member  |
|   `65` |          `4` | `revSeq`        | `u32` (BE)  | Monotonic revocation sequence counter               |
|   `69` |          `4` | `issuedAt`      | `u32` (BE)  | Issue timestamp (Unix seconds)                      |
|   `73` |         `64` | `signature`     | `bytes[64]` | `Ed25519(rootPriv, "WT1/revoke" \|\| bytes[0..72])` |

- **Signed prefix**: `73` bytes (`1 + 32 + 32 + 4 + 4`).
- **Total size**: `73 + 64 = 137` bytes.
- **`isRevoked(peerId, verifiedRecords)`**: Returns `true` if any verified revocation record has `constantTimeEqual(record.revokedPeerId, peerId)`. Peer admission rejects any revoked member's certificate (`REVOKED`).

---

## 5. Room Keys & Keyring

- **`RoomKey`**: 32 random bytes per `(roomId, keyEpoch)`.
- **Keyring**: Maps `(roomId: u32, keyEpoch: u8) -> RoomKey`.
  - Retains at most **two** active epochs per room: `current` and `previous`, allowing zero-drop rollover during key rotation.
  - **`keyEpoch` wraparound**: `keyEpoch` is an unsigned 8-bit integer (`0..255`) wrapping modulo 256 (`255 -> 0`). Epoch ordering uses 8-bit serial number arithmetic (`0 < ((a - b) & 0xff) < 0x80`).
  - Evicting an epoch clears any cached packet subkeys derived for that `(roomId, keyEpoch)`.

---

## 6. KeyGrant (Binary Layout)

Delivers one 32-byte `RoomKey` confidentially to one specific member, authenticated by the team root. Fixed **214 bytes**.

| Offset | Size (bytes) | Field             | Type        | Description                                              |
| -----: | -----------: | ----------------- | ----------- | -------------------------------------------------------- |
|    `0` |          `1` | `version`         | `u8`        | Must be `1`                                              |
|    `1` |         `32` | `teamId`          | `bytes[32]` | `SHA-256(rootPublicKey)`                                 |
|   `33` |          `4` | `roomId`          | `u32` (BE)  | Target room identifier                                   |
|   `37` |          `1` | `keyEpoch`        | `u8`        | Target room key epoch                                    |
|   `38` |         `32` | `recipientPeerId` | `bytes[32]` | Recipient's `peerId`                                     |
|   `70` |         `32` | `ephPub`          | `bytes[32]` | Sender's ephemeral X25519 public key                     |
|  `102` |         `48` | `ciphertext`      | `bytes[48]` | AES-256-GCM ciphertext (32-byte `RoomKey`) + 16-byte tag |
|  `150` |         `64` | `issuerSig`       | `bytes[64]` | `Ed25519(rootPriv, "WT1/keygrant" \|\| bytes[0..149])`   |

- **Signed prefix**: `1 + 32 + 4 + 1 + 32 + 32 + 48 = 150` bytes.
- **Total size**: `150 + 64 = 214` bytes.
- **Key derivation & wrapping**:
  1. Generate ephemeral X25519 keypair `(ephPriv, ephPub)`.
  2. `shared = X25519(ephPriv, recipientAgreementPub)` (reject all-zero shared secret).
  3. `salt = ephPub (32) || recipientAgreementPub (32)` (64 bytes).
  4. `okm = HKDF-SHA256(ikm = shared, salt = salt, info = "WT1/keywrap", length = 44)`.
  5. `wrapKey = okm[0..31]` (32 bytes), `nonce = okm[32..43]` (12 bytes).
  6. `aad = teamId (32) || roomId (4 BE) || keyEpoch (1) || recipientPeerId (32)` (69 bytes, exact wire bytes `1..69`).
  7. `ciphertext = AES-256-GCM(wrapKey, nonce, plaintext = roomKey, aad = aad)` -> 48 bytes (`ct32 || tag16`).
  8. `issuerSig = Ed25519(rootPriv, "WT1/keygrant" || bytes[0..149])`.
- **`openKeyGrant(bytes, myIdentity, rootPub)`**: Verifies length, version, `teamId`, `issuerSig`, and `recipientPeerId === myIdentity.peerId`, then performs X25519 + HKDF + AES-256-GCM open. Never throws.

---

## 7. Packet AEAD ("Secure Envelope")

Defined on protocol version `1` using `header.flags`:

- **Bit 0 (`0x01`)**: `SECURE` flag (`1` = AEAD protected, `0` = plaintext).
- **Bits 1–7 (`0xFE`)**: Reserved; **must be `0`** in v1 (non-zero reserved flags are rejected by the decoder with `INVALID_FLAGS`).

### Subkey & Nonce Derivation

- **HKDF `info` (25 bytes)**:
  `"WT1/pkt" (7) || type (u8, 1) || roomId (u32 BE, 4) || keyEpoch (u8, 1) || senderShortId (8) || sessionId (u32 BE, 4)`
- **Subkey (32 bytes)**:
  `subkey = HKDF-SHA256(ikm = roomKey, salt = empty (0 bytes), info = info, length = 32)`
  - Cached per `(roomId, keyEpoch, type, senderShortId, sessionId)` tuple.
- **Nonce (12 bytes)**:
  `nonce = 0x0000000000000000 (8 zero bytes) || seq (u32 BE, 4)`
  - `seq` is VOICE `seq` for VOICE packets and FLOOR control `seq` for FLOOR packets.
  - Because `type` is bound into the HKDF `info`, VOICE and FLOOR always use distinct subkeys and never collide on `(subkey, nonce)`.
- **Session Rotation Requirement**:
  - A sender **must** generate a fresh random 32-bit `sessionId` and reset `seq` before `seq` reaches **`0xFFFFFFF0`** (`4294967280`), guaranteeing `(subkey, nonce)` is never reused within a key epoch.

### Secure VOICE Packet (`type = 1`, `flags = 0x01`)

|            Offset | Size (bytes) | Field        | Role      | Description                                               |
| ----------------: | -----------: | ------------ | --------- | --------------------------------------------------------- |
|               `0` |         `21` | `header`     | AAD       | Common header (`type = 1`, `flags = 0x01`)                |
|              `21` |          `4` | `seq`        | AAD       | u32 BE audio sequence number (also forms nonce)           |
|              `25` |          `4` | `timestamp`  | AAD       | u32 BE 16 kHz sample clock                                |
|              `29` |          `1` | `codec`      | AAD       | `1` = Opus 16 kHz mono 20 ms                              |
|              `30` |          `2` | `payloadLen` | AAD       | Ciphertext length in bytes (`0..1152`; excludes tag)      |
|              `32` | `payloadLen` | `ciphertext` | Encrypted | AES-256-GCM ciphertext (same length as plaintext payload) |
| `32 + payloadLen` |         `16` | `tag`        | Auth Tag  | AES-256-GCM 16-byte authentication tag                    |

- **AAD**: Bytes `0..31` (32 bytes).
- **Max `payloadLen` with `SECURE`**: `1200 - 32 - 16 = 1152` bytes.
- **Total wire size**: `48 + payloadLen` bytes (`48..1200` bytes).

### Secure FLOOR Packet (`type = 2`, `flags = 0x01`, 45 bytes fixed)

| Offset | Size (bytes) | Field      | Role     | Description                                           |
| -----: | -----------: | ---------- | -------- | ----------------------------------------------------- |
|    `0` |         `21` | `header`   | AAD      | Common header (`type = 2`, `flags = 0x01`)            |
|   `21` |          `1` | `action`   | AAD      | `1` START, `2` HEARTBEAT, `3` STOP                    |
|   `22` |          `1` | `priority` | AAD      | `0..3`                                                |
|   `23` |          `2` | `floorSeq` | AAD      | u16 BE burst counter                                  |
|   `25` |          `4` | `seq`      | AAD      | u32 BE control counter (also forms nonce)             |
|   `29` |         `16` | `tag`      | Auth Tag | AES-256-GCM tag over empty plaintext with 29-byte AAD |

- **AAD**: Bytes `0..28` (29 bytes); plaintext is empty (`0` bytes).
- **Total wire size**: `29 + 16 = 45` bytes fixed.

### Receiver Pipeline & Replay Protection

1. **Structural decode** (`decode(bytes)`): rejects malformed frames without throwing.
2. **Plaintext gate**: if `!packet.secure`, drop (`PLAINTEXT_REJECTED`) unless `config.allowPlaintext === true` (default `false`; tests only).
3. **Key lookup**: look up `RoomKey` in `Keyring` by `(roomId, keyEpoch)` -> `UNKNOWN_KEY` if missing.
4. **AEAD open**: derive/fetch cached `subkey`, build 12-byte `nonce`, verify tag & decrypt (`AUTH_FAILED` on failure).
5. **Replay check**: per-tuple `(senderShortId, sessionId, type)` 64-entry sliding `ReplayWindow` on `u32 seq` using wraparound-safe RFC 1982 comparison. Rejects duplicates (`REPLAY_DUPLICATE`) and packets older than `maxSeq - 63` (`REPLAY_TOO_OLD`). **The window is mutated ONLY after AEAD authentication succeeds.**
6. **Deliver**: return authenticated plaintext packet.

---

## 8. Admin Root-Key Backup (Binary Layout)

Encrypts the admin's 32-byte Ed25519 root private key seed. Two key-derivation modes share the same 36-byte header and AEAD framing:

- `kdfId = 1`: user passphrase + scrypt (section 8.1, unchanged).
- `kdfId = 2`: machine-generated 128-bit **recovery code** + HKDF, no work factor (section 8.2).

`importBackup` dispatches on `kdfId`; any other value is `UNSUPPORTED_KDF`.

### 8.1 kdfId 1: scrypt passphrase

|       Offset | Size (bytes) | Field        | Type           | Description                                                         |
| -----------: | -----------: | ------------ | -------------- | ------------------------------------------------------------------- |
|          `0` |          `4` | `magic`      | `bytes[4]`     | ASCII `"WTB1"` (`57 54 42 31`)                                      |
|          `4` |          `1` | `kdfId`      | `u8`           | `1` = scrypt                                                        |
|          `5` |          `1` | `log2N`      | `u8`           | Cost exponent (`N = 2^log2N`); default `15`, accepted range `1..20` |
|          `6` |          `1` | `r`          | `u8`           | Block size parameter; default `8`, accepted range `1..64`           |
|          `7` |          `1` | `p`          | `u8`           | Parallelization parameter; default `1`, accepted range `1..16`      |
|          `8` |         `16` | `salt`       | `bytes[16]`    | Random 16-byte KDF salt                                             |
|         `24` |         `12` | `nonce`      | `bytes[12]`    | Random 12-byte AES-256-GCM nonce                                    |
|         `36` |      `ctLen` | `ciphertext` | `bytes[ctLen]` | Encrypted root private key (`ctLen = 32` for Ed25519 seed)          |
| `36 + ctLen` |         `16` | `tag`        | `bytes[16]`    | AES-256-GCM authentication tag                                      |

- **Header (`AAD`)**: Bytes `0..35` (`4 + 1 + 1 + 1 + 1 + 16 + 12 = 36` bytes).
- **Total size for 32-byte root private key**: `36 + 32 + 16 = 84` bytes.
- **Passphrase & KDF**:
  1. Normalize passphrase using Unicode **NFKC**, then encode as UTF-8.
  2. Enforce minimum passphrase length of **10 characters** (Unicode code points after NFKC normalization); reject shorter passphrases (`PASSPHRASE_TOO_SHORT`).
  3. `scryptOut = scrypt(passphraseUtf8, salt, N = 2^log2N, r, p, dkLen = 32)`.
  4. `encKey = HKDF-SHA256(ikm = scryptOut, salt = salt, info = "WT1/backup", length = 32)`.
  5. Encrypt/decrypt with `AES-256-GCM(key = encKey, nonce = nonce, aad = header[0..35])`.
- **Mobile performance note**: Pure-JS `scrypt` at `log2N = 15, r = 8, p = 1` is CPU-intensive on phones. Backup export/import is exposed as an **async** operation (`scryptAsync`) and must always run off the interactive UI path (and will be benchmarked on real Android hardware in a later milestone; native KDF offload is straightforward because parameters are stored in the file header).
- **Measured (Galaxy A16, Hermes release)**: `log2N = 15` takes **24 s**, `log2N = 14` takes **11 s**. This is too slow for a normal flow, and `log2N = 14` is weak for a human-chosen passphrase. kdfId 1 stays valid (import and export), but the recommended mode is kdfId 2 (ADR-013).

### 8.2 kdfId 2: recovery code

|       Offset | Size (bytes) | Field        | Type           | Description                                                |
| -----------: | -----------: | ------------ | -------------- | ---------------------------------------------------------- |
|          `0` |          `4` | `magic`      | `bytes[4]`     | ASCII `"WTB1"` (`57 54 42 31`)                             |
|          `4` |          `1` | `kdfId`      | `u8`           | `2` = recovery code                                        |
|          `5` |          `3` | `reserved`   | `bytes[3]`     | Must be `00 00 00` (else `BAD_PARAMS`)                     |
|          `8` |         `16` | `salt`       | `bytes[16]`    | Random 16-byte HKDF salt                                   |
|         `24` |         `12` | `nonce`      | `bytes[12]`    | Random 12-byte AES-256-GCM nonce                           |
|         `36` |      `ctLen` | `ciphertext` | `bytes[ctLen]` | Encrypted root private key (`ctLen = 32` for Ed25519 seed) |
| `36 + ctLen` |         `16` | `tag`        | `bytes[16]`    | AES-256-GCM authentication tag                             |

- **Header (`AAD`)**: Bytes `0..35` (`4 + 1 + 3 + 16 + 12 = 36` bytes), identical size and position to kdfId 1.
- **Total size for 32-byte root private key**: `36 + 32 + 16 = 84` bytes.
- **Secret**: `recoveryCode` = 16 bytes from the injected `RandomSource`. Export draws, in order: `recoveryCode (16)`, `salt (16)`, `nonce (12)`.
- **Key**: `encKey = HKDF-SHA256(ikm = recoveryCode (16), salt = salt (16), info = "WT1/backup" || 0x02 (11 bytes), length = 32)`.
- **AEAD**: `AES-256-GCM(key = encKey, nonce = nonce, aad = header[0..35])`.
- **Why no work factor**: A KDF work factor (scrypt/Argon2) only helps when the secret has low entropy, by multiplying the cost of each guess. The recovery code is 128 uniformly random bits generated by the device, so an offline attacker holding the file must search 2^128 codes (2^127 on average); each guess costs at least one HKDF + one AES-GCM tag check, and even at 2^40 guesses per second that is ~10^19 years. Adding scrypt would cost 11–24 s per legitimate use on a Galaxy A16 and add nothing meaningful to a 128-bit search. HKDF is still used (rather than the raw code as the key) for domain separation (`info` binds `kdfId = 2`) and to bind the key to the per-file salt.

#### Recovery code text form

| Chars | Content                                                                                       |
| ----: | --------------------------------------------------------------------------------------------- |
|  `26` | Crockford base32 of the 16 bytes, MSB-first; `128` data bits + `2` zero pad bits = `130` bits |
|   `2` | Check: CRC-10/ATM over the 16 bytes (10 bits, MSB-first, `crc >> 5` then `crc & 31`)          |

- Alphabet: `0123456789ABCDEFGHJKMNPQRSTVWXYZ` (no `I`, `L`, `O`, `U`). Total `28` characters, displayed as **7 groups of 4** separated by `-`, e.g. `R30W-5GY4-RQ3C-FJ69-SB5W-SKEE-SWS2`.
- CRC-10/ATM: polynomial `0x233` (`x^10 + x^9 + x^5 + x^4 + x + 1`), init `0`, no reflection, xorout `0`; check value for ASCII `"123456789"` is `0x199`.
- **Parsing (`parseRecoveryCode`, returns a Result, never throws)**: trim surrounding whitespace; ignore spaces and `-`; ASCII case-insensitive; map `O -> 0` and `I`/`L -> 1`; any other character (including `U` and non-ASCII) -> `BAD_CHAR`; symbol count `!= 28` -> `BAD_LENGTH`; non-zero pad bits -> `NON_CANONICAL`; CRC mismatch -> `CHECKSUM_MISMATCH`. This runs **before** any key derivation or decryption, so typos are reported as typos, not as a wrong code.
- **Error detection**: one symbol is 5 contiguous bits and two adjacent symbols are 10 contiguous bits; a degree-10 CRC detects every burst of length `<= 10`, so every single-symbol substitution and every adjacent transposition in the data part is detected (tested exhaustively for one code). Errors in the check characters themselves always mismatch.
- **Secret-type dispatch**: `importBackup(file, secret)` accepts a bare string (passphrase for kdfId 1, recovery-code text for kdfId 2) or a tagged `BackupSecret` (`{ kind: 'passphrase' }` / `{ kind: 'recoveryCode', code: string | 16 bytes }`); a tagged secret of the wrong kind is `WRONG_SECRET_KIND`.

---

## 9. Onboarding Structures (Binary Layouts & Text Transport)

All multi-byte integers are **big-endian**. Decoders return typed `Result` values and **never throw** on malformed or untrusted inputs.

### 9.1 JoinRequest (Binary Layout)

Generated by a joining device to prove possession of its Ed25519 signing key before the admin issues a certificate and KeyGrants.

|         Offset | Size (bytes) | Field          | Type        | Description                                                         |
| -------------: | -----------: | -------------- | ----------- | ------------------------------------------------------------------- |
|            `0` |          `1` | `version`      | `u8`        | Must be `1`                                                         |
|            `1` |         `32` | `signingPub`   | `bytes[32]` | Applicant's Ed25519 public key                                      |
|           `33` |         `32` | `agreementPub` | `bytes[32]` | Applicant's X25519 public key                                       |
|           `65` |          `1` | `nameLen`      | `u8`        | Display name UTF-8 byte length (`1..32`)                            |
|           `66` |    `nameLen` | `name`         | `UTF-8`     | Valid strict UTF-8 display name (no NUL or ASCII control chars)     |
| `66 + nameLen` |         `64` | `signature`    | `bytes[64]` | `Ed25519(signingPriv, "WT1/joinreq" \|\| bytes[0 .. 65 + nameLen])` |

- **Fixed header before `name`**: `1 + 32 + 32 + 1 = 66` bytes.
- **Total size**: `130 + nameLen` bytes (`131..162` bytes for valid `nameLen` in `1..32`).
- **Verification**: Validates exact length (`bytes.length === 130 + nameLen`), `version === 1`, `1 <= nameLen <= 32`, strict UTF-8 with no ASCII control characters (`0x00..0x1F`, `0x7F`), and Ed25519 signature under the embedded `signingPub` over `"WT1/joinreq" || bytes[0 .. 66 + nameLen - 1]`.

### 9.2 TeamInvite (Binary Layout)

Unsigned trust anchor shared by the admin (via QR or copy/paste) so the joiner can inspect and pin `rootPub` after out-of-band fingerprint verification.

| Offset | Size (bytes) | Field      | Type        | Description                                                  |
| -----: | -----------: | ---------- | ----------- | ------------------------------------------------------------ |
|    `0` |          `1` | `version`  | `u8`        | Must be `1`                                                  |
|    `1` |         `32` | `rootPub`  | `bytes[32]` | Team root Ed25519 public key                                 |
|   `33` |          `1` | `nameLen`  | `u8`        | Team name UTF-8 byte length (`1..32`)                        |
|   `34` |    `nameLen` | `teamName` | `UTF-8`     | Valid strict UTF-8 team name (no NUL or ASCII control chars) |

- **Fixed header before `teamName`**: `1 + 32 + 1 = 34` bytes.
- **Total size**: `34 + nameLen` bytes (`35..66` bytes for valid `nameLen` in `1..32`).
- **Not signed**: `TeamInvite` carries the root public key itself. Trust is established when the joiner compares the **Team Fingerprint** out-of-band and explicitly confirms pinning `rootPub`.
- **Team Fingerprint**: First 12 bytes (`96` bits) of `teamId = SHA-256(rootPub)`, rendered as 6 space-separated groups of 4 uppercase hexadecimal characters (e.g., `A1B2 C3D4 E5F6 0718 293A 4B5C`).

### 9.3 WelcomeBundle (Binary Layout)

Carries a newly issued Member Certificate together with KeyGrants for every current room key.

|                  Offset | Size (bytes) | Field        | Type              | Description                           |
| ----------------------: | -----------: | ------------ | ----------------- | ------------------------------------- |
|                     `0` |          `4` | `magic`      | `bytes[4]`        | ASCII `"WTW1"` (`57 54 57 31`)        |
|                     `4` |          `2` | `certLen`    | `u16` (BE)        | Byte length of `cert`                 |
|                     `6` |    `certLen` | `cert`       | `bytes[certLen]`  | Serialized Member Certificate         |
|           `6 + certLen` |          `1` | `grantCount` | `u8`              | Number of KeyGrant entries (`0..255`) |
| (repeated `grantCount`) |          `2` | `grantLen`   | `u16` (BE)        | Byte length of the following KeyGrant |
| (repeated `grantCount`) |   `grantLen` | `grant`      | `bytes[grantLen]` | Serialized KeyGrant                   |

- **Total size**: `7 + certLen + sum(2 + grantLen_i)` bytes.
- **Validation**: Rejects bad magic, truncated headers/slices, and **any trailing bytes** (`cursor !== bytes.length`).

### 9.4 Text Form (Copy/Paste Encoding)

Each onboarding blob has a versioned ASCII prefix followed by unpadded RFC 4648 Section 5 base64url:

| Structure       | Prefix      | Format                        |
| --------------- | ----------- | ----------------------------- |
| `JoinRequest`   | `"WTREQ1:"` | `"WTREQ1:" + base64url(data)` |
| `TeamInvite`    | `"WTINV1:"` | `"WTINV1:" + base64url(data)` |
| `WelcomeBundle` | `"WTWEL1:"` | `"WTWEL1:" + base64url(data)` |

Text decoders trim leading/trailing ASCII whitespace before checking the exact prefix and strict unpadded base64url payload, and never throw on wrong prefixes, padding, or arbitrary garbage.

### 9.5 Login Card (`WTACC1:`, ADR-062)

One complete member account, encrypted with a username and a password. Text form: `"WTACC1:" + base64url(card)`.

`card = magic "WTA1" (4) | log2N u8 | r u8 | p u8 | salt (16) | nonce (12) | AES-256-GCM ciphertext with tag`

- **Key**: `HKDF-SHA256(ikm = scrypt(password, salt, 2^log2N, r, p, 32), salt = salt, info = "WT1/account" | 0x00 | username, length = 32)`. The password is UTF-8 after Unicode NFKC. The username is lowercase ASCII, 3 to 20 of `a-z 0-9 . _ -`, starting with a letter or digit.
- **AAD**: the 35 header bytes before the ciphertext.
- **Parameters**: written with `log2N = 15, r = 8, p = 1`. A reader accepts `log2N` 10 to 16 with `r = 8, p = 1` and refuses everything else before it runs scrypt.
- **Plaintext**: `version u8 (1) | createdAt u32 | expiresAt u32 | len u16, username | len u16, field id | signing seed (32) | agreement seed (32) | len u16, TeamInvite | len u16, WelcomeBundle`. Big-endian; trailing bytes are an error.
- **Expiry**: 7 days after creation, plus 12 hours for wrong clocks. It is inside the encrypted part, so it cannot be changed, but only the app enforces it.
- **Opening** checks the invite, the certificate against the team root, that both seeds belong to the certificate, and every KeyGrant, all before anything on the phone changes.

**Password check on the phone** (`account.login` in the secret store, JSON): username, field, salt (16), scrypt parameters and `HKDF-SHA256(scrypt(...), salt, "WT1/login" | 0x00 | username, 32)`. Compared in constant time. It locks the screen; it does not encrypt the keys on the phone.

Kotlin and Swift compute scrypt natively, tested with the RFC 7914 vectors and against Node. TypeScript (`@noble/hashes`) is the reference and the fallback.

---

## 10. Identity Service Persistence & Clock Policy

### 10.1 SecretStore Key Layout (Versioned Binary Formats)

`IdentityService` persists all state through the injected `SecretStore` interface (`get`/`set`/`delete` of raw `Uint8Array` blobs). On React Native, `src/services/secureStore.ts` prefixes every logical key with `"wt1."` and encodes values as unpadded base64url in `expo-secure-store`.

| Logical Key         | SecureStore Key         | Format (Version 1, Big-Endian)                                                                                                 |
| ------------------- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `device.sign_seed`  | `wt1.device.sign_seed`  | `version u8 (1) \| signingPrivateKey (32)` (`33` bytes)                                                                        |
| `device.agree_seed` | `wt1.device.agree_seed` | `version u8 (1) \| agreementPrivateKey (32)` (`33` bytes)                                                                      |
| `team.root_seed`    | `wt1.team.root_seed`    | `version u8 (1) \| rootPrivateKey (32)` (`33` bytes; admin device only)                                                        |
| `team.pinned`       | `wt1.team.pinned`       | `version u8 (1) \| rootPub (32) \| nameLen u8 (1..32) \| teamName UTF-8` (`34 + nameLen` bytes)                                |
| `team.cert`         | `wt1.team.cert`         | `version u8 (1) \| certBytes` (`1 + certBytes.length` bytes)                                                                   |
| `team.keyring`      | `wt1.team.keyring`      | `version u8 (1) \| roomCount u16 \| repeated { roomId u32 \| epochCount u8 (1..2) \| repeated { keyEpoch u8 \| roomKey 32 } }` |

The login check `account.login` belongs to `AccountService` (section 9.5).

- **Corruption handling**: Any missing, truncated, wrong-version, or undecryptable entry is treated as **absent** with a typed `STORAGE_CORRUPTED` error — `IdentityService` never crashes and never partially loads corrupted records.
- **Atomicity**: `acceptWelcome` verifies the certificate against the pinned `rootPub`, verifies that the certificate's `signingPub` and `agreementPub` match this device's keys, and opens **every** KeyGrant in memory before writing `team.keyring` and `team.cert`. If any check fails, nothing is written.
- **Secret hygiene**: Private seeds, root seeds, and room keys never appear in logs, Zustand state, navigation params, or thrown errors.

### 10.2 Clock Policy (v1)

Offline field devices without cellular or NTP synchronization frequently experience clock drift. Therefore, in v1:

- Certificates issued by `IdentityService` (`createTeam` and `issueWelcome`) set **`notAfter = 0`** (no expiration).
- `issuedAt` is populated from the injected `Clock.nowSec()` (clamped to `u32`) for auditing/diagnostics.
- `verifyCert` still enforces `notAfter !== 0 && nowSec >= notAfter` (`EXPIRED`) so future time-bounded certificates remain fully supported.
