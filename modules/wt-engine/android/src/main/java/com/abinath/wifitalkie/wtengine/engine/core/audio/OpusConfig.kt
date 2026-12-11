package com.abinath.wifitalkie.wtengine.engine.core.audio

/**
 * Opus stream parameters for VOICE codec `1` (Opus, 16 kHz input, mono, 20 ms frames) and the
 * codec-specific data an Android `audio/opus` MediaCodec decoder needs (RFC 7845 OpusHead +
 * pre-skip and seek pre-roll in nanoseconds). Pure, no Android types.
 */
object OpusConfig {
  const val INPUT_SAMPLE_RATE_HZ: Int = 16_000
  const val CHANNELS: Int = 1
  const val FRAME_MS: Int = 20
  const val SAMPLES_PER_FRAME_16K: Int = INPUT_SAMPLE_RATE_HZ * FRAME_MS / 1000 // 320
  const val PCM_BYTES_PER_FRAME_16K: Int = SAMPLES_PER_FRAME_16K * 2 // 640
  const val BITRATE_BPS: Int = 24_000

  /** Opus always decodes at 48 kHz internally (RFC 7845 section 5.1). */
  const val DECODE_SAMPLE_RATE_HZ: Int = 48_000
  const val SAMPLES_PER_FRAME_48K: Int = DECODE_SAMPLE_RATE_HZ * FRAME_MS / 1000 // 960

  /** Typical encoder lookahead at 48 kHz (6.5 ms). Only trims the first samples of a burst. */
  const val PRE_SKIP_SAMPLES_48K: Int = 312
  const val SEEK_PRE_ROLL_NS: Long = 80_000_000L

  /** 19-byte RFC 7845 identification header ("OpusHead"), mapping family 0. */
  fun opusHead(
    channels: Int = CHANNELS,
    preSkip: Int = PRE_SKIP_SAMPLES_48K,
    inputSampleRate: Int = INPUT_SAMPLE_RATE_HZ
  ): ByteArray {
    require(channels in 1..2) { "mapping family 0 supports 1 or 2 channels" }
    require(preSkip in 0..0xFFFF) { "preSkip must fit u16" }
    val out = ByteArray(19)
    val magic = "OpusHead".toByteArray(Charsets.US_ASCII)
    magic.copyInto(out, 0)
    out[8] = 1 // version
    out[9] = channels.toByte()
    putLe(out, 10, preSkip.toLong(), 2)
    putLe(out, 12, inputSampleRate.toLong(), 4)
    putLe(out, 16, 0L, 2) // output gain
    out[18] = 0 // channel mapping family
    return out
  }

  /** `csd-1`: pre-skip as a little-endian i64 nanosecond count. */
  fun preSkipNsLe(preSkip: Int = PRE_SKIP_SAMPLES_48K): ByteArray =
    longLe(preSkip.toLong() * 1_000_000_000L / DECODE_SAMPLE_RATE_HZ)

  /** `csd-2`: seek pre-roll as a little-endian i64 nanosecond count. */
  fun seekPreRollNsLe(): ByteArray = longLe(SEEK_PRE_ROLL_NS)

  fun longLe(v: Long): ByteArray {
    val out = ByteArray(8)
    putLe(out, 0, v, 8)
    return out
  }

  /** Peak level of PCM16 little-endian samples in dBFS (-90 for silence). */
  fun peakDbfs(pcm: ByteArray, offset: Int, length: Int): Double {
    var peak = 0
    var i = offset
    val end = offset + (length and 1.inv())
    while (i < end) {
      val s = ((pcm[i].toInt() and 0xFF) or (pcm[i + 1].toInt() shl 8)).toShort().toInt()
      val a = if (s < 0) -s else s
      if (a > peak) peak = a
      i += 2
    }
    if (peak == 0) return -90.0
    return (20.0 * Math.log10(peak / 32768.0)).coerceAtLeast(-90.0)
  }

  private fun putLe(out: ByteArray, at: Int, v: Long, n: Int) {
    for (k in 0 until n) {
      out[at + k] = ((v ushr (8 * k)) and 0xFF).toByte()
    }
  }
}
