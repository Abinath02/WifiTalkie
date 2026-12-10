package com.abinath.wifitalkie.wtengine.engine.core.net

import kotlin.math.ceil

data class VoiceScheduleStep(
  val frameIndex: Long,
  val dueMs: Long,
  val skippedLate: Long,
  val nextDueMs: Long,
  val nextDelayMs: Long
)

/**
 * Pure absolute-deadline frame scheduler (default 20 ms period).
 *
 * Frame `n` is due at `startMs + n * periodMs` so handler overhead does not accumulate drift.
 * If a wakeup arrives more than `maxLatePeriods * periodMs` late (default > 40 ms), missed
 * frames are skipped rather than burst, and counted in `skippedLate` / `totalSkippedLate`.
 */
class AbsoluteVoiceScheduler(
  val startMs: Long,
  val periodMs: Long = DEFAULT_PERIOD_MS,
  val maxLatePeriods: Int = DEFAULT_MAX_LATE_PERIODS
) {
  companion object {
    const val DEFAULT_PERIOD_MS: Long = 20L
    const val DEFAULT_MAX_LATE_PERIODS: Int = 2
  }

  init {
    require(periodMs > 0L) { "periodMs must be positive" }
    require(maxLatePeriods >= 0) { "maxLatePeriods must be non-negative" }
  }

  var nextFrameIndex: Long = 0L
    private set

  var totalSkippedLate: Long = 0L
    private set

  fun onTick(nowMs: Long): VoiceScheduleStep {
    val dueMs = startMs + nextFrameIndex * periodMs
    val latenessMs = nowMs - dueMs
    val maxAllowedLatenessMs = maxLatePeriods.toLong() * periodMs
    val skippedLate = if (latenessMs > maxAllowedLatenessMs) {
      latenessMs / periodMs
    } else {
      0L
    }
    val frameIndex = nextFrameIndex + skippedLate
    val effectiveDueMs = startMs + frameIndex * periodMs
    totalSkippedLate += skippedLate
    nextFrameIndex = frameIndex + 1L
    val nextDueMs = startMs + nextFrameIndex * periodMs
    val nextDelayMs = (nextDueMs - nowMs).coerceAtLeast(0L)
    return VoiceScheduleStep(
      frameIndex = frameIndex,
      dueMs = effectiveDueMs,
      skippedLate = skippedLate,
      nextDueMs = nextDueMs,
      nextDelayMs = nextDelayMs
    )
  }
}

data class VoiceTxStatsSnapshot(
  val framesSent: Long,
  val intervalMeanMs: Double,
  val intervalP95Ms: Double,
  val intervalMaxMs: Double,
  val lateCount: Long
)

/**
 * Pure sender-side synthetic voice timing tracker (bounded ring of recent send intervals).
 */
class VoiceTxStatsTracker(private val maxSamples: Int = DEFAULT_MAX_SAMPLES) {
  companion object {
    const val DEFAULT_MAX_SAMPLES: Int = 2_048
  }

  init {
    require(maxSamples > 0) { "maxSamples must be positive" }
  }

  private var framesSent: Long = 0L
  private var lateCount: Long = 0L
  private var hasBaseline: Boolean = false
  private var lastSendMs: Long = 0L

  private val ring = LongArray(maxSamples)
  private var ringCursor: Int = 0
  private var ringCount: Int = 0

  fun startNewBurst() {
    hasBaseline = false
  }

  fun recordSend(nowMs: Long, skippedLate: Long) {
    framesSent += 1L
    if (skippedLate > 0L) {
      lateCount += skippedLate
    }
    if (hasBaseline) {
      val dtMs = (nowMs - lastSendMs).coerceAtLeast(0L)
      ring[ringCursor] = dtMs
      ringCursor = (ringCursor + 1) % ring.size
      if (ringCount < ring.size) {
        ringCount += 1
      }
    }
    hasBaseline = true
    lastSendMs = nowMs
  }

  fun snapshot(): VoiceTxStatsSnapshot {
    if (ringCount == 0) {
      return VoiceTxStatsSnapshot(
        framesSent = framesSent,
        intervalMeanMs = 0.0,
        intervalP95Ms = 0.0,
        intervalMaxMs = 0.0,
        lateCount = lateCount
      )
    }
    val samples = LongArray(ringCount)
    var sum = 0L
    var maxVal = 0L
    for (i in 0 until ringCount) {
      val v = ring[i]
      samples[i] = v
      sum += v
      if (v > maxVal) {
        maxVal = v
      }
    }
    samples.sort()
    val p95Index = (ceil(0.95 * ringCount).toInt() - 1).coerceIn(0, ringCount - 1)
    val mean = sum.toDouble() / ringCount.toDouble()
    return VoiceTxStatsSnapshot(
      framesSent = framesSent,
      intervalMeanMs = mean,
      intervalP95Ms = samples[p95Index].toDouble(),
      intervalMaxMs = maxVal.toDouble(),
      lateCount = lateCount
    )
  }

  fun clear() {
    framesSent = 0L
    lateCount = 0L
    hasBaseline = false
    lastSendMs = 0L
    ringCursor = 0
    ringCount = 0
  }
}
