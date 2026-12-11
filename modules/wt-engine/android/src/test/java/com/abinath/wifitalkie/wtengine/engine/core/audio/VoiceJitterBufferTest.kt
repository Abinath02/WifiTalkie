package com.abinath.wifitalkie.wtengine.engine.core.audio

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class VoiceJitterBufferTest {
  private fun p(seq: Long) = byteArrayOf((seq and 0xFF).toByte())

  private fun popSeq(jb: VoiceJitterBuffer): String = when (val r = jb.pop()) {
    is JitterPop.Waiting -> "W"
    is JitterPop.Frame -> "F${r.seq}"
    is JitterPop.Missing -> "M${r.seq}"
  }

  @Test
  fun prebuffersTargetFramesThenPlaysInOrder() {
    val jb = VoiceJitterBuffer(targetFrames = 3)
    jb.push(10, p(10))
    assertEquals("W", popSeq(jb))
    jb.push(11, p(11))
    assertEquals("W", popSeq(jb))
    jb.push(12, p(12))
    assertEquals("F10", popSeq(jb))
    jb.push(13, p(13))
    assertEquals("F11", popSeq(jb))
    assertEquals("F12", popSeq(jb))
    assertEquals("F13", popSeq(jb))
    val s = jb.snapshot()
    assertEquals(4L, s.received)
    assertEquals(4L, s.played)
    assertEquals(0L, s.concealed)
  }

  @Test
  fun reorderedFramesPlayInSeqOrderAndPayloadIsKept() {
    val jb = VoiceJitterBuffer(targetFrames = 3)
    jb.push(2, p(2))
    jb.push(0, p(0))
    jb.push(1, p(1))
    val f = jb.pop() as JitterPop.Frame
    assertEquals(0L, f.seq)
    assertArrayEquals(p(0), f.payload)
    assertEquals("F1", popSeq(jb))
    assertEquals("F2", popSeq(jb))
  }

  @Test
  fun duplicatesAndLateFramesAreDropped() {
    val jb = VoiceJitterBuffer(targetFrames = 2)
    jb.push(5, p(5))
    jb.push(5, p(5))
    jb.push(6, p(6))
    assertEquals("F5", popSeq(jb))
    jb.push(5, p(5)) // already played -> late
    jb.push(4, p(4)) // before playout point -> late
    assertEquals("F6", popSeq(jb))
    val s = jb.snapshot()
    assertEquals(1L, s.duplicateDropped)
    assertEquals(2L, s.lateDropped)
  }

  @Test
  fun lostFrameIsConcealedOnce() {
    val jb = VoiceJitterBuffer(targetFrames = 2)
    jb.push(0, p(0))
    jb.push(1, p(1))
    jb.push(3, p(3))
    assertEquals("F0", popSeq(jb))
    assertEquals("F1", popSeq(jb))
    assertEquals("M2", popSeq(jb))
    assertEquals("F3", popSeq(jb))
    assertEquals(1L, jb.snapshot().concealed)
  }

  @Test
  fun underrunConcealsThenRebuffers() {
    val jb = VoiceJitterBuffer(targetFrames = 2, maxConsecutiveMissing = 3)
    jb.push(0, p(0))
    jb.push(1, p(1))
    assertEquals("F0", popSeq(jb))
    assertEquals("F1", popSeq(jb))
    // Stall: silence without consuming slot 2.
    assertEquals("M2", popSeq(jb))
    assertEquals("M2", popSeq(jb))
    assertEquals("M2", popSeq(jb))
    assertEquals("W", popSeq(jb)) // 4th empty tick -> rebuffer
    assertEquals(1L, jb.snapshot().rebuffers)
    jb.push(5, p(5))
    assertEquals("W", popSeq(jb))
    jb.push(6, p(6))
    assertEquals("F5", popSeq(jb))
  }

  @Test
  fun longGapIsSkippedNotConcealedFrameByFrame() {
    val jb = VoiceJitterBuffer(targetFrames = 2, maxConsecutiveMissing = 5)
    jb.push(0, p(0))
    jb.push(1, p(1))
    assertEquals("F0", popSeq(jb))
    jb.push(40, p(40))
    assertEquals("F1", popSeq(jb))
    assertEquals("F40", popSeq(jb))
    assertEquals(0L, jb.snapshot().concealed)
  }

  @Test
  fun overflowDropsOldestAndKeepsPlayoutConsistent() {
    val jb = VoiceJitterBuffer(targetFrames = 2, maxFrames = 4)
    for (s in 0L..5L) jb.push(s, p(s))
    val snap = jb.snapshot()
    assertEquals(2L, snap.overflowDropped)
    assertEquals(4, snap.depth)
    assertEquals("F2", popSeq(jb))
    assertEquals("F3", popSeq(jb))
    // Overflow while playing moves the playout point forward.
    for (s in 6L..9L) jb.push(s, p(s))
    assertEquals("F6", popSeq(jb))
  }

  @Test
  fun u32WrapPlaysAcrossTheBoundary() {
    val jb = VoiceJitterBuffer(targetFrames = 3)
    val a = 0xFFFF_FFFEL
    jb.push(a, p(a))
    jb.push(0xFFFF_FFFFL, p(0xFF))
    jb.push(0L, p(0))
    jb.push(1L, p(1))
    assertEquals("F${0xFFFF_FFFEL}", popSeq(jb))
    assertEquals("F${0xFFFF_FFFFL}", popSeq(jb))
    assertEquals("F0", popSeq(jb))
    assertEquals("F1", popSeq(jb))
    assertEquals(0L, jb.snapshot().lateDropped)
  }

  @Test
  fun backlogAfterAStallIsTrimmedBackToTheCatchUpThreshold() {
    val jb = VoiceJitterBuffer(targetFrames = 3, catchUpAboveFrames = 5)
    for (s in 0L..2L) jb.push(s, p(s))
    assertEquals("F0", popSeq(jb))
    // Stall, then 9 frames arrive at once.
    for (s in 3L..11L) jb.push(s, p(s))
    assertEquals(11, jb.depth()) // 1..11
    val out = ArrayList<String>()
    repeat(4) { out.add(popSeq(jb)) }
    // Each tick drops one extra frame while depth > 5, then normal playout resumes.
    assertEquals(listOf("F2", "F4", "F6", "F7"), out)
    assertEquals(4, jb.depth()) // 8..11 remain
    assertEquals("F8", popSeq(jb))
    val s = jb.snapshot()
    assertEquals(3L, s.trimmed)
    assertEquals(0L, s.concealed)
  }

  @Test
  fun stallKeepsTheSlotSoDelayedFramesStillPlay() {
    val jb = VoiceJitterBuffer(targetFrames = 2)
    jb.push(0, p(0))
    jb.push(1, p(1))
    assertEquals("F0", popSeq(jb))
    assertEquals("F1", popSeq(jb))
    assertEquals("M2", popSeq(jb)) // Wi-Fi stall
    assertEquals("M2", popSeq(jb))
    jb.push(2, p(2))
    jb.push(3, p(3))
    assertEquals("F2", popSeq(jb))
    assertEquals("F3", popSeq(jb))
    assertEquals(0L, jb.snapshot().lateDropped)
  }

  @Test
  fun catchUpPrefersTheSmallestPacketAndSkipsItsSlot() {
    val jb = VoiceJitterBuffer(targetFrames = 2, catchUpAboveFrames = 4)
    val sizes = intArrayOf(60, 60, 5, 60, 60, 60)
    for (s in 0 until 6) jb.push(s.toLong(), ByteArray(sizes[s]))
    val out = ArrayList<String>()
    repeat(5) { out.add(popSeq(jb)) }
    assertEquals(listOf("F0", "F1", "F3", "F4", "F5"), out)
    val s = jb.snapshot()
    assertEquals(1L, s.trimmed)
    assertEquals(0L, s.concealed)
    // A late duplicate of the trimmed frame is not replayed.
    jb.push(2, ByteArray(5))
    assertEquals(0, jb.depth())
  }

  @Test
  fun startNowFlushesAShortBurstBelowTarget() {
    val jb = VoiceJitterBuffer(targetFrames = 3)
    jb.push(20, p(20))
    jb.push(21, p(21))
    assertEquals("W", popSeq(jb))
    jb.startNow()
    assertEquals("F20", popSeq(jb))
    assertEquals("F21", popSeq(jb))
  }

  @Test
  fun resetStartsANewBurstWithANewSequence() {
    val jb = VoiceJitterBuffer(targetFrames = 2)
    jb.push(1000, p(0))
    jb.push(1001, p(1))
    assertEquals("F1000", popSeq(jb))
    jb.reset()
    assertEquals(0, jb.depth())
    jb.push(7, p(7)) // much lower seq from a new talker is not "late"
    jb.push(8, p(8))
    assertEquals("F7", popSeq(jb))
    assertTrue(jb.snapshot().lateDropped == 0L)
  }
}
