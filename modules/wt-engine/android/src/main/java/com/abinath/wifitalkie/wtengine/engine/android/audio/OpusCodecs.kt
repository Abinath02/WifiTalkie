package com.abinath.wifitalkie.wtengine.engine.android.audio

import android.media.MediaCodec
import android.media.MediaFormat
import com.abinath.wifitalkie.wtengine.engine.core.audio.OpusConfig
import java.io.Closeable
import java.nio.ByteBuffer

private const val MIME_OPUS = "audio/opus"
private const val INPUT_TIMEOUT_US = 10_000L

/**
 * Opus encoder on the platform `audio/opus` MediaCodec (Codec2 software encoder, API 29+).
 * Input: PCM16 mono 16 kHz, one 20 ms frame (640 B) per [encode] call. Output: raw Opus packets
 * (codec-config buffers are skipped; receivers build their own OpusHead).
 * Not thread-safe: use from the capture thread only.
 */
class OpusEncoderMc(bitrateBps: Int = OpusConfig.BITRATE_BPS) : Closeable {
  private val codec: MediaCodec = MediaCodec.createEncoderByType(MIME_OPUS)
  private val info = MediaCodec.BufferInfo()
  private var closed = false

  init {
    val fmt = MediaFormat.createAudioFormat(MIME_OPUS, OpusConfig.INPUT_SAMPLE_RATE_HZ, OpusConfig.CHANNELS)
    fmt.setInteger(MediaFormat.KEY_BIT_RATE, bitrateBps)
    fmt.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, OpusConfig.PCM_BYTES_PER_FRAME_16K * 2)
    try {
      codec.configure(fmt, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
      codec.start()
    } catch (t: Throwable) {
      runCatching { codec.release() }
      throw t
    }
  }

  /** Queues one PCM frame and hands every Opus packet that is ready to [onPacket]. */
  fun encode(pcm: ByteArray, length: Int, ptsUs: Long, onPacket: (ByteArray) -> Unit): Boolean {
    val inIdx = codec.dequeueInputBuffer(INPUT_TIMEOUT_US)
    if (inIdx < 0) {
      drain(onPacket)
      return false
    }
    val inBuf: ByteBuffer = codec.getInputBuffer(inIdx) ?: return false
    inBuf.clear()
    inBuf.put(pcm, 0, length)
    codec.queueInputBuffer(inIdx, 0, length, ptsUs, 0)
    drain(onPacket)
    return true
  }

  /** Drops queued input/output and codec state so the next burst starts clean. */
  fun reset() {
    codec.flush()
  }

  private fun drain(onPacket: (ByteArray) -> Unit) {
    while (true) {
      val outIdx = codec.dequeueOutputBuffer(info, 0L)
      if (outIdx < 0) {
        if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) continue
        return
      }
      val isConfig = (info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0
      if (!isConfig && info.size > 0) {
        val outBuf = codec.getOutputBuffer(outIdx)
        if (outBuf != null) {
          outBuf.position(info.offset)
          outBuf.limit(info.offset + info.size)
          val packet = ByteArray(info.size)
          outBuf.get(packet)
          onPacket(packet)
        }
      }
      codec.releaseOutputBuffer(outIdx, false)
    }
  }

  override fun close() {
    if (closed) return
    closed = true
    runCatching { codec.stop() }
    runCatching { codec.release() }
  }
}

/**
 * Opus decoder on the platform `audio/opus` MediaCodec. Output: PCM16 mono at
 * [outputSampleRate] (48 kHz unless the codec reports otherwise). One instance per talk burst.
 * Not thread-safe: use from the playback thread only.
 */
class OpusDecoderMc : Closeable {
  private val codec: MediaCodec = MediaCodec.createDecoderByType(MIME_OPUS)
  private val info = MediaCodec.BufferInfo()
  private var closed = false

  @Volatile var outputSampleRate: Int = OpusConfig.DECODE_SAMPLE_RATE_HZ
    private set

  init {
    val fmt = MediaFormat.createAudioFormat(MIME_OPUS, OpusConfig.DECODE_SAMPLE_RATE_HZ, OpusConfig.CHANNELS)
    fmt.setByteBuffer("csd-0", ByteBuffer.wrap(OpusConfig.opusHead()))
    fmt.setByteBuffer("csd-1", ByteBuffer.wrap(OpusConfig.preSkipNsLe()))
    fmt.setByteBuffer("csd-2", ByteBuffer.wrap(OpusConfig.seekPreRollNsLe()))
    try {
      codec.configure(fmt, null, null, 0)
      codec.start()
    } catch (t: Throwable) {
      runCatching { codec.release() }
      throw t
    }
  }

  /**
   * Queues one Opus packet and writes decoded PCM to [onPcm] (buffer, offset, length).
   * Waits up to [outputTimeoutUs] for the first output buffer of this call.
   */
  fun decode(
    packet: ByteArray,
    ptsUs: Long,
    outputTimeoutUs: Long,
    onPcm: (ByteArray, Int, Int) -> Unit
  ): Boolean {
    val inIdx = codec.dequeueInputBuffer(INPUT_TIMEOUT_US)
    if (inIdx < 0) {
      drain(0L, onPcm)
      return false
    }
    val inBuf = codec.getInputBuffer(inIdx) ?: return false
    inBuf.clear()
    inBuf.put(packet)
    codec.queueInputBuffer(inIdx, 0, packet.size, ptsUs, 0)
    drain(outputTimeoutUs, onPcm)
    return true
  }

  private var scratch = ByteArray(OpusConfig.SAMPLES_PER_FRAME_48K * 2 * 2)

  private fun drain(firstTimeoutUs: Long, onPcm: (ByteArray, Int, Int) -> Unit) {
    var timeout = firstTimeoutUs
    while (true) {
      val outIdx = codec.dequeueOutputBuffer(info, timeout)
      timeout = 0L
      if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
        val f = codec.outputFormat
        if (f.containsKey(MediaFormat.KEY_SAMPLE_RATE)) {
          outputSampleRate = f.getInteger(MediaFormat.KEY_SAMPLE_RATE)
        }
        continue
      }
      if (outIdx < 0) return
      if (info.size > 0 && (info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG) == 0) {
        val outBuf = codec.getOutputBuffer(outIdx)
        if (outBuf != null) {
          if (scratch.size < info.size) scratch = ByteArray(info.size)
          outBuf.position(info.offset)
          outBuf.limit(info.offset + info.size)
          outBuf.get(scratch, 0, info.size)
          onPcm(scratch, 0, info.size)
        }
      }
      codec.releaseOutputBuffer(outIdx, false)
    }
  }

  override fun close() {
    if (closed) return
    closed = true
    runCatching { codec.stop() }
    runCatching { codec.release() }
  }
}
