package com.abinath.wifitalkie.wtengine.engine.core.net

import kotlin.math.ceil

data class VoiceRxSenderStatsSnapshot(
  val roomId: Long,
  val senderShortIdHex: String,
  val framesReceived: Long,
  val seqGaps: Long,
  val interArrivalMeanMs: Double,
  val interArrivalP95Ms: Double,
  val interArrivalMaxMs: Double
)

/**
 * Pure per-(roomId, senderShortIdHex) receiver statistics tracker for delivered VOICE frames.
 * Tracks frame counts, u32 sequence gaps within a sessionId, and inter-arrival latency
 * (mean, p95, max in ms) over a bounded ring of recent frame deltas.
 */
class VoiceRxStatsTracker(private val maxSamples: Int = DEFAULT_MAX_SAMPLES) {
  companion object {
    const val DEFAULT_MAX_SAMPLES: Int = 2_048
    private const val MAX_REASONABLE_SEQ_GAP: Long = 1_000L
  }

  init {
    require(maxSamples > 0) { "maxSamples must be positive" }
  }

  private class SenderState(maxSamples: Int) {
    var framesReceived: Long = 0L
    var seqGaps: Long = 0L
    var hasBaseline: Boolean = false
    var lastSessionId: Long = 0L
    var lastSeq: Long = 0L
    var lastArrivalMs: Long = 0L

    private val ring = LongArray(maxSamples)
    private var ringCursor: Int = 0
    private var ringCount: Int = 0

    fun record(sessionId: Long, seq: Long, nowMs: Long) {
      framesReceived += 1L
      val u32Seq = seq and 0xFFFFFFFFL
      if (hasBaseline && lastSessionId == sessionId) {
        val seqDelta = (u32Seq - lastSeq) and 0xFFFFFFFFL
        if (seqDelta in 2L..MAX_REASONABLE_SEQ_GAP) {
          seqGaps += (seqDelta - 1L)
        }
        val dtMs = (nowMs - lastArrivalMs).coerceAtLeast(0L)
        ring[ringCursor] = dtMs
        ringCursor = (ringCursor + 1) % ring.size
        if (ringCount < ring.size) {
          ringCount += 1
        }
      }
      hasBaseline = true
      lastSessionId = sessionId
      lastSeq = u32Seq
      lastArrivalMs = nowMs
    }

    fun computeMetrics(): Triple<Double, Double, Double> {
      if (ringCount == 0) {
        return Triple(0.0, 0.0, 0.0)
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
      return Triple(mean, samples[p95Index].toDouble(), maxVal.toDouble())
    }
  }

  private val senders = LinkedHashMap<Pair<Long, String>, SenderState>()

  fun recordFrame(
    roomId: Long,
    senderShortIdHex: String,
    sessionId: Long,
    seq: Long,
    nowMs: Long
  ) {
    val key = roomId to senderShortIdHex
    val state = senders.getOrPut(key) { SenderState(maxSamples) }
    state.record(sessionId = sessionId, seq = seq, nowMs = nowMs)
  }

  fun snapshot(): List<VoiceRxSenderStatsSnapshot> =
    senders.entries
      .sortedWith(compareBy<Map.Entry<Pair<Long, String>, SenderState>> { it.key.first }.thenBy { it.key.second })
      .map { (key, st) ->
        val (mean, p95, max) = st.computeMetrics()
        VoiceRxSenderStatsSnapshot(
          roomId = key.first,
          senderShortIdHex = key.second,
          framesReceived = st.framesReceived,
          seqGaps = st.seqGaps,
          interArrivalMeanMs = mean,
          interArrivalP95Ms = p95,
          interArrivalMaxMs = max
        )
      }

  fun clear() {
    senders.clear()
  }
}

data class VoiceRxAccountingSnapshot(
  val framesReceived: Long,
  val framesForwarded: Long,
  val dropsByReason: Map<String, Long>
)

/**
 * Explicit receiver-side voice frame accounting so `sent - forwarded` is always explainable.
 * - `framesReceived`: authenticated VOICE frames that passed crypto + replay checks.
 * - `framesForwarded`: VOICE frames forwarded to the audio/sink path (sender is active holder).
 * - `dropsByReason`: VOICE drops broken down by reason (`after_stop`, `not_holder_yet`,
 *   `self_echo`, `other_not_holder`, plus pre-auth reasons like `REPLAY`, `BAD_TAG`, `UNKNOWN_ROOM`).
 */
class VoiceRxAccountingTracker {
  private var framesReceived: Long = 0L
  private var framesForwarded: Long = 0L
  private val dropsByReason = LinkedHashMap<String, Long>()

  fun recordAuthenticatedReceived() {
    framesReceived += 1L
  }

  fun recordForwarded() {
    framesForwarded += 1L
  }

  fun recordDrop(reason: String) {
    dropsByReason[reason] = (dropsByReason[reason] ?: 0L) + 1L
  }

  fun snapshot(): VoiceRxAccountingSnapshot = VoiceRxAccountingSnapshot(
    framesReceived = framesReceived,
    framesForwarded = framesForwarded,
    dropsByReason = dropsByReason.toMap()
  )

  fun clear() {
    framesReceived = 0L
    framesForwarded = 0L
    dropsByReason.clear()
  }
}
