package com.abinath.wifitalkie.wtengine.engine.android.safety

import android.content.Context

/** Man-down alarm switch (ADR-042). Stored natively so the engine applies it at start. */
object SafetyPrefs {
  private const val FILE = "wt_safety"
  private const val KEY_MAN_DOWN = "manDown"

  @Volatile private var loaded = false
  @Volatile private var cached = false

  fun manDownEnabled(context: Context): Boolean {
    if (loaded) return cached
    cached = context.applicationContext
      .getSharedPreferences(FILE, Context.MODE_PRIVATE)
      .getBoolean(KEY_MAN_DOWN, false)
    loaded = true
    return cached
  }

  fun setManDownEnabled(context: Context, enabled: Boolean) {
    context.applicationContext.getSharedPreferences(FILE, Context.MODE_PRIVATE)
      .edit().putBoolean(KEY_MAN_DOWN, enabled).apply()
    cached = enabled
    loaded = true
  }
}