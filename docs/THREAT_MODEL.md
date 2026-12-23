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
- **Login cards and passwords (ADR-062)**:
  - Whoever has a login card and its password can become that member, for as long as an honest app accepts the card, and longer with a changed app. Only removing the account ends it.
  - A stolen card can be attacked offline. The generated password has 60 random bits; one that a person chooses may be guessed. Card and password must travel separate ways.
  - The admin's phone makes the member's private keys, so an admin could keep them and act as that member. An admin can already add and remove anyone. The three-code join (ADR-034) does not have this weakness and stays available.
  - One card used on two phones gives two phones one identity. The app cannot see this without a server. New messages from the two then conflict (section 4), and the admin should make a new card.
  - "Log out" protects against someone who picks up the phone, not against someone who can read its storage. The keys stay on the phone, and restarting the app resets the wait after wrong passwords.
- **Compromised endpoint device**:
  - Malware or physical root access on a member's phone can extract keys, audio, or messages directly from memory/storage.
- **RF jamming, Wi-Fi deauthentication, or UDP flooding (Denial of Service)**:
  - Local wireless jamming, AP disruption, or packet flooding can disrupt voice delivery. Structural checks and fast AEAD rejection limit CPU amplification, but cannot prevent wireless channel saturation.

---

## 4. Signed Chat Log, Member Directory & Delta Sync (step 4)

Spec: [LOG_AND_SYNC.md](LOG_AND_SYNC.md).

### 4.1 Assets

- **Chat log integrity and authorship**: each entry is bound to its author (`authorPeerId = SHA-256(signingPub)`, Ed25519 signature with `"WT1/entry"`) and to its predecessor (`prevHash`).
- **Member directory**: the set of root-signed member certificates and revocations a device trusts.

### 4.2 What this layer protects against

