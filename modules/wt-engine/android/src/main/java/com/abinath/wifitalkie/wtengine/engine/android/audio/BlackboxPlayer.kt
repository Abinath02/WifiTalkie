package com.abinath.wifitalkie.wtengine.engine.android.audio

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioTrack
import android.os.SystemClock
import android.util.Log
import com.abinath.wifitalkie.wtengine.engine.core.audio.OpusConfig
import com.abinath.wifitalkie.wtengine.engine.core.blackbox.BurstPacket

/** Blackbox on/off (ADR-045). A plain flag, stored natively so recording works with JS paused. */
object BlackboxPrefs {
  private const val FILE = "wt_blackbox"
  private const val KEY_ENABLED = "enabled"

  @Volatile private var cached: Boolean? = null

  fun enabled(context: Context): Boolean {
    cached?.let { return it }
    val v = context.applicationContext.getSharedPreferences(FILE, Context.MODE_PRIVATE)
      .getBoolean(KEY_ENABLED, false)
    cached = v
    return v
  }

  fun setEnabled(context: Context, enabled: Boolean) {
    context.applicationContext.getSharedPreferences(FILE, Context.MODE_PRIVATE)
      .edit().putBoolean(KEY_ENABLED, enabled).apply()
    cached = enabled
  }
}

/**
 * Plays one recorded burst: Opus decode (MediaCodec) -> AudioTrack, on its own thread.
 * Missing sequence numbers (lost on the air) play as silence, at most [MAX_GAP_FRAMES] in a row.
 * One burst at a time: a new [play] or [stop] ends the current one.
 */
object BlackboxPlayer {
  private const val MAX_GAP_FRAMES = 25L
  private const val DECODE_OUTPUT_TIMEOUT_US = 15_000L
  private const val TAG = "WtBlackbox"

  @Volatile var playingId: String? = null
    private set
  @Volatile var positionMs: Long = 0L
    private set
  @Volatile var durationMs: Long = 0L
    private set

  private var thread: Thread? = null
  @Volatile private var generation = 0

  @Synchronized
  fun play(id: String, packets: List<BurstPacket>) {
    stop()
    if (packets.isEmpty()) return
    val gen = generation
    playingId = id
    positionMs = 0L
    durationMs = frameCount(packets) * OpusConfig.FRAME_MS
    thread = Thread({ run(gen, packets) }, "wt-blackbox-play").also { it.start() }
  }

  @Synchronized
  fun stop() {
    generation += 1
    thread = null
    playingId = null
    positionMs = 0L
    durationMs = 0L
  }

  private fun frameCount(packets: List<BurstPacket>): Long {
    var n = 0L
    var prev: Long? = null
    for (p in packets) {
      val gap = prev?.let { (p.seq - it - 1).coerceIn(0L, MAX_GAP_FRAMES) } ?: 0L
      n += gap + 1
      prev = p.seq
    }
    return n
  }

  private fun buildTrack(rate: Int): AudioTrack {
    val minBuf = AudioTrack.getMinBufferSize(rate, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT)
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
          .setSampleRate(rate)
          .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
          .build()
      )
      .setTransferMode(AudioTrack.MODE_STREAM)
      .setBufferSizeInBytes(maxOf(minBuf, rate * OpusConfig.FRAME_MS / 1000 * 2 * 8))
      .build()
  }

  private fun run(gen: Int, packets: List<BurstPacket>) {
    var decoder: OpusDecoderMc? = null
    var track: AudioTrack? = null
    var written = 0L
    var ended = "done"
    try {
      val dec = OpusDecoderMc().also { decoder = it }
      var rate = OpusConfig.DECODE_SAMPLE_RATE_HZ
      track = buildTrack(rate).also { it.play() }
      var silence = ByteArray(rate * OpusConfig.FRAME_MS / 1000 * 2)
      var pts = 0L
      var frames = 0L
      var prev: Long? = null
      for (p in packets) {
        if (generation != gen) { ended = "stopped"; break }
        val gap = prev?.let { (p.seq - it - 1).coerceIn(0L, MAX_GAP_FRAMES) } ?: 0L
        repeat(gap.toInt()) {
          val n = track?.write(silence, 0, silence.size, AudioTrack.WRITE_BLOCKING) ?: 0
          if (n > 0) written += n / 2
          frames += 1
        }
        prev = p.seq
        val ok = runCatching {
          dec.decode(p.payload, pts, DECODE_OUTPUT_TIMEOUT_US) { buf, off, len ->
            if (dec.outputSampleRate != rate) {
              runCatching { track?.stop() }
              runCatching { track?.release() }
              rate = dec.outputSampleRate
              track = buildTrack(rate).also { it.play() }
              silence = ByteArray(rate * OpusConfig.FRAME_MS / 1000 * 2)
              written = 0L
            }
            val n = track?.write(buf, off, len, AudioTrack.WRITE_BLOCKING) ?: 0
            if (n > 0) written += n / 2
          }
        }.getOrDefault(false)
        if (!ok) {
          val n = track?.write(silence, 0, silence.size, AudioTrack.WRITE_BLOCKING) ?: 0
          if (n > 0) written += n / 2
        }
        pts += OpusConfig.FRAME_MS * 1_000L
        frames += 1
        // What has been heard, not what was written ahead into the track buffer.
        val head = (track?.playbackHeadPosition?.toLong() ?: 0L) and 0xFFFF_FFFFL
        if (generation == gen) positionMs = minOf(frames * OpusConfig.FRAME_MS, head * 1000L / rate)
      }
      // Let the tail play before releasing the track (bounded).
      val t = track
      if (t != null && ended == "done") {
        val until = SystemClock.uptimeMillis() + 3_000L
        while (generation == gen && SystemClock.uptimeMillis() < until) {
          val head = t.playbackHeadPosition.toLong() and 0xFFFF_FFFFL
          positionMs = minOf(durationMs, head * 1000L / rate)
          if (head >= written) break
          Thread.sleep(10L)
        }
      }
    } catch (t: Throwable) {
      ended = "error:${t.javaClass.simpleName}"
    } finally {
      runCatching { track?.stop() }
      runCatching { track?.release() }
      runCatching { decoder?.close() }
      Log.i(TAG, "playback end: $ended packets=${packets.size}")
      synchronized(this) {
        if (generation == gen) {
          playingId = null
          positionMs = 0L
          durationMs = 0L
        }
      }
    }
  }
}
