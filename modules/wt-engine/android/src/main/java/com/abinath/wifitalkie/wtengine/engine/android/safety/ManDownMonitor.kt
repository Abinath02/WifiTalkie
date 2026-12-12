package com.abinath.wifitalkie.wtengine.engine.android.safety

import android.content.Context
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.os.Handler
import android.os.SystemClock
import android.util.Log
import com.abinath.wifitalkie.wtengine.engine.core.safety.ManDownLogic

/**
 * Man-down / fall monitor (ADR-042). Runs on the engine thread while the engine is online and
 * the alarm is on (the engine's wake lock keeps samples coming with the screen off).
 *
 * IDLE -> (logic fires) PREALARM: alarm notification with "I'm OK" for [countdownMs]
 *      -> (no answer) TRIGGERED: tells JS to send the SOS
 * "I'm OK" at any point returns to IDLE.
 */
class ManDownMonitor(
  private val context: Context,
  private val handler: Handler,
  private val emit: (Map<String, Any?>) -> Unit,
  private val countdownMs: Long = COUNTDOWN_MS
) {
  companion object {
    const val COUNTDOWN_MS = 30_000L
    private const val TAG = "WtSafety"
    private const val DIAG_EVERY_MS = 30_000L
  }

  private enum class State { IDLE, PREALARM, TRIGGERED }

  private val logic = ManDownLogic()
  private var sensorManager: SensorManager? = null
  private var running = false
  private var state = State.IDLE
  private var reason: String = ManDownLogic.REASON_MANDOWN
  private var deadlineWallMs = 0L
  private var lastDiagMs = 0L

  private val triggerRunnable = Runnable { onCountdownExpired() }

  private val listener = object : SensorEventListener {
    override fun onSensorChanged(event: SensorEvent) {
      if (!running || state != State.IDLE) return
      val v = event.values
      val now = SystemClock.elapsedRealtime()
      val fired = logic.onSample(now, v[0].toDouble(), v[1].toDouble(), v[2].toDouble())
      if (now - lastDiagMs >= DIAG_EVERY_MS) {
        lastDiagMs = now
        Log.i(TAG, "monitor still=${logic.msSinceMove(now) / 1000}s mag=${"%.2f".format(logic.lastMagnitude)}")
      }
      if (fired == null) return
      startPrealarm(fired)
    }

    override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) = Unit
  }

  /** Engine thread. Returns false when the phone has no accelerometer. */
  fun start(): Boolean {
    if (running) return true
    val sm = context.getSystemService(Context.SENSOR_SERVICE) as? SensorManager ?: return false
    val accel = sm.getDefaultSensor(Sensor.TYPE_ACCELEROMETER) ?: return false
    logic.reset(SystemClock.elapsedRealtime())
    state = State.IDLE
    // ~50 Hz: fast enough to see a short impact spike.
    if (!sm.registerListener(listener, accel, SensorManager.SENSOR_DELAY_GAME, handler)) {
      return false
    }
    sensorManager = sm
    running = true
    return true
  }

  /** Engine thread. Stops sensing and clears a pending countdown. */
  fun stop() {
    if (!running) return
    running = false
    runCatching { sensorManager?.unregisterListener(listener) }
    sensorManager = null
    handler.removeCallbacks(triggerRunnable)
    if (state == State.PREALARM) {
      SafetyNotifications.cancelPrealarm(context)
      emitState("ok")
    }
    state = State.IDLE
  }

  /** Engine thread. The user is fine: cancel the countdown and watch again. */
  fun imOk() {
    handler.removeCallbacks(triggerRunnable)
    SafetyNotifications.cancelPrealarm(context)
    val wasActive = state != State.IDLE
    state = State.IDLE
    logic.reset(SystemClock.elapsedRealtime())
    if (wasActive) emitState("ok")
  }

  private fun startPrealarm(fired: String) {
    state = State.PREALARM
    reason = fired
    deadlineWallMs = System.currentTimeMillis() + countdownMs
    SafetyNotifications.postPrealarm(context, fired, countdownMs)
    emitState("prealarm")
    handler.postDelayed(triggerRunnable, countdownMs)
  }

  private fun onCountdownExpired() {
    if (state != State.PREALARM) return
    state = State.TRIGGERED
    SafetyNotifications.postTriggered(context, reason)
    emitState("trigger")
  }

  private fun emitState(s: String) {
    emit(
      mapOf(
        "type" to "safety",
        "state" to s,
        "reason" to reason,
        "deadlineMs" to deadlineWallMs.toDouble(),
        "tsMs" to System.currentTimeMillis().toDouble()
      )
    )
  }
}