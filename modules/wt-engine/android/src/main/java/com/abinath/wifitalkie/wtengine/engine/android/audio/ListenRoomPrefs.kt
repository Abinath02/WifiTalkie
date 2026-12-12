package com.abinath.wifitalkie.wtengine.engine.android.audio

import android.content.Context

/**
 * The channel (room) this phone listens to and talks on (ADR-038). Stored natively so the
 * engine applies it at start, also when JS is paused. Not a secret.
 */
object ListenRoomPrefs {
  private const val FILE = "wt_channel"
  private const val KEY_ROOM = "listenRoomId"

  @Volatile private var loaded = false
  @Volatile private var cached: Long? = null

  fun get(context: Context): Long? {
    if (loaded) return cached
    val sp = context.applicationContext.getSharedPreferences(FILE, Context.MODE_PRIVATE)
    cached = if (sp.contains(KEY_ROOM)) sp.getLong(KEY_ROOM, 0L) else null
    loaded = true
    return cached
  }

  fun set(context: Context, roomId: Long?) {
    val edit = context.applicationContext.getSharedPreferences(FILE, Context.MODE_PRIVATE).edit()
    if (roomId == null) edit.remove(KEY_ROOM) else edit.putLong(KEY_ROOM, roomId)
    edit.apply()
    cached = roomId
    loaded = true
  }
}