package com.abinath.wifitalkie.wtengine.engine.android

import android.app.ForegroundServiceStartNotAllowedException
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import androidx.core.content.ContextCompat
import com.abinath.wifitalkie.wtengine.engine.core.EngineErrorReason
import com.abinath.wifitalkie.wtengine.engine.core.EngineEvent
import com.abinath.wifitalkie.wtengine.engine.core.EngineState
import com.abinath.wifitalkie.wtengine.engine.core.EngineStateMachine
import java.util.concurrent.CopyOnWriteArrayList

object EngineRuntime {
  private const val START_TIMEOUT_MS = 5_000L
  private const val ENGINE_THREAD_NAME = "wt-engine"

  sealed class StartResult {
    data object Success : StartResult()
    data class Failure(val reason: EngineErrorReason) : StartResult()
  }

  private val guard = Any()
  private val externalListeners = CopyOnWriteArrayList<(EngineEvent) -> Unit>()

  private var stateMachine: EngineStateMachine? = null
  private var engineThread: HandlerThread? = null
  private var engineHandler: Handler? = null
  private var activeService: EngineService? = null
  private var startTimeoutRunnable: Runnable? = null

  private val pendingStartCallbacks = mutableListOf<(StartResult) -> Unit>()
  private val pendingStopCallbacks = mutableListOf<() -> Unit>()

  fun addListener(listener: (EngineEvent) -> Unit): () -> Unit {
    externalListeners.add(listener)
    return { externalListeners.remove(listener) }
  }

  fun getStatus(context: Context): Map<String, Any?> {
    val appContext = context.applicationContext
    val sm = ensureStateMachine(appContext)
    val snap = sm.snapshot()
    return mapOf(
      "state" to snap.state.name,
      "sinceMs" to snap.sinceMs,
      "permissions" to mapOf(
        "recordAudio" to PermissionChecks.hasRecordAudio(appContext),
        "postNotifications" to PermissionChecks.hasPostNotifications(appContext)
      ),
      "batteryOptimizationIgnored" to PermissionChecks.isIgnoringBatteryOptimizations(appContext),
      "sdkInt" to PermissionChecks.sdkInt()
    )
  }

  fun requestStart(
    context: Context,
    notificationTitle: String?,
    notificationText: String?,
    onComplete: (StartResult) -> Unit
  ) {
    val appContext = context.applicationContext
    val sm = ensureStateMachine(appContext)

    if (sm.snapshot().state == EngineState.RUNNING) {
      onComplete(StartResult.Success)
      return
    }

    if (!PermissionChecks.hasRecordAudio(appContext)) {
      sm.emitError(
        EngineErrorReason.PERMISSION_RECORD_AUDIO_DENIED.code,
        "RECORD_AUDIO permission is required before starting the engine"
      )
      onComplete(StartResult.Failure(EngineErrorReason.PERMISSION_RECORD_AUDIO_DENIED))
      return
    }

    val handler = synchronized(guard) {
      ensureEngineHandlerLocked()
    }

    handler.post {
      when (sm.beginStart()) {
        EngineStateMachine.BeginStartOutcome.ALREADY_RUNNING -> {
          onComplete(StartResult.Success)
        }
        EngineStateMachine.BeginStartOutcome.ALREADY_STARTING -> {
          synchronized(guard) {
            if (sm.snapshot().state == EngineState.RUNNING) {
              onComplete(StartResult.Success)
            } else {
              pendingStartCallbacks.add(onComplete)
            }
          }
        }
        EngineStateMachine.BeginStartOutcome.BUSY_STOPPING -> {
          sm.emitError(
            EngineErrorReason.SERVICE_START_FAILED.code,
            "Engine is currently stopping"
          )
          onComplete(StartResult.Failure(EngineErrorReason.SERVICE_START_FAILED))
        }
        EngineStateMachine.BeginStartOutcome.ENTERED_STARTING -> {
          synchronized(guard) {
            pendingStartCallbacks.add(onComplete)
            scheduleStartTimeoutLocked(handler, sm)
          }
          val intent = Intent(appContext, EngineService::class.java).apply {
            action = EngineService.ACTION_START
            if (!notificationTitle.isNullOrBlank()) {
              putExtra(EngineService.EXTRA_NOTIFICATION_TITLE, notificationTitle)
            }
            if (!notificationText.isNullOrBlank()) {
              putExtra(EngineService.EXTRA_NOTIFICATION_TEXT, notificationText)
            }
          }
          try {
            ContextCompat.startForegroundService(appContext, intent)
          } catch (t: Throwable) {
            val reason = mapStartException(t)
            failStartOnEngineThread(
              sm = sm,
              reason = reason,
              message = t.message ?: "Failed to start EngineService"
            )
          }
        }
      }
    }
  }

