package com.abinath.wifitalkie.wtengine.engine.android.net

import android.os.Handler
import com.abinath.wifitalkie.wtengine.engine.core.net.EngineClock
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/**
 * Pure Handler.postDelayed tick scheduler backed by EngineCore.nextTickDelayMs(nowMs).
 *
 * Battery invariant:
 * - When nextTickDelayMs returns null (all rooms IDLE), NO callback is posted -> 0 wakeups.
 * - Re-armed after every event that may change floor/room state.
 */
class TickScheduler(
  private val handler: Handler,
  private val clock: EngineClock,
  private val nextDelayProvider: (Long) -> Long?,
  private val onTick: (Long) -> Unit
) {
  private val cancelled = AtomicBoolean(false)
  private val wakeups = AtomicLong(0L)

  private val tickRunnable = Runnable {
    if (cancelled.get()) {
      return@Runnable
    }
    wakeups.incrementAndGet()
    onTick(clock.nowMs())
    reschedule()
  }

  fun wakeupCount(): Long = wakeups.get()

  fun reschedule() {
    if (cancelled.get()) {
      return
    }
    handler.removeCallbacks(tickRunnable)
    val delayMs = nextDelayProvider(clock.nowMs()) ?: return
    handler.postDelayed(tickRunnable, delayMs.coerceAtLeast(0L))
  }

  fun cancel() {
    cancelled.set(true)
    handler.removeCallbacks(tickRunnable)
  }
}
