package com.abinath.wifitalkie.wtengine.engine.core.net

import com.abinath.wifitalkie.wtengine.engine.core.protocol.ProtocolConstants
import com.abinath.wifitalkie.wtengine.engine.core.protocol.ProtocolHelpers
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DiscoveryAndPeerTableTest {
  private fun makePeerIdHex(prefixHex16: String, suffixByte: Int): String {
    require(prefixHex16.length == 16)
    val rest = ByteArray(24) { ((it + suffixByte) and 0xFF).toByte() }
    return prefixHex16 + ProtocolHelpers.bytesToHex(rest)
  }

  private fun teamId(seed: Int): ByteArray = ByteArray(32) { ((it * 7 + seed) and 0xFF).toByte() }

  @Test
  fun discoveryRecordRoundtripAndInstanceNameFormat() {
    val tId = teamId(1)
    val peerId = ByteArray(32) { (0x80 + it).toByte() }
    val rec = DiscoveryCodec.build(
      peerId = peerId,
      teamId = tId,
      udpPort = ProtocolConstants.UDP_VOICE_FLOOR_PORT,
      tcpPort = ProtocolConstants.TCP_CONTROL_PORT
    )

    assertEquals(1, rec.version)
    assertEquals(ProtocolHelpers.bytesToHex(peerId), rec.peerIdHex)
    assertEquals(ProtocolHelpers.bytesToHex(peerId).substring(0, 16), rec.shortIdHex)
    assertEquals(16, rec.teamTagHex.length)

    val encoded = DiscoveryCodec.encode(rec)
    assertEquals(setOf("v", "pid", "udp", "tcp", "tag"), encoded.keys)
    val decoded = DiscoveryCodec.decode(encoded)
    assertEquals(DiscoveryDecodeResult.Ok(rec), decoded)

    // Different teamId yields different teamTag
    val otherTag = DiscoveryCodec.computeTeamTagHex(teamId(2))
    assertTrue(otherTag != rec.teamTagHex)

    // Instance name: "wt-" + 6 lowercase hex chars
    val random = EngineRandom { n -> ByteArray(n) { i -> (0xA0 + i).toByte() } }
    assertEquals("wt-a0a1a2", DiscoveryCodec.generateInstanceName(random))
  }

  @Test
  fun discoveryDecodeRejectsHostileMapsWithoutThrowing() {
    val base = DiscoveryCodec.encode(
      DiscoveryCodec.build(ByteArray(32) { 1 }, teamId(1), 50005, 50015)
    )

    // Wrong version
    assertEquals(
      DiscoveryDecodeResult.Err(DiscoveryDecodeErrorReason.UNSUPPORTED_VERSION),
      DiscoveryCodec.decode(base + ("v" to "2".toByteArray()))
    )
    // Bad peerId hex (uppercase, wrong len, non-hex)
    assertEquals(
      DiscoveryDecodeResult.Err(DiscoveryDecodeErrorReason.INVALID_PEER_ID),
      DiscoveryCodec.decode(base + ("pid" to "A".repeat(64).toByteArray()))
    )
    assertEquals(
      DiscoveryDecodeResult.Err(DiscoveryDecodeErrorReason.INVALID_PEER_ID),
      DiscoveryCodec.decode(base + ("pid" to "0".repeat(62).toByteArray()))
    )
    assertEquals(
      DiscoveryDecodeResult.Err(DiscoveryDecodeErrorReason.INVALID_PEER_ID),
      DiscoveryCodec.decode(base + ("pid" to ("z" + "0".repeat(63)).toByteArray()))
    )
    // Bad ports (0, 65536, leading zero, negative, non-digits)
    for (badPort in listOf("0", "65536", "05000", "-1", "abc", "50005 ")) {
      assertEquals(
        "port=$badPort",
        DiscoveryDecodeResult.Err(DiscoveryDecodeErrorReason.INVALID_PORT),
        DiscoveryCodec.decode(base + ("udp" to badPort.toByteArray()))
      )
      assertEquals(
        "tcp=$badPort",
        DiscoveryDecodeResult.Err(DiscoveryDecodeErrorReason.INVALID_PORT),
        DiscoveryCodec.decode(base + ("tcp" to badPort.toByteArray()))
      )
    }
    // Bad team tag
    assertEquals(
      DiscoveryDecodeResult.Err(DiscoveryDecodeErrorReason.INVALID_TEAM_TAG),
      DiscoveryCodec.decode(base + ("tag" to "ABCDEF0123456789".toByteArray()))
    )
    // Unknown key
    assertEquals(
      DiscoveryDecodeResult.Err(DiscoveryDecodeErrorReason.UNKNOWN_KEY),
      DiscoveryCodec.decode(base + ("extra" to "1".toByteArray()))
    )
    // Case-colliding duplicate key
    assertEquals(
      DiscoveryDecodeResult.Err(DiscoveryDecodeErrorReason.DUPLICATE_KEY),
      DiscoveryCodec.decode(base + ("PID" to base.getValue("pid")))
    )
    // Missing key
    assertEquals(
      DiscoveryDecodeResult.Err(DiscoveryDecodeErrorReason.MISSING_KEY),
      DiscoveryCodec.decode(base - "tag")
    )
    // Null value
    assertEquals(
      DiscoveryDecodeResult.Err(DiscoveryDecodeErrorReason.BAD_VALUE),
      DiscoveryCodec.decode(base + ("tag" to null))
    )
    // Oversize entry (> 255) and oversize total (> 1300)
    assertEquals(
      DiscoveryDecodeResult.Err(DiscoveryDecodeErrorReason.TXT_TOO_LARGE),
      DiscoveryCodec.decode(base + ("pid" to ByteArray(260) { 'a'.code.toByte() }))
    )
    val hugeMap = LinkedHashMap<String, ByteArray>()
    for (i in 0 until 8) {
      hugeMap["k$i"] = ByteArray(200) { 'a'.code.toByte() }
    }
    assertEquals(
      DiscoveryDecodeResult.Err(DiscoveryDecodeErrorReason.TXT_TOO_LARGE),
      DiscoveryCodec.decode(hugeMap)
    )
  }

  @Test
  fun discoveryDecodeFuzz10000SeededRandomMapsNeverThrows() {
    var state = 0x5754_4449_5343_0001L
    fun nextLong(): Long {
      state += -0x61c8864680b583ebL
      var z = state
      z = (z xor (z ushr 30)) * -0x40a7b892e31b1a47L
      z = (z xor (z ushr 27)) * -0x6b2fb644ecceee15L
      return z xor (z ushr 31)
    }

    val keyPool = arrayOf("v", "pid", "udp", "tcp", "tag", "V", "PID", "x", "", "foo")
    var errCount = 0
    for (i in 0 until 10_000) {
      val map = LinkedHashMap<String, ByteArray?>()
      val entries = ((nextLong() ushr 1) % 8L).toInt()
      for (e in 0 until entries) {
        val k = keyPool[((nextLong() ushr 1) % keyPool.size.toLong()).toInt()]
        val mode = ((nextLong() ushr 1) % 10L).toInt()
        if (mode == 0) {
          map[k] = null
        } else {
          val len = ((nextLong() ushr 1) % 300L).toInt()
          val bytes = ByteArray(len) { ((nextLong() ushr 1) and 0xFFL).toByte() }
          map[k] = bytes
        }
      }
      val res = DiscoveryCodec.decode(map)
      if (res is DiscoveryDecodeResult.Err) {
        errCount += 1
      }
    }
    assertEquals(10_000, errCount)
  }

  @Test
  fun peerTableIgnoresForeignTagHandlesShortIdCollisionExpiryAndCapEviction() {
    val myTag = DiscoveryCodec.computeTeamTagHex(teamId(10))
    val foreignTag = DiscoveryCodec.computeTeamTagHex(teamId(99))
    val localPeerId = makePeerIdHex("0000000000000001", 1)

    val table = PeerTable(
      localTeamTagHex = myTag,
      localPeerIdHex = localPeerId,
      peerTtlMs = 10_000L,
      maxPeers = 64
    )

    // Foreign team tag ignored
    val foreignRec = DiscoveryRecord(1, makePeerIdHex("1111111111111111", 1), 50005, 50015, foreignTag)
    assertEquals(PeerUpsertResult.IgnoredForeignTeam, table.upsertDiscovered(foreignRec, "10.0.0.2", 1000L))
    assertEquals(0, table.size())

    // Local peerId ignored
    val selfRec = DiscoveryRecord(1, localPeerId, 50005, 50015, myTag)
    assertEquals(PeerUpsertResult.IgnoredLocalPeer, table.upsertDiscovered(selfRec, "10.0.0.1", 1000L))

    // shortId collision: two different peerIds share first 8 bytes -> keep BOTH, flag BOTH
    val colPrefix = "80aabbccddeeff00"
    val p1 = makePeerIdHex(colPrefix, 1)
    val p2 = makePeerIdHex(colPrefix, 2)
    val r1 = table.upsertDiscovered(DiscoveryRecord(1, p1, 50005, 50015, myTag), "10.0.0.10", 1000L)
    assertTrue(r1 is PeerUpsertResult.Added)
    assertFalse((r1 as PeerUpsertResult.Added).entry.shortIdCollision)

    val r2 = table.upsertDiscovered(DiscoveryRecord(1, p2, 50005, 50015, myTag), "10.0.0.11", 1000L)
    assertTrue(r2 is PeerUpsertResult.Added)
    assertTrue((r2 as PeerUpsertResult.Added).entry.shortIdCollision)
    assertTrue(table.get(p1)!!.shortIdCollision)
    assertTrue(table.get(p2)!!.shortIdCollision)
    assertTrue(table.hasShortIdCollision())
    assertEquals(2, table.findByShortId(colPrefix).size)

    // Authentication survives discovery refresh & address update
    assertTrue(table.markAuthenticated(p1, true))
    val refresh = table.upsertDiscovered(DiscoveryRecord(1, p1, 50006, 50016, myTag), "10.0.0.110", 2000L)
    assertTrue(refresh is PeerUpsertResult.Updated)
    val updated = refresh as PeerUpsertResult.Updated
    assertTrue(updated.addressChanged)
    assertTrue(updated.entry.authenticated)
    assertEquals("10.0.0.110", updated.entry.ip)
    assertEquals(50006, updated.entry.udpPort)

    // Address mismatch counting does NOT mutate PeerTable
    assertTrue(table.verifySourceAddress(colPrefix, "10.0.0.110", 50006, 2500L))
    assertEquals(0L, table.addressMismatches)
    assertFalse(table.verifySourceAddress(colPrefix, "10.0.0.250", 50006, 2500L))
    assertEquals(1L, table.addressMismatches)
    assertEquals("10.0.0.110", table.get(p1)!!.ip) // unchanged!

    // Expiry exactly at boundary: p2 lastSeenMs=1000, ttl=10000 -> alive at 10999, expired at 11000
    assertEquals(2, table.livePeers(10_999L).size)
    assertEquals(1, table.livePeers(11_000L).size)
    val expired = table.pruneExpired(11_000L)
    assertEquals(listOf(p2), expired.map { it.peerIdHex })
    // Collision flag cleared once p2 expired
    assertFalse(table.get(p1)!!.shortIdCollision)
    assertFalse(table.hasShortIdCollision())
  }

  @Test
  fun peerTableCapEvictsOldestUnauthenticatedAndRejectsWhenAllAuthenticated() {
    val myTag = DiscoveryCodec.computeTeamTagHex(teamId(20))
    val table = PeerTable(localTeamTagHex = myTag, peerTtlMs = 60_000L, maxPeers = 64)

    val ids = (0 until 64).map { i ->
      val prefix = "%016x".format(i + 1)
      makePeerIdHex(prefix, i)
    }

    // Fill 64 peers with increasing timestamps 1000..1063
    for ((idx, id) in ids.withIndex()) {
      val res = table.upsertDiscovered(
        DiscoveryRecord(1, id, 50005, 50015, myTag),
        "10.0.1.${idx + 1}",
        1000L + idx
      )
      assertTrue(res is PeerUpsertResult.Added)
    }
    assertEquals(64, table.size())

    // Authenticate peer 0 (oldest timestamp 1000), leave peer 1 (timestamp 1001) unauthenticated
    assertTrue(table.markAuthenticated(ids[0], true))

    // Insert 65th peer -> must evict peer 1 (least recently seen UNAUTHENTICATED), keeping peer 0
    val extra1 = makePeerIdHex("ffffffff00000001", 1)
    val add65 = table.upsertDiscovered(DiscoveryRecord(1, extra1, 50005, 50015, myTag), "10.0.2.1", 2000L)
    assertTrue(add65 is PeerUpsertResult.Added)
    assertEquals(ids[1], (add65 as PeerUpsertResult.Added).evictedPeerIdHex)
    assertNotNull(table.get(ids[0]))
    assertNull(table.get(ids[1]))
    assertNotNull(table.get(extra1))
    assertEquals(64, table.size())

    // Now authenticate ALL 64 peers -> 66th peer MUST be rejected
    for (p in table.snapshot()) {
      assertTrue(table.markAuthenticated(p.peerIdHex, true))
    }
    val extra2 = makePeerIdHex("ffffffff00000002", 2)
    val add66 = table.upsertDiscovered(DiscoveryRecord(1, extra2, 50005, 50015, myTag), "10.0.2.2", 2001L)
    assertEquals(PeerUpsertResult.RejectedTableFull, add66)
    assertNull(table.get(extra2))
    assertEquals(64, table.size())
  }

  @Test
  fun marksBeforeDiscoveryAreKept() {
    val tag = "0123456789abcdef"
    val table = PeerTable(localTeamTagHex = tag)
    fun id(n: Int) = makePeerIdHex("aaaaaaaa0000000$n", n)
    fun find(n: Int) =
      table.upsertDiscovered(DiscoveryRecord(1, id(n), 50005, 50015, tag), "10.0.0.$n", 40L)

    assertFalse(table.markAuthenticated(id(2)))
    assertFalse(table.markLinkOpen(id(2), open = true, nowMs = 0L))
    find(2)
    assertTrue(table.get(id(2))!!.authenticated)
    assertTrue(table.get(id(2))!!.linkOpen)

    // Closed again before discovery, and a network change: nothing is left.
    table.markLinkOpen(id(3), open = true, nowMs = 20L)
    table.markLinkOpen(id(3), open = false, nowMs = 30L)
    table.markLinkOpen(id(4), open = true, nowMs = 30L)
    table.onNetworkChanged()
    find(3)
    find(4)
    assertFalse(table.get(id(3))!!.linkOpen)
    assertFalse(table.get(id(4))!!.linkOpen)
  }
}
