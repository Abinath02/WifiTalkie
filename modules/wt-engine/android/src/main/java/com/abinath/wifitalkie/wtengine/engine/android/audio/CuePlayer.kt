package com.abinath.wifitalkie.wtengine.engine.android.audio

import android.content.Context
import android.media.AudioManager
import android.media.ToneGenerator
import android.os.Build
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.util.Log
import com.abinath.wifitalkie.wtengine.engine.core.audio.FloorCue

/**
 * Plays PTT cues natively, so they work with the screen off and the app in the background
 * (ADR-031). Short tones on the media stream (same stream as voice playback) plus a haptic.
 * All failures are swallowed: a missing cue must never break PTT.
 */
class CuePlayer(context: Context) {
  private val appContext = context.applicationContext
  private var tones: ToneGenerator? = null
  private val vibrator: Vibrator? = resolveVibrator(appContext)

  fun play(cue: FloorCue) {
    val options = PttFeedbackPrefs.get(appContext)
    if (cue == FloorCue.RX_OVER && !options.overBeep) return
    val (tone, toneMs, pattern) = when (cue) {
      FloorCue.TALK_PERMIT -> Triple(ToneGenerator.TONE_PROP_BEEP, 90, longArrayOf(0, 35))
      FloorCue.TALK_END -> Triple(ToneGenerator.TONE_PROP_PROMPT, 120, null)
      FloorCue.BUSY -> Triple(ToneGenerator.TONE_PROP_NACK, 300, longArrayOf(0, 40, 80, 40))
      FloorCue.FLOOR_LOST -> Triple(ToneGenerator.TONE_PROP_NACK, 300, longArrayOf(0, 60, 80, 60))
      FloorCue.RX_OVER -> Triple(ToneGenerator.TONE_PROP_BEEP2, 150, null)
    }
    // The over beep is its own switch; the other tones follow "tones".
    if (cue == FloorCue.RX_OVER || options.tones) {
      runCatching { toneGenerator()?.startTone(tone, toneMs) }
        .onFailure { Log.w(TAG, "tone failed: ${it.javaClass.simpleName}") }
    }
    if (pattern != null && options.haptics) {
      runCatching { vibrate(pattern) }
        .onFailure { Log.w(TAG, "vibrate failed: ${it.javaClass.simpleName}") }
    }
    Log.i(TAG, "cue ${cue.name} tones=${options.tones} haptics=${options.haptics}")
  }

  fun release() {
    runCatching { tones?.release() }
    tones = null
  }

  private fun toneGenerator(): ToneGenerator? {
    tones?.let { return it }
    val created = runCatching { ToneGenerator(AudioManager.STREAM_MUSIC, TONE_VOLUME) }.getOrNull()
    tones = created
    return created
  }

  private fun vibrate(pattern: LongArray) {
    val v = vibrator ?: return
    if (!v.hasVibrator()) return
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      v.vibrate(VibrationEffect.createWaveform(pattern, -1))
    } else {
      @Suppress("DEPRECATION")
      v.vibrate(pattern, -1)
    }
  }

  companion object {
    private const val TAG = "WtAudio"
    private const val TONE_VOLUME = 70

    private fun resolveVibrator(context: Context): Vibrator? =
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        (context.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager)
          ?.defaultVibrator
      } else {
        @Suppress("DEPRECATION")
        context.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
      }
  }
}
