package com.abinath.wifitalkie.wtengine.engine.android.net

import com.abinath.wifitalkie.wtengine.engine.core.net.FrameAssembler

enum class TcpLinkState {
  CONNECTING,
  HANDSHAKE,
  ESTABLISHED,
  CLOSED
}

data class TcpStatsSnapshot(
  val activeLinks: Int,
  val handshakeLinks: Int,
  val establishedLinks: Int,
  val acceptedTotal: Long,
  val outboundTotal: Long,
  val rejectedLinkCap: Long,
  val rejectedHandshakeCap: Long,
  val duplicateLinksClosed: Long,
  val closedFatal: Long,
  val closedTimeout: Long,
  val framesAssembled: Long,
  val messagesSent: Long,
  val messagesReceived: Long
)

data class TcpLinkSlot(
  val linkId: String,
  val role: String, // "initiator" | "responder"
  val state: TcpLinkState,
  val claimedPeerIdHex: String?,
  val authenticatedPeerIdHex: String?,
  val createdAtMs: Long,
  val handshakeDeadlineMs: Long
)

sealed class TcpAdmitResult {
  data class Admitted(val slot: TcpLinkSlot) : TcpAdmitResult()
  data class Rejected(val reason: String) : TcpAdmitResult()
}

sealed class TcpEstablishResult {
  data object Ok : TcpEstablishResult()
  data class Duplicate(val existingLinkId: String) : TcpEstablishResult()
  data class Invalid(val reason: String) : TcpEstablishResult()
}

/**
 * Pure, synchronized policy tracker for TcpLinkManager:
 * - Enforces MAX_TCP_LINKS (16) and MAX_HANDSHAKE_LINKS (4, covering CONNECTING + HANDSHAKE).
 * - Tracks CONNECTING -> HANDSHAKE -> ESTABLISHED -> CLOSED state transitions.
 * - Tracks handshake deadlines against injected time.
 * - Enforces at most one ESTABLISHED link per authenticated peerIdHex: reports a Duplicate so that
 *   TcpLinkManager can replace the older link with the newer one (ADR-027).
 */
