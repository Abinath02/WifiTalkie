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
 *
 * The mic runs at 48 kHz when the phone allows it (RNNoise works at 48 kHz, ADR-047) and falls
 * back to 16 kHz (no noise suppression). The encoder always takes 16 kHz.
 */
class CaptureRig private constructor(
  val record: AudioRecord,
  val encoder: OpusEncoderMc,
  val sampleRate: Int
) : Closeable {
  companion object {
    const val RATE_48K: Int = 48_000

    /** Throws if the platform cannot build a mono VOICE_COMMUNICATION recorder. */
    fun create(): CaptureRig {
      val record = buildRecord(RATE_48K) ?: buildRecord(OpusConfig.INPUT_SAMPLE_RATE_HZ)
        ?: throw IllegalStateException("AUDIO_RECORD_INIT_FAILED")
      val encoder = try {
        OpusEncoderMc()
      } catch (t: Throwable) {
        runCatching { record.release() }
        throw t
      }
      return CaptureRig(record, encoder, record.sampleRate)
    }

    @SuppressLint("MissingPermission") // RECORD_AUDIO is required before the engine starts.
    private fun buildRecord(rate: Int): AudioRecord? {
      val frameBytes = rate * OpusConfig.FRAME_MS / 1000 * 2
      val minBuf = AudioRecord.getMinBufferSize(
        rate,
        AudioFormat.CHANNEL_IN_MONO,
        AudioFormat.ENCODING_PCM_16BIT
      )
      if (minBuf <= 0) return null
      val record = runCatching {
        AudioRecord(
          MediaRecorder.AudioSource.VOICE_COMMUNICATION,
          rate,
          AudioFormat.CHANNEL_IN_MONO,
          AudioFormat.ENCODING_PCM_16BIT,
          maxOf(minBuf, frameBytes * 4)
        )
      }.getOrNull() ?: return null
      if (record.state != AudioRecord.STATE_INITIALIZED) {
        runCatching { record.release() }
        return null
      }
      return record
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
