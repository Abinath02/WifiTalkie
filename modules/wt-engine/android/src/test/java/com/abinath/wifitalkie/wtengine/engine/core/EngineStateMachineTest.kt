package com.abinath.wifitalkie.wtengine.engine.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

class EngineStateMachineTest {

  private class FakeLockSet(private val failAcquire: Boolean = false) : LockSet {
    val acquireCount = AtomicInteger(0)
    val releaseCount = AtomicInteger(0)

    override fun acquire() {
      acquireCount.incrementAndGet()
      if (failAcquire) {
        throw IllegalStateException("Simulated lock acquire failure")
      }
    }

    override fun release() {
      releaseCount.incrementAndGet()
    }
  }

  @Test
  fun fullLifecycleTransitionsInOrderAndEmitsEvents() {
    val clock = AtomicLong(1_000L)
    val locks = FakeLockSet()
    val sm = EngineStateMachine(locks) { clock.addAndGet(10L) }
    val events = mutableListOf<EngineEvent>()
    sm.addListener { events.add(it) }

    assertEquals(EngineState.STOPPED, sm.snapshot().state)

    assertEquals(EngineStateMachine.BeginStartOutcome.ENTERED_STARTING, sm.beginStart())
    assertEquals(EngineState.STARTING, sm.snapshot().state)

    assertTrue(sm.onStarted())
    assertEquals(EngineState.RUNNING, sm.snapshot().state)

    assertEquals(EngineStateMachine.BeginStopOutcome.ENTERED_STOPPING, sm.beginStop("user_stop"))
    assertEquals(EngineState.STOPPING, sm.snapshot().state)

    assertTrue(sm.finishStop("user_stop"))
    assertEquals(EngineState.STOPPED, sm.snapshot().state)

    val stateEvents = events.filterIsInstance<EngineEvent.StateChanged>()
    assertEquals(4, events.size)
    assertEquals(
      listOf(
        EngineState.STARTING,
        EngineState.RUNNING,
        EngineState.STOPPING,
        EngineState.STOPPED
      ),
      stateEvents.map { it.state }
    )
    assertEquals("user_stop", stateEvents[2].reason)
    assertEquals("user_stop", stateEvents[3].reason)
    assertEquals(1, locks.acquireCount.get())
    assertEquals(1, locks.releaseCount.get())
  }

  @Test
  fun startWhileRunningAndStopWhileStoppedAreNoOps() {
    val locks = FakeLockSet()
    val sm = EngineStateMachine(locks) { 5_000L }
    val events = mutableListOf<EngineEvent>()
    sm.addListener { events.add(it) }

    // stop while STOPPED -> no-op
    assertEquals(EngineStateMachine.BeginStopOutcome.ALREADY_STOPPED, sm.beginStop())
    assertFalse(sm.finishStop())
    assertTrue(events.isEmpty())
    assertEquals(0, locks.acquireCount.get())
    assertEquals(0, locks.releaseCount.get())

    // Enter RUNNING
    assertEquals(EngineStateMachine.BeginStartOutcome.ENTERED_STARTING, sm.beginStart())
    assertTrue(sm.onStarted())
    val countAfterStart = events.size

    // start while RUNNING -> no-op
    assertEquals(EngineStateMachine.BeginStartOutcome.ALREADY_RUNNING, sm.beginStart())
    assertFalse(sm.onStarted())
    assertEquals(countAfterStart, events.size)
    assertEquals(1, locks.acquireCount.get())
    assertEquals(0, locks.releaseCount.get())
  }

  @Test
  fun errorDuringStartingReturnsToStoppedWithReason() {
    val locks = FakeLockSet()
    val sm = EngineStateMachine(locks) { 2_000L }
    val events = mutableListOf<EngineEvent>()
    sm.addListener { events.add(it) }

    assertEquals(EngineStateMachine.BeginStartOutcome.ENTERED_STARTING, sm.beginStart())
    assertTrue(
      sm.failStart(
        EngineErrorReason.START_NOT_ALLOWED,
        "Foreground service start not allowed in background"
      )
    )

    assertEquals(EngineState.STOPPED, sm.snapshot().state)
    assertEquals(0, locks.acquireCount.get())
    assertEquals(0, locks.releaseCount.get())

    assertEquals(3, events.size)
    val errorEvent = events.filterIsInstance<EngineEvent.ErrorOccurred>().single()
    assertEquals("START_NOT_ALLOWED", errorEvent.code)
    assertEquals("Foreground service start not allowed in background", errorEvent.message)

    val lastState = events.filterIsInstance<EngineEvent.StateChanged>().last()
    assertEquals(EngineState.STOPPED, lastState.state)
    assertEquals("START_NOT_ALLOWED", lastState.reason)
  }

