package com.abinath.wifitalkie.wtengine.engine.core.audio

/**
 * Which rooms this phone plays (ADR-038). A phone listens to one channel at a time, like a
 * radio; floor state for every room is still tracked, so other channels show as busy.
 */
object ListenRoomFilter {
  /**
   * [listenRoomId] null hears every room. A chosen room without a key (left over from an old
   * team, or not delivered yet) also hears every room, so a stale choice never goes silent.
   */
  fun isHeard(listenRoomId: Long?, roomId: Long, listenRoomHasKey: Boolean): Boolean =
    listenRoomId == null || listenRoomId == roomId || !listenRoomHasKey
}