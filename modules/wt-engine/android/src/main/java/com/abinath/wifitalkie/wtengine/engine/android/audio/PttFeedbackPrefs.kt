package com.abinath.wifitalkie.wtengine.engine.android.audio

import android.content.Context

/** User choices for PTT cues (ADR-033). Plain flags, no secrets. */
data class PttFeedbackOptions(
  /** Talk-permit / end / busy / floor-lost tones. */
  val tones: Boolean = true,
  /** Haptics for permit / busy / floor-lost. */
  val haptics: Boolean = true,
  /** Short "over" beep for the listener when a received burst has played out. */
  val overBeep: Boolean = true
)

/**
 * Stored natively (SharedPreferences) because cues are played natively, also with the screen
 * off and when JS is paused, so they must not depend on JS pushing the options on each start.
 */
object PttFeedbackPrefs {
  private const val FILE = "wt_ptt_feedback"
  private const val KEY_TONES = "tones"
  private const val KEY_HAPTICS = "haptics"
  private const val KEY_OVER = "overBeep"

  @Volatile private var cached: PttFeedbackOptions? = null

  fun get(context: Context): PttFeedbackOptions {
    cached?.let { return it }
    val sp = context.applicationContext.getSharedPreferences(FILE, Context.MODE_PRIVATE)
    val loaded = PttFeedbackOptions(
      tones = sp.getBoolean(KEY_TONES, true),
      haptics = sp.getBoolean(KEY_HAPTICS, true),
      overBeep = sp.getBoolean(KEY_OVER, true)
    )
    cached = loaded
    return loaded
  }

  fun set(context: Context, options: PttFeedbackOptions) {
    context.applicationContext.getSharedPreferences(FILE, Context.MODE_PRIVATE)
      .edit()
      .putBoolean(KEY_TONES, options.tones)
      .putBoolean(KEY_HAPTICS, options.haptics)
      .putBoolean(KEY_OVER, options.overBeep)
      .apply()
    cached = options
  }

  fun toMap(o: PttFeedbackOptions): Map<String, Any?> =
    mapOf("tones" to o.tones, "haptics" to o.haptics, "overBeep" to o.overBeep)
}
