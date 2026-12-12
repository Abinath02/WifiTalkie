package com.abinath.wifitalkie.wtengine.engine.android.audio

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import com.abinath.wifitalkie.wtengine.engine.core.audio.OpusConfig
import java.io.Closeable
import java.util.concurrent.atomic.AtomicReference

/**
 * A constructed (not recording) AudioRecord plus a started Opus encoder. Building both takes
 * 0.1–1.3 s on the test phones, so one rig is built ahead of time and reused across bursts;
 * the microphone only opens on `startRecording()`.
 */
class CaptureRig private constructor(
  val record: AudioRecord,
  val encoder: OpusEncoderMc
) : Closeable {
  companion object {
    /** Throws if the platform cannot build a 16 kHz mono VOICE_COMMUNICATION recorder. */
    @SuppressLint("MissingPermission") // RECORD_AUDIO is required before the engine starts.
    fun create(): CaptureRig {
      val frameBytes = OpusConfig.PCM_BYTES_PER_FRAME_16K
      val minBuf = AudioRecord.getMinBufferSize(
        OpusConfig.INPUT_SAMPLE_RATE_HZ,
        AudioFormat.CHANNEL_IN_MONO,
        AudioFormat.ENCODING_PCM_16BIT
      )
      if (minBuf <= 0) throw IllegalStateException("AUDIO_RECORD_UNSUPPORTED")
      val record = AudioRecord(
        MediaRecorder.AudioSource.VOICE_COMMUNICATION,
        OpusConfig.INPUT_SAMPLE_RATE_HZ,
        AudioFormat.CHANNEL_IN_MONO,
        AudioFormat.ENCODING_PCM_16BIT,
        maxOf(minBuf, frameBytes * 4)
      )
      if (record.state != AudioRecord.STATE_INITIALIZED) {
        runCatching { record.release() }
        throw IllegalStateException("AUDIO_RECORD_INIT_FAILED")
      }
      val encoder = try {
        OpusEncoderMc()
      } catch (t: Throwable) {
        runCatching { record.release() }
        throw t
      }
      return CaptureRig(record, encoder)
    }
  }

  /** End of burst: stop the mic and reset the encoder so the rig can be reused. */
  fun idle(): Boolean = runCatching {
    record.stop()
    encoder.reset()
  }.isSuccess

  override fun close() {
    runCatching { record.stop() }
    runCatching { record.release() }
    runCatching { encoder.close() }
  }
}

/** Holds at most one warm [CaptureRig]. Safe to use from any thread. */
class CaptureRigPool {
  private val warm = AtomicReference<CaptureRig?>(null)
  @Volatile private var closed = false

  /** Builds a rig in the background if none is waiting. */
  fun prewarm() {
    if (closed || warm.get() != null) return
    Thread({
      val rig = runCatching { CaptureRig.create() }.getOrNull() ?: return@Thread
      if (closed || !warm.compareAndSet(null, rig)) rig.close()
    }, "wt-audio-prewarm").start()
  }

  /** Returns the warm rig (fast path) or null; the caller then builds one. */
  fun take(): CaptureRig? = warm.getAndSet(null)

  /** Gives a rig back after [CaptureRig.idle]; closes it if one is already waiting. */
  fun giveBack(rig: CaptureRig) {
    if (closed || !rig.idle() || !warm.compareAndSet(null, rig)) {
      rig.close()
    }
  }

  fun close() {
    closed = true
    warm.getAndSet(null)?.close()
  }
}
