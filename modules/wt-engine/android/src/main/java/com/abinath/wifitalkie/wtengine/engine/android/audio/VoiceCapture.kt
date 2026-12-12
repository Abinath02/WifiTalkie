package com.abinath.wifitalkie.wtengine.engine.android.audio

import android.media.AudioRecord
import android.os.Build
import android.os.Process
import android.os.SystemClock
import android.util.Log
import com.abinath.wifitalkie.wtengine.engine.core.audio.OpusConfig
import java.util.concurrent.atomic.AtomicLong

/**
 * Microphone capture for one talk burst: AudioRecord (16 kHz mono PCM16, VOICE_COMMUNICATION
 * source for platform AGC / noise suppression) -> Opus (MediaCodec) -> [onPacket].
 * Runs on its own `THREAD_PRIORITY_URGENT_AUDIO` thread; [onPacket] is called on that thread.
 */
class VoiceCapture(
  private val pool: CaptureRigPool,
  private val onPacket: (ByteArray) -> Unit,
  private val onError: (String) -> Unit
) {
  val framesCaptured = AtomicLong(0L)
  val packetsEncoded = AtomicLong(0L)
  val encodedBytes = AtomicLong(0L)
  val readErrors = AtomicLong(0L)
  val zeroFrames = AtomicLong(0L)
  private val startUptimeMs = SystemClock.uptimeMillis()
  @Volatile private var firstFrameMs = -1L
  private var tRecordMs = -1L
  private var tStartMs = -1L
  private var warm = false
  @Volatile var lastPeakDbfs: Double = -90.0
    private set

  private companion object {
    const val LOG_TAG = "WtAudio"
  }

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

  private fun runLoop() {
    Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)
    val frameBytes = OpusConfig.PCM_BYTES_PER_FRAME_16K
    var rig: CaptureRig? = null
    var healthy = false
    try {
      val warmRig = pool.take()
      warm = warmRig != null
      val r = warmRig ?: CaptureRig.create()
      rig = r
      val record = r.record
      val encoder = r.encoder
      tRecordMs = SystemClock.uptimeMillis() - startUptimeMs
      record.startRecording()
      tStartMs = SystemClock.uptimeMillis() - startUptimeMs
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
        if (framesCaptured.incrementAndGet() == 1L) {
          firstFrameMs = SystemClock.uptimeMillis() - startUptimeMs
        }
        val peak = OpusConfig.peakDbfs(pcm, 0, frameBytes)
        if (peak > lastPeakDbfs) lastPeakDbfs = peak // max over the burst
        // Digital zero means the platform silenced this client (privacy / concurrent capture).
        if (peak <= -90.0) zeroFrames.incrementAndGet()
        val ptsUs = frameIndex * OpusConfig.FRAME_MS * 1_000L
        frameIndex += 1L
        encoder.encode(pcm, frameBytes, ptsUs) { packet ->
          packetsEncoded.incrementAndGet()
          encodedBytes.addAndGet(packet.size.toLong())
          onPacket(packet)
        }
      }
      healthy = true
    } catch (t: SecurityException) {
      onError("PERMISSION_RECORD_AUDIO_DENIED")
    } catch (t: IllegalStateException) {
      onError(t.message ?: "AUDIO_CAPTURE_FAILED")
    } catch (t: Throwable) {
      onError("AUDIO_CAPTURE_FAILED:${t.javaClass.simpleName}")
    } finally {
      running = false
      val silencedNow = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        runCatching { rig?.record?.activeRecordingConfiguration?.isClientSilenced }.getOrNull()
      } else {
        null
      }
      // One summary line per burst (never per frame).
      Log.i(
        LOG_TAG,
        "tx burst end: warm=$warm rigMs=$tRecordMs startMs=$tStartMs firstFrameMs=$firstFrameMs frames=${framesCaptured.get()} " +
          "zeroFrames=${zeroFrames.get()} packets=${packetsEncoded.get()} " +
          "bytes=${encodedBytes.get()} readErr=${readErrors.get()} " +
          "maxPk=${lastPeakDbfs.toInt()} silencedAtEnd=$silencedNow"
      )
      val used = rig
      if (used != null) {
        // Reuse a healthy rig for the next burst and keep one warm.
        if (healthy) pool.giveBack(used) else used.close()
        pool.prewarm()
      }
    }
  }
}