  @Test
  fun hundredConcurrentStartsProduceExactlyOneStoppedToRunningTransition() {
    val clock = AtomicLong(10_000L)
    val locks = FakeLockSet()
    val sm = EngineStateMachine(locks) { clock.incrementAndGet() }
    val events = CopyOnWriteArrayList<EngineEvent>()
    sm.addListener { events.add(it) }

    val threadCount = 100
    val pool = Executors.newFixedThreadPool(threadCount)
    val readyLatch = CountDownLatch(threadCount)
    val startGate = CountDownLatch(1)
    val doneLatch = CountDownLatch(threadCount)
    val enteredStartingCount = AtomicInteger(0)
    val enteredRunningCount = AtomicInteger(0)

    for (i in 0 until threadCount) {
      pool.submit {
        readyLatch.countDown()
        startGate.await(5, TimeUnit.SECONDS)
        val outcome = sm.beginStart()
        if (outcome == EngineStateMachine.BeginStartOutcome.ENTERED_STARTING) {
          enteredStartingCount.incrementAndGet()
        }
        if (sm.onStarted()) {
          enteredRunningCount.incrementAndGet()
        }
        doneLatch.countDown()
      }
    }

    assertTrue(readyLatch.await(5, TimeUnit.SECONDS))
    startGate.countDown()
    assertTrue(doneLatch.await(10, TimeUnit.SECONDS))
    pool.shutdownNow()

    assertEquals(EngineState.RUNNING, sm.snapshot().state)
    assertEquals(1, enteredStartingCount.get())
    assertEquals(1, enteredRunningCount.get())
    assertEquals(1, locks.acquireCount.get())
    assertEquals(0, locks.releaseCount.get())

    assertEquals(2, events.size)
    assertEquals(0, events.filterIsInstance<EngineEvent.ErrorOccurred>().size)
    val states = events.filterIsInstance<EngineEvent.StateChanged>().map { it.state }
    assertEquals(listOf(EngineState.STARTING, EngineState.RUNNING), states)
  }

  @Test
  fun lockSetReleasedExactlyOnceAcrossNormalErrorAndDuplicateStopPaths() {
    // 1. Normal stop followed by redundant finishStop / onDestroy
    run {
      val locks = FakeLockSet()
      val sm = EngineStateMachine(locks) { 100L }
      assertEquals(EngineStateMachine.BeginStartOutcome.ENTERED_STARTING, sm.beginStart())
      assertTrue(sm.onStarted())
      assertEquals(1, locks.acquireCount.get())

      assertEquals(EngineStateMachine.BeginStopOutcome.ENTERED_STOPPING, sm.beginStop("stop"))
      assertTrue(sm.finishStop("stop"))
      // Redundant stop / service destroyed calls must NOT double-release locks
      assertEquals(EngineStateMachine.BeginStopOutcome.ALREADY_STOPPED, sm.beginStop("service_destroyed"))
      assertFalse(sm.finishStop("service_destroyed"))

      assertEquals(1, locks.acquireCount.get())
      assertEquals(1, locks.releaseCount.get())
    }

    // 2. Runtime error while RUNNING -> transitions to STOPPED and releases locks once
    run {
      val locks = FakeLockSet()
      val sm = EngineStateMachine(locks) { 200L }
      val events = mutableListOf<EngineEvent>()
      sm.addListener { events.add(it) }

      sm.beginStart()
      assertTrue(sm.onStarted())
      assertTrue(sm.failRunning(EngineErrorReason.SERVICE_START_FAILED, "Service lost"))
      assertFalse(sm.finishStop("service_destroyed"))

      assertEquals(EngineState.STOPPED, sm.snapshot().state)
      assertEquals(1, locks.acquireCount.get())
      assertEquals(1, locks.releaseCount.get())
      assertEquals(1, events.filterIsInstance<EngineEvent.ErrorOccurred>().size)
    }

    // 3. Direct finishStop while RUNNING (e.g., OS killed service / onDestroy)
    run {
      val locks = FakeLockSet()
      val sm = EngineStateMachine(locks) { 300L }
      sm.beginStart()
      assertTrue(sm.onStarted())
      assertTrue(sm.finishStop("service_destroyed"))
      assertFalse(sm.finishStop("service_destroyed"))

      assertEquals(EngineState.STOPPED, sm.snapshot().state)
      assertEquals(1, locks.acquireCount.get())
      assertEquals(1, locks.releaseCount.get())
    }

    // 4. Error inside lockSet.acquire() -> releases once to clean partial state and returns to STOPPED
    run {
      val locks = FakeLockSet(failAcquire = true)
      val sm = EngineStateMachine(locks) { 400L }
      val events = mutableListOf<EngineEvent>()
      sm.addListener { events.add(it) }

      sm.beginStart()
      assertFalse(sm.onStarted())

      assertEquals(EngineState.STOPPED, sm.snapshot().state)
      assertEquals(1, locks.acquireCount.get())
      assertEquals(1, locks.releaseCount.get())
      val err = events.filterIsInstance<EngineEvent.ErrorOccurred>().single()
      assertEquals("SERVICE_START_FAILED", err.code)
    }
  }
}