  fun onServiceForegroundStarted(service: EngineService) {
    val appContext = service.applicationContext
    val sm = ensureStateMachine(appContext)
    val handler = synchronized(guard) {
      activeService = service
      engineHandler
    }
    if (handler == null) {
      // Stopped or cancelled while service was launching.
      service.stopForegroundAndSelf()
      synchronized(guard) {
        if (activeService === service) {
          activeService = null
        }
      }
      return
    }

    handler.post {
      cancelStartTimeout()
      val currentState = sm.snapshot().state
      if (currentState == EngineState.STARTING) {
        val enteredRunning = sm.onStarted()
        if (enteredRunning) {
          resolveStartCallbacks(StartResult.Success)
        } else {
          service.stopForegroundAndSelf()
          synchronized(guard) {
            if (activeService === service) {
              activeService = null
            }
            quitEngineThreadLocked()
          }
          resolveStartCallbacks(StartResult.Failure(EngineErrorReason.SERVICE_START_FAILED))
        }
      } else if (currentState != EngineState.RUNNING) {
        service.stopForegroundAndSelf()
        synchronized(guard) {
          if (activeService === service) {
            activeService = null
          }
          if (sm.snapshot().state == EngineState.STOPPED) {
            quitEngineThreadLocked()
          }
        }
      }
    }
  }

  fun onServiceStartFailed(
    context: Context,
    reason: EngineErrorReason,
    message: String
  ) {
    val appContext = context.applicationContext
    val sm = ensureStateMachine(appContext)
    val handler = synchronized(guard) { engineHandler }
    if (handler != null) {
      handler.post {
        failStartOnEngineThread(sm, reason, message)
      }
    } else {
      failStartOnEngineThread(sm, reason, message)
    }
  }

  fun requestStop(
    context: Context,
    reason: String? = null,
    onComplete: () -> Unit = {}
  ) {
    val appContext = context.applicationContext
    val sm = ensureStateMachine(appContext)

    if (sm.snapshot().state == EngineState.STOPPED) {
      onComplete()
      return
    }

    val handler = synchronized(guard) {
      pendingStopCallbacks.add(onComplete)
      engineHandler
    }

    if (handler != null) {
      handler.post {
        performStopOnEngineThread(appContext, sm, reason)
      }
    } else {
      performStopOnEngineThread(appContext, sm, reason)
    }
  }

  fun onServiceTaskRemoved(service: EngineService) {
    requestStop(service.applicationContext, reason = "task_removed")
  }

  fun onServiceDestroyed(service: EngineService) {
    val appContext = service.applicationContext
    val sm = ensureStateMachine(appContext)
    val handler = synchronized(guard) {
      if (activeService === service) {
        activeService = null
      }
      engineHandler
    }

    if (sm.snapshot().state == EngineState.STOPPED) {
      synchronized(guard) {
        quitEngineThreadLocked()
      }
      resolveStopCallbacks()
      return
    }

    if (handler != null) {
      handler.post {
        cancelStartTimeout()
        sm.finishStop(reason = "service_destroyed")
        synchronized(guard) {
          quitEngineThreadLocked()
        }
        resolveStartCallbacks(StartResult.Failure(EngineErrorReason.SERVICE_START_FAILED))
        resolveStopCallbacks()
      }
    } else {
      cancelStartTimeout()
      sm.finishStop(reason = "service_destroyed")
      resolveStartCallbacks(StartResult.Failure(EngineErrorReason.SERVICE_START_FAILED))
      resolveStopCallbacks()
    }
  }

