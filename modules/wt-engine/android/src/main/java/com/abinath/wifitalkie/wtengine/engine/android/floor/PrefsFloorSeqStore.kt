package com.abinath.wifitalkie.wtengine.engine.android.floor

import android.content.Context
import com.abinath.wifitalkie.wtengine.engine.core.floor.FloorSeqStore

/** SharedPreferences-backed [FloorSeqStore] (ADR-037). floorSeq is a public counter, not a secret. */
class PrefsFloorSeqStore(context: Context) : FloorSeqStore {
  private val prefs = context.applicationContext.getSharedPreferences(FILE, Context.MODE_PRIVATE)

  override fun load(shortIdHex: String, roomId: Long): Int? {
    val key = key(shortIdHex, roomId)
    return if (prefs.contains(key)) prefs.getInt(key, 0) and 0xFFFF else null
  }

  override fun save(shortIdHex: String, roomId: Long, floorSeq: Int) {
    prefs.edit().putInt(key(shortIdHex, roomId), floorSeq and 0xFFFF).apply()
  }

  private fun key(shortIdHex: String, roomId: Long): String = "${shortIdHex.lowercase()}:$roomId"

  private companion object {
    const val FILE = "wt_floor_seq"
  }
}