package com.abinath.wifitalkie.wtengine.engine.core.safety

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ManDownLogicTest {
  private fun still(l: ManDownLogic, fromMs: Long, toMs: Long, stepMs: Long = 20L): String? {
    var t = fromMs
    var out: String? = null
    while (t <= toMs) {
      val r = l.onSample(t, 0.0, 0.0, 9.81)
      if (r != null && out == null) out = r
      t += stepMs
    }
    return out
  }

  @Test
  fun stillPhoneRaisesManDownOnceAfterTimeout() {
    val l = ManDownLogic(stillMs = 10_000L)
    assertNull(still(l, 0L, 9_900L))
    assertEquals(ManDownLogic.REASON_MANDOWN, still(l, 9_920L, 10_200L))
    assertNull(still(l, 10_220L, 30_000L))
    l.reset(30_000L)
    assertNull(still(l, 30_020L, 39_000L))
    assertEquals(ManDownLogic.REASON_MANDOWN, still(l, 39_020L, 41_000L))
  }

  @Test
  fun movementKeepsResettingTheTimer() {
    val l = ManDownLogic(stillMs = 10_000L)
    var t = 0L
    while (t < 60_000L) {
      // A step every 2 s.
      val z = if (t % 2_000L == 0L) 13.0 else 9.81
      assertNull(l.onSample(t, 0.0, 0.0, z))
      t += 20L
    }
  }

  @Test
  fun freeFallThenImpactThenStillIsAFall() {
    val l = ManDownLogic(stillMs = 90_000L, fallStillMs = 3_000L)
    assertNull(still(l, 0L, 1_000L))
    var t = 1_020L
    while (t <= 1_300L) { // 280 ms of free fall
      assertNull(l.onSample(t, 0.0, 0.0, 0.5)); t += 20L
    }
    assertNull(l.onSample(1_320L, 20.0, 15.0, 10.0)) // impact ~27 m/s^2
    assertNull(l.onSample(1_340L, 3.0, 2.0, 12.0)) // bounce
    assertEquals(ManDownLogic.REASON_FALL, still(l, 1_360L, 5_000L))
  }

  @Test
  fun dropWithoutImpactOrGettingUpIsNotAFall() {
    val l = ManDownLogic(stillMs = 90_000L, fallStillMs = 3_000L)
    var t = 0L
    while (t <= 200L) { assertNull(l.onSample(t, 0.0, 0.0, 0.5)); t += 20L }
    // Soft landing: no impact spike.
    assertNull(still(l, 220L, 6_000L))

    // Impact, but the person keeps moving.
    t = 6_020L
    while (t <= 6_200L) { assertNull(l.onSample(t, 0.0, 0.0, 0.5)); t += 20L }
    assertNull(l.onSample(6_220L, 25.0, 0.0, 5.0))
    t = 6_240L
    while (t <= 20_000L) {
      val z = if (t % 1_000L == 0L) 14.0 else 9.81
      assertNull(l.onSample(t, 0.0, 0.0, z)); t += 20L
    }
  }
}