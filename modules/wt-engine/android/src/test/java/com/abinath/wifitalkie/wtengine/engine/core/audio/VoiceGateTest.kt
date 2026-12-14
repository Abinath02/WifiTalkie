package com.abinath.wifitalkie.wtengine.engine.core.audio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class VoiceGateTest {
  private fun p(i: Int) = byteArrayOf(i.toByte())
  private fun ids(list: List<ByteArray>) = list.map { it[0].toInt() }

  @Test
  fun hysteresisNeedsAttackAndClosesBelowLowThreshold() {
    val v = VadHysteresis(openProb = 0.6f, closeProb = 0.3f, attackFrames = 2)
    assertFalse(v.update(0.9f))
    assertTrue(v.update(0.9f))
    assertTrue(v.update(0.4f)) // between thresholds: stays on
    assertFalse(v.update(0.2f))
    assertFalse(v.update(0.9f)) // attack again
    assertTrue(v.update(0.7f))
  }

  @Test
  fun manualBurstSendsEverythingWithTrimOff() {
    val g = TxGate(trim = false)
    g.offer(p(1), false) // before the burst: kept, not sent
    assertTrue(g.startBurst(sendPreRoll = false).isEmpty())
    assertEquals(listOf(2), ids(g.offer(p(2), false)))
    assertEquals(listOf(3), ids(g.offer(p(3), true)))
  }

  @Test
  fun trimStopsAfterHangoverAndResumesWithPreRoll() {
    val g = TxGate(trim = true, preRollFrames = 2, hangoverFrames = 3)
    g.startBurst(sendPreRoll = false)
    assertEquals(listOf(1), ids(g.offer(p(1), true)))
    // three silent frames still go out (hangover)
    for (i in 2..4) assertEquals(listOf(i), ids(g.offer(p(i), false)))
    // then silence is held back
    for (i in 5..9) assertTrue(g.offer(p(i), false).isEmpty())
    // speech: the last two held frames (pre-roll) go first
    assertEquals(listOf(8, 9, 10), ids(g.offer(p(10), true)))
    assertEquals(3L, g.trimmedFrames) // 5, 6, 7 never sent
    assertEquals(listOf(11), ids(g.offer(p(11), false)))
  }

  @Test
  fun voxBurstStartsWithPreRoll() {
    val g = TxGate(trim = true, preRollFrames = 2, voxPreRollFrames = 4)
    g.setVoxPreRoll(true)
    for (i in 1..6) assertTrue(g.offer(p(i), i > 3).isEmpty())
    assertEquals(listOf(3, 4, 5, 6), ids(g.startBurst(sendPreRoll = true)))
    assertEquals(listOf(7), ids(g.offer(p(7), true)))
    g.stopBurst()
    assertFalse(g.inBurst)
    assertTrue(g.offer(p(8), true).isEmpty())
  }

  @Test
  fun heldSilenceAtBurstEndCountsAsTrimmed() {
    val g = TxGate(trim = true, preRollFrames = 2, hangoverFrames = 0)
    g.startBurst(sendPreRoll = false)
    g.offer(p(1), false)
    g.offer(p(2), false)
    g.countHeldAsTrimmed()
    g.stopBurst()
    assertEquals(2L, g.trimmedFrames)
  }

  @Test
  fun voxPressesAfterAttackAndReleasesAfterHangover() {
    val v = VoxController(attackFrames = 3, hangoverMs = 1_000L, guardMs = 500L)
    var t = 10_000L
    assertEquals(VoxAction.NONE, v.onFrame(true, t, channelFree = true))
    t += 20
    assertEquals(VoxAction.NONE, v.onFrame(true, t, channelFree = true))
    t += 20
    assertEquals(VoxAction.PRESS, v.onFrame(true, t, channelFree = true))
    assertTrue(v.holding)
    t += 500
    assertEquals(VoxAction.NONE, v.onFrame(true, t, channelFree = false))
    t += 980
    assertEquals(VoxAction.NONE, v.onFrame(false, t, channelFree = false))
    t += 20
    assertEquals(VoxAction.RELEASE, v.onFrame(false, t, channelFree = false))
    assertFalse(v.holding)
  }

  @Test
  fun voxWaitsForFreeChannelAndRxGuard() {
    val v = VoxController(attackFrames = 1, hangoverMs = 1_000L, guardMs = 500L)
    assertEquals(VoxAction.NONE, v.onFrame(true, 1_000L, channelFree = false))
    v.noteRx(1_000L)
    assertEquals(VoxAction.NONE, v.onFrame(true, 1_400L, channelFree = true))
    assertEquals(VoxAction.PRESS, v.onFrame(true, 1_500L, channelFree = true))
    v.reset()
    assertFalse(v.holding)
  }
}
