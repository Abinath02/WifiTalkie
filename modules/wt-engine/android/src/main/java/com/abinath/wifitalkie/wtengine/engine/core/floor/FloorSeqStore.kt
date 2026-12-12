package com.abinath.wifitalkie.wtengine.engine.core.floor

/**
 * Remembers this device's last sent floorSeq per (shortId, room) across engine restarts
 * (ADR-037). Peers keep each sender's last floorSeq and ignore anything not newer, so a
 * floorSeq that restarted at 0 after an app restart made this device unheard until it passed
 * the remembered value.
 */
interface FloorSeqStore {
  fun load(shortIdHex: String, roomId: Long): Int?

  fun save(shortIdHex: String, roomId: Long, floorSeq: Int)

  companion object {
    /**
     * Skipped ahead on every engine start: covers a save that did not reach disk before a
     * crash. Far below the u16 half range used by `isNewerU16`.
     */
    const val RESTART_GAP: Int = 16

    /** First local floorSeq state for a room: 0 when unknown, else saved + gap (u16). */
    fun seedFor(saved: Int?): Int = if (saved == null) 0 else (saved + RESTART_GAP) and 0xFFFF
  }
}