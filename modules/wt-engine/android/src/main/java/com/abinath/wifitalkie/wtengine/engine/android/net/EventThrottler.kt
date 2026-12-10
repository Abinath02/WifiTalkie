package com.abinath.wifitalkie.wtengine.engine.android.net

/**
 * Pure monotonic minimum-interval gate for throttling bridge events (e.g. stats <= 2/sec).
 */
class EventThrottler(private val minIntervalMs: Long) {
  private var lastEmittedMs: Long? = null

  fun shouldEmit(nowMs: Long): Boolean {
    val prev = lastEmittedMs
    if (prev == null || nowMs - prev >= minIntervalMs) {
      lastEmittedMs = nowMs
      return true
    }
    return false
  }

  fun reset() {
    lastEmittedMs = null
  }
}
