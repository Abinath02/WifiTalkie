package com.abinath.wifitalkie.wtengine.engine.core.audio

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class Decimator3Test {
  /** Feeds [seconds] of a 48 kHz sine in 960-sample frames; returns output RMS after warm-up. */
  private fun rmsOut(freqHz: Double, amplitude: Double = 10_000.0): Double {
    val d = Decimator3()
    val frame = FloatArray(960)
    val out = FloatArray(320)
    var t = 0L
    var acc = 0.0
    var n = 0
    for (f in 0 until 50) {
      for (i in 0 until 960) {
        frame[i] = (amplitude * Math.sin(2.0 * Math.PI * freqHz * t / 48_000.0)).toFloat()
        t += 1
      }
      val got = d.process(frame, 960, out)
      assertEquals(320, got)
      if (f >= 5) {
        acc += Pcm16.meanSquare(out, got) * got
        n += got
      }
    }
    return Math.sqrt(acc / n)
  }

  private fun gainDb(freqHz: Double): Double =
    20.0 * Math.log10(rmsOut(freqHz) / (10_000.0 / Math.sqrt(2.0)))

  @Test
  fun voiceBandPassesFlat() {
    for (f in listOf(200.0, 1_000.0, 3_000.0, 5_000.0)) {
      val g = gainDb(f)
      assertTrue("gain at $f Hz was $g dB", Math.abs(g) < 0.5)
    }
  }

  @Test
  fun aliasBandIsStopped() {
    for (f in listOf(9_000.0, 12_000.0, 20_000.0)) {
      val g = gainDb(f)
      assertTrue("gain at $f Hz was $g dB", g < -40.0)
    }
  }

  @Test
  fun dcHasUnityGainAndStateCarriesAcrossFrames() {
    val d = Decimator3()
    val frame = FloatArray(960) { 1_000f }
    val out = FloatArray(320)
    d.process(frame, 960, out)
    d.process(frame, 960, out)
    for (v in out) assertEquals(1_000f, v, 0.5f)
  }

  @Test
  fun pcm16ClampsAndIsLittleEndian() {
    val bytes = ByteArray(6)
    Pcm16.toBytes(floatArrayOf(40_000f, -40_000f, 258f), 3, bytes)
    assertEquals(0xFF.toByte(), bytes[0])
    assertEquals(0x7F.toByte(), bytes[1])
    assertEquals(0x00.toByte(), bytes[2])
    assertEquals(0x80.toByte(), bytes[3])
    assertEquals(0x02.toByte(), bytes[4])
    assertEquals(0x01.toByte(), bytes[5])
    assertEquals(-90.0, Pcm16.dbfs(0.0), 0.0)
    assertEquals(0.0, Pcm16.dbfs(32768.0 * 32768.0), 1e-9)
  }
}