class TcpLinkPolicy(
  val maxLinks: Int = FrameAssembler.MAX_TCP_LINKS,
  val maxHandshakeLinks: Int = FrameAssembler.MAX_HANDSHAKE_LINKS,
  val handshakeTimeoutMs: Long = FrameAssembler.DEFAULT_HANDSHAKE_TIMEOUT_MS
) {
  companion object {
    const val REASON_LINK_CAP: String = "LINK_CAP_REACHED"
    const val REASON_HANDSHAKE_CAP: String = "HANDSHAKE_CAP_REACHED"
    const val REASON_HANDSHAKE_TIMEOUT: String = "HANDSHAKE_TIMEOUT"
    const val REASON_DUPLICATE_LINK: String = "DUPLICATE_LINK"
    /** Older ESTABLISHED link for a peer closed because that peer authenticated a newer one. */
    const val REASON_REPLACED_BY_NEWER_LINK: String = "REPLACED_BY_NEWER_LINK"
    const val REASON_INVALID_PHASE: String = "INVALID_PHASE"
    const val REASON_LINK_NOT_FOUND: String = "LINK_NOT_FOUND"
  }

  private val guard = Any()
  private val active = LinkedHashMap<String, TcpLinkSlot>()
  private var nextId: Long = 1L

  private var acceptedTotal: Long = 0L
  private var outboundTotal: Long = 0L
  private var rejectedLinkCap: Long = 0L
  private var rejectedHandshakeCap: Long = 0L
  private var duplicateLinksClosed: Long = 0L
  private var closedFatal: Long = 0L
  private var closedTimeout: Long = 0L
  private var framesAssembled: Long = 0L
  private var messagesSent: Long = 0L
  private var messagesReceived: Long = 0L

  fun tryAdmitInbound(nowMs: Long): TcpAdmitResult = synchronized(guard) {
    if (active.size >= maxLinks) {
      rejectedLinkCap += 1L
      return@synchronized TcpAdmitResult.Rejected(REASON_LINK_CAP)
    }
    val hsCount = active.values.count { it.state == TcpLinkState.CONNECTING || it.state == TcpLinkState.HANDSHAKE }
    if (hsCount >= maxHandshakeLinks) {
      rejectedHandshakeCap += 1L
      return@synchronized TcpAdmitResult.Rejected(REASON_HANDSHAKE_CAP)
    }
    val id = "tcp-${nextId++}"
    val slot = TcpLinkSlot(
      linkId = id,
      role = "responder",
      state = TcpLinkState.HANDSHAKE,
      claimedPeerIdHex = null,
      authenticatedPeerIdHex = null,
      createdAtMs = nowMs,
      handshakeDeadlineMs = nowMs + handshakeTimeoutMs
    )
    active[id] = slot
    acceptedTotal += 1L
    TcpAdmitResult.Admitted(slot)
  }

  fun tryAdmitOutbound(nowMs: Long, claimedPeerIdHex: String): TcpAdmitResult = synchronized(guard) {
    if (active.size >= maxLinks) {
      rejectedLinkCap += 1L
      return@synchronized TcpAdmitResult.Rejected(REASON_LINK_CAP)
    }
    val hsCount = active.values.count { it.state == TcpLinkState.CONNECTING || it.state == TcpLinkState.HANDSHAKE }
    if (hsCount >= maxHandshakeLinks) {
      rejectedHandshakeCap += 1L
      return@synchronized TcpAdmitResult.Rejected(REASON_HANDSHAKE_CAP)
    }
    val id = "tcp-${nextId++}"
    val slot = TcpLinkSlot(
      linkId = id,
      role = "initiator",
      state = TcpLinkState.CONNECTING,
      claimedPeerIdHex = claimedPeerIdHex,
      authenticatedPeerIdHex = null,
      createdAtMs = nowMs,
      handshakeDeadlineMs = nowMs + handshakeTimeoutMs
    )
    active[id] = slot
    outboundTotal += 1L
    TcpAdmitResult.Admitted(slot)
  }

  fun markConnected(linkId: String, nowMs: Long): Boolean = synchronized(guard) {
    val slot = active[linkId] ?: return@synchronized false
    if (slot.state != TcpLinkState.CONNECTING) {
      return@synchronized false
    }
    active[linkId] = slot.copy(
      state = TcpLinkState.HANDSHAKE,
      handshakeDeadlineMs = nowMs + handshakeTimeoutMs
    )
    true
  }

  fun markEstablished(linkId: String): Boolean =
    markEstablishedForPeer(linkId, peerIdHex = null) is TcpEstablishResult.Ok

  fun markEstablishedForPeer(linkId: String, peerIdHex: String?): TcpEstablishResult = synchronized(guard) {
    val slot = active[linkId] ?: return@synchronized TcpEstablishResult.Invalid(REASON_LINK_NOT_FOUND)
    if (slot.state != TcpLinkState.HANDSHAKE) {
      return@synchronized TcpEstablishResult.Invalid(REASON_INVALID_PHASE)
    }
    val resolvedPeerId = peerIdHex ?: slot.claimedPeerIdHex
    if (resolvedPeerId != null) {
      val existing = active.values.firstOrNull {
        it.linkId != linkId &&
          it.state == TcpLinkState.ESTABLISHED &&
          it.authenticatedPeerIdHex == resolvedPeerId
      }
      if (existing != null) {
        duplicateLinksClosed += 1L
        return@synchronized TcpEstablishResult.Duplicate(existing.linkId)
      }
    }
    active[linkId] = slot.copy(
      state = TcpLinkState.ESTABLISHED,
      authenticatedPeerIdHex = resolvedPeerId
    )
    TcpEstablishResult.Ok
  }

  fun getSlot(linkId: String): TcpLinkSlot? = synchronized(guard) { active[linkId] }

  fun findEstablishedLinkIdForPeer(peerIdHex: String): String? = synchronized(guard) {
    active.values.firstOrNull {
      it.state == TcpLinkState.ESTABLISHED && it.authenticatedPeerIdHex == peerIdHex
    }?.linkId
  }

  fun isHandshakeExpired(linkId: String, nowMs: Long): Boolean = synchronized(guard) {
    val slot = active[linkId] ?: return@synchronized false
    slot.state == TcpLinkState.HANDSHAKE && nowMs >= slot.handshakeDeadlineMs
  }

  fun findExpiredHandshakeLinks(nowMs: Long): List<String> = synchronized(guard) {
    active.values
      .filter { it.state == TcpLinkState.HANDSHAKE && nowMs >= it.handshakeDeadlineMs }
      .map { it.linkId }
  }

  fun recordFramesAssembled(count: Int) = synchronized(guard) {
    if (count > 0) {
      framesAssembled += count.toLong()
    }
  }

  fun recordMessageSent() = synchronized(guard) {
    messagesSent += 1L
  }

  fun recordMessageReceived() = synchronized(guard) {
    messagesReceived += 1L
  }

  fun removeLink(linkId: String, fatal: Boolean = false, timeout: Boolean = false): TcpLinkSlot? =
    synchronized(guard) {
      val removed = active.remove(linkId)
      if (removed != null) {
        if (fatal) closedFatal += 1L
        if (timeout) closedTimeout += 1L
      }
      removed
    }

  fun clearActive() = synchronized(guard) {
    active.clear()
  }

  fun snapshot(): TcpStatsSnapshot = synchronized(guard) {
    TcpStatsSnapshot(
      activeLinks = active.size,
      handshakeLinks = active.values.count { it.state == TcpLinkState.CONNECTING || it.state == TcpLinkState.HANDSHAKE },
      establishedLinks = active.values.count { it.state == TcpLinkState.ESTABLISHED },
      acceptedTotal = acceptedTotal,
      outboundTotal = outboundTotal,
      rejectedLinkCap = rejectedLinkCap,
      rejectedHandshakeCap = rejectedHandshakeCap,
      duplicateLinksClosed = duplicateLinksClosed,
      closedFatal = closedFatal,
      closedTimeout = closedTimeout,
      framesAssembled = framesAssembled,
      messagesSent = messagesSent,
      messagesReceived = messagesReceived
    )
  }
}
