package com.abinath.wifitalkie.wtengine.engine.core.audio

import java.util.TreeMap

/** Result of one 20 ms playout tick. */
sealed class JitterPop {
  /** Pre-buffering (or re-buffering after an underrun): play silence, nothing to conceal. */
  object Waiting : JitterPop()

  /** The frame due now. */
  class Frame(val seq: Long, val payload: ByteArray) : JitterPop()

  /** The frame due now is missing (lost or late): conceal one frame. */
  class Missing(val seq: Long) : JitterPop()
}

data class JitterStatsSnapshot(
  val received: Long,
  val played: Long,
  val concealed: Long,
  val lateDropped: Long,
  val duplicateDropped: Long,
  val overflowDropped: Long,
  val rebuffers: Long,
  /** Frames dropped (or empty slots skipped) by latency catch-up. */
  val trimmed: Long,
  val depth: Int,
  val targetFrames: Int
)

/**
 * Fixed-target voice jitter buffer for one talk burst (pure, thread-safe).
 *
 * - Playout starts once `targetFrames` frames are buffered (default 4 = 80 ms).
 * - Each [pop] is one 20 ms tick: the due frame, a [JitterPop.Missing] to conceal, or
 *   [JitterPop.Waiting] while (re)buffering.
 * - Frames older than the playout point are dropped as late; duplicates are dropped.
 * - An empty buffer (stall) plays silence without consuming the slot, so delayed frames still
 *   play; after `maxConsecutiveMissing` empty ticks it re-buffers.
 * - Above `catchUpAboveFrames` one frame per tick is dropped (latency catch-up), preferring
 *   small (silent) packets.
 * - A gap longer than `maxConsecutiveMissing` frames is skipped (latency stays bounded).
 * - More than `maxFrames` buffered frames drops the oldest.
 * - `seq` is the u32 wire sequence; it is unwrapped so playout survives the 2^32 wrap.
 */
