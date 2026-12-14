package com.abinath.wifitalkie.wtengine.engine.android.audio

import android.content.Context

/** Voice processing switches (ADR-047). Plain flags, no secrets. */
data class VoiceOptions(
  /** RNNoise noise suppression on the microphone. */
  val noiseSuppression: Boolean = true,
  /** Do not send silence while the talk button is held (voice detection). */
  val silenceTrim: Boolean = true,
  /** Hands-free: talk starts when you speak, no button (mic stays open while online). */
  val vox: Boolean = false
)

/** Stored natively: capture and VOX run natively, also with the screen off. */
object VoicePrefs {
  private const val FILE = "wt_voice"
  private const val KEY_NS = "noiseSuppression"
  private const val KEY_TRIM = "silenceTrim"
  private const val KEY_VOX = "vox"

  @Volatile private var cached: VoiceOptions? = null

  /** Last loaded options (defaults before the first [get]). */
  fun current(): VoiceOptions = cached ?: VoiceOptions()

  fun get(context: Context): VoiceOptions {
    cached?.let { return it }
    val sp = context.applicationContext.getSharedPreferences(FILE, Context.MODE_PRIVATE)
    val loaded = VoiceOptions(
      noiseSuppression = sp.getBoolean(KEY_NS, true),
      silenceTrim = sp.getBoolean(KEY_TRIM, true),
      vox = sp.getBoolean(KEY_VOX, false)
    )
    cached = loaded
    return loaded
  }

  fun set(context: Context, options: VoiceOptions) {
    context.applicationContext.getSharedPreferences(FILE, Context.MODE_PRIVATE)
      .edit()
      .putBoolean(KEY_NS, options.noiseSuppression)
      .putBoolean(KEY_TRIM, options.silenceTrim)
      .putBoolean(KEY_VOX, options.vox)
      .apply()
    cached = options
  }

  fun toMap(o: VoiceOptions, noiseSuppressionAvailable: Boolean): Map<String, Any?> = mapOf(
    "noiseSuppression" to o.noiseSuppression,
    "silenceTrim" to o.silenceTrim,
    "vox" to o.vox,
    "mlAvailable" to noiseSuppressionAvailable
  )
}
