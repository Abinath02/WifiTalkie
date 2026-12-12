package com.abinath.wifitalkie.wtengine.engine.core.audio

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ListenRoomFilterTest {
  @Test
  fun noChoiceHearsEveryRoom() {
    assertTrue(ListenRoomFilter.isHeard(null, 1L, listenRoomHasKey = false))
    assertTrue(ListenRoomFilter.isHeard(null, 7L, listenRoomHasKey = false))
  }

  @Test
  fun chosenRoomWithKeyHearsOnlyThatRoom() {
    assertTrue(ListenRoomFilter.isHeard(2L, 2L, listenRoomHasKey = true))
    assertFalse(ListenRoomFilter.isHeard(2L, 1L, listenRoomHasKey = true))
    assertFalse(ListenRoomFilter.isHeard(2L, 3L, listenRoomHasKey = true))
  }

  @Test
  fun chosenRoomWithoutKeyNeverGoesSilent() {
    assertTrue(ListenRoomFilter.isHeard(5L, 1L, listenRoomHasKey = false))
  }
}