class VoiceJitterBuffer(
  val targetFrames: Int = DEFAULT_TARGET_FRAMES,
  val maxFrames: Int = DEFAULT_MAX_FRAMES,
  val maxConsecutiveMissing: Int = DEFAULT_MAX_CONSECUTIVE_MISSING,
  val catchUpAboveFrames: Int = minOf(DEFAULT_CATCH_UP_ABOVE_FRAMES, maxFrames)
) {
  companion object {
    const val DEFAULT_TARGET_FRAMES: Int = 4
    const val DEFAULT_CATCH_UP_ABOVE_FRAMES: Int = 8
    private const val TRIM_WINDOW: Int = 4
    private const val HARD_TRIM_EXTRA: Int = 4
    const val DEFAULT_MAX_FRAMES: Int = 25
    const val DEFAULT_MAX_CONSECUTIVE_MISSING: Int = 5
    private const val U32: Long = 0x1_0000_0000L
    private const val LOW32: Long = 0xFFFF_FFFFL
    private const val HALF_U32: Long = 0x8000_0000L
  }

  init {
    require(targetFrames >= 1) { "targetFrames must be >= 1" }
    require(maxFrames >= targetFrames) { "maxFrames must be >= targetFrames" }
    require(maxConsecutiveMissing >= 1) { "maxConsecutiveMissing must be >= 1" }
    require(catchUpAboveFrames in targetFrames until maxFrames + 1) {
      "catchUpAboveFrames must be in targetFrames..maxFrames"
    }
  }

  private val lock = Any()
  private val frames = TreeMap<Long, ByteArray>()
  private val skipped = HashSet<Long>()
  private var hasReference = false
  private var highest = 0L
  private var started = false
  private var nextSeq = 0L
  private var missingRun = 0

  private var received = 0L
  private var played = 0L
  private var concealed = 0L
  private var lateDropped = 0L
  private var duplicateDropped = 0L
  private var overflowDropped = 0L
  private var rebuffers = 0L
  private var trimmed = 0L

  /** Starts a new talk burst: drops buffered frames and the sequence reference. Keeps counters. */
  fun reset() = synchronized(lock) {
    frames.clear()
    skipped.clear()
    hasReference = false
    started = false
    missingRun = 0
  }

  fun clearStats() = synchronized(lock) {
    received = 0L
    played = 0L
    concealed = 0L
    lateDropped = 0L
    duplicateDropped = 0L
    overflowDropped = 0L
    rebuffers = 0L
    trimmed = 0L
  }

  fun push(seq: Long, payload: ByteArray) = synchronized(lock) {
    val u = unwrap(seq and 0xFFFF_FFFFL)
    if (started && u < nextSeq) {
      lateDropped += 1L
      return@synchronized
    }
    if (frames.containsKey(u) || skipped.contains(u)) {
      duplicateDropped += 1L
      return@synchronized
    }
    frames[u] = payload
    received += 1L
    while (frames.size > maxFrames) {
      val oldest = frames.pollFirstEntry() ?: break
      overflowDropped += 1L
      if (started && nextSeq <= oldest.key) {
        nextSeq = oldest.key + 1L
      }
    }
  }

  fun pop(): JitterPop = synchronized(lock) {
    if (!started) {
      if (frames.size < targetFrames) {
        return@synchronized JitterPop.Waiting
      }
      started = true
      nextSeq = frames.firstKey()
      missingRun = 0
      skipped.removeAll { it < nextSeq }
    }
    skipTrimmedSlots()
    // Latency catch-up: after a stall the backlog would otherwise stay as delay for the rest of
    // the burst. Above the threshold drop one frame per tick (2x playout until back in range).
    if (frames.size > catchUpAboveFrames) {
      trimOne()
      skipTrimmedSlots()
    }
    val due = frames.remove(nextSeq)
    if (due != null) {
      val seq = nextSeq
      nextSeq += 1L
      missingRun = 0
      played += 1L
      return@synchronized JitterPop.Frame(seq and 0xFFFF_FFFFL, due)
    }
    if (frames.isEmpty()) {
      // Underrun (stall): play silence but keep the slot, so the delayed frames are not "late"
      // when they arrive. The backlog that follows is trimmed by catch-up.
      missingRun += 1
      if (missingRun > maxConsecutiveMissing) {
        started = false
        missingRun = 0
        rebuffers += 1L
        return@synchronized JitterPop.Waiting
      }
      concealed += 1L
      return@synchronized JitterPop.Missing(nextSeq and 0xFFFF_FFFFL)
    } else {
      val first = frames.firstKey()
      if (first - nextSeq > maxConsecutiveMissing) {
        // Long gap: jump to the next buffered frame instead of concealing many frames.
        nextSeq = first
        val frame = frames.remove(first)!!
        nextSeq += 1L
        missingRun = 0
        played += 1L
        return@synchronized JitterPop.Frame(first and 0xFFFF_FFFFL, frame)
      }
    }
    val seq = nextSeq
    nextSeq += 1L
    concealed += 1L
    JitterPop.Missing(seq and 0xFFFF_FFFFL)
  }

  private fun skipTrimmedSlots() {
    while (skipped.remove(nextSeq)) {
      nextSeq += 1L
    }
  }

  /**
   * Drops one buffered frame for catch-up. Prefers the smallest payload among the next
   * [TRIM_WINDOW] frames (small Opus packets are usually silence/background), so speech is
   * rarely cut; above `catchUpAboveFrames + HARD_TRIM_EXTRA` it drops the oldest.
   */
  private fun trimOne() {
    var victim = frames.firstKey()
    if (frames.size <= catchUpAboveFrames + HARD_TRIM_EXTRA) {
      var bestSize = Int.MAX_VALUE
      var n = 0
      for ((k, v) in frames) {
        if (n >= TRIM_WINDOW) break
        if (v.size < bestSize) {
          bestSize = v.size
          victim = k
        }
        n += 1
      }
    }
    frames.remove(victim)
    trimmed += 1L
    if (victim <= nextSeq) {
      nextSeq = victim + 1L
    } else {
      // Slots between nextSeq and victim are played normally; the victim slot is skipped.
      skipped.add(victim)
    }
  }

  /** End of burst: start playout now even if fewer than `targetFrames` are buffered. */
  fun startNow() = synchronized(lock) {
    if (!started && frames.isNotEmpty()) {
      started = true
      nextSeq = frames.firstKey()
      missingRun = 0
    }
  }

  fun depth(): Int = synchronized(lock) { frames.size }

  fun snapshot(): JitterStatsSnapshot = synchronized(lock) {
    JitterStatsSnapshot(
      received = received,
      played = played,
      concealed = concealed,
      lateDropped = lateDropped,
      duplicateDropped = duplicateDropped,
      overflowDropped = overflowDropped,
      rebuffers = rebuffers,
      trimmed = trimmed,
      depth = frames.size,
      targetFrames = targetFrames
    )
  }

  private fun unwrap(seq32: Long): Long {
    if (!hasReference) {
      hasReference = true
      highest = seq32
      return seq32
    }
    var v = (highest and LOW32.inv()) or seq32
    if (v - highest > HALF_U32) {
      v -= U32
    } else if (highest - v > HALF_U32) {
      v += U32
    }
    if (v > highest) {
      highest = v
    }
    return v
  }
}
