package com.abinath.wifitalkie.wtengine.engine.core.console

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ConsoleVoiceTest {
  private class FakeClient : ConsoleVoice.Client {
    override var isOpen = true
    override var buffered = 0
    val texts = mutableListOf<String>()
    val binaries = mutableListOf<ByteArray>()
    override fun sendText(text: String) { texts.add(text) }
    override fun sendBinary(data: ByteArray) { binaries.add(data) }
    override fun close(code: Int) { isOpen = false }
  }

  /** Grants the floor unless `busyWith` is set; `silent` rooms answer nothing (no key). */
  private class FakeEngine : ConsoleVoice.Engine {
    lateinit var voice: ConsoleVoice
    var busyWith: String? = null
    val silent = mutableSetOf<Int>()
    val calls = mutableListOf<String>()
    val frames = mutableListOf<Pair<Int, Int>>()
    override fun pttDown(room: Int) {
      calls.add("down $room")
      if (room in silent) return
      val b = busyWith
      if (b != null) voice.onLocal("busy", room, b) else voice.onLocal("talking", room, null)
    }
    override fun pttUp(room: Int) { calls.add("up $room") }
    override fun sendVoiceFrame(room: Int, opus: ByteArray) { frames.add(room to opus.size) }
  }

  private var now = 1_000L
  private val engine = FakeEngine()
  private val voice = ConsoleVoice(engine, { id -> if (id == "aa".repeat(8)) "Cmdr-1" else id.take(8) }, { now })
    .also { engine.voice = it }

  @Test
  fun talksSendsFramesAndReleases() {
    val c = FakeClient()
    voice.attach(c)
    voice.onBinary(c, byteArrayOf(1, 1, 9, 9)) // not holding yet: dropped
    voice.onText(c, "{\"t\":\"ptt\",\"room\":1,\"down\":true}")
    assertEquals("{\"t\":\"floor\",\"ev\":\"talking\",\"room\":1}", c.texts.last())
    assertEquals(setOf(1), voice.consoleRooms())
    voice.onBinary(c, byteArrayOf(1, 1, 9, 9, 9))
    voice.onBinary(c, byteArrayOf(1, 2, 9, 9, 9)) // other room: not this client's talk
    assertEquals(listOf(1 to 3), engine.frames)
    voice.onText(c, "{\"t\":\"ptt\",\"room\":1,\"down\":false}")
    assertEquals(listOf("down 1", "up 1"), engine.calls)
    assertEquals("{\"t\":\"floor\",\"ev\":\"stopped\",\"room\":1}", c.texts.last())
    assertTrue(voice.consoleRooms().isEmpty())
  }

  @Test
  fun busyNamesTheHolderAndASecondConsoleIsRefused() {
    val a = FakeClient()
    val b = FakeClient()
    voice.attach(a)
    voice.attach(b)
    voice.onText(a, "{\"t\":\"ptt\",\"room\":1,\"down\":true}")
    voice.onText(b, "{\"t\":\"ptt\",\"room\":1,\"down\":true}")
    assertEquals("{\"t\":\"floor\",\"ev\":\"busy\",\"room\":1,\"who\":\"another console\"}", b.texts.last())
    engine.busyWith = "aa".repeat(8)
    voice.onText(b, "{\"t\":\"ptt\",\"room\":2,\"down\":true}")
    assertEquals("{\"t\":\"floor\",\"ev\":\"busy\",\"room\":2,\"who\":\"Cmdr-1\"}", b.texts.last())
    voice.onLocal("lost", 1, "aa".repeat(8))
    assertEquals("{\"t\":\"floor\",\"ev\":\"lost\",\"room\":1,\"who\":\"Cmdr-1\"}", a.texts.last())
  }

  @Test
  fun noKeyMeansStoppedAndIdleTalkersAreReleased() {
    val c = FakeClient()
    voice.attach(c)
    engine.silent.add(3)
    voice.onText(c, "{\"t\":\"ptt\",\"room\":3,\"down\":true}")
    assertEquals("{\"t\":\"floor\",\"ev\":\"stopped\",\"room\":3}", c.texts.last())
    voice.onText(c, "{\"t\":\"ptt\",\"room\":1,\"down\":true}")
    now += 1_500
    voice.onBinary(c, byteArrayOf(1, 1, 5))
    now += 1_500
    voice.tick()
    assertEquals(setOf(1), voice.consoleRooms())
    now += 2_100
    voice.tick()
    assertTrue(voice.consoleRooms().isEmpty())
    assertEquals("up 1", engine.calls.last())
  }

  @Test
  fun closingASocketReleasesItsTalk() {
    val c = FakeClient()
    voice.attach(c)
    voice.onText(c, "{\"t\":\"ptt\",\"room\":1,\"down\":true}")
    voice.detach(c)
    assertEquals("up 1", engine.calls.last())
    assertTrue(voice.consoleRooms().isEmpty())
  }

  @Test
  fun framesGoToListenersOfThatRoomUnlessBacklogged() {
    val a = FakeClient()
    val b = FakeClient()
    val slow = FakeClient().also { it.buffered = ConsoleVoice.MAX_CLIENT_BACKLOG }
    listOf(a, b, slow).forEach(voice::attach)
    voice.onText(a, "{\"t\":\"listen\",\"room\":1}")
    voice.onText(b, "{\"t\":\"listen\",\"room\":2}")
    voice.onText(slow, "{\"t\":\"listen\",\"room\":1}")
    val holder = ByteArray(8) { 0xaa.toByte() }
    voice.onVoice(1, 0x01020304L, holder, byteArrayOf(7, 8))
    assertEquals(1, a.binaries.size)
    assertEquals(0, b.binaries.size)
    assertEquals(0, slow.binaries.size)
    val m = a.binaries[0]
    assertEquals(16, m.size)
    assertEquals(listOf(2, 1, 1, 2, 3, 4), m.take(6).map { it.toInt() })
    assertEquals(0xaa.toByte(), m[6])
    assertEquals(listOf<Byte>(7, 8), m.takeLast(2))
    voice.onText(a, "{\"t\":\"listen\",\"room\":0}")
    voice.onVoice(1, 1, holder, byteArrayOf(1))
    assertEquals(1, a.binaries.size)
  }

  @Test
  fun badMessagesAreIgnoredAndNamesAreEscaped() {
    val c = FakeClient()
    voice.attach(c)
    voice.onText(c, "not json")
    voice.onText(c, "{\"t\":\"ptt\",\"room\":999,\"down\":true}")
    voice.onText(c, "{\"t\":\"ptt\",\"room\":0,\"down\":true}")
    assertTrue(engine.calls.isEmpty())
    assertEquals("\"a\\\"b\\\\c\\n\"", jsonString("a\"b\\c\n"))
  }
}
