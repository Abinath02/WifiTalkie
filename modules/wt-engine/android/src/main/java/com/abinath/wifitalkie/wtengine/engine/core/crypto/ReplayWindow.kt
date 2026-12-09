package com.abinath.wifitalkie.wtengine.engine.core.crypto

import com.abinath.wifitalkie.wtengine.engine.core.protocol.ProtocolHelpers

enum class ReplayRejectReason {
  REPLAY_DUPLICATE,
  REPLAY_TOO_OLD
}

sealed class ReplayCheckResult {
  data object Ok : ReplayCheckResult()
  data class Reject(val reason: ReplayRejectReason) : ReplayCheckResult()
}

/**
 * Thread-safe 64-entry sliding replay window on unsigned 32-bit sequence numbers
 * with RFC 1982 wraparound.
 *
 * Bit `k` (0 <= k < 64) represents sequence `(maxSeq - k) and 0xFFFFFFFFL`.
 * Bit 0 is always 1 once initialized (representing `maxSeq`).
 */
class ReplayWindow {
  companion object {
    const val REPLAY_WINDOW_SIZE: Int = 64
  }

  private val guard = Any()
  private var initialized: Boolean = false
  private var maxSeq: Long = 0L
  private var mask: Long = 0L

  fun getMaxSeq(): Long? = synchronized(guard) {
    if (initialized) maxSeq else null
  }

  fun check(seq: Long): ReplayCheckResult = synchronized(guard) {
    checkLocked(seq and 0xFFFFFFFFL)
  }

  /**
   * Checks `seq` and updates the window if accepted.
   * MUST ONLY be called AFTER packet AEAD authentication succeeds.
   */
  fun accept(seq: Long): ReplayCheckResult = synchronized(guard) {
    val s = seq and 0xFFFFFFFFL
    val verdict = checkLocked(s)
    if (verdict !is ReplayCheckResult.Ok) {
      return@synchronized verdict
    }

    if (!initialized) {
      initialized = true
      maxSeq = s
      mask = 1L
      return@synchronized ReplayCheckResult.Ok
    }

    if (ProtocolHelpers.isNewer(s, maxSeq)) {
      val delta = (s - maxSeq) and 0xFFFFFFFFL
      mask = if (delta >= REPLAY_WINDOW_SIZE.toLong()) {
        1L
      } else {
        (mask shl delta.toInt()) or 1L
      }
      maxSeq = s
      return@synchronized ReplayCheckResult.Ok
    }

    val age = (maxSeq - s) and 0xFFFFFFFFL
    mask = mask or (1L shl age.toInt())
    ReplayCheckResult.Ok
  }

  private fun checkLocked(s: Long): ReplayCheckResult {
    if (!initialized) {
      return ReplayCheckResult.Ok
    }
    if (s == maxSeq) {
      return ReplayCheckResult.Reject(ReplayRejectReason.REPLAY_DUPLICATE)
    }
    if (ProtocolHelpers.isNewer(s, maxSeq)) {
      return ReplayCheckResult.Ok
    }
    val age = (maxSeq - s) and 0xFFFFFFFFL
    if (age >= REPLAY_WINDOW_SIZE.toLong()) {
      return ReplayCheckResult.Reject(ReplayRejectReason.REPLAY_TOO_OLD)
    }
    val seen = ((mask ushr age.toInt()) and 1L) != 0L
    if (seen) {
      return ReplayCheckResult.Reject(ReplayRejectReason.REPLAY_DUPLICATE)
    }
    return ReplayCheckResult.Ok
  }
}

/**
 * Thread-safe bounded per-(senderShortId, sessionId, type) replay window table.
 * Mirrors TS ReplayWindowTable default cap of 1024 entries with FIFO eviction.
 */
class ReplayWindowTable(private val maxEntries: Int = 1024) {
  private val guard = Any()
  private val windows = LinkedHashMap<String, ReplayWindow>()

  private fun makeKey(senderShortId: ByteArray, sessionId: Long, type: Int): String =
    "${ProtocolHelpers.bytesToHex(senderShortId)}:${sessionId and 0xFFFFFFFFL}:$type"

  fun getOrCreate(senderShortId: ByteArray, sessionId: Long, type: Int): ReplayWindow =
    synchronized(guard) {
      val key = makeKey(senderShortId, sessionId, type)
      windows[key]?.let { return@synchronized it }
      if (windows.size >= maxEntries && windows.isNotEmpty()) {
        val oldestKey = windows.entries.iterator().next().key
        windows.remove(oldestKey)
      }
      val created = ReplayWindow()
      windows[key] = created
      created
    }

  fun get(senderShortId: ByteArray, sessionId: Long, type: Int): ReplayWindow? =
    synchronized(guard) {
      windows[makeKey(senderShortId, sessionId, type)]
    }

  fun size(): Int = synchronized(guard) { windows.size }

  fun clear() = synchronized(guard) {
    windows.clear()
  }
}
