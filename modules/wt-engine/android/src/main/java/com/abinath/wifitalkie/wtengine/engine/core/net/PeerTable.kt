package com.abinath.wifitalkie.wtengine.engine.core.net

data class PeerEntry(
  val peerIdHex: String,
  val shortIdHex: String,
  val ip: String,
  val udpPort: Int,
  val tcpPort: Int,
  val lastSeenMs: Long,
  val authenticated: Boolean,
  val shortIdCollision: Boolean,
  val nsdPresent: Boolean = false,
  val linkOpen: Boolean = false
)

sealed class PeerUpsertResult {
  data class Added(
    val entry: PeerEntry,
    val evictedPeerIdHex: String? = null
  ) : PeerUpsertResult()

  data class Updated(
    val entry: PeerEntry,
    val addressChanged: Boolean
  ) : PeerUpsertResult()

  data object IgnoredForeignTeam : PeerUpsertResult()
  data object IgnoredLocalPeer : PeerUpsertResult()
  data object IgnoredInvalidAddress : PeerUpsertResult()
  data object RejectedTableFull : PeerUpsertResult()
}

/**
 * Bounded per-team peer table keyed by full claimed peerId (64 lowercase hex).
 *
 * - Ignores foreign team tags and localPeerId.
 * - Keeps both peers on 8-byte shortId collision and flags both `shortIdCollision = true`.
 * - Expires entries when `nowMs - lastSeenMs >= peerTtlMs`.
 * - Enforces cap of `maxPeers` (default 64): prunes expired first, then evicts the least
 *   recently seen unauthenticated peer; if all entries are authenticated, rejects newcomers.
 * - Preserves `authenticated` across discovery refreshes.
 * - A peer can connect before discovery finds it: its marks wait here until it is added.
 * - Addresses are modified ONLY via discovery (`upsertDiscovered`); incoming UDP source
 *   mismatches are counted without mutating any peer entry.
 */
