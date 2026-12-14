package com.abinath.wifitalkie.wtengine.engine.android.audio

import android.os.Build
import android.os.SystemClock
import android.util.Log
import com.abinath.wifitalkie.wtengine.engine.core.audio.TxGate
import com.abinath.wifitalkie.wtengine.engine.core.audio.VoiceJitterBuffer
import com.abinath.wifitalkie.wtengine.engine.core.audio.VoxAction
import com.abinath.wifitalkie.wtengine.engine.core.audio.VoxController

/** What hands-free talk (VOX, ADR-047) needs from the engine. Engine thread only. */
interface VoxHooks {
  /** Channel VOX talks on (the listen/talk channel), or null when none is usable. */
  fun voxRoom(): Long?

  /** The channel's floor is idle (nobody talking, nothing being received). */
  fun channelFree(roomId: Long): Boolean

  fun press(roomId: Long)

  fun release(roomId: Long)
}

/**
 * Glue between the floor state machine and real audio (step 5d). All methods are called on the
 * engine thread. Capture/playback run on their own audio threads; encoded packets are posted
 * back to the engine thread with [postToEngine] and handed to [sendFrame].
 *
 * - StartCapture -> mic + RNNoise + Opus encode; StopCapture -> stop.
 * - Packets pass a [TxGate]: with silence trim on, silence is not sent (ADR-047).
 * - VOX mode keeps one capture running while online; speech presses the floor (with a pre-roll
 *   of what was said while the floor was taken) and silence releases it.
 * - StartPlayback -> new jitter buffer + decoder + AudioTrack for this talker; StopPlayback ->
 *   play out the buffered tail, then stop. A new talker replaces the current playback at once.
 * - Audio needs the platform Opus encoder (API 29+); older devices report AUDIO_CODEC_UNAVAILABLE.
 */
