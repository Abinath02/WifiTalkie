package com.abinath.wifitalkie.wtengine.engine.android.net

import com.abinath.wifitalkie.wtengine.engine.core.net.FrameAssembler
import com.abinath.wifitalkie.wtengine.engine.core.net.LinkPhase

data class TcpStatsSnapshot(
  val activeLinks: Int,
  val handshakeLinks: Int,
  val acceptedTotal: Long,
  val rejectedLinkCap: Long,
  val rejectedHandshakeCap: Long,
  val closedFatal: Long,
  val closedTimeout: Long,
  val framesAssembled: Long
)

data class TcpLinkSlot(
  val linkId: String,
  val phase: LinkPhase,
  val createdAtMs: Long,
  val handshakeDeadlineMs: Long
)

sealed class TcpAdmitResult {
  data class Admitted(val slot: TcpLinkSlot) : TcpAdmitResult()
  data class Rejected(val reason: String) : TcpAdmitResult()
}

/**
 * Pure, synchronized policy tracker for TcpLinkManager:
 * - Enforces MAX_TCP_LINKS (16) and MAX_HANDSHAKE_LINKS (4).
 * - Tracks handshake deadlines against injected time.
 * - Counts accepted, rejected, fatal-closed, timeout-closed, and assembled frames.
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
  }

  private val guard = Any()
  private val active = LinkedHashMap<String, TcpLinkSlot>()
  private var nextId: Long = 1L

  private var acceptedTotal: Long = 0L
  private var rejectedLinkCap: Long = 0L
  private var rejectedHandshakeCap: Long = 0L
  private var closedFatal: Long = 0L
  private var closedTimeout: Long = 0L
  private var framesAssembled: Long = 0L

  fun tryAdmitInbound(nowMs: Long): TcpAdmitResult = synchronized(guard) {
    if (active.size >= maxLinks) {
      rejectedLinkCap += 1L
      return@synchronized TcpAdmitResult.Rejected(REASON_LINK_CAP)
    }
    val hsCount = active.values.count { it.phase == LinkPhase.HANDSHAKE }
    if (hsCount >= maxHandshakeLinks) {
      rejectedHandshakeCap += 1L
      return@synchronized TcpAdmitResult.Rejected(REASON_HANDSHAKE_CAP)
    }
    val id = "tcp-${nextId++}"
    val slot = TcpLinkSlot(
      linkId = id,
      phase = LinkPhase.HANDSHAKE,
      createdAtMs = nowMs,
      handshakeDeadlineMs = nowMs + handshakeTimeoutMs
    )
    active[id] = slot
    acceptedTotal += 1L
    TcpAdmitResult.Admitted(slot)
  }

  fun markEstablished(linkId: String): Boolean = synchronized(guard) {
    val slot = active[linkId] ?: return@synchronized false
    active[linkId] = slot.copy(phase = LinkPhase.ESTABLISHED)
    true
  }

  fun isHandshakeExpired(linkId: String, nowMs: Long): Boolean = synchronized(guard) {
    val slot = active[linkId] ?: return@synchronized false
    slot.phase == LinkPhase.HANDSHAKE && nowMs >= slot.handshakeDeadlineMs
  }

  fun findExpiredHandshakeLinks(nowMs: Long): List<String> = synchronized(guard) {
    active.values
      .filter { it.phase == LinkPhase.HANDSHAKE && nowMs >= it.handshakeDeadlineMs }
      .map { it.linkId }
  }

  fun recordFramesAssembled(count: Int) = synchronized(guard) {
    if (count > 0) {
      framesAssembled += count.toLong()
    }
  }

  fun removeLink(linkId: String, fatal: Boolean = false, timeout: Boolean = false): Boolean =
    synchronized(guard) {
      val removed = active.remove(linkId) != null
      if (removed) {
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
      handshakeLinks = active.values.count { it.phase == LinkPhase.HANDSHAKE },
      acceptedTotal = acceptedTotal,
      rejectedLinkCap = rejectedLinkCap,
      rejectedHandshakeCap = rejectedHandshakeCap,
      closedFatal = closedFatal,
      closedTimeout = closedTimeout,
      framesAssembled = framesAssembled
    )
  }
}
