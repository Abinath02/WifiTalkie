package com.abinath.wifitalkie.wtengine.engine.android.audio

import android.os.Build
import com.abinath.wifitalkie.wtengine.engine.core.audio.VoiceJitterBuffer

/**
 * Glue between the floor state machine and real audio (step 5d). All methods are called on the
 * engine thread. Capture/playback run on their own audio threads; encoded packets are posted
 * back to the engine thread with [postToEngine] and handed to [sendFrame].
 *
 * - StartCapture -> mic + Opus encode; StopCapture -> stop.
 * - StartPlayback -> new jitter buffer + decoder + AudioTrack for this talker; StopPlayback ->
 *   play out the buffered tail, then stop. A new talker replaces the current playback at once.
 * - Audio needs the platform Opus encoder (API 29+); older devices report AUDIO_CODEC_UNAVAILABLE.
 */
class AudioPipeline(
  private val postToEngine: (Runnable) -> Unit,
  private val sendFrame: (roomId: Long, packet: ByteArray) -> Unit,
  /** Engine thread: a received burst for this room has fully played out (not replaced). */
  private val onRxPlayedOut: (roomId: Long) -> Unit = {}
) {
  val supported: Boolean = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q

  @Volatile var lastError: String? = null
    private set

  private val rigPool = CaptureRigPool()

  /** Builds the capture rig ahead of the first PTT (cuts start latency by 0.1–1.3 s). */
  fun prewarm() {
    if (supported) rigPool.prewarm()
  }

  private var capture: VoiceCapture? = null
  private var captureRoom: Long? = null
  private var captureBursts = 0L
  private var txBase = LongArray(4) // frames, packets, bytes, readErrors

  private var playback: VoicePlayback? = null
  private var playbackRoom: Long? = null
  private var playbackBursts = 0L
  private val draining = ArrayList<VoicePlayback>()
  private var rxBase = LongArray(11)
  private var lastTxPeak = -90.0
  private var lastRxPeak = -90.0

  fun onStartCapture(roomId: Long) {
    if (!supported) {
      lastError = "AUDIO_CODEC_UNAVAILABLE"
      return
    }
    stopCaptureInternal()
    val c = VoiceCapture(
      pool = rigPool,
      onPacket = { packet -> postToEngine(Runnable { sendFrame(roomId, packet) }) },
      onError = { reason -> lastError = reason }
    )
    capture = c
    captureRoom = roomId
    captureBursts += 1L
    c.start()
  }

  fun onStopCapture(roomId: Long) {
    if (captureRoom == roomId) {
      stopCaptureInternal()
    }
  }

  fun onStartPlayback(roomId: Long) {
    if (!supported) {
      lastError = "AUDIO_CODEC_UNAVAILABLE"
      return
    }
    // A new talker (or a new burst) gets a fresh jitter buffer and decoder.
    playback?.let {
      it.stopNow()
      draining.add(it)
    }
    val p = VoicePlayback(
      VoiceJitterBuffer(),
      onError = { reason -> lastError = reason },
      onPlayedOut = { postToEngine(Runnable { onRxPlayedOut(roomId) }) }
    )
    playback = p
    playbackRoom = roomId
    playbackBursts += 1L
    p.start()
  }

  fun onStopPlayback(roomId: Long) {
    if (playbackRoom != roomId) return
    val p = playback ?: return
    p.stopGraceful()
    draining.add(p)
    playback = null
    playbackRoom = null
  }

  fun onVoicePayload(roomId: Long, seq: Long, payload: ByteArray) {
    val p = playback ?: return
    if (playbackRoom == roomId) {
      p.jitter.push(seq, payload)
    }
  }

  fun isCapturing(roomId: Long): Boolean = captureRoom == roomId && capture?.isRunning == true

  fun stopAll() {
    capture?.stop(join = true)
    foldCapture()
    capture = null
    captureRoom = null
    playback?.let { draining.add(it) }
    playback = null
    playbackRoom = null
    for (d in draining) d.stopNow(join = true)
    rigPool.close()
    foldFinishedPlaybacks(force = true)
  }

  fun clearStats() {
    txBase = LongArray(4)
    rxBase = LongArray(11)
    captureBursts = 0L
    playbackBursts = 0L
    lastError = null
    foldFinishedPlaybacks(force = true)
    rxBase = LongArray(11)
  }

  fun statsMap(): Map<String, Any?> {
    foldFinishedPlaybacks(force = false)
    val c = capture
    val tx = txBase.copyOf()
    if (c != null) {
      tx[0] += c.framesCaptured.get()
      tx[1] += c.packetsEncoded.get()
      tx[2] += c.encodedBytes.get()
      tx[3] += c.readErrors.get()
      lastTxPeak = c.lastPeakDbfs
    }
    val rx = rxBase.copyOf()
    val live = ArrayList<VoicePlayback>(draining)
    playback?.let { live.add(it) }
    for (p in live) addPlayback(rx, p)
    playback?.let { lastRxPeak = it.lastPeakDbfs }
    return mapOf(
      "supported" to supported,
      "lastError" to lastError,
      "tx" to mapOf(
        "active" to (c?.isRunning == true),
        "bursts" to captureBursts,
        "frames" to tx[0],
        "packets" to tx[1],
        "avgPacketBytes" to (if (tx[1] > 0) tx[2].toDouble() / tx[1].toDouble() else 0.0),
        "readErrors" to tx[3],
        "peakDbfs" to lastTxPeak
      ),
      "rx" to mapOf(
        "active" to (playback != null),
        "bursts" to playbackBursts,
        "received" to rx[0],
        "played" to rx[1],
        "concealed" to rx[2],
        "lateDropped" to rx[3],
        "duplicateDropped" to rx[4],
        "overflowDropped" to rx[5],
        "rebuffers" to rx[6],
        "decoded" to rx[7],
        "silenceBlocks" to rx[8],
        "decodeErrors" to rx[9],
        "trimmed" to rx[10],
        "depth" to (playback?.jitter?.depth() ?: 0),
        "sampleRate" to (playback?.trackSampleRate ?: 0),
        "peakDbfs" to lastRxPeak
      )
    )
  }

  private fun stopCaptureInternal() {
    val c = capture ?: return
    c.stop(join = false)
    foldCapture()
    capture = null
    captureRoom = null
  }

  private fun foldCapture() {
    val c = capture ?: return
    txBase[0] += c.framesCaptured.get()
    txBase[1] += c.packetsEncoded.get()
    txBase[2] += c.encodedBytes.get()
    txBase[3] += c.readErrors.get()
    lastTxPeak = c.lastPeakDbfs
  }

  private fun foldFinishedPlaybacks(force: Boolean) {
    val it = draining.iterator()
    while (it.hasNext()) {
      val p = it.next()
      if (force || p.finished) {
        addPlayback(rxBase, p)
        lastRxPeak = p.lastPeakDbfs
        it.remove()
      }
    }
  }

  private fun addPlayback(acc: LongArray, p: VoicePlayback) {
    val s = p.jitter.snapshot()
    acc[0] += s.received
    acc[1] += s.played
    acc[2] += s.concealed
    acc[3] += s.lateDropped
    acc[4] += s.duplicateDropped
    acc[5] += s.overflowDropped
    acc[6] += s.rebuffers
    acc[7] += p.framesDecoded.get()
    acc[8] += p.silenceBlocks.get()
    acc[9] += p.decodeErrors.get()
    acc[10] += s.trimmed
  }
}