- **Forged or altered entries (anyone without the author's signing key, including other room members)**: altering any byte of any entry either breaks the structural decoder, breaks the hash chain (`BROKEN_LINK`), or fails the run's Ed25519 signature check (`BAD_SIGNATURE`). Chain verification verifies one signature per contiguous run; altering an earlier entry of a run requires a SHA-256 second preimage.
- **Entries from non-members**: an author without a root-verified, non-revoked cert in the directory is rejected (`NEEDS_CERT`, nothing stored).
- **Forged certs / revocations**: rejected by Ed25519 verification against the pinned `rootPub` before entering the directory.
- **Silent history rewriting by an author (equivocation)**: a second, differently-hashed entry at the same `(room, author, seq)` never overwrites the first; it is recorded as a `Conflict` (with both hashes) once its signature is verified, so the fork is evidence rather than a silent change.
- **Resource exhaustion by a malicious sync peer**: frames are capped at 64 KiB, every count is checked against protocol caps and the remaining bytes before allocation, SUMMARY accumulation is capped at 64 pages, and each session has a frame/byte/entry budget that aborts with a typed reason. Decoders never throw.
- **Cross-team confusion**: a SUMMARY with a different `teamId` aborts the session immediately.

### 4.3 What this layer does NOT protect against (explicit, step 4)

- **Frame confidentiality and peer authentication**: sync frames are plaintext and unauthenticated **at this layer**. The transport step must wrap every frame in a room-key AEAD; until then any peer that can reach the session can read summaries and entries and can request any stream it learns about. Access control (who may pull which room) is the transport's job.
- **Withholding / partial sync**: a peer can omit entries or certs, or serve stale summaries. The protocol only guarantees that what is accepted is authentic; completeness comes from syncing with multiple peers.
- **Forged summary claims**: SUMMARY stream heads and `headHash` values are unauthenticated hints. A lying peer can trigger a summary-level `CONFLICT` event (the stream is simply not requested from that peer in that session); such claims are never written to the conflict store.
- **Revocation cutoff**: v1 revocations carry no "last valid seq". Entries of a revoked author already stored on a device remain; entries not yet stored are rejected from the moment the device learns of the revocation. Different devices may therefore keep different subsets of a revoked author's history, and messages a compromised key signed before revocation propagated are indistinguishable from legitimate ones.
- **`claimedAt` honesty**: the timestamp is the author's claim, used only for display ordering; an author can backdate or postdate entries and thereby influence timeline position (never validity).
- **Local storage tampering**: certs and revocations loaded from local storage are trusted without re-verification (performance: 45 ms per cert). An attacker who can modify app storage is equivalent to a compromised endpoint.
- **Metadata**: stream lists (`roomId`, author `peerId`s, heads) are visible to the sync peer.

---

## 5. Authenticated Encrypted Peer Session Channel (step 4c)

Spec: [SESSION.md](SESSION.md). This layer wraps TCP peer-to-peer traffic (delta sync, live chat, and future file transfers) in a mutually authenticated SIGMA-style handshake and an ordered AES-256-GCM record layer. UDP voice and floor control keep the room-key AEAD (section 2) and do not use this channel.

### 5.1 What this layer protects against

- **Passive and active outsiders on the Wi-Fi for sync/chat/file traffic**:
  - Passive observers cannot read encrypted `RECORD` payloads (summaries, chat entries, directory updates, or file chunks).
  - Active attackers without a valid root-signed, non-revoked team member certificate cannot complete the handshake, impersonate a team member, or inject/modify/replay/reorder records (any tampered, reordered, duplicate, or dropped record fails AES-256-GCM authentication and fatally closes the channel).
- **Forward secrecy for past sessions**:
  - Each session derives fresh directional AES-256-GCM keys (`kI2R`, `kR2I`) from fresh per-session X25519 ephemeral keypairs bound to the full handshake transcript (`H3`). Ephemeral private keys and the shared secret are zeroized immediately after key derivation (best-effort in JS), so later compromise of a device's long-term Ed25519 signing key or the team root key does not expose previously recorded sessions.
- **Peer identity confusion & self-connection**:
  - Both ends bind the transcript signature to the peer's root-verified certificate (`peerId = SHA-256(signingPub)`), reject self-connections (`peerId == ownPeerId`), and support discovery-pinned `expectedPeerId` verification.

### 5.2 Known limitations (explicit)

- **KNOWN LIMITATION — Cleartext member certificates in `HS2`/`HS3`**:
  - Member certificates (including member callsigns, public keys, roles, and `teamId`) travel in cleartext in `HS2` and `HS3`. A passive observer on the Wi-Fi network therefore learns `teamId` and which team members are communicating. Encrypting `HS3` (and/or `HS2` under an early ephemeral key) is a possible later hardening.
- **KNOWN LIMITATION — Delayed revocation enforcement**:
  - A revocation takes effect only after the signed revocation record has been synced to a device. A revoked member can still complete a handshake with any device that has not yet received that revocation record.
- **KNOWN LIMITATION — Responder certificate disclosure (SIGMA-I property)**:
  - The responder reveals its certificate in `HS2` before the initiator has proven team membership in `HS3`. An active attacker who knows `teamId` can fetch a member's certificate by sending a structurally valid `HS1`.
- **KNOWN LIMITATION — Room privacy gap (until the Rooms step)**:
  - Log entry payloads are stored in plaintext and protected only in transit by this peer-to-peer channel. A team member who does not hold a room's symmetric key can still complete a session handshake and request entries of any room during sync. The upcoming Rooms step must add payload encryption or a signed per-room member ACL.

### 5.3 What this layer does NOT cover

- **Traffic metadata**: Who connects to whom, connection timing, record sizes, and traffic volume remain visible to an observer on the local Wi-Fi network.
- **Compromised endpoint device**: Malware or physical root access on a member's phone can read keys, plaintext records, or stored chat logs directly from memory/storage.
- **Denial of Service (CPU exhaustion after `teamId` knowledge)**: While bogus `HS1` frames with a wrong `teamId` are rejected before X25519/Ed25519 work, an attacker who learns `teamId` (for example by passively observing a single `HS1`) can open TCP connections and burn roughly **~90 ms** of responder CPU per bogus `HS1` (ephemeral X25519 + Ed25519 `HS2` sign). Connection rate limiting and handshake deadlines belong to the transport/caller layer.

---

## 6. Local Discovery & Engine Network Core (step 5c-1)

Spec: [ENGINE_NET.md](ENGINE_NET.md).

### 6.1 What a passive observer learns from discovery (mDNS / NSD)

Local peer discovery advertises `_wifitalkie._tcp` over mDNS in cleartext. Any passive observer on the same Wi-Fi network therefore learns:

- **App presence**: That a device is running WifiTalkie (`_wifitalkie._tcp`, instance name `wt-xxxxxx`).
- **Claimed peer identifier**: The device's claimed full `peerId` (`pid`, 64 hex) and consequently its `senderShortId` (first 8 bytes).
- **Team tag (`tag`)**: The 8-byte `SHA-256("WT1/disc" || teamId)[0..7]` digest. Although `teamId` itself is not broadcast in TXT records, two devices on the same team advertise the identical `tag` (so an observer learns that those phones belong to the same team and are on the same network), and an observer who already knows a candidate `teamId` can confirm membership offline.
- **Network endpoints**: The device's IP address, MAC address, and advertised UDP/TCP port numbers (`udp`, `tcp`).

### 6.2 Active discovery & network-core mitigations

- **Claimed `pid` is unauthenticated**: A malicious device on the Wi-Fi can advertise any `pid` or `tag` in mDNS. Authenticity is enforced only when the SIGMA handshake verifies `expectedPeerId` against a root-signed member certificate (for TCP) and when `PacketCrypto` verifies the AES-256-GCM tag under a room key (for UDP).
- **Discovery-only address authority**: Incoming UDP packets never insert or overwrite `PeerTable` IP/port addresses; mismatched source addresses are counted (`addressMismatches`) without mutating peer routing.
- **Bounded tables & fail-closed framing**:
  - `PeerTable` is capped at **64 peers**; when full, the least recently seen **unauthenticated** peer is evicted first, and if all 64 peers are authenticated, unauthenticated newcomers are rejected.
  - `SubkeyCache` (512 entries) and `ReplayWindowTable` (1,024 entries) remain strictly bounded under arbitrary sender/session floods.
  - TCP links are capped at **16 total** and **4 concurrent `HANDSHAKE`** links with a clock-enforced deadline, bounding bogus-`HS1` CPU burn.
  - `FrameAssembler` validates frame version, phase-allowed type (`16..18` in `HANDSHAKE`, `19` in `ESTABLISHED`), and declared body length immediately after the 6-byte header before allocating any body buffer.
