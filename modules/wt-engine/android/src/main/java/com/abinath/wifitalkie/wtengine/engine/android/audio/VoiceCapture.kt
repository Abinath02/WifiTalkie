package com.abinath.wifitalkie.wtengine.engine.android.audio

import android.media.AudioRecord
import android.os.Build
import android.os.Process
import android.os.SystemClock
import android.util.Log
import com.abinath.wifitalkie.wtengine.engine.core.audio.Decimator3
import com.abinath.wifitalkie.wtengine.engine.core.audio.OpusConfig
import com.abinath.wifitalkie.wtengine.engine.core.audio.Pcm16
import com.abinath.wifitalkie.wtengine.engine.core.audio.VadHysteresis
import java.util.concurrent.atomic.AtomicLong

/**
 * Microphone capture: AudioRecord (VOICE_COMMUNICATION, 48 kHz when available) -> RNNoise
 * noise suppression + voice probability (ADR-047) -> 16 kHz -> Opus (MediaCodec) -> [onPacket]
 * with the frame's speech decision. Without the model or at a 16 kHz fallback the audio passes
 * through and every frame counts as speech.
 * Runs on its own `THREAD_PRIORITY_URGENT_AUDIO` thread; [onPacket] is called on that thread.
 */
class VoiceCapture(
  private val pool: CaptureRigPool,
  private val onPacket: (packet: ByteArray, speech: Boolean) -> Unit,
  private val onError: (String) -> Unit,
  noiseSuppression: Boolean,
  private val label: String = "tx burst"
) {
  /** Read on every frame, so switching it applies at once. */
  @Volatile var noiseSuppression: Boolean = noiseSuppression

  val framesCaptured = AtomicLong(0L)
  val packetsEncoded = AtomicLong(0L)
  val encodedBytes = AtomicLong(0L)
  val readErrors = AtomicLong(0L)
  val zeroFrames = AtomicLong(0L)
  val speechFrames = AtomicLong(0L)
  private val startUptimeMs = SystemClock.uptimeMillis()
  @Volatile private var firstFrameMs = -1L
  private var tRecordMs = -1L
  private var tStartMs = -1L
  private var warm = false
  @Volatile var lastPeakDbfs: Double = -90.0
    private set
  /** True once the capture runs with RNNoise (48 kHz mic and model loaded). */
  @Volatile var mlActive: Boolean = false
    private set
  @Volatile var sampleRate: Int = 0
    private set

  // Noise-floor and cost figures (capture thread writes, summary reads after the loop).
  private var nsNanos = 0L
  private var nsFrames = 0L
  private var noiseInSum = 0.0
  private var noiseOutSum = 0.0
  private var noiseFrames = 0L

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
    var rig: CaptureRig? = null
    var denoiser: RnNoise.Denoiser? = null
    var healthy = false
    try {
      val warmRig = pool.take()
      warm = warmRig != null
      val r = warmRig ?: CaptureRig.create()
      rig = r
      val record = r.record
      val encoder = r.encoder
      val rate = r.sampleRate
      sampleRate = rate
      val is48k = rate == CaptureRig.RATE_48K
      denoiser = if (is48k) RnNoise.createDenoiser() else null
      mlActive = denoiser != null
      val decimator = if (is48k) Decimator3() else null
      val vad = VadHysteresis()
      val inSamples = rate * OpusConfig.FRAME_MS / 1000
      val outSamples = OpusConfig.SAMPLES_PER_FRAME_16K
      val outBytes = OpusConfig.PCM_BYTES_PER_FRAME_16K
      val shorts = ShortArray(inSamples)
      val frame = FloatArray(inSamples)
      val sub = FloatArray(RnNoise.FRAME_SAMPLES)
      val out16 = FloatArray(outSamples)
      val pcm = ByteArray(outBytes)

      tRecordMs = SystemClock.uptimeMillis() - startUptimeMs
      record.startRecording()
      tStartMs = SystemClock.uptimeMillis() - startUptimeMs
      var frameIndex = 0L
      while (running) {
        var got = 0
        while (got < inSamples && running) {
          val n = record.read(shorts, got, inSamples - got, AudioRecord.READ_BLOCKING)
          if (n <= 0) {
            readErrors.incrementAndGet()
            break
          }
          got += n
        }
        if (!running) break
        if (got < inSamples) continue
        if (framesCaptured.incrementAndGet() == 1L) {
          firstFrameMs = SystemClock.uptimeMillis() - startUptimeMs
        }
        var rawPeak = 0
        for (i in 0 until inSamples) {
          val s = shorts[i].toInt()
          frame[i] = s.toFloat()
          val a = if (s < 0) -s else s
          if (a > rawPeak) rawPeak = a
        }
        // Digital zero from the mic means the platform silenced this client (privacy /
        // concurrent capture). Checked before noise suppression, which can output true silence.
        if (rawPeak == 0) zeroFrames.incrementAndGet()
        val rawMs = Pcm16.meanSquare(frame, inSamples)

        var speech = true
        val d = denoiser
        if (d != null) {
          val t0 = System.nanoTime()
          val suppress = noiseSuppression
          var prob = 0f
          var off = 0
          while (off < inSamples) {
            frame.copyInto(sub, 0, off, off + RnNoise.FRAME_SAMPLES)
            val p = d.process(sub)
            if (p > prob) prob = p
            if (suppress) sub.copyInto(frame, off)
            off += RnNoise.FRAME_SAMPLES
          }
          nsNanos += System.nanoTime() - t0
          nsFrames += 1L
          speech = vad.update(prob)
        }
        if (decimator != null) {
          decimator.process(frame, inSamples, out16)
        } else {
          frame.copyInto(out16, 0, 0, outSamples)
        }
        Pcm16.toBytes(out16, outSamples, pcm)
        if (speech) {
          speechFrames.incrementAndGet()
        } else {
          noiseInSum += rawMs
          noiseOutSum += Pcm16.meanSquare(out16, outSamples)
          noiseFrames += 1L
        }

        val peak = OpusConfig.peakDbfs(pcm, 0, outBytes)
        if (peak > lastPeakDbfs) lastPeakDbfs = peak // max over the burst
        val ptsUs = frameIndex * OpusConfig.FRAME_MS * 1_000L
        frameIndex += 1L
        encoder.encode(pcm, outBytes, ptsUs) { packet ->
          packetsEncoded.incrementAndGet()
          encodedBytes.addAndGet(packet.size.toLong())
          onPacket(packet, speech)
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
      runCatching { denoiser?.close() }
      val silencedNow = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        runCatching { rig?.record?.activeRecordingConfiguration?.isClientSilenced }.getOrNull()
      } else {
        null
      }
      val nsUs = if (nsFrames > 0) nsNanos / nsFrames / 1_000L else -1L
      val nfIn = if (noiseFrames > 0) Pcm16.dbfs(noiseInSum / noiseFrames).toInt() else 0
      val nfOut = if (noiseFrames > 0) Pcm16.dbfs(noiseOutSum / noiseFrames).toInt() else 0
      // One summary line per capture (never per frame).
      Log.i(
        LOG_TAG,
        "$label end: warm=$warm rigMs=$tRecordMs startMs=$tStartMs firstFrameMs=$firstFrameMs frames=${framesCaptured.get()} " +
          "zeroFrames=${zeroFrames.get()} packets=${packetsEncoded.get()} " +
          "bytes=${encodedBytes.get()} readErr=${readErrors.get()} " +
          "maxPk=${lastPeakDbfs.toInt()} silencedAtEnd=$silencedNow " +
          "rate=$sampleRate ml=$mlActive ns=$noiseSuppression nsUsPer20ms=$nsUs " +
          "speechFrames=${speechFrames.get()} noiseFrames=$noiseFrames noiseInDbfs=$nfIn noiseOutDbfs=$nfOut"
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
