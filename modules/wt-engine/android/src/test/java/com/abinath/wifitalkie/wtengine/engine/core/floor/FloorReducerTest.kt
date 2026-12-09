package com.abinath.wifitalkie.wtengine.engine.core.floor

import com.abinath.wifitalkie.wtengine.engine.core.protocol.CommonHeader
import com.abinath.wifitalkie.wtengine.engine.core.protocol.FloorAction
import com.abinath.wifitalkie.wtengine.engine.core.protocol.FloorPacket
import com.abinath.wifitalkie.wtengine.engine.core.protocol.FloorPriority
import com.abinath.wifitalkie.wtengine.engine.core.protocol.PacketFlags
import com.abinath.wifitalkie.wtengine.engine.core.protocol.ProtocolHelpers
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class FloorReducerTest {
  private fun loadResourceText(name: String): String {
    val stream = requireNotNull(javaClass.getResourceAsStream(name)) {
      "Missing test resource $name (check build.gradle test.resources.srcDirs)"
    }
    return stream.bufferedReader(Charsets.UTF_8).use { it.readText() }
  }

  private fun parseConfig(obj: JsonObject): FloorConfig = FloorConfig(
    roomId = obj.getValue("roomId").jsonPrimitive.long,
    localShortId = ProtocolHelpers.hexToBytes(obj.getValue("localShortIdHex").jsonPrimitive.content),
    localPriority = obj.getValue("localPriority").jsonPrimitive.int,
    heartbeatIntervalMs = obj.getValue("heartbeatIntervalMs").jsonPrimitive.long,
    watchdogMs = obj.getValue("watchdogMs").jsonPrimitive.long,
    contentionWindowMs = obj.getValue("contentionWindowMs").jsonPrimitive.long,
    maxTalkMs = obj.getValue("maxTalkMs").jsonPrimitive.long
  )

  private fun parseEvent(obj: JsonObject): FloorEvent {
    return when (val type = obj.getValue("type").jsonPrimitive.content) {
      "PTT_DOWN" -> {
        val prio = obj["priority"]?.takeIf { it !is JsonNull }?.jsonPrimitive?.int
        FloorEvent.PttDown(priority = prio)
      }
      "PTT_UP" -> FloorEvent.PttUp
      "TICK" -> FloorEvent.Tick
      "RX_FLOOR" -> FloorEvent.RxFloor(
        packet = FloorPacket(
          header = CommonHeader(
            flags = PacketFlags.NONE,
            senderShortId = ProtocolHelpers.hexToBytes(obj.getValue("senderShortIdHex").jsonPrimitive.content),
            roomId = obj.getValue("roomId").jsonPrimitive.long,
            keyEpoch = 0,
            sessionId = 1L
          ),
          action = obj.getValue("action").jsonPrimitive.int,
          priority = obj.getValue("priority").jsonPrimitive.int,
          floorSeq = obj.getValue("floorSeq").jsonPrimitive.int,
          seq = obj.getValue("seq").jsonPrimitive.long
        )
      )
      "RX_VOICE" -> {
        val fSeq = obj["floorSeq"]?.takeIf { it !is JsonNull }?.jsonPrimitive?.int
        FloorEvent.RxVoice(
          senderShortId = ProtocolHelpers.hexToBytes(obj.getValue("senderShortIdHex").jsonPrimitive.content),
          floorSeq = fSeq
        )
      }
      else -> error("Unknown event type: $type")
    }
  }

  private fun parseEffect(obj: JsonObject): FloorEffect {
    return when (val type = obj.getValue("type").jsonPrimitive.content) {
      "SEND_FLOOR" -> FloorEffect.SendFloor(
        action = obj.getValue("action").jsonPrimitive.int,
        priority = obj.getValue("priority").jsonPrimitive.int,
        floorSeq = obj.getValue("floorSeq").jsonPrimitive.int,
        repeat = obj.getValue("repeat").jsonPrimitive.int
      )
      "START_CAPTURE" -> FloorEffect.StartCapture
      "STOP_CAPTURE" -> FloorEffect.StopCapture
      "START_PLAYBACK" -> FloorEffect.StartPlayback(
        ProtocolHelpers.hexToBytes(obj.getValue("holderHex").jsonPrimitive.content)
      )
      "STOP_PLAYBACK" -> FloorEffect.StopPlayback
      "EMIT_BUSY" -> FloorEffect.EmitBusy(
        ProtocolHelpers.hexToBytes(obj.getValue("holderHex").jsonPrimitive.content)
      )
      "EMIT_FLOOR_LOST" -> FloorEffect.EmitFloorLost(
        ProtocolHelpers.hexToBytes(obj.getValue("winnerHex").jsonPrimitive.content)
      )
      "EMIT_IDLE" -> FloorEffect.EmitIdle
      else -> error("Unknown effect type: $type")
    }
  }

  private fun makeFloorPacket(
    senderHex: String,
    roomId: Long,
    action: Int,
    priority: Int = FloorPriority.NORMAL,
    floorSeq: Int = 1,
    seq: Long = 1L
  ): FloorPacket = FloorPacket(
    header = CommonHeader(
      flags = PacketFlags.NONE,
      senderShortId = ProtocolHelpers.hexToBytes(senderHex),
      roomId = roomId,
      keyEpoch = 0,
      sessionId = 1L
    ),
    action = action,
    priority = priority,
    floorSeq = floorSeq,
    seq = seq
  )

  @Test
  fun allElevenHandDerivedScenariosInFloorJsonPass() {
    val root = Json.parseToJsonElement(loadResourceText("/floor.json")).jsonObject
    val scenarios = root.getValue("scenarios").jsonArray
    assertEquals(11, scenarios.size)

    for (scenarioElem in scenarios) {
      val scenario = scenarioElem.jsonObject
      val name = scenario.getValue("name").jsonPrimitive.content
      var state = FloorReducer.createInitialState(parseConfig(scenario.getValue("config").jsonObject))
      val steps = scenario.getValue("steps").jsonArray

      for ((stepIdx, stepElem) in steps.withIndex()) {
        val step = stepElem.jsonObject
        val atMs = step.getValue("atMs").jsonPrimitive.long
        val event = parseEvent(step.getValue("event").jsonObject)
        val transition = FloorReducer.reduce(state, event, atMs)
        state = transition.state

        val ctx = "scenario=$name step=$stepIdx atMs=$atMs"
        val expectState = step.getValue("expectState").jsonObject
        assertEquals("$ctx status", FloorStatus.valueOf(expectState.getValue("status").jsonPrimitive.content), state.status)

        val expectHolderElem = expectState.getValue("holderHex")
        if (expectHolderElem is JsonNull) {
          assertNull("$ctx holder should be null", state.holder)
        } else {
          val holder = state.holder
          assertNotNull("$ctx holder should be non-null", holder)
          assertEquals("$ctx holderHex", expectHolderElem.jsonPrimitive.content, ProtocolHelpers.bytesToHex(holder!!.shortId))
          expectState["priority"]?.takeIf { it !is JsonNull }?.let {
            assertEquals("$ctx priority", it.jsonPrimitive.int, holder.priority)
          }
          if (expectState.containsKey("floorSeq")) {
            val fElem = expectState.getValue("floorSeq")
            if (fElem is JsonNull) {
              assertNull("$ctx floorSeq", holder.floorSeq)
            } else {
              assertEquals("$ctx floorSeq", fElem.jsonPrimitive.int, holder.floorSeq)
            }
          }
          expectState["startedMs"]?.takeIf { it !is JsonNull }?.let {
            assertEquals("$ctx startedMs", it.jsonPrimitive.long, holder.startedMs)
          }
          expectState["lastHeardMs"]?.takeIf { it !is JsonNull }?.let {
            assertEquals("$ctx lastHeardMs", it.jsonPrimitive.long, holder.lastHeardMs)
          }
        }

        val expectEffects = step.getValue("expectEffects").jsonArray.map { parseEffect(it.jsonObject) }
        assertEquals("$ctx effects", expectEffects, transition.effects)
      }
    }
  }

  @Test
  fun allGoldenTracesInFloorTracesJsonMatchTypeScriptOracle() {
    val root = Json.parseToJsonElement(loadResourceText("/floor_traces.json")).jsonObject
    val traces = root.getValue("traces").jsonArray
    val declaredCount = root.getValue("traceCount").jsonPrimitive.int
    val declaredSteps = root.getValue("totalSteps").jsonPrimitive.int
    assertEquals(declaredCount, traces.size)
    assertEquals(310, traces.size)

    var verifiedSteps = 0
    for (traceElem in traces) {
      val trace = traceElem.jsonObject
      val seed = trace.getValue("seed").jsonPrimitive.int
      val initialLocalFloorSeq = trace["initialLocalFloorSeq"]?.takeIf { it !is JsonNull }?.jsonPrimitive?.int ?: 0
      var state = FloorReducer.createInitialState(parseConfig(trace.getValue("config").jsonObject))
        .copy(localFloorSeq = initialLocalFloorSeq)
      val steps = trace.getValue("steps").jsonArray

      for ((stepIdx, stepElem) in steps.withIndex()) {
        val step = stepElem.jsonObject
        val atMs = step.getValue("atMs").jsonPrimitive.long
        val event = parseEvent(step.getValue("event").jsonObject)
        val transition = FloorReducer.reduce(state, event, atMs)
        state = transition.state
        verifiedSteps += 1

        val ctx = "seed=$seed step=$stepIdx atMs=$atMs"
        val expectState = step.getValue("expectState").jsonObject

        assertEquals("$ctx status", FloorStatus.valueOf(expectState.getValue("status").jsonPrimitive.content), state.status)
        assertEquals("$ctx localFloorSeq", expectState.getValue("localFloorSeq").jsonPrimitive.int, state.localFloorSeq)

        val expectHbElem = expectState.getValue("lastHeartbeatSentMs")
        if (expectHbElem is JsonNull) {
          assertNull("$ctx lastHeartbeatSentMs", state.lastHeartbeatSentMs)
        } else {
          assertEquals("$ctx lastHeartbeatSentMs", expectHbElem.jsonPrimitive.long, state.lastHeartbeatSentMs)
        }

        val expectHolderElem = expectState.getValue("holder")
        if (expectHolderElem is JsonNull) {
          assertNull("$ctx holder", state.holder)
        } else {
          val hObj = expectHolderElem.jsonObject
          val expectHolder = FloorHolder(
            shortId = ProtocolHelpers.hexToBytes(hObj.getValue("shortIdHex").jsonPrimitive.content),
            priority = hObj.getValue("priority").jsonPrimitive.int,
            floorSeq = hObj.getValue("floorSeq").takeIf { it !is JsonNull }?.jsonPrimitive?.int,
            lastHeardMs = hObj.getValue("lastHeardMs").jsonPrimitive.long,
            startedMs = hObj.getValue("startedMs").jsonPrimitive.long
          )
          assertEquals("$ctx holder", expectHolder, state.holder)
        }

        val expectPeerMapObj = expectState.getValue("peerLastFloorSeq").jsonObject
        val expectPeerMap = expectPeerMapObj.entries.associate { (k, v) ->
          val recObj = v.jsonObject
          k to PeerFloorSeqRecord(
            floorSeq = recObj.getValue("floorSeq").jsonPrimitive.int,
            ended = recObj.getValue("ended").jsonPrimitive.boolean
          )
        }
        assertEquals("$ctx peerLastFloorSeq", expectPeerMap, state.peerLastFloorSeq)

        val expectEffects = step.getValue("expectEffects").jsonArray.map { parseEffect(it.jsonObject) }
        assertEquals("$ctx effects", expectEffects, transition.effects)
      }
    }

    assertEquals(declaredSteps, verifiedSteps)
    assertTrue("Expected > 3000 verified trace steps", verifiedSteps > 3000)
  }

  @Test
  fun contentionConvergesToSameWinnerInBothPacketOrders() {
    val observerConfig = FloorConfig(
      roomId = 7L,
      localShortId = ProtocolHelpers.hexToBytes("9900000000000001")
    )
    val peerA = "000000000000000a"
    val peerB = "000000000000000b"

    // Order 1: A then B within contentionWindowMs (200 ms)
    var s1 = FloorReducer.createInitialState(observerConfig)
    s1 = FloorReducer.reduce(s1, FloorEvent.RxFloor(makeFloorPacket(peerA, 7L, FloorAction.START)), 100L).state
    val t1 = FloorReducer.reduce(s1, FloorEvent.RxFloor(makeFloorPacket(peerB, 7L, FloorAction.START)), 250L)
    assertEquals(FloorStatus.RECEIVING, t1.state.status)
    assertEquals(peerA, ProtocolHelpers.bytesToHex(t1.state.holder!!.shortId))
    assertTrue(t1.effects.isEmpty())

    // Order 2: B then A within contentionWindowMs (200 ms)
    var s2 = FloorReducer.createInitialState(observerConfig)
    s2 = FloorReducer.reduce(s2, FloorEvent.RxFloor(makeFloorPacket(peerB, 7L, FloorAction.START)), 100L).state
    val t2 = FloorReducer.reduce(s2, FloorEvent.RxFloor(makeFloorPacket(peerA, 7L, FloorAction.START)), 250L)
    assertEquals(FloorStatus.RECEIVING, t2.state.status)
    assertEquals(peerA, ProtocolHelpers.bytesToHex(t2.state.holder!!.shortId))
    assertEquals(
      listOf(FloorEffect.StopPlayback, FloorEffect.StartPlayback(ProtocolHelpers.hexToBytes(peerA))),
      t2.effects
    )
  }

  @Test
  fun ghostHolderDelayedVoiceAfterExplicitStopDoesNotReAdopt() {
    val config = FloorConfig(
      roomId = 42L,
      localShortId = ProtocolHelpers.hexToBytes("0101010101010101")
    )
    val remoteHex = "0202020202020202"
    val remoteBytes = ProtocolHelpers.hexToBytes(remoteHex)

    var state = FloorReducer.createInitialState(config)
    state = FloorReducer.reduce(
      state,
      FloorEvent.RxFloor(makeFloorPacket(remoteHex, 42L, FloorAction.START, floorSeq = 5)),
      1000L
    ).state
    assertEquals(FloorStatus.RECEIVING, state.status)

    state = FloorReducer.reduce(
      state,
      FloorEvent.RxFloor(makeFloorPacket(remoteHex, 42L, FloorAction.STOP, floorSeq = 5, seq = 2L)),
      1200L
    ).state
    assertEquals(FloorStatus.IDLE, state.status)
    assertNull(state.holder)

    // Delayed UDP RX_VOICE without floorSeq from same peer must be ignored (no ghost re-adoption)
    val delayed = FloorReducer.reduce(state, FloorEvent.RxVoice(remoteBytes, floorSeq = null), 1250L)
    assertEquals(FloorStatus.IDLE, delayed.state.status)
    assertNull(delayed.state.holder)
    assertTrue(delayed.effects.isEmpty())

    // A newer burst (floorSeq = 6) IS adopted cleanly
    val newer = FloorReducer.reduce(delayed.state, FloorEvent.RxVoice(remoteBytes, floorSeq = 6), 1300L)
    assertEquals(FloorStatus.RECEIVING, newer.state.status)
    assertEquals(remoteHex, ProtocolHelpers.bytesToHex(newer.state.holder!!.shortId))
    assertEquals(listOf(FloorEffect.StartPlayback(remoteBytes)), newer.effects)
  }

  @Test
  fun unsignedTieBreak0x80Vs0x7FResolvesTo0x7F() {
    val id7f = "7f00000000000001"
    val id80 = "8000000000000001"

    // Local is 0x80..., remote challenger is 0x7F... -> 0x7F MUST win (unsigned 127 < 128)
    var sHigh = FloorReducer.createInitialState(
      FloorConfig(roomId = 10L, localShortId = ProtocolHelpers.hexToBytes(id80))
    )
    sHigh = FloorReducer.reduce(sHigh, FloorEvent.PttDown(), 1000L).state
    val resLose = FloorReducer.reduce(
      sHigh,
      FloorEvent.RxFloor(makeFloorPacket(id7f, 10L, FloorAction.START)),
      1100L
    )
    assertEquals(FloorStatus.RECEIVING, resLose.state.status)
    assertEquals(id7f, ProtocolHelpers.bytesToHex(resLose.state.holder!!.shortId))
    assertEquals(
      listOf(
        FloorEffect.StopCapture,
        FloorEffect.EmitFloorLost(ProtocolHelpers.hexToBytes(id7f)),
        FloorEffect.StartPlayback(ProtocolHelpers.hexToBytes(id7f))
      ),
      resLose.effects
    )

    // Local is 0x7F..., remote challenger is 0x80... -> local 0x7F MUST keep floor
    var sLow = FloorReducer.createInitialState(
      FloorConfig(roomId = 10L, localShortId = ProtocolHelpers.hexToBytes(id7f))
    )
    sLow = FloorReducer.reduce(sLow, FloorEvent.PttDown(), 1000L).state
    val resWin = FloorReducer.reduce(
      sLow,
      FloorEvent.RxFloor(makeFloorPacket(id80, 10L, FloorAction.START)),
      1100L
    )
    assertEquals(FloorStatus.TALKING, resWin.state.status)
    assertEquals(id7f, ProtocolHelpers.bytesToHex(resWin.state.holder!!.shortId))
    assertTrue(resWin.effects.isEmpty())
  }

  @Test
  fun floorSeqWrapsAt65535To0ForBothLocalAndRemote() {
    val config = FloorConfig(
      roomId = 5L,
      localShortId = ProtocolHelpers.hexToBytes("0101010101010101")
    )
    val remoteHex = "0202020202020202"

    // 1. Local localFloorSeq wraps 65535 -> 0 -> 1
    var localState = FloorReducer.createInitialState(config).copy(localFloorSeq = 65535)
    val tWrap = FloorReducer.reduce(localState, FloorEvent.PttDown(), 1000L)
    assertEquals(0, tWrap.state.localFloorSeq)
    assertEquals(0, tWrap.state.holder!!.floorSeq)
    assertEquals(
      FloorEffect.SendFloor(FloorAction.START, FloorPriority.NORMAL, floorSeq = 0, repeat = 3),
      tWrap.effects.first()
    )
    localState = FloorReducer.reduce(tWrap.state, FloorEvent.PttUp, 1100L).state
    val tNext = FloorReducer.reduce(localState, FloorEvent.PttDown(), 1200L)
    assertEquals(1, tNext.state.localFloorSeq)

    // 2. Remote peer wraps 65535 -> 0, and subsequent 65535 is rejected as stale
    var remoteState = FloorReducer.createInitialState(config)
    remoteState = FloorReducer.reduce(
      remoteState,
      FloorEvent.RxFloor(makeFloorPacket(remoteHex, 5L, FloorAction.START, floorSeq = 65535, seq = 1L)),
      2000L
    ).state
    assertEquals(FloorStatus.RECEIVING, remoteState.status)
    assertEquals(65535, remoteState.holder!!.floorSeq)

    remoteState = FloorReducer.reduce(
      remoteState,
      FloorEvent.RxFloor(makeFloorPacket(remoteHex, 5L, FloorAction.STOP, floorSeq = 65535, seq = 2L)),
      2100L
    ).state
    assertEquals(FloorStatus.IDLE, remoteState.status)

    // floorSeq = 0 is strictly newer than 65535 via RFC 1982 u16 arithmetic -> accepted
    val wrappedStart = FloorReducer.reduce(
      remoteState,
      FloorEvent.RxFloor(makeFloorPacket(remoteHex, 5L, FloorAction.START, floorSeq = 0, seq = 3L)),
      2200L
    )
    assertEquals(FloorStatus.RECEIVING, wrappedStart.state.status)
    assertEquals(0, wrappedStart.state.holder!!.floorSeq)

    // Stop burst 0, then delayed packet with floorSeq = 65535 must be rejected as stale
    val afterStop0 = FloorReducer.reduce(
      wrappedStart.state,
      FloorEvent.RxFloor(makeFloorPacket(remoteHex, 5L, FloorAction.STOP, floorSeq = 0, seq = 4L)),
      2300L
    ).state
    val stale65535 = FloorReducer.reduce(
      afterStop0,
      FloorEvent.RxFloor(makeFloorPacket(remoteHex, 5L, FloorAction.START, floorSeq = 65535, seq = 5L)),
      2400L
    )
    assertEquals(FloorStatus.IDLE, stale65535.state.status)
    assertTrue(stale65535.effects.isEmpty())
  }
}
