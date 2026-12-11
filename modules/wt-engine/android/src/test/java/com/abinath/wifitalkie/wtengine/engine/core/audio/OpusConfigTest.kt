package com.abinath.wifitalkie.wtengine.engine.core.audio

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Test

class OpusConfigTest {
  @Test
  fun opusHeadMatchesRfc7845Layout() {
    val h = OpusConfig.opusHead()
    assertEquals(19, h.size)
    assertEquals("OpusHead", String(h, 0, 8, Charsets.US_ASCII))
    assertEquals(1, h[8].toInt()) // version
    assertEquals(1, h[9].toInt()) // mono
    assertEquals(312, (h[10].toInt() and 0xFF) or ((h[11].toInt() and 0xFF) shl 8))
    val rate = (h[12].toInt() and 0xFF) or ((h[13].toInt() and 0xFF) shl 8) or
      ((h[14].toInt() and 0xFF) shl 16) or ((h[15].toInt() and 0xFF) shl 24)
    assertEquals(16_000, rate)
    assertEquals(0, h[16].toInt())
    assertEquals(0, h[17].toInt())
    assertEquals(0, h[18].toInt()) // mapping family 0
  }

  @Test
  fun csdNanosecondValuesAreLittleEndian() {
    // 312 samples at 48 kHz = 6.5 ms = 6_500_000 ns
    assertArrayEquals(OpusConfig.longLe(6_500_000L), OpusConfig.preSkipNsLe())
    assertArrayEquals(
      byteArrayOf(0x00, 0xB4.toByte(), 0xC4.toByte(), 0x04, 0, 0, 0, 0),
      OpusConfig.seekPreRollNsLe()
    )
  }

  @Test
  fun frameSizes() {
    assertEquals(320, OpusConfig.SAMPLES_PER_FRAME_16K)
    assertEquals(640, OpusConfig.PCM_BYTES_PER_FRAME_16K)
    assertEquals(960, OpusConfig.SAMPLES_PER_FRAME_48K)
  }

  @Test
  fun peakDbfs() {
    assertEquals(-90.0, OpusConfig.peakDbfs(ByteArray(640), 0, 640), 0.0)
    val full = byteArrayOf(0x00, 0x80.toByte(), 0, 0) // -32768
    assertEquals(0.0, OpusConfig.peakDbfs(full, 0, 4), 1e-9)
    val half = byteArrayOf(0x00, 0x40, 0, 0) // 16384
    assertEquals(-6.0206, OpusConfig.peakDbfs(half, 0, 4), 1e-3)
  }
}
