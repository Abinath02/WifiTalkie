package com.abinath.wifitalkie.wtengine.engine.android.audio

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.os.Process
import com.abinath.wifitalkie.wtengine.engine.core.audio.OpusConfig
import java.util.concurrent.atomic.AtomicLong

/**
 * Microphone capture for one talk burst: AudioRecord (16 kHz mono PCM16, VOICE_COMMUNICATION
 * source for platform AGC / noise suppression) -> Opus (MediaCodec) -> [onPacket].
 * Runs on its own `THREAD_PRIORITY_URGENT_AUDIO` thread; [onPacket] is called on that thread.
 */
class VoiceCapture(
  private val onPacket: (ByteArray) -> Unit,
  private val onError: (String) -> Unit
) {
  val framesCaptured = AtomicLong(0L)
  val packetsEncoded = AtomicLong(0L)
  val encodedBytes = AtomicLong(0L)
  val readErrors = AtomicLong(0L)
  @Volatile var lastPeakDbfs: Double = -90.0
    private set

  @Volatile private var running = false
  private var thread: Thread? = null

  val isRunning: Boolean get() = running

  fun start() {
    if (running) return
    running = true
    thread = Thread({ runLoop() }, "wt-audio-capture").also { it.start() }
  }

  /** Asks the capture thread to stop; it releases AudioRecord/codec itself. [join] waits briefly. */
  fun stop(join: Boolean = false) {
    running = false
    val t = thread
    thread = null
    if (join && t != null && t !== Thread.currentThread()) {
      runCatching { t.join(500L) }
    }
  }

  @SuppressLint("MissingPermission") // RECORD_AUDIO is required before the engine starts.
  private fun runLoop() {
    Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)
    val frameBytes = OpusConfig.PCM_BYTES_PER_FRAME_16K
    val minBuf = AudioRecord.getMinBufferSize(
      OpusConfig.INPUT_SAMPLE_RATE_HZ,
      AudioFormat.CHANNEL_IN_MONO,
      AudioFormat.ENCODING_PCM_16BIT
    )
    if (minBuf <= 0) {
      running = false
      onError("AUDIO_RECORD_UNSUPPORTED")
      return
    }
    var record: AudioRecord? = null
    var encoder: OpusEncoderMc? = null
    try {
      record = AudioRecord(
        MediaRecorder.AudioSource.VOICE_COMMUNICATION,
        OpusConfig.INPUT_SAMPLE_RATE_HZ,
        AudioFormat.CHANNEL_IN_MONO,
        AudioFormat.ENCODING_PCM_16BIT,
        maxOf(minBuf, frameBytes * 4)
      )
      if (record.state != AudioRecord.STATE_INITIALIZED) {
        onError("AUDIO_RECORD_INIT_FAILED")
        return
      }
      encoder = OpusEncoderMc()
      record.startRecording()
      val pcm = ByteArray(frameBytes)
      var frameIndex = 0L
      while (running) {
        var got = 0
        while (got < frameBytes && running) {
          val n = record.read(pcm, got, frameBytes - got, AudioRecord.READ_BLOCKING)
          if (n <= 0) {
            readErrors.incrementAndGet()
            break
          }
          got += n
        }
        if (!running) break
        if (got < frameBytes) continue
        framesCaptured.incrementAndGet()
        val peak = OpusConfig.peakDbfs(pcm, 0, frameBytes)
        if (peak > lastPeakDbfs) lastPeakDbfs = peak // max over the burst
        val ptsUs = frameIndex * OpusConfig.FRAME_MS * 1_000L
        frameIndex += 1L
        encoder.encode(pcm, frameBytes, ptsUs) { packet ->
          packetsEncoded.incrementAndGet()
          encodedBytes.addAndGet(packet.size.toLong())
          onPacket(packet)
        }
      }
    } catch (t: SecurityException) {
      onError("PERMISSION_RECORD_AUDIO_DENIED")
    } catch (t: Throwable) {
      onError("AUDIO_CAPTURE_FAILED:${t.javaClass.simpleName}")
    } finally {
      running = false
      runCatching { record?.stop() }
      runCatching { record?.release() }
      runCatching { encoder?.close() }
    }
  }
}