class AudioPipeline(
  private val postToEngine: (Runnable) -> Unit,
  private val sendFrame: (roomId: Long, packet: ByteArray) -> Unit,
  /** Engine thread: a received burst for this room has fully played out (not replaced). */
  private val onRxPlayedOut: (roomId: Long) -> Unit = {},
  private val vox: VoxHooks? = null
) {
  private companion object {
    const val LOG_TAG = "WtAudio"
  }

  val supported: Boolean = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q

  @Volatile var lastError: String? = null
    private set

  private val rigPool = CaptureRigPool()

  /** Builds the capture rig ahead of the first PTT (cuts start latency by 0.1–1.3 s). */
  fun prewarm() {
    if (supported) rigPool.prewarm()
  }

  private var capture: VoiceCapture? = null
  /** Room whose talk burst is on the air (packets are sent only for it). */
  private var captureRoom: Long? = null
  private var captureBursts = 0L
  private var txBase = LongArray(4) // frames, packets, bytes, readErrors
  private val gate = TxGate()
  private var trimmedBase = 0L
  private var burstTrimStart = 0L
  private var lastMlActive = false

  private var voxMode = false
  private val voxCtl = VoxController()
  private var voxPressedRoom: Long? = null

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
    val options = VoicePrefs.current()
    gate.trim = options.silenceTrim
    val running = capture
    if (voxMode && running != null && running.isRunning) {
      // The VOX mic is already open: go on the air, starting with the pre-roll if VOX pressed.
      captureRoom = roomId
      captureBursts += 1L
      burstTrimStart = gate.trimmedFrames
      val preRoll = gate.startBurst(sendPreRoll = voxCtl.holding)
      for (p in preRoll) sendFrame(roomId, p)
      return
    }
    stopCaptureInternal()
    gate.setVoxPreRoll(voxMode)
    burstTrimStart = gate.trimmedFrames
    gate.startBurst(sendPreRoll = false)
    val c = newCapture(options.noiseSuppression, "tx burst")
    capture = c
    captureRoom = roomId
    captureBursts += 1L
    c.start()
  }

  fun onStopCapture(roomId: Long) {
    if (captureRoom != roomId) return
    if (voxMode && capture?.isRunning == true) {
      endBurstKeepMic()
      // The floor ended (released, lost or timed out): VOX starts over from the next word.
      voxCtl.reset()
      voxPressedRoom = null
      return
    }
    stopCaptureInternal()
  }

  /** Turns hands-free talk on or off (engine running). */
  fun setVox(enabled: Boolean) {
    if (!supported) return
    if (enabled == voxMode) {
      if (enabled && capture?.isRunning != true) startVoxCapture()
      return
    }
    voxMode = enabled
    gate.setVoxPreRoll(enabled)
    if (enabled) {
      // A held PTT burst keeps its capture; it simply stays open after the burst.
      if (capture?.isRunning != true) startVoxCapture()
      Log.i(LOG_TAG, "vox on")
    } else {
      val pressed = voxPressedRoom
      if (voxCtl.holding && pressed != null) vox?.release(pressed)
      voxCtl.reset()
      voxPressedRoom = null
      if (captureRoom == null) stopCaptureInternal()
      Log.i(LOG_TAG, "vox off")
    }
  }

  fun setNoiseSuppression(enabled: Boolean) {
    capture?.noiseSuppression = enabled
  }

  private fun startVoxCapture() {
    stopCaptureInternal()
    val c = newCapture(VoicePrefs.current().noiseSuppression, "vox mic")
    capture = c
    c.start()
  }

  private fun newCapture(noiseSuppression: Boolean, label: String) = VoiceCapture(
    pool = rigPool,
    onPacket = { packet, speech -> postToEngine(Runnable { onCapturedPacket(packet, speech) }) },
    onError = { reason -> lastError = reason },
    noiseSuppression = noiseSuppression,
    label = label
  )

  /** Engine thread: one encoded mic frame. */
  private fun onCapturedPacket(packet: ByteArray, speech: Boolean) {
    if (voxMode) onVoxFrame(speech)
    val out = gate.offer(packet, speech)
    val room = captureRoom ?: return
    for (p in out) sendFrame(room, p)
  }

  private fun onVoxFrame(speech: Boolean) {
    val hooks = vox ?: return
    val now = SystemClock.uptimeMillis()
    if (playback != null || draining.any { !it.finished }) voxCtl.noteRx(now)
    val room = voxPressedRoom ?: hooks.voxRoom() ?: return
    when (voxCtl.onFrame(speech, now, hooks.channelFree(room))) {
      VoxAction.PRESS -> {
        voxPressedRoom = room
        Log.i(LOG_TAG, "vox press")
        hooks.press(room)
      }
      VoxAction.RELEASE -> {
        voxPressedRoom = null
        Log.i(LOG_TAG, "vox release")
        hooks.release(room)
      }
      VoxAction.NONE -> Unit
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
    voxCtl.noteRx(SystemClock.uptimeMillis())
  }

  fun onVoicePayload(roomId: Long, seq: Long, payload: ByteArray) {
    val p = playback ?: return
    if (playbackRoom == roomId) {
      p.jitter.push(seq, payload)
    }
  }

  fun isCapturing(roomId: Long): Boolean = captureRoom == roomId && capture?.isRunning == true

  fun stopAll() {
    voxMode = false
    voxCtl.reset()
    voxPressedRoom = null
    endGateBurst()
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
    trimmedBase = gate.trimmedFrames
    lastError = null
    foldFinishedPlaybacks(force = true)
    rxBase = LongArray(11)
    // A long-running VOX capture keeps counting: re-base on it too.
    capture?.let {
      txBase[0] -= it.framesCaptured.get()
      txBase[1] -= it.packetsEncoded.get()
      txBase[2] -= it.encodedBytes.get()
      txBase[3] -= it.readErrors.get()
    }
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
      lastMlActive = c.mlActive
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
        "active" to (c?.isRunning == true && captureRoom != null),
        "bursts" to captureBursts,
        "frames" to tx[0],
        "packets" to tx[1],
        "avgPacketBytes" to (if (tx[1] > 0) tx[2].toDouble() / tx[1].toDouble() else 0.0),
        "readErrors" to tx[3],
        "peakDbfs" to lastTxPeak,
        "mlNoiseSuppression" to lastMlActive,
        "trimmedFrames" to (gate.trimmedFrames - trimmedBase),
        "vox" to voxMode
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

  /** End the burst on the air but keep the VOX mic open. */
  private fun endBurstKeepMic() {
    endGateBurst()
    captureRoom = null
  }

  private fun endGateBurst() {
    if (!gate.inBurst) return
    gate.countHeldAsTrimmed()
    gate.stopBurst()
    // One line per burst: how many 20 ms frames of silence were not sent.
    Log.i(LOG_TAG, "tx gate end: trim=${gate.trim} trimmedFrames=${gate.trimmedFrames - burstTrimStart} vox=$voxMode")
  }

  private fun stopCaptureInternal() {
    val c = capture ?: return
    endGateBurst()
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
    lastMlActive = c.mlActive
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
