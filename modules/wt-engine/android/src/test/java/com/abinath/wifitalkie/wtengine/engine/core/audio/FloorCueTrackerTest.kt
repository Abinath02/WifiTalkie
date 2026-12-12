package com.abinath.wifitalkie.wtengine.engine.core.audio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class FloorCueTrackerTest {
  private val room = 1L

  @Test
  fun ownTalkGivesPermitThenEnd() {
    val t = FloorCueTracker()
    assertNull(t.onFloor(room, "IDLE", "state", 0))
    assertEquals(FloorCue.TALK_PERMIT, t.onFloor(room, "TALKING", "state", 10))
    assertNull(t.onFloor(room, "TALKING", "state", 20)) // repeated event: no second cue
    assertEquals(FloorCue.TALK_END, t.onFloor(room, "IDLE", "idle", 30))
    assertNull(t.onFloor(room, "IDLE", "state", 40))
  }

  @Test
  fun receivingGivesNoCue() {
    val t = FloorCueTracker()
    assertNull(t.onFloor(room, "RECEIVING", "state", 0))
    assertNull(t.onFloor(room, "IDLE", "state", 10))
  }

  @Test
  fun busyIsRateLimitedPerRoom() {
    val t = FloorCueTracker(busyRepeatMs = 800)
    assertEquals(FloorCue.BUSY, t.onFloor(room, "RECEIVING", "busy", 0))
    assertNull(t.onFloor(room, "RECEIVING", "busy", 500))
    assertEquals(FloorCue.BUSY, t.onFloor(2L, "RECEIVING", "busy", 500))
    assertEquals(FloorCue.BUSY, t.onFloor(room, "RECEIVING", "busy", 900))
  }

  @Test
  fun preemptBatchPlaysOnlyFloorLost() {
    val t = FloorCueTracker()
    t.onFloor(room, "TALKING", "state", 0)
    // One floor step: StopCapture (state) then FloorLost.
    assertTrue(t.offer(room, "RECEIVING", "state", 10))
    assertFalse(t.offer(room, "RECEIVING", "floor_lost", 10))
    assertEquals(FloorCue.FLOOR_LOST, t.flush())
    assertNull(t.flush())
  }

  @Test
  fun weakerCueDoesNotReplaceStrongerInBatch() {
    val t = FloorCueTracker()
    assertTrue(t.offer(room, "RECEIVING", "busy", 0))
    t.offer(room, "TALKING", "state", 1)
    assertEquals(FloorCue.BUSY, t.flush())
  }

  @Test
  fun resetForgetsStatusAndPending() {
    val t = FloorCueTracker()
    t.offer(room, "TALKING", "state", 0)
    t.reset()
    assertNull(t.flush())
    assertEquals(FloorCue.TALK_PERMIT, t.onFloor(room, "TALKING", "state", 10))
  }
}
