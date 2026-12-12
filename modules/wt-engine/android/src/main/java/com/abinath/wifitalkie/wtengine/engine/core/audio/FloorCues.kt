package com.abinath.wifitalkie.wtengine.engine.core.audio

/** Short audible/haptic cues for push-to-talk (ADR-031). */
enum class FloorCue {
  /** Own press granted: the mic is live. */
  TALK_PERMIT,
  /** Own talk ended by release. */
  TALK_END,
  /** Own press refused: someone else holds the floor. */
  BUSY,
  /** Own talk cut by a higher-priority member. */
  FLOOR_LOST,
  /** Listener: a received burst has played out ("over"). Not produced by [FloorCueTracker]. */
  RX_OVER
}

/**
 * Turns floor events into cues. Floor events repeat (same status can be emitted several times),
 * so cues fire only on transitions, and BUSY is rate-limited per room. Pure; engine thread only.
 *
 * One floor step emits several events in a row (a preempt is StopCapture then FloorLost), so
 * callers [offer] each event and [flush] once the engine thread is done with the batch: the
 * strongest cue of the batch wins (FLOOR_LOST > BUSY > TALK_PERMIT / TALK_END).
 */
class FloorCueTracker(private val busyRepeatMs: Long = BUSY_REPEAT_MS) {
  private val lastStatus = HashMap<Long, String>()
  private val lastBusyAtMs = HashMap<Long, Long>()
  private var pending: FloorCue? = null

  /** Records a floor event; returns true if this made a cue pending (schedule one [flush]). */
  fun offer(roomId: Long, status: String, eventKind: String, nowMs: Long): Boolean {
    val cue = onFloor(roomId, status, eventKind, nowMs) ?: return false
    val wasEmpty = pending == null
    val current = pending
    if (current == null || rank(cue) >= rank(current)) pending = cue
    return wasEmpty
  }

  /** The batch's cue, if any; clears it. */
  fun flush(): FloorCue? {
    val cue = pending
    pending = null
    return cue
  }

  private fun rank(cue: FloorCue): Int = when (cue) {
    FloorCue.FLOOR_LOST -> 3
    FloorCue.BUSY -> 2
    FloorCue.TALK_PERMIT, FloorCue.TALK_END, FloorCue.RX_OVER -> 1
  }

  /** [status] is IDLE / TALKING / RECEIVING; [eventKind] is state / busy / floor_lost / idle. */
  fun onFloor(roomId: Long, status: String, eventKind: String, nowMs: Long): FloorCue? {
    val prev = lastStatus.put(roomId, status)
    if (eventKind == "busy") {
      val last = lastBusyAtMs[roomId]
      if (last != null && nowMs - last < busyRepeatMs) return null
      lastBusyAtMs[roomId] = nowMs
      return FloorCue.BUSY
    }
    if (eventKind == "floor_lost") {
      return if (prev == STATUS_TALKING || status != STATUS_TALKING) FloorCue.FLOOR_LOST else null
    }
    if (prev == status) return null
    if (status == STATUS_TALKING) return FloorCue.TALK_PERMIT
    if (prev == STATUS_TALKING) return FloorCue.TALK_END
    return null
  }

  fun reset() {
    lastStatus.clear()
    lastBusyAtMs.clear()
    pending = null
  }

  companion object {
    const val STATUS_TALKING = "TALKING"
    const val BUSY_REPEAT_MS = 800L
  }
}
