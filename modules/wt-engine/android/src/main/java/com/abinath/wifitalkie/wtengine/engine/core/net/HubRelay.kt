package com.abinath.wifitalkie.wtengine.engine.core.net

import com.abinath.wifitalkie.wtengine.engine.core.protocol.PacketType

/**
 * Phone hub bridge, voice half (ADR-052). A phone can stand in for a laptop hub at its site: it
 * dials a hub at another site over the internet, and the JS bridge (src/services/hubBridge.ts)
 * tells this relay which links are hub links once they said hello.
 *
 * Voice and floor packets are tunnelled here, natively, so 50 frames a second never cross the
 * JS bridge. The wire format matches the laptop hub (hub/src/net/bridge.ts): an app message
 * `[0x10 hub channel][0x01 UDP op][sealed packet]`. Sealed bytes travel unchanged, so room keys,
 * replay windows and floor arbitration stay end to end:
 *
 * - Every packet the engine accepted as fresh from the LAN, or sealed itself, goes to each hub
 *   link once (floor packets are not repeated: the far hub repeats them on its LAN).
 * - A tunnelled packet is fed to the engine first; only when the engine accepts it as fresh does
 *   it come back here (through the tap), and then it is sent on to the LAN peers (floor 3x, voice
 *   once) and to the other hub links. Duplicates and loops stop at the replay window.
 *
 * Pure and single-threaded: the runtime calls it on the engine thread.
 */
class HubRelay(
  private val sendToLink: (linkId: String, message: ByteArray) -> Boolean,
  private val relayToLan: (wire: ByteArray, repeat: Int) -> Unit,
  private val ingest: (wire: ByteArray, sourceLinkId: String) -> Unit
) {
  companion object {
    const val HUB_CHANNEL: Byte = 0x10
    const val OP_UDP: Byte = 0x01
    const val FLOOR_LAN_REPEAT: Int = 3
    const val MAX_HUB_LINKS: Int = 8
  }

  data class LinkStats(val linkId: String, val udpIn: Long, val udpOut: Long)

  private class Counters {
    var udpIn: Long = 0L
    var udpOut: Long = 0L
  }

  private val links = LinkedHashMap<String, Counters>()

  /** Replaces the set of hub links (from JS, after hello). Counters of kept links survive. */
  fun setHubLinks(linkIds: Collection<String>) {
    val wanted = linkIds.distinct().take(MAX_HUB_LINKS).toSet()
    links.keys.retainAll(wanted)
    for (id in wanted) links.getOrPut(id) { Counters() }
  }

  fun removeLink(linkId: String) {
    links.remove(linkId)
  }

  fun isHubLink(linkId: String): Boolean = links.containsKey(linkId)

  fun stats(): List<LinkStats> = links.map { (id, c) -> LinkStats(id, c.udpIn, c.udpOut) }

  /**
   * Takes a decrypted app message from [linkId]. Returns true when it was a tunnelled packet on a
   * hub link (consumed here: it must not go on to JS), false for everything else.
   */
  fun onLinkMessage(linkId: String, message: ByteArray): Boolean {
    if (message.size < 3 || message[0] != HUB_CHANNEL || message[1] != OP_UDP) return false
    val c = links[linkId] ?: return false
    c.udpIn += 1L
    ingest(message.copyOfRange(2, message.size), linkId)
    return true
  }

  /** The engine's packet tap: see [EngineCore.packetTap]. */
  fun onPacket(bytes: ByteArray, type: Int, source: String?) {
    val fromHub = source != null && source != EngineCore.SOURCE_LAN
    if (fromHub) {
      if (!links.containsKey(source)) return // link went away while the packet was queued
      relayToLan(bytes, if (type == PacketType.FLOOR) FLOOR_LAN_REPEAT else 1)
    }
    if (links.isEmpty()) return
    var message: ByteArray? = null
    for ((id, c) in links) {
      if (id == source) continue
      val m = message ?: ByteArray(bytes.size + 2).also {
        it[0] = HUB_CHANNEL
        it[1] = OP_UDP
        bytes.copyInto(it, destinationOffset = 2)
        message = it
      }
      if (sendToLink(id, m)) c.udpOut += 1L
    }
  }
}