class PeerTable(
  val localTeamTagHex: String,
  private val localPeerIdHex: String? = null,
  val peerTtlMs: Long = DEFAULT_PEER_TTL_MS,
  val maxPeers: Int = MAX_PEERS
) {
  companion object {
    const val MAX_PEERS: Int = 64
    const val DEFAULT_PEER_TTL_MS: Long = 30_000L
  }

  init {
    require(DiscoveryCodec.isLowercaseHex(localTeamTagHex, DiscoveryCodec.TEAM_TAG_HEX_LEN)) {
      "localTeamTagHex must be 16 lowercase hex chars"
    }
    if (localPeerIdHex != null) {
      require(DiscoveryCodec.isLowercaseHex(localPeerIdHex, DiscoveryCodec.PEER_ID_HEX_LEN)) {
        "localPeerIdHex must be 64 lowercase hex chars"
      }
    }
    require(peerTtlMs > 0L) { "peerTtlMs must be positive" }
    require(maxPeers > 0) { "maxPeers must be positive" }
  }

  private val peers = LinkedHashMap<String, PeerEntry>()
  /** Marks of peers that are not in the table yet. */
  private val earlyAuthenticated = HashSet<String>()
  private val earlyLinkOpen = HashSet<String>()
  private var addressMismatchCount: Long = 0L
  private var collisionEventsCount: Long = 0L

  val addressMismatches: Long
    get() = addressMismatchCount

  val shortIdCollisionEvents: Long
    get() = collisionEventsCount

  fun size(): Int = peers.size

  fun get(peerIdHex: String): PeerEntry? = peers[peerIdHex]

  fun snapshot(): List<PeerEntry> = peers.values.sortedBy { it.peerIdHex }

  fun isAlive(entry: PeerEntry, nowMs: Long): Boolean =
    entry.nsdPresent || entry.linkOpen || (nowMs - entry.lastSeenMs < peerTtlMs)

  fun livePeers(nowMs: Long): List<PeerEntry> =
    peers.values
      .filter { isAlive(it, nowMs) }
      .sortedBy { it.peerIdHex }

  fun findByShortId(shortIdHex: String): List<PeerEntry> =
    peers.values
      .filter { it.shortIdHex == shortIdHex }
      .sortedBy { it.peerIdHex }

  fun hasShortIdCollision(): Boolean = peers.values.any { it.shortIdCollision }

  fun upsertDiscovered(
    record: DiscoveryRecord,
    ip: String,
    nowMs: Long,
    nsdPresent: Boolean = false
  ): PeerUpsertResult {
    if (record.teamTagHex != localTeamTagHex) {
      return PeerUpsertResult.IgnoredForeignTeam
    }
    if (localPeerIdHex != null && record.peerIdHex == localPeerIdHex) {
      return PeerUpsertResult.IgnoredLocalPeer
    }
    if (ip.isBlank() || record.udpPort !in 1..65535 || record.tcpPort !in 1..65535) {
      return PeerUpsertResult.IgnoredInvalidAddress
    }

    val existing = peers[record.peerIdHex]
    if (existing != null) {
      val addressChanged =
        existing.ip != ip || existing.udpPort != record.udpPort || existing.tcpPort != record.tcpPort
      val updated = existing.copy(
        ip = ip,
        udpPort = record.udpPort,
        tcpPort = record.tcpPort,
        lastSeenMs = nowMs,
        nsdPresent = nsdPresent || existing.nsdPresent
      )
      peers[record.peerIdHex] = updated
      return PeerUpsertResult.Updated(entry = updated, addressChanged = addressChanged)
    }

    // New peer: prune expired entries first if at capacity
    var evictedId: String? = null
    if (peers.size >= maxPeers) {
      pruneExpired(nowMs)
    }
    if (peers.size >= maxPeers) {
      val candidate = peers.values
        .filter { !it.authenticated }
        .minWithOrNull(compareBy<PeerEntry> { it.lastSeenMs }.thenBy { it.peerIdHex })
        ?: return PeerUpsertResult.RejectedTableFull
      evictedId = candidate.peerIdHex
      peers.remove(candidate.peerIdHex)
      recomputeCollisionForShortId(candidate.shortIdHex)
    }

    val shortIdHex = record.shortIdHex
    val collides = peers.values.any { it.shortIdHex == shortIdHex }
    if (collides) {
      collisionEventsCount += 1L
    }

    val entry = PeerEntry(
      peerIdHex = record.peerIdHex,
      shortIdHex = shortIdHex,
      ip = ip,
      udpPort = record.udpPort,
      tcpPort = record.tcpPort,
      lastSeenMs = nowMs,
      authenticated = earlyAuthenticated.remove(record.peerIdHex),
      shortIdCollision = collides,
      nsdPresent = nsdPresent,
      linkOpen = earlyLinkOpen.remove(record.peerIdHex)
    )
    peers[record.peerIdHex] = entry
    if (collides) {
      recomputeCollisionForShortId(shortIdHex)
    }

    return PeerUpsertResult.Added(
      entry = peers.getValue(record.peerIdHex),
      evictedPeerIdHex = evictedId
    )
  }

  /** False when discovery has not found the peer yet; the mark is kept for then. */
  fun markAuthenticated(peerIdHex: String, authenticated: Boolean = true): Boolean {
    val existing = peers[peerIdHex]
    if (existing == null) {
      keepEarly(earlyAuthenticated, peerIdHex, authenticated)
      return false
    }
    if (existing.authenticated != authenticated) {
      peers[peerIdHex] = existing.copy(authenticated = authenticated)
    }
    return true
  }

  fun markNsdLost(peerIdHex: String, nowMs: Long): Boolean {
    val existing = peers[peerIdHex] ?: return false
    if (!existing.nsdPresent) {
      return false
    }
    peers[peerIdHex] = existing.copy(nsdPresent = false, lastSeenMs = nowMs)
    return true
  }

  fun markLinkOpen(
    peerIdHex: String,
    open: Boolean,
    nowMs: Long,
    clearNsdOnClose: Boolean = false
  ): Boolean {
    val existing = peers[peerIdHex]
    if (existing == null) {
      keepEarly(earlyLinkOpen, peerIdHex, open)
      return false
    }
    val nextNsd = if (!open && clearNsdOnClose) false else existing.nsdPresent
    val changed = existing.linkOpen != open || existing.nsdPresent != nextNsd
    peers[peerIdHex] = existing.copy(
      linkOpen = open,
      nsdPresent = nextNsd,
      lastSeenMs = nowMs
    )
    return changed
  }

  /**
   * Drops all cached peer addresses after a local Wi-Fi network change so peers re-resolve cleanly.
   */
  fun onNetworkChanged(): List<PeerEntry> {
    // Every link was closed before this.
    earlyAuthenticated.clear()
    earlyLinkOpen.clear()
    if (peers.isEmpty()) {
      return emptyList()
    }
    val dropped = peers.values.toList()
    peers.clear()
    return dropped
  }

  fun remove(peerIdHex: String): PeerEntry? {
    val removed = peers.remove(peerIdHex) ?: return null
    recomputeCollisionForShortId(removed.shortIdHex)
    return removed
  }

  fun pruneExpired(nowMs: Long): List<PeerEntry> {
    val expired = mutableListOf<PeerEntry>()
    val affectedShortIds = HashSet<String>()
    val iter = peers.entries.iterator()
    while (iter.hasNext()) {
      val entry = iter.next().value
      if (!isAlive(entry, nowMs)) {
        expired.add(entry)
        affectedShortIds.add(entry.shortIdHex)
        iter.remove()
      }
    }
    for (sid in affectedShortIds) {
      recomputeCollisionForShortId(sid)
    }
    return expired
  }

  /**
   * Checks whether an authenticated UDP datagram from `(srcIp, srcPort)` claiming `shortIdHex`
   * matches a live discovered peer's address. Never inserts or mutates IP/port; increments
   * `addressMismatches` on mismatch, and refreshes `lastSeenMs` on an exact address match (ADR-024).
   */
  fun verifySourceAddress(shortIdHex: String, srcIp: String, srcPort: Int, nowMs: Long): Boolean {
    val matching = peers.values.filter {
      it.shortIdHex == shortIdHex &&
        isAlive(it, nowMs) &&
        it.ip == srcIp &&
        it.udpPort == srcPort
    }
    if (matching.isEmpty()) {
      addressMismatchCount += 1L
      return false
    }
    for (entry in matching) {
      if (nowMs > entry.lastSeenMs) {
        peers[entry.peerIdHex] = entry.copy(lastSeenMs = nowMs)
      }
    }
    return true
  }

  fun clear() {
    peers.clear()
    earlyAuthenticated.clear()
    earlyLinkOpen.clear()
  }

  private fun keepEarly(marks: HashSet<String>, peerIdHex: String, on: Boolean) {
    if (!on) marks.remove(peerIdHex) else if (marks.size < maxPeers) marks.add(peerIdHex)
  }

  private fun recomputeCollisionForShortId(shortIdHex: String) {
    val matching = peers.values.filter { it.shortIdHex == shortIdHex }
    val collides = matching.size > 1
    for (p in matching) {
      if (p.shortIdCollision != collides) {
        peers[p.peerIdHex] = p.copy(shortIdCollision = collides)
      }
    }
  }
}
