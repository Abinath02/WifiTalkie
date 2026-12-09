package com.abinath.wifitalkie.wtengine.engine.core.crypto

import java.util.concurrent.CopyOnWriteArrayList

data class RoomEpochEntry(
  val keyEpoch: Int,
  val key: ByteArray
) {
  override fun equals(other: Any?): Boolean {
    if (this === other) return true
    if (other !is RoomEpochEntry) return false
    return keyEpoch == other.keyEpoch && key.contentEquals(other.key)
  }

  override fun hashCode(): Int {
    var result = keyEpoch
    result = 31 * result + key.contentHashCode()
    return result
  }
}

/**
 * Thread-safe in-memory keyring mapping (roomId u32, keyEpoch u8) -> 32-byte RoomKey.
 * Retains at most two active epochs per room (current + previous) for zero-drop rotation.
 * Zeroes its own key byte arrays on removal/eviction (best effort; SecretKeySpec copies cannot be zeroed).
 */
class RoomKeyring {
  companion object {
    const val ROOM_KEY_SIZE: Int = 32

    /**
     * 8-bit serial number comparison for keyEpoch wraparound (modulo 256).
     * Returns true iff `a` is strictly newer than `b` within the forward half-space (1..127).
     */
    fun isNewerEpoch(a: Int, b: Int): Boolean {
      val ua = a and 0xFF
      val ub = b and 0xFF
      if (ua == ub) {
        return false
      }
      val diff = (ua - ub) and 0xFF
      return diff < 0x80
    }
  }

  private class RoomSlots(
    var current: RoomEpochEntry,
    var previous: RoomEpochEntry?
  )

  private val guard = Any()
  private val rooms = LinkedHashMap<Long, RoomSlots>()
  private val evictionListeners = CopyOnWriteArrayList<(Long, Int) -> Unit>()

  fun onEvict(listener: (roomId: Long, keyEpoch: Int) -> Unit): () -> Unit {
    evictionListeners.add(listener)
    return { evictionListeners.remove(listener) }
  }

  private fun notifyEvictions(evictions: List<Pair<Long, Int>>) {
    for ((roomId, epoch) in evictions) {
      for (listener in evictionListeners) {
        listener(roomId, epoch)
      }
    }
  }

  fun setKey(roomId: Long, keyEpoch: Int, key: ByteArray) {
    require(roomId in 0L..0xFFFFFFFFL) { "roomId must be u32, got $roomId" }
    require(keyEpoch in 0..0xFF) { "keyEpoch must be u8, got $keyEpoch" }
    require(key.size == ROOM_KEY_SIZE) { "RoomKey must be $ROOM_KEY_SIZE bytes, got ${key.size}" }

    val entry = RoomEpochEntry(keyEpoch = keyEpoch, key = key.copyOf())
    val evictions = mutableListOf<Pair<Long, Int>>()

    synchronized(guard) {
      val existing = rooms[roomId]
      if (existing == null) {
        rooms[roomId] = RoomSlots(current = entry, previous = null)
        return
      }

      if (existing.current.keyEpoch == keyEpoch) {
        existing.current.key.fill(0)
        existing.current = entry
        evictions.add(roomId to keyEpoch)
      } else if (isNewerEpoch(keyEpoch, existing.current.keyEpoch)) {
        val evicted = existing.previous
        existing.previous = existing.current
        existing.current = entry
        if (evicted != null) {
          evicted.key.fill(0)
          evictions.add(roomId to evicted.keyEpoch)
        }
      } else {
        // Older than current: keep as previous if it is the newest older epoch.
        val prev = existing.previous
        if (prev == null) {
          existing.previous = entry
        } else if (prev.keyEpoch == keyEpoch) {
          prev.key.fill(0)
          existing.previous = entry
          evictions.add(roomId to keyEpoch)
        } else if (isNewerEpoch(keyEpoch, prev.keyEpoch)) {
          prev.key.fill(0)
          existing.previous = entry
          evictions.add(roomId to prev.keyEpoch)
        } else {
          // Incoming epoch is older than both slots; scrub our unused copy.
          entry.key.fill(0)
        }
      }
    }

    notifyEvictions(evictions)
  }

  fun removeKey(roomId: Long, keyEpoch: Int): Boolean {
    val evictions = mutableListOf<Pair<Long, Int>>()
    val removed = synchronized(guard) {
      val existing = rooms[roomId] ?: return@synchronized false
      if (existing.current.keyEpoch == keyEpoch) {
        existing.current.key.fill(0)
        evictions.add(roomId to keyEpoch)
        val prev = existing.previous
        if (prev != null) {
          existing.current = prev
          existing.previous = null
        } else {
          rooms.remove(roomId)
        }
        true
      } else if (existing.previous?.keyEpoch == keyEpoch) {
        existing.previous?.key?.fill(0)
        existing.previous = null
        evictions.add(roomId to keyEpoch)
        true
      } else {
        false
      }
    }
    notifyEvictions(evictions)
    return removed
  }

  fun removeRoom(roomId: Long): Boolean {
    val evictions = mutableListOf<Pair<Long, Int>>()
    val removed = synchronized(guard) {
      val existing = rooms.remove(roomId) ?: return@synchronized false
      existing.current.key.fill(0)
      evictions.add(roomId to existing.current.keyEpoch)
      existing.previous?.let { prev ->
        prev.key.fill(0)
        evictions.add(roomId to prev.keyEpoch)
      }
      true
    }
    notifyEvictions(evictions)
    return removed
  }

  fun clear() {
    val evictions = mutableListOf<Pair<Long, Int>>()
    synchronized(guard) {
      for ((roomId, slots) in rooms) {
        slots.current.key.fill(0)
        evictions.add(roomId to slots.current.keyEpoch)
        slots.previous?.let { prev ->
          prev.key.fill(0)
          evictions.add(roomId to prev.keyEpoch)
        }
      }
      rooms.clear()
    }
    notifyEvictions(evictions)
  }

  fun getKey(roomId: Long, keyEpoch: Int): ByteArray? = synchronized(guard) {
    val existing = rooms[roomId] ?: return@synchronized null
    if (existing.current.keyEpoch == keyEpoch) {
      return@synchronized existing.current.key.copyOf()
    }
    val prev = existing.previous
    if (prev != null && prev.keyEpoch == keyEpoch) {
      return@synchronized prev.key.copyOf()
    }
    null
  }

  fun getCurrent(roomId: Long): RoomEpochEntry? = synchronized(guard) {
    val existing = rooms[roomId] ?: return@synchronized null
    RoomEpochEntry(keyEpoch = existing.current.keyEpoch, key = existing.current.key.copyOf())
  }

  fun listEpochs(roomId: Long): List<Int> = synchronized(guard) {
    val existing = rooms[roomId] ?: return@synchronized emptyList()
    val prev = existing.previous
    if (prev != null) {
      listOf(existing.current.keyEpoch, prev.keyEpoch)
    } else {
      listOf(existing.current.keyEpoch)
    }
  }

  fun listRoomIds(): List<Long> = synchronized(guard) {
    rooms.keys.sorted()
  }
}
