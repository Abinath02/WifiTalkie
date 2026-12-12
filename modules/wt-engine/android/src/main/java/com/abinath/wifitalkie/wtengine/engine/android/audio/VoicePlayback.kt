package com.abinath.wifitalkie.wtengine.engine.android.audio

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.os.Process
import android.os.SystemClock
import android.util.Log
import com.abinath.wifitalkie.wtengine.engine.core.audio.JitterPop
import com.abinath.wifitalkie.wtengine.engine.core.audio.OpusConfig
import com.abinath.wifitalkie.wtengine.engine.core.audio.VoiceJitterBuffer
import java.util.concurrent.atomic.AtomicLong

/**
 * Playback for one received talk burst: [jitter] -> Opus decode (MediaCodec) -> AudioTrack
 * (loudspeaker: USAGE_MEDIA / CONTENT_TYPE_SPEECH). One 20 ms block is written per tick; a
 * blocking AudioTrack write paces the loop, so missing frames and (re)buffering play silence.
 * [stopGraceful] lets the buffered tail play out (bounded) before the thread exits.
 */
class VoicePlayback(
  val jitter: VoiceJitterBuffer,
  private val onError: (String) -> Unit,
  /** Called on the playback thread once a burst ended normally and its tail has played. */
  private val onPlayedOut: () -> Unit = {}
) {
  companion object {
    private const val DECODE_OUTPUT_TIMEOUT_US = 15_000L
    private const val DRAIN_MAX_MS = 400L
    private const val TRACK_BUFFER_FRAMES = 4
    private const val LOG_TAG = "WtAudio"
    private const val TAIL_WAIT_MAX_MS = 250L
  }

  val framesDecoded = AtomicLong(0L)
  val silenceBlocks = AtomicLong(0L)
  val decodeErrors = AtomicLong(0L)
  @Volatile var lastPeakDbfs: Double = -90.0
    private set
  @Volatile var trackSampleRate: Int = OpusConfig.DECODE_SAMPLE_RATE_HZ
    private set

  private val startUptimeMs = SystemClock.uptimeMillis()
  private var setupMs = -1L
  private var depthAtSetup = -1
  @Volatile private var depthAtDrain = -1
  private var exitReason = "stopped"
  private var framesWritten = 0L

  private fun writeSilence(track: AudioTrack?, silence: ByteArray) {
    val n = track?.write(silence, 0, silence.size, AudioTrack.WRITE_BLOCKING) ?: 0
    if (n > 0) framesWritten += n / 2
    silenceBlocks.incrementAndGet()
  }

  /** Graceful end: let the track play what was written before it is released (bounded). */
  private fun awaitTrackTail(track: AudioTrack?) {
    val t = track ?: return
    val until = SystemClock.uptimeMillis() + TAIL_WAIT_MAX_MS
    while (SystemClock.uptimeMillis() < until) {
      val head = t.playbackHeadPosition.toLong() and 0xFFFF_FFFFL
      if (head >= framesWritten) return
      try { Thread.sleep(10L) } catch (_: InterruptedException) { return }
    }
  }

  @Volatile private var running = false
  @Volatile private var drainDeadlineMs = 0L
  @Volatile var finished = false
    private set
  private var thread: Thread? = null

  fun start() {
    if (running) return
    running = true
    thread = Thread({ runLoop() }, "wt-audio-playback").also { it.start() }
  }

  /** Plays out what is buffered (at most ~400 ms), then stops. Does not block the caller. */
  fun stopGraceful() {
    if (drainDeadlineMs == 0L) {
      jitter.startNow()
      drainDeadlineMs = SystemClock.uptimeMillis() + DRAIN_MAX_MS
    }
  }

  /** Stops now; the thread releases its codec/track itself. [join] waits briefly (teardown). */
  fun stopNow(join: Boolean = false) {
    running = false
    val t = thread
    thread = null
    if (join && t != null && t !== Thread.currentThread()) {
      runCatching { t.join(500L) }
    }
  }

  private fun buildTrack(sampleRate: Int): AudioTrack {
    val minBuf = AudioTrack.getMinBufferSize(
      sampleRate,
      AudioFormat.CHANNEL_OUT_MONO,
      AudioFormat.ENCODING_PCM_16BIT
    )
    val blockBytes = sampleRate * OpusConfig.FRAME_MS / 1000 * 2
    return AudioTrack.Builder()
      .setAudioAttributes(
        AudioAttributes.Builder()
          .setUsage(AudioAttributes.USAGE_MEDIA)
          .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
          .build()
      )
      .setAudioFormat(
        AudioFormat.Builder()
          .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
          .setSampleRate(sampleRate)
          .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
          .build()
      )
      .setTransferMode(AudioTrack.MODE_STREAM)
      .setBufferSizeInBytes(maxOf(minBuf, blockBytes * TRACK_BUFFER_FRAMES))
      .build()
  }

  private fun runLoop() {
    Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)
    var decoder: OpusDecoderMc? = null
    var track: AudioTrack? = null
    try {
      val dec = OpusDecoderMc()
      decoder = dec
      var rate = OpusConfig.DECODE_SAMPLE_RATE_HZ
      val firstTrack = buildTrack(rate)
      track = firstTrack
      trackSampleRate = rate
      firstTrack.play()
      var silence = ByteArray(rate * OpusConfig.FRAME_MS / 1000 * 2)
      var ptsUs = 0L
      setupMs = SystemClock.uptimeMillis() - startUptimeMs
      depthAtSetup = jitter.depth()
      while (running) {
        val deadline = drainDeadlineMs
        if (deadline != 0L) {
          if (depthAtDrain < 0) depthAtDrain = jitter.depth()
          if (jitter.depth() == 0) { exitReason = "drained"; break }
          if (SystemClock.uptimeMillis() >= deadline) { exitReason = "deadline"; break }
        }
        when (val r = jitter.pop()) {
          is JitterPop.Frame -> {
            var wrote = false
            val ok = try {
              dec.decode(r.payload, ptsUs, DECODE_OUTPUT_TIMEOUT_US) { buf, off, len ->
                val outRate = dec.outputSampleRate
                if (outRate != rate) {
                  // Codec reported another PCM rate: rebuild the track once.
                  runCatching { track?.stop() }
                  runCatching { track?.release() }
                  rate = outRate
                  track = buildTrack(rate).also { it.play() }
                  framesWritten = 0L
                  trackSampleRate = rate
                  silence = ByteArray(rate * OpusConfig.FRAME_MS / 1000 * 2)
                }
                val peak = OpusConfig.peakDbfs(buf, off, len)
                if (peak > lastPeakDbfs) lastPeakDbfs = peak // max over the burst
                val n = track?.write(buf, off, len, AudioTrack.WRITE_BLOCKING) ?: 0
                if (n > 0) framesWritten += n / 2
                wrote = true
              }
            } catch (_: Throwable) {
              false
            }
            ptsUs += OpusConfig.FRAME_MS * 1_000L
            if (ok && wrote) {
              framesDecoded.incrementAndGet()
            } else if (!ok) {
              decodeErrors.incrementAndGet()
              writeSilence(track, silence)
            }
          }
          is JitterPop.Missing, JitterPop.Waiting -> {
            writeSilence(track, silence)
          }
        }
      }
    } catch (t: Throwable) {
      onError("AUDIO_PLAYBACK_FAILED:${t.javaClass.simpleName}")
    } finally {
      running = false
      // One summary line per burst (never per frame): sizes the jitter/drain tuning on device.
      val s = jitter.snapshot()
      Log.i(
        LOG_TAG,
        "rx burst end: exit=$exitReason setupMs=$setupMs depthAtSetup=$depthAtSetup " +
          "depthAtDrain=$depthAtDrain depthLeft=${s.depth} rcv=${s.received} played=${s.played} " +
          "plc=${s.concealed} late=${s.lateDropped} dup=${s.duplicateDropped} " +
          "ovf=${s.overflowDropped} rebuf=${s.rebuffers} trim=${s.trimmed} dec=${framesDecoded.get()} " +
          "decErr=${decodeErrors.get()} rate=$trackSampleRate"
      )
      val playedOut = exitReason != "stopped"
      if (playedOut) runCatching { awaitTrackTail(track) }
      runCatching { track?.stop() }
      runCatching { track?.release() }
      runCatching { decoder?.close() }
      finished = true
      if (playedOut) runCatching { onPlayedOut() }
    }
  }
}