  fun mapStartException(t: Throwable): EngineErrorReason {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && t is ForegroundServiceStartNotAllowedException) {
      return EngineErrorReason.START_NOT_ALLOWED
    }
    if (t is SecurityException) {
      return EngineErrorReason.PERMISSION_RECORD_AUDIO_DENIED
    }
    return EngineErrorReason.SERVICE_START_FAILED
  }

  private fun performStopOnEngineThread(
    appContext: Context,
    sm: EngineStateMachine,
    reason: String?
  ) {
    cancelStartTimeout()
    val outcome = sm.beginStop(reason)
    val service = synchronized(guard) {
      activeService.also { activeService = null }
    }
    if (service != null) {
      service.stopForegroundAndSelf()
    } else {
      runCatching {
        appContext.stopService(Intent(appContext, EngineService::class.java))
      }
    }

    if (outcome != EngineStateMachine.BeginStopOutcome.ALREADY_STOPPED) {
      sm.finishStop(reason)
    }

    synchronized(guard) {
      quitEngineThreadLocked()
    }
    resolveStartCallbacks(StartResult.Failure(EngineErrorReason.SERVICE_START_FAILED))
    resolveStopCallbacks()
  }

  private fun failStartOnEngineThread(
    sm: EngineStateMachine,
    reason: EngineErrorReason,
    message: String
  ) {
    cancelStartTimeout()
    val transitioned = sm.failStart(reason, message)
    if (!transitioned) {
      sm.emitError(reason.code, message)
    }
    val service = synchronized(guard) {
      activeService.also { activeService = null }
    }
    service?.stopForegroundAndSelf()
    synchronized(guard) {
      if (sm.snapshot().state == EngineState.STOPPED) {
        quitEngineThreadLocked()
      }
    }
    resolveStartCallbacks(StartResult.Failure(reason))
  }

  private fun scheduleStartTimeoutLocked(handler: Handler, sm: EngineStateMachine) {
    startTimeoutRunnable?.let { handler.removeCallbacks(it) }
    val timeout = Runnable {
      if (sm.snapshot().state == EngineState.STARTING) {
        failStartOnEngineThread(
          sm = sm,
          reason = EngineErrorReason.SERVICE_START_FAILED,
          message = "Timed out waiting for EngineService foreground start"
        )
      }
    }
    startTimeoutRunnable = timeout
    handler.postDelayed(timeout, START_TIMEOUT_MS)
  }

  private fun cancelStartTimeout() {
    synchronized(guard) {
      val runnable = startTimeoutRunnable ?: return
      startTimeoutRunnable = null
      engineHandler?.removeCallbacks(runnable)
    }
  }

  private fun ensureStateMachine(appContext: Context): EngineStateMachine {
    synchronized(guard) {
      stateMachine?.let { return it }
      val created = EngineStateMachine(lockSet = LockManager(appContext))
      created.addListener { event ->
        for (listener in externalListeners) {
          runCatching { listener(event) }
        }
      }
      stateMachine = created
      return created
    }
  }

  private fun ensureEngineHandlerLocked(): Handler {
    val existingHandler = engineHandler
    val existingThread = engineThread
    if (existingHandler != null && existingThread != null && existingThread.isAlive) {
      return existingHandler
    }
    val thread = HandlerThread(ENGINE_THREAD_NAME).apply { start() }
    val handler = Handler(thread.looper)
    engineThread = thread
    engineHandler = handler
    return handler
  }

  private fun quitEngineThreadLocked() {
    val runnable = startTimeoutRunnable
    if (runnable != null) {
      engineHandler?.removeCallbacks(runnable)
      startTimeoutRunnable = null
    }
    val thread = engineThread
    engineThread = null
    engineHandler = null
    thread?.quitSafely()
  }

  private fun resolveStartCallbacks(result: StartResult) {
    val callbacks = synchronized(guard) {
      if (pendingStartCallbacks.isEmpty()) return
      val copy = pendingStartCallbacks.toList()
      pendingStartCallbacks.clear()
      copy
    }
    callbacks.forEach { cb -> runCatching { cb(result) } }
  }

  private fun resolveStopCallbacks() {
    val callbacks = synchronized(guard) {
      if (pendingStopCallbacks.isEmpty()) return
      val copy = pendingStopCallbacks.toList()
      pendingStopCallbacks.clear()
      copy
    }
    callbacks.forEach { cb -> runCatching { cb() } }
  }
}
