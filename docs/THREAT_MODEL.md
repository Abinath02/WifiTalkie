# WifiTalkie Threat Model (v1)

This document defines the security boundaries, assets, guarantees, and explicit non-goals of WifiTalkie v1 over untrusted local Wi-Fi networks and mobile hotspots.

---

## 1. Assets Protected

1. **Team Root Private Key (Ed25519)**: Held by the team admin; sole authority to issue member certificates, revocations, and KeyGrants.
2. **Member Device Identity (`Ed25519` + `X25519`)**: Uniquely identifies each device (`peerId = SHA-256(signingPub)`) and receives encrypted room keys.
3. **Room Keys (256-bit symmetric keys per `(roomId, keyEpoch)`)**: Protect confidentiality and integrity of all voice and floor-control datagrams in a room.
4. **Voice Audio & Floor Control Integrity**: Confidentiality of audio frames and authenticity of floor transitions.

---

## 2. What WifiTalkie v1 Protects Against

- **Passive Wi-Fi eavesdroppers (outsiders without a room key)**:
  - Cannot decrypt VOICE payloads (AES-256-GCM with per-tuple HKDF subkeys).
  - Cannot decrypt room keys in transit (KeyGrants use ephemeral X25519 + HKDF + AES-256-GCM bound to `teamId`, `roomId`, `keyEpoch`, and `recipientPeerId`).
- **Active network injectors and packet tamperers (outsiders without a room key or team root key)**:
  - Any single-bit modification to a secure VOICE or FLOOR packet (header, metadata, ciphertext, or tag) fails AES-256-GCM authentication and is dropped.
  - Forged member certificates, forged revocations, and forged KeyGrants fail Ed25519 verification against the team root public key.
  - Plaintext UDP packets are dropped by default (`allowPlaintext = false`).
- **Intra-session packet replay**:
  - A 64-entry wraparound-safe sliding `ReplayWindow` per `(senderShortId, sessionId, type)` rejects duplicate and too-old packets.
  - Replay state is updated **only after** AEAD authentication succeeds, preventing unauthenticated attackers from poisoning or advancing a peer's replay window.
- **Revoked members (after room key rotation)**:
  - Signed revocation records (`WT1/revoke`) cause peers to reject a revoked member's certificate on future handshakes/sync.
  - Rotating the room key to a new `keyEpoch` and omitting KeyGrants for revoked members cuts off their ability to decrypt or authenticate traffic under the new epoch (and once the previous epoch is evicted, completely excludes them).
- **Offline admin backup exposure (given a strong passphrase or a recovery code)**:
  - Admin root-key backups (`WTB1`) are encrypted with AES-256-GCM, with all header fields authenticated as AAD, using either:
    - `kdfId = 1`: a key derived via `scrypt` (`log2N = 15, r = 8, p = 1`) + HKDF (`WT1/backup`) from a user passphrase, or
    - `kdfId = 2` (recommended, ADR-013): a key derived via HKDF (`WT1/backup || 0x02`) from a device-generated 128-bit recovery code. Offline brute force of a stolen file requires ~2^127 guesses.

---

## 3. What WifiTalkie v1 Does NOT Protect Against (Explicit Non-Goals)

- **Malicious room member spoofing another room member's `senderShortId` or `priority`**:
  - In v1, all members of a room share the symmetric `RoomKey`. While `senderShortId` is included in the subkey HKDF `info` and AAD, any current member holding `RoomKey` can compute any other member's subkey and forge packets claiming their `senderShortId` or elevated `priority`.
  - **Assumption**: Current members of the same room are mutually trusted for voice/floor signaling in v1. Per-member asymmetric floor-priority signing is deferred to a later version.
- **Traffic analysis & metadata leakage**:
  - Header fields (`type`, `senderShortId`, `roomId`, `keyEpoch`, `sessionId`, `seq`, `timestamp`, `action`, `priority`), packet sizes, packet timing, and IP/MAC addresses are visible in cleartext on the local Wi-Fi network. An observer can tell who is talking, when, and approximate audio bitrate.
- **Cross-session replay of previously recorded traffic**:
  - Because `ReplayWindow` state is tracked per `(senderShortId, sessionId, type)` in volatile memory without persistent cross-restart session tracking, an attacker who recorded an entire past session's packets could replay them if the same `(roomId, keyEpoch)` is still active and the receiver has forgotten that `sessionId`. Rotating `keyEpoch` invalidates old recordings.
- **Stolen admin root key or weak backup passphrase**:
  - Compromise of the team root private key allows issuing arbitrary certificates, revocations, and KeyGrants.
  - A weak or guessable backup passphrase (even meeting the 10-character minimum) can be brute-forced offline if a `kdfId = 1` backup file is stolen.
  - Anyone who obtains both a `kdfId = 2` backup file and its written-down recovery code can restore the team root key. The recovery code must be stored like the key itself (offline, separate from the file).
- **Compromised endpoint device**:
  - Malware or physical root access on a member's phone can extract keys, audio, or messages directly from memory/storage.
- **RF jamming, Wi-Fi deauthentication, or UDP flooding (Denial of Service)**:
  - Local wireless jamming, AP disruption, or packet flooding can disrupt voice delivery. Structural checks and fast AEAD rejection limit CPU amplification, but cannot prevent wireless channel saturation.
