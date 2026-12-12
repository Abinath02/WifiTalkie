package com.abinath.wifitalkie.wtengine.engine.core.safety

import kotlin.math.abs
import kotlin.math.sqrt

/**
 * Man-down and fall detection from accelerometer samples (ADR-042). Pure logic, no Android.
 *
 * - Man down: no movement for [stillMs]. Movement = the acceleration magnitude differs from
 *   gravity, or from the previous sample, by more than [moveThreshold] (m/s^2).
 * - Fall: free fall (magnitude below [freeFallMax] for at least [freeFallMinMs]), an impact
 *   above [impactMin] within [impactWindowMs], then no movement for [fallStillMs].
 *
 * [onSample] returns a reason ("fall" or "mandown") once, then stays quiet until [reset].
 */
class ManDownLogic(
  private val stillMs: Long = 90_000L,
  private val fallStillMs: Long = 5_000L,
  private val moveThreshold: Double = 1.2,
  private val freeFallMax: Double = 3.0,
  private val freeFallMinMs: Long = 60L,
  private val impactMin: Double = 24.0,
  private val impactWindowMs: Long = 1_000L
) {
  companion object {
    const val GRAVITY = 9.81
    const val REASON_MANDOWN = "mandown"
    const val REASON_FALL = "fall"
  }

  private var lastMoveMs: Long = -1L
  private var prevMag: Double = Double.NaN
  private var freeFallStartMs: Long = -1L
  private var freeFallEndMs: Long = -1L
  private var impactAtMs: Long = -1L
  private var fired = false

  /** Last magnitude seen (m/s^2), for diagnostics. */
  var lastMagnitude: Double = Double.NaN
    private set

  /** Milliseconds since the last movement, for diagnostics. */
  fun msSinceMove(nowMs: Long): Long = if (lastMoveMs < 0L) 0L else nowMs - lastMoveMs

  fun reset(nowMs: Long) {
    lastMoveMs = nowMs
    prevMag = Double.NaN
    freeFallStartMs = -1L
    freeFallEndMs = -1L
    impactAtMs = -1L
    fired = false
  }

  fun onSample(nowMs: Long, x: Double, y: Double, z: Double): String? {
    if (lastMoveMs < 0L) lastMoveMs = nowMs
    val mag = sqrt(x * x + y * y + z * z)
    val moved = abs(mag - GRAVITY) > moveThreshold ||
      (!prevMag.isNaN() && abs(mag - prevMag) > moveThreshold)
    prevMag = mag
    lastMagnitude = mag

    // Fall pattern: free fall, then impact soon after.
    if (mag < freeFallMax) {
      if (freeFallStartMs < 0L) freeFallStartMs = nowMs
      freeFallEndMs = nowMs
    } else if (freeFallStartMs >= 0L) {
      val longEnough = freeFallEndMs - freeFallStartMs >= freeFallMinMs
      if (mag > impactMin && longEnough && nowMs - freeFallEndMs <= impactWindowMs) {
        impactAtMs = nowMs
        freeFallStartMs = -1L
      } else if (nowMs - freeFallEndMs > impactWindowMs) {
        freeFallStartMs = -1L
      }
    }

    // Movement after the impact settles (bounces) does not cancel the fall check at once:
    // only the stillness window after the last movement counts.
    if (moved) lastMoveMs = nowMs
    if (fired) return null

    if (impactAtMs >= 0L) {
      if (nowMs - impactAtMs > fallStillMs + 10_000L) {
        impactAtMs = -1L // got up and moved on
      } else if (nowMs - lastMoveMs >= fallStillMs && lastMoveMs >= impactAtMs) {
        fired = true
        return REASON_FALL
      }
    }
    if (nowMs - lastMoveMs >= stillMs) {
      fired = true
      return REASON_MANDOWN
    }
    return null
  }
}