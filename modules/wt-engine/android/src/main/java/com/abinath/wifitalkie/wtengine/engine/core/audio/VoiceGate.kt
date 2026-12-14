package com.abinath.wifitalkie.wtengine.engine.core.audio

/**
 * Voice activity decisions for the capture path (ADR-047). All pure; one decision per 20 ms
 * frame. The probability comes from RNNoise (max of the two 10 ms frames in a 20 ms frame).
 */

/** Speech on after [attackFrames] frames at >= [openProb]; off at the first frame < [closeProb]. */
class VadHysteresis(
  val openProb: Float = 0.6f,
  val closeProb: Float = 0.3f,
  val attackFrames: Int = 2
) {
  var speech: Boolean = false
    private set
  private var above = 0

  fun update(prob: Float): Boolean {
    above = if (prob >= openProb) above + 1 else 0
    if (!speech && above >= attackFrames) {
      speech = true
    } else if (speech && prob < closeProb) {
      speech = false
    }
    return speech
  }

  fun reset() {
    speech = false
    above = 0
  }
}

/**
 * Decides which encoded packets go on the air.
 *
 * - Outside a burst it keeps the last [preRollFrames] packets (VOX: the words said while the
 *   floor was being taken).
 * - [startBurst] with `sendPreRoll` returns those packets first (VOX); a manual PTT starts clean.
 * - With [trim] on, after [hangoverFrames] non-speech frames it stops sending (silence is not
 *   sent) and keeps a short pre-roll so the next word's start is not cut; speech resumes the flow.
 *   Sequence numbers are given per sent packet, so trimmed silence is not seen as loss.
 */
class TxGate(
  var trim: Boolean = true,
  val preRollFrames: Int = 3,
  val voxPreRollFrames: Int = 15,
  val hangoverFrames: Int = 20
) {
  private val ring = ArrayDeque<ByteArray>()
  private var ringCap = preRollFrames
  var inBurst: Boolean = false
    private set
  private var open = true
  private var silenceRun = 0
  var trimmedFrames: Long = 0L
    private set

  /** Before a VOX session: keep a longer pre-roll while not in a burst. */
  fun setVoxPreRoll(vox: Boolean) {
    ringCap = if (vox) voxPreRollFrames else preRollFrames
    while (ring.size > ringCap) ring.removeFirst()
  }

  /** Burst start; returns packets to send first (the VOX pre-roll), oldest first. */
  fun startBurst(sendPreRoll: Boolean): List<ByteArray> {
    inBurst = true
    open = true
    silenceRun = 0
    val out = if (sendPreRoll) ring.toList() else emptyList()
    ring.clear()
    return out
  }

  fun stopBurst() {
    inBurst = false
    ring.clear()
  }

  /** One encoded packet and whether its frame was speech; returns the packets to send now. */
  fun offer(packet: ByteArray, speech: Boolean): List<ByteArray> {
    if (!inBurst) {
      keep(packet)
      return emptyList()
    }
    if (!trim) return listOf(packet)
    if (speech) {
      silenceRun = 0
      if (open) return listOf(packet)
      open = true
      val out = ArrayList<ByteArray>(ring.size + 1)
      out.addAll(ring)
      out.add(packet)
      ring.clear()
      return out
    }
    silenceRun += 1
    if (open && silenceRun <= hangoverFrames) return listOf(packet)
    if (open) {
      open = false
      ring.clear()
    }
    keepTrimmed(packet)
    return emptyList()
  }

  private fun keep(packet: ByteArray) {
    ring.addLast(packet)
    while (ring.size > ringCap) ring.removeFirst()
  }

  private fun keepTrimmed(packet: ByteArray) {
    ring.addLast(packet)
    while (ring.size > preRollFrames) {
      ring.removeFirst()
      trimmedFrames += 1L
    }
  }

  /** Packets still held when a burst ends without speech coming back count as trimmed. */
  fun countHeldAsTrimmed() {
    if (inBurst && !open) trimmedFrames += ring.size.toLong()
  }
}

enum class VoxAction { NONE, PRESS, RELEASE }

/**
 * Hands-free talk (VOX): press after [attackFrames] speech frames in a row when the channel is
 * free and nothing was heard for [guardMs] (so the speaker playing a teammate does not key the
 * mic); release after [hangoverMs] without speech. Only releases what it pressed.
 */
class VoxController(
  val attackFrames: Int = 3,
  val hangoverMs: Long = 1_500L,
  val guardMs: Long = 700L
) {
  var holding: Boolean = false
    private set
  private var run = 0
  private var lastSpeechMs = 0L
  private var lastRxMs = Long.MIN_VALUE / 2

  /** Call while a received burst plays (and at its end). */
  fun noteRx(nowMs: Long) {
    lastRxMs = nowMs
  }

  fun onFrame(speech: Boolean, nowMs: Long, channelFree: Boolean): VoxAction {
    run = if (speech) run + 1 else 0
    if (!holding) {
      if (run >= attackFrames && channelFree && nowMs - lastRxMs >= guardMs) {
        holding = true
        lastSpeechMs = nowMs
        return VoxAction.PRESS
      }
      return VoxAction.NONE
    }
    if (speech) lastSpeechMs = nowMs
    if (nowMs - lastSpeechMs >= hangoverMs) {
      holding = false
      run = 0
      return VoxAction.RELEASE
    }
    return VoxAction.NONE
  }

  /** The floor was lost or ended elsewhere: forget the VOX press. */
  fun reset() {
    holding = false
    run = 0
  }
}
