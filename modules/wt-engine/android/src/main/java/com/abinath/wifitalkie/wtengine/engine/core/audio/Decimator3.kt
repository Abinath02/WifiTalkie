package com.abinath.wifitalkie.wtengine.engine.core.audio

/**
 * 48 kHz -> 16 kHz (factor 3) for the capture path (ADR-047): RNNoise runs at 48 kHz, the Opus
 * encoder takes 16 kHz. A Blackman-windowed sinc low-pass (cut-off 6.8 kHz, 95 taps, DC gain 1,
 * delay 47 input samples = ~1 ms) stops 8 kHz+ content folding back into the voice band.
 * Streaming: keeps the last taps-1 inputs between calls. Not thread-safe (one capture thread).
 */
class Decimator3(
  val taps: Int = DEFAULT_TAPS,
  cutoffHz: Double = DEFAULT_CUTOFF_HZ,
  inputRateHz: Int = 48_000
) {
  companion object {
    const val FACTOR: Int = 3
    const val DEFAULT_TAPS: Int = 95
    const val DEFAULT_CUTOFF_HZ: Double = 6_800.0
  }

  private val h = FloatArray(taps)
  private var work = FloatArray(0)
  private val history = FloatArray(taps - 1)

  init {
    require(taps >= 3 && taps % 2 == 1) { "taps must be odd and >= 3" }
    val fc = cutoffHz / inputRateHz
    val mid = (taps - 1) / 2.0
    var sum = 0.0
    val raw = DoubleArray(taps)
    for (k in 0 until taps) {
      val x = k - mid
      val sinc = if (x == 0.0) 2.0 * fc else Math.sin(2.0 * Math.PI * fc * x) / (Math.PI * x)
      val w = 0.42 - 0.5 * Math.cos(2.0 * Math.PI * k / (taps - 1)) +
        0.08 * Math.cos(4.0 * Math.PI * k / (taps - 1))
      raw[k] = sinc * w
      sum += raw[k]
    }
    for (k in 0 until taps) h[k] = (raw[k] / sum).toFloat()
  }

  /**
   * Filters [inLen] samples of [input] (a multiple of 3) and writes inLen/3 samples to [out].
   * Returns the number written.
   */
  fun process(input: FloatArray, inLen: Int, out: FloatArray): Int {
    require(inLen % FACTOR == 0) { "inLen must be a multiple of 3" }
    val n = inLen / FACTOR
    require(out.size >= n) { "out too small" }
    val hist = taps - 1
    if (work.size < hist + inLen) work = FloatArray(hist + inLen)
    history.copyInto(work, 0)
    input.copyInto(work, hist, 0, inLen)
    for (m in 0 until n) {
      val newest = hist + m * FACTOR
      var acc = 0f
      for (k in 0 until taps) acc += h[k] * work[newest - k]
      out[m] = acc
    }
    work.copyInto(history, 0, inLen, inLen + hist)
    return n
  }

  fun reset() = history.fill(0f)
}

/** PCM16 helpers for the capture path. */
object Pcm16 {
  /** Writes [n] float samples (PCM16 scale) as little-endian PCM16, clamped. */
  fun toBytes(src: FloatArray, n: Int, dst: ByteArray) {
    for (i in 0 until n) {
      val v = src[i]
      val s = when {
        v >= 32767f -> 32767
        v <= -32768f -> -32768
        else -> Math.round(v)
      }
      dst[2 * i] = (s and 0xFF).toByte()
      dst[2 * i + 1] = ((s shr 8) and 0xFF).toByte()
    }
  }

  /** Mean square of [n] samples (PCM16 scale). */
  fun meanSquare(src: FloatArray, n: Int): Double {
    var acc = 0.0
    for (i in 0 until n) acc += src[i].toDouble() * src[i]
    return if (n == 0) 0.0 else acc / n
  }

  /** RMS level in dBFS for a mean square (PCM16 scale); -90 for silence. */
  fun dbfs(meanSquare: Double): Double {
    if (meanSquare <= 0.0) return -90.0
    return (10.0 * Math.log10(meanSquare / (32768.0 * 32768.0))).coerceAtLeast(-90.0)
  }
}
