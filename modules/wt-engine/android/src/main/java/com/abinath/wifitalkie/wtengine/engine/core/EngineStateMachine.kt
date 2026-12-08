package com.abinath.wifitalkie.wtengine.engine.core

import java.util.concurrent.CopyOnWriteArrayList

class EngineStateMachine(
  private val lockSet: LockSet,
  private val clockMs: () -> Long = { System.currentTimeMillis() }
) {
  data class Snapshot(
    val state: EngineState,
    val sinceMs: Long
  )

  enum class BeginStartOutcome {
    ENTERED_STARTING,
    ALREADY_STARTING,
    ALREADY_RUNNING,
    BUSY_STOPPING
  }

  enum class BeginStopOutcome {
    ENTERED_STOPPING,
    CANCELLED_STARTING,
    ALREADY_STOPPED,
    ALREADY_STOPPING
  }

  private val guard = Any()
  private val emitGuard = Any()
  private var state: EngineState = EngineState.STOPPED
  private var sinceMs: Long = clockMs()
  private var locksHeld: Boolean = false
  private val pendingEvents = ArrayDeque<EngineEvent>()
  private val listeners = CopyOnWriteArrayList<(EngineEvent) -> Unit>()

  fun snapshot(): Snapshot = synchronized(guard) {
    Snapshot(state = state, sinceMs = sinceMs)
  }

  fun addListener(listener: (EngineEvent) -> Unit): () -> Unit {
    listeners.add(listener)
    return { listeners.remove(listener) }
  }

  fun emitError(code: String, message: String) {
    synchronized(guard) {
      pendingEvents.addLast(EngineEvent.ErrorOccurred(code = code, message = message, tsMs = clockMs()))
    }
    drainEvents()
  }

  fun beginStart(): BeginStartOutcome {
    val outcome = synchronized(guard) {
      when (state) {
        EngineState.STOPPED -> {
          val now = clockMs()
          state = EngineState.STARTING
          sinceMs = now
          pendingEvents.addLast(EngineEvent.StateChanged(state = EngineState.STARTING, reason = null, tsMs = now))
          BeginStartOutcome.ENTERED_STARTING
        }
        EngineState.STARTING -> BeginStartOutcome.ALREADY_STARTING
        EngineState.RUNNING -> BeginStartOutcome.ALREADY_RUNNING
        EngineState.STOPPING -> BeginStartOutcome.BUSY_STOPPING
      }
    }
    drainEvents()
    return outcome
  }

  fun onStarted(): Boolean {
    val enteredRunning = synchronized(guard) {
      if (state != EngineState.STARTING) {
        return@synchronized false
      }
      val acquireFailure = try {
        if (!locksHeld) {
          lockSet.acquire()
          locksHeld = true
        }
        null
      } catch (t: Throwable) {
        t
      }

      if (acquireFailure != null) {
        releaseLocksLocked(forceEvenIfUnmarked = true)
        val now = clockMs()
        state = EngineState.STOPPED
        sinceMs = now
        val reason = EngineErrorReason.SERVICE_START_FAILED.code
        pendingEvents.addLast(
          EngineEvent.ErrorOccurred(
            code = reason,
            message = acquireFailure.message ?: "Failed to acquire engine locks",
            tsMs = now
          )
        )
        pendingEvents.addLast(
          EngineEvent.StateChanged(state = EngineState.STOPPED, reason = reason, tsMs = now)
        )
        return@synchronized false
      }

      val now = clockMs()
      state = EngineState.RUNNING
      sinceMs = now
      pendingEvents.addLast(EngineEvent.StateChanged(state = EngineState.RUNNING, reason = null, tsMs = now))
      true
    }
    drainEvents()
    return enteredRunning
  }

  fun failStart(reason: EngineErrorReason, message: String): Boolean {
    val transitioned = synchronized(guard) {
      if (state != EngineState.STARTING) {
        return@synchronized false
      }
      releaseLocksLocked(forceEvenIfUnmarked = false)
      val now = clockMs()
      state = EngineState.STOPPED
      sinceMs = now
      pendingEvents.addLast(EngineEvent.ErrorOccurred(code = reason.code, message = message, tsMs = now))
      pendingEvents.addLast(EngineEvent.StateChanged(state = EngineState.STOPPED, reason = reason.code, tsMs = now))
      true
    }
    drainEvents()
    return transitioned
  }

  fun beginStop(reason: String? = null): BeginStopOutcome {
    val outcome = synchronized(guard) {
      when (state) {
        EngineState.STOPPED -> BeginStopOutcome.ALREADY_STOPPED
        EngineState.STOPPING -> BeginStopOutcome.ALREADY_STOPPING
        EngineState.STARTING -> {
          releaseLocksLocked(forceEvenIfUnmarked = false)
          val now = clockMs()
          state = EngineState.STOPPED
          sinceMs = now
          pendingEvents.addLast(EngineEvent.StateChanged(state = EngineState.STOPPED, reason = reason, tsMs = now))
          BeginStopOutcome.CANCELLED_STARTING
        }
        EngineState.RUNNING -> {
          val now = clockMs()
          state = EngineState.STOPPING
          sinceMs = now
          pendingEvents.addLast(EngineEvent.StateChanged(state = EngineState.STOPPING, reason = reason, tsMs = now))
          BeginStopOutcome.ENTERED_STOPPING
        }
      }
    }
    drainEvents()
    return outcome
  }

  fun finishStop(reason: String? = null): Boolean {
    val transitioned = synchronized(guard) {
      when (state) {
        EngineState.STOPPED -> {
          releaseLocksLocked(forceEvenIfUnmarked = false)
          false
        }
        EngineState.STARTING -> {
          releaseLocksLocked(forceEvenIfUnmarked = false)
          val now = clockMs()
          state = EngineState.STOPPED
          sinceMs = now
          pendingEvents.addLast(EngineEvent.StateChanged(state = EngineState.STOPPED, reason = reason, tsMs = now))
          true
        }
        EngineState.RUNNING -> {
          val stoppingNow = clockMs()
          state = EngineState.STOPPING
          sinceMs = stoppingNow
          pendingEvents.addLast(EngineEvent.StateChanged(state = EngineState.STOPPING, reason = reason, tsMs = stoppingNow))
          releaseLocksLocked(forceEvenIfUnmarked = false)
          val stoppedNow = clockMs()
          state = EngineState.STOPPED
          sinceMs = stoppedNow
          pendingEvents.addLast(EngineEvent.StateChanged(state = EngineState.STOPPED, reason = reason, tsMs = stoppedNow))
          true
        }
        EngineState.STOPPING -> {
          releaseLocksLocked(forceEvenIfUnmarked = false)
          val now = clockMs()
          state = EngineState.STOPPED
          sinceMs = now
          pendingEvents.addLast(EngineEvent.StateChanged(state = EngineState.STOPPED, reason = reason, tsMs = now))
          true
        }
      }
    }
    drainEvents()
    return transitioned
  }

  fun failRunning(reason: EngineErrorReason, message: String): Boolean {
    val transitioned = synchronized(guard) {
      when (state) {
        EngineState.STOPPED -> false
        EngineState.STARTING -> {
          releaseLocksLocked(forceEvenIfUnmarked = false)
          val now = clockMs()
          state = EngineState.STOPPED
          sinceMs = now
          pendingEvents.addLast(EngineEvent.ErrorOccurred(code = reason.code, message = message, tsMs = now))
          pendingEvents.addLast(EngineEvent.StateChanged(state = EngineState.STOPPED, reason = reason.code, tsMs = now))
          true
        }
        EngineState.RUNNING -> {
          val errNow = clockMs()
          pendingEvents.addLast(EngineEvent.ErrorOccurred(code = reason.code, message = message, tsMs = errNow))
          state = EngineState.STOPPING
          sinceMs = errNow
          pendingEvents.addLast(EngineEvent.StateChanged(state = EngineState.STOPPING, reason = reason.code, tsMs = errNow))
          releaseLocksLocked(forceEvenIfUnmarked = false)
          val stoppedNow = clockMs()
          state = EngineState.STOPPED
          sinceMs = stoppedNow
          pendingEvents.addLast(EngineEvent.StateChanged(state = EngineState.STOPPED, reason = reason.code, tsMs = stoppedNow))
          true
        }
        EngineState.STOPPING -> {
          val errNow = clockMs()
          pendingEvents.addLast(EngineEvent.ErrorOccurred(code = reason.code, message = message, tsMs = errNow))
          releaseLocksLocked(forceEvenIfUnmarked = false)
          state = EngineState.STOPPED
          sinceMs = errNow
          pendingEvents.addLast(EngineEvent.StateChanged(state = EngineState.STOPPED, reason = reason.code, tsMs = errNow))
          true
        }
      }
    }
    drainEvents()
    return transitioned
  }

  private fun releaseLocksLocked(forceEvenIfUnmarked: Boolean) {
    if (locksHeld || forceEvenIfUnmarked) {
      locksHeld = false
      runCatching { lockSet.release() }
    }
  }

  private fun drainEvents() {
    synchronized(emitGuard) {
      while (true) {
        val next = synchronized(guard) {
          if (pendingEvents.isEmpty()) null else pendingEvents.removeFirst()
        } ?: break
        for (listener in listeners) {
          runCatching { listener(next) }
        }
      }
    }
  }
}
