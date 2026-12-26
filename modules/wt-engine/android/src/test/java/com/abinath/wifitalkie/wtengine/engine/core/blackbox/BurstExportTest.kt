package com.abinath.wifitalkie.wtengine.engine.core.blackbox

import java.io.ByteArrayOutputStream
import java.security.MessageDigest
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** The Swift twin has the same cases (BurstExportTests.swift). */
class BurstExportTest {
  private fun pkt(i: Int, n: Int) = ByteArray(n) { k -> if (k == 0) 0x48 else (i * 7 + k).toByte() }

  private val a = listOf(10L to pkt(0, 40), 11L to pkt(1, 255), 14L to pkt(2, 300), 15L to byteArrayOf(3))
    .map { (seq, p) -> BurstPacket(seq, 0L, p) }
  private val b = (0 until 120).map { BurstPacket(it.toLong(), 0L, pkt(it, if (it < 45) 1400 else 20 + it)) }

  private fun write(parts: List<ExportPart>, read: (String) -> List<BurstPacket>?): ByteArray? {
    val out = ByteArrayOutputStream()
    return if (BurstExport.write(parts, read, out)) out.toByteArray() else null
  }

  @Test
  fun matchesTheReferenceWriter() {
    // Bytes from a separate writer in Python: loss, a broken packet, packets of 255 and more bytes,
    // full pages, and a Tamil name.
    val file = write(
      listOf(
        ExportPart("a", "2026-12-26 14:05:12 Ravi, Ch 1"),
        ExportPart("gone", "x"),
        ExportPart("b", "2026-12-26 14:06:00 மாலா, Ch 2")
      )
    ) { mapOf("a" to a, "b" to b)[it] }!!
    assertEquals(72_076, file.size)
    val sha = MessageDigest.getInstance("SHA-256").digest(file).joinToString("") { "%02x".format(it) }
    assertEquals("a0e161890d85be258b95f311f280e0f1b28362ca0b79bfb54286480338a3e4d3", sha)
  }

  @Test
  fun writesNothingWithoutRecordings() {
    assertEquals(null, write(listOf(ExportPart("x", "x"))) { null })
    assertEquals(null, write(listOf(ExportPart("x", "x"))) { emptyList() })
    val out = ByteArrayOutputStream()
    assertFalse(BurstExport.write(emptyList(), { a }, out))
    assertEquals(0, out.size())
  }

  @Test
  fun readsTheLengthOfAPacket() {
    fun samples(vararg b: Int) = BurstExport.samplesIn(ByteArray(b.size) { b[it].toByte() })
    assertEquals(960, samples(0x48, 1)) // SILK 20 ms
    assertEquals(2880, samples(0x18, 1)) // SILK 60 ms
    assertEquals(120, samples(0x80, 1)) // CELT 2.5 ms
    assertEquals(1920, samples(0x49, 1)) // two frames
    assertEquals(2880, samples(0x4B, 3))
    assertEquals(0, samples(0x4B)) // no count
    assertEquals(0, samples(0x1B, 63)) // more than 120 ms
    assertEquals(0, samples())
  }

  @Test
  fun keepsTheTagsOnOnePage() {
    val label = "\n" + "நீ".repeat(100)
    val one = listOf(BurstPacket(0L, 0L, pkt(0, 40)))
    val file = write(List(BurstExport.MAX_PARTS + 50) { ExportPart("$it", label) }) { one }!!
    val text = String(file, Charsets.UTF_8)
    assertTrue(text.contains("CHAPTER200NAME= "))
    assertFalse(text.contains("CHAPTER201"))
    // Cut at a whole character: 79 of them after the line break, which became a space.
    val first = text.substringAfter("CHAPTER001NAME= ").take(80)
    assertEquals("நீ".repeat(40).take(79), first.take(79))
    assertFalse(first.contains('\uFFFD'))
  }

  @Test
  fun countsLossUpToHalfASecond() {
    val far = listOf(BurstPacket(0L, 0L, byteArrayOf(1)), BurstPacket(9_000L, 0L, byteArrayOf(2)))
    val frames = burstFrames(far)
    assertEquals(27, frames.size)
    assertArrayEquals(byteArrayOf(2), frames.last())
    assertEquals(25, frames.count { it == null })
  }
}
