package com.abinath.wifitalkie.wtengine.engine.android

import android.content.Context

/**
 * Battery saver (ADR-041): when on, the engine does not hold the low-latency Wi-Fi lock, so the
 * Wi-Fi radio may doze between beacons. Voice still works; it may start a little later.
 * Stored natively so it applies at engine start. Not a secret.
 */
object PowerSaverPrefs {
  private const val FILE = "wt_power"
  private const val KEY_SAVER = "saver"

  @Volatile private var loaded = false
  @Volatile private var cached = false

  fun get(context: Context): Boolean {
    if (loaded) return cached
    cached = context.applicationContext
      .getSharedPreferences(FILE, Context.MODE_PRIVATE)
      .getBoolean(KEY_SAVER, false)
    loaded = true
    return cached
  }

  fun set(context: Context, enabled: Boolean) {
    context.applicationContext.getSharedPreferences(FILE, Context.MODE_PRIVATE)
      .edit().putBoolean(KEY_SAVER, enabled).apply()
    cached = enabled
    loaded = true
  }
}