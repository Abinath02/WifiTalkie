package com.abinath.wifitalkie.wtengine.engine.core.net

import com.abinath.wifitalkie.wtengine.engine.core.floor.FloorSeqStore
import com.abinath.wifitalkie.wtengine.engine.core.floor.FloorStatus
import com.abinath.wifitalkie.wtengine.engine.core.protocol.ProtocolHelpers
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** ADR-037: a talker that restarts its app must still be heard by peers that did not restart. */
class FloorSeqRestartTest {
  companion object {
    const val ROOM_ID: Long = 1L
  }

  private class MemoryFloorSeqStore : FloorSeqStore {
    val map = HashMap<String, Int>()
    var saves = 0

    override fun load(shortIdHex: String, roomId: Long): Int? = map["$shortIdHex:$roomId"]

    override fun save(shortIdHex: String, roomId: Long, floorSeq: Int) {
      saves += 1
      map["$shortIdHex:$roomId"] = floorSeq
    }
  }

  private fun peerId(firstByte: Int, tag: Int): ByteArray =
    ByteArray(32) { i -> if (i == 0) firstByte.toByte() else ((tag * 17 + i) and 0xFF).toByte() }

  private val teamId = ByteArray(32) { (it * 3 + 1).toByte() }
  private val roomKey = ByteArray(32) { (it * 7 + 5).toByte() }

  /** One push-to-talk burst of [frames] voice frames; returns voice frames [listener] got. */
  private fun burst(
    net: SimNetwork,
    talker: SimNetwork.SimNode,
    listener: SimNetwork.SimNode,
    frames: Int = 3
  ): Int {
    val before = listener.events.filterIsInstance<EngineSinkEvent.VoicePayload>().size
    talker.core.pttDown(ROOM_ID, nowMs = net.nowMs)
    net.advanceTo(net.nowMs + 20L)
    repeat(frames) { i ->
      assertTrue(talker.core.sendVoiceFrame(ROOM_ID, ByteArray(40) { (it + i).toByte() }, net.nowMs))
      net.advanceTo(net.nowMs + 20L)
    }
    net.drain(50L)
    val heard = listener.events.filterIsInstance<EngineSinkEvent.VoicePayload>().size - before
    talker.core.pttUp(ROOM_ID, net.nowMs)
    net.drain(200L)
    assertEquals(FloorStatus.IDLE, listener.core.getRoomFloorState(ROOM_ID)?.status)
    return heard
  }

  /** B talks 3 times, restarts its engine, then talks again. Returns frames A heard after. */
  private fun heardAfterRestart(persist: Boolean): Int {
    val net = SimNetwork(seed = 0x5EEDL)
    val storeB = MemoryFloorSeqStore()
    val a = net.addNode("A", "10.0.0.1", peerId = peerId(0x10, 1), teamId = teamId)
    var b = net.addNode(
      "B",
      "10.0.0.2",
      peerId = peerId(0x20, 2),
      teamId = teamId,
      floorSeqStore = if (persist) storeB else null
    )
    net.discoverAll(teamId)
    a.core.setRoomKey(ROOM_ID, 4, roomKey)
    b.core.setRoomKey(ROOM_ID, 4, roomKey)
    repeat(3) { assertEquals(3, burst(net, b, a)) }

    b = net.restartNode(b, teamId, floorSeqStore = if (persist) storeB else null)
    b.core.setRoomKey(ROOM_ID, 4, roomKey)
    net.discoverAll(teamId)
    return burst(net, b, a)
  }

  @Test
  fun restartedTalkerIsHeardWhenFloorSeqPersists() {
    assertEquals(3, heardAfterRestart(persist = true))
  }

  @Test
  fun withoutPersistenceRestartedTalkerIsIgnored() {
    // The bug ADR-037 fixes: floorSeq 1 after restart is "stale" next to the remembered 3.
    assertEquals(0, heardAfterRestart(persist = false))
  }

  @Test
  fun savesTheFloorSeqOfEveryLocalStartOnly() {
    val net = SimNetwork(seed = 0x1234L)
    val store = MemoryFloorSeqStore()
    val a = net.addNode("A", "10.0.0.1", peerId = peerId(0x10, 3), teamId = teamId)
    val b = net.addNode("B", "10.0.0.2", peerId = peerId(0x20, 4), teamId = teamId, floorSeqStore = store)
    net.discoverAll(teamId)
    a.core.setRoomKey(ROOM_ID, 0, roomKey)
    b.core.setRoomKey(ROOM_ID, 0, roomKey)
    burst(net, b, a, frames = 30) // long enough for heartbeats
    burst(net, b, a)
    assertEquals(2, store.saves)
    assertEquals(2, store.map["${b.shortIdHex}:$ROOM_ID"])
  }

  @Test
  fun seedSkipsAheadAndWraps() {
    assertEquals(0, FloorSeqStore.seedFor(null))
    assertEquals(5 + FloorSeqStore.RESTART_GAP, FloorSeqStore.seedFor(5))
    val nearWrap = 0xFFF5
    val seeded = FloorSeqStore.seedFor(nearWrap)
    assertEquals((nearWrap + FloorSeqStore.RESTART_GAP) and 0xFFFF, seeded)
    // The next START (seeded + 1) is still "newer" than the remembered value across the wrap.
    assertTrue(ProtocolHelpers.isNewerU16((seeded + 1) and 0xFFFF, nearWrap))
  }
}