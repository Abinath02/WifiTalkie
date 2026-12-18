package com.abinath.wifitalkie.wtengine.engine.core.console

/**
 * Voice between console browsers and a phone serving the console (ADR-053), the Kotlin twin of
 * hub/src/http/voiceSocket.ts, same wire format so hub/web/voice.js works unchanged:
 *
 * Browser -> phone
 *   text   {"t":"listen","room":n}      n = 0 stops listening
 *   text   {"t":"ptt","room":n,"down":b}
 *   binary 0x01 room:u8 opus...          one 20 ms Opus frame while this client holds the floor
 * Phone -> browser
 *   text   {"t":"floor","ev":"talking"|"busy"|"lost"|"stopped","room":n,"who"?:name}
 *   binary 0x02 room:u8 seq:u32 holder:8 opus...   a teammate's frame on the listened channel
 *
 * The console talks with the phone's identity, so one talker per channel (console or the phone's
 * own PTT). Every method runs on the engine thread.
 */
class ConsoleVoice(
  private val engine: Engine,
  private val nameOf: (shortIdHex: String) -> String,
  private val nowMs: () -> Long
) {
  companion object {
    const val MSG_TX_VOICE = 0x01
    const val MSG_RX_VOICE = 0x02
    const val TALK_IDLE_RELEASE_MS = 2_000L
    /** Skip voice to a client this far behind (~3 s of audio). */
    const val MAX_CLIENT_BACKLOG = 32 * 1024
  }

  interface Engine {
    /** Asks for the floor as the console; the answer comes back through [onLocal]. */
    fun pttDown(room: Int)
    fun pttUp(room: Int)
    fun sendVoiceFrame(room: Int, opus: ByteArray)
  }

  interface Client {
    val isOpen: Boolean
    val buffered: Int
    fun sendText(text: String)
    fun sendBinary(data: ByteArray)
    fun close(code: Int)
  }

  private class State(val client: Client) {
    var listenRoom = 0
  }

  private class Talk(val client: Client, var lastFrameMs: Long, var pending: Boolean)

  private val clients = LinkedHashMap<Client, State>()
  private val talks = HashMap<Int, Talk>()

  /** Rooms the console is talking on (the engine must not open the mic for these). */
  fun consoleRooms(): Set<Int> = talks.keys.toSet()

  fun attach(client: Client) {
    clients[client] = State(client)
  }

  fun detach(client: Client) {
    clients.remove(client) ?: return
    for ((room, t) in talks.entries.toList()) if (t.client === client) release(room)
  }

  fun close() {
    for (room in talks.keys.toList()) release(room)
    for (c in clients.keys.toList()) c.close(1001)
    clients.clear()
  }

  fun onText(client: Client, text: String) {
    val st = clients[client] ?: return
    val t = Regex("\"t\"\\s*:\\s*\"(\\w+)\"").find(text)?.groupValues?.get(1) ?: return
    val room = Regex("\"room\"\\s*:\\s*(-?\\d+)").find(text)?.groupValues?.get(1)?.toIntOrNull()
      ?: return
    if (room !in 0..255) return
    if (t == "listen") {
      st.listenRoom = room
      return
    }
    if (t != "ptt" || room == 0) return
    when (Regex("\"down\"\\s*:\\s*(true|false)").find(text)?.groupValues?.get(1)) {
      "true" -> {
        val current = talks[room]
        if (current != null && current.client !== client) {
          tell(client, floorMsg("busy", room, "another console"))
          return
        }
        if (current != null) return
        talks[room] = Talk(client, nowMs(), pending = true)
        // The engine answers synchronously (talking / busy). Silence means no key for the channel.
        engine.pttDown(room)
        if (talks[room]?.pending == true) {
          talks.remove(room)
          tell(client, floorMsg("stopped", room, null))
        }
      }
      "false" -> if (talks[room]?.client === client) release(room)
    }
  }

  fun onBinary(client: Client, data: ByteArray) {
    if (data.size < 3 || (data[0].toInt() and 0xff) != MSG_TX_VOICE) return
    val room = data[1].toInt() and 0xff
    val talk = talks[room] ?: return
    if (talk.client !== client || talk.pending) return
    talk.lastFrameMs = nowMs()
    engine.sendVoiceFrame(room, data.copyOfRange(2, data.size))
  }

  /** The engine's floor answer for a room: talking, busy, lost or stopped. */
  fun onLocal(type: String, room: Int, whoShortIdHex: String?) {
    val talk = talks[room] ?: return
    if (type == "talking") {
      talk.pending = false
      talk.lastFrameMs = nowMs()
      tell(talk.client, floorMsg("talking", room, null))
      return
    }
    talks.remove(room)
    val who = whoShortIdHex?.let(nameOf)
    when (type) {
      "busy" -> tell(talk.client, floorMsg("busy", room, who))
      "lost" -> tell(talk.client, floorMsg("lost", room, who))
      else -> tell(talk.client, floorMsg("stopped", room, null))
    }
  }

  /** A teammate's frame the engine accepted for `room`. */
  fun onVoice(room: Int, seq: Long, holderShortId: ByteArray, opus: ByteArray) {
    if (clients.isEmpty()) return
    val msg = ByteArray(14 + opus.size)
    msg[0] = MSG_RX_VOICE.toByte()
    msg[1] = room.toByte()
    for (k in 0 until 4) msg[2 + k] = (seq shr (8 * (3 - k))).toByte()
    System.arraycopy(holderShortId, 0, msg, 6, minOf(8, holderShortId.size))
    System.arraycopy(opus, 0, msg, 14, opus.size)
    for (st in clients.values) {
      val c = st.client
      if (st.listenRoom == room && c.isOpen && c.buffered < MAX_CLIENT_BACKLOG) c.sendBinary(msg)
    }
  }

  /** Releases a talker whose frames stopped (frozen tab, dropped Wi-Fi). Call every ~250 ms. */
  fun tick() {
    val now = nowMs()
    for ((room, t) in talks.entries.toList()) {
      if (!t.pending && now - t.lastFrameMs > TALK_IDLE_RELEASE_MS) release(room)
    }
  }

  fun hasClients(): Boolean = clients.isNotEmpty()

  private fun release(room: Int) {
    val t = talks.remove(room)
    engine.pttUp(room)
    if (t != null) tell(t.client, floorMsg("stopped", room, null))
  }

  private fun tell(client: Client, msg: String) {
    if (client.isOpen) client.sendText(msg)
  }

  private fun floorMsg(ev: String, room: Int, who: String?): String =
    "{\"t\":\"floor\",\"ev\":\"$ev\",\"room\":$room" +
      (if (who != null) ",\"who\":${jsonString(who)}" else "") + "}"
}

/** A JSON string literal (quotes, backslashes and control characters escaped). */
fun jsonString(s: String): String {
  val sb = StringBuilder("\"")
  for (ch in s) {
    when {
      ch == '"' -> sb.append("\\\"")
      ch == '\\' -> sb.append("\\\\")
      ch == '\n' -> sb.append("\\n")
      ch == '\r' -> sb.append("\\r")
      ch == '\t' -> sb.append("\\t")
      ch < ' ' || ch == ' ' || ch == ' ' -> sb.append(String.format("\\u%04x", ch.code))
      else -> sb.append(ch)
    }
  }
  return sb.append('"').toString()
}
