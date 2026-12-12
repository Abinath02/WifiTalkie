package com.abinath.wifitalkie.wtengine.engine.core.net

import com.abinath.wifitalkie.wtengine.engine.core.floor.FloorSeqStore
import com.abinath.wifitalkie.wtengine.engine.core.crypto.PacketCrypto
import com.abinath.wifitalkie.wtengine.engine.core.crypto.SubkeyCache
import com.abinath.wifitalkie.wtengine.engine.core.protocol.FloorPacket
import com.abinath.wifitalkie.wtengine.engine.core.protocol.ProtocolHelpers
import com.abinath.wifitalkie.wtengine.engine.core.protocol.ProtocolPacket
import com.abinath.wifitalkie.wtengine.engine.core.protocol.VoicePacket
import java.util.PriorityQueue

/**
 * Deterministic SplitMix64 PRNG (explicit seed, no java.util.Random / Math.random).
 */
class SeededPrng(seed: Long) {
  private var state: Long = seed

  fun nextLong(): Long {
    state += -0x61c8864680b583ebL
    var z = state
    z = (z xor (z ushr 30)) * -0x40a7b892e31b1a47L
    z = (z xor (z ushr 27)) * -0x6b2fb644ecceee15L
    return z xor (z ushr 31)
  }

  fun nextInt(bound: Int): Int {
    require(bound > 0)
    return ((nextLong() ushr 1) % bound.toLong()).toInt()
  }

  fun nextLong(minInclusive: Long, maxInclusive: Long): Long {
    require(maxInclusive >= minInclusive)
    val span = maxInclusive - minInclusive + 1L
    return minInclusive + ((nextLong() ushr 1) % span)
  }

  fun nextDouble(): Double = (nextLong() ushr 11).toDouble() / (1L shl 53).toDouble()

  fun asEngineRandom(): EngineRandom = EngineRandom { n ->
    ByteArray(n) { (nextLong() and 0xFFL).toByte() }
  }
}

/**
 * Spy wrapper around PacketSealer that records every (subkey, nonce) pair ever sealed
 * and detects any duplicate immediately.
 */
class SpyPacketSealer : PacketSealer {
  private val seen = HashSet<String>()
  var duplicateFound: String? = null
    private set
  var sealCount: Int = 0
    private set

  override fun seal(packet: ProtocolPacket, roomKey: ByteArray, subkeyCache: SubkeyCache): ByteArray {
    val subkey = PacketCrypto.derivePacketSubkey(
      roomKey = roomKey,
      type = packet.type,
      roomId = packet.header.roomId,
      keyEpoch = packet.header.keyEpoch,
      senderShortId = packet.header.senderShortId,
      sessionId = packet.header.sessionId
    )
    val seq = when (packet) {
      is VoicePacket -> packet.seq
      is FloorPacket -> packet.seq
    }
    val nonce = PacketCrypto.buildPacketNonce(seq)
    val pairKey = "${ProtocolHelpers.bytesToHex(subkey)}:${ProtocolHelpers.bytesToHex(nonce)}"
    subkey.fill(0)
    sealCount += 1
    if (!seen.add(pairKey) && duplicateFound == null) {
      duplicateFound = pairKey
    }
    return PacketCrypto.sealPacket(packet, roomKey, subkeyCache)
  }

  fun assertAllDistinct() {
    if (duplicateFound != null) {
      throw AssertionError("Duplicate (subkey, nonce) sealed: $duplicateFound")
    }
  }
}

data class SentDatagramRecord(
  val sentAtMs: Long,
  val srcIp: String,
  val dstIp: String,
  val dstPort: Int,
  val bytes: ByteArray
)

/**
 * Virtual-time deterministic multi-node UDP network simulator for EngineCore testing.
 */
class SimNetwork(
  seed: Long,
  var lossRate: Double = 0.0,
  var dupRate: Double = 0.0,
  var minDelayMs: Long = 1L,
  var maxDelayMs: Long = 5L,
  var maxConsecutiveDropsSamePacket: Int? = null,
  var failDestIp: String? = null,
  var packetDropPredicate: ((srcIp: String, dstIp: String, bytes: ByteArray) -> Boolean)? = null
) {
  private data class ScheduledPacket(
    val deliverAtMs: Long,
    val order: Long,
    val srcIp: String,
    val srcPort: Int,
    val dstIp: String,
    val dstPort: Int,
    val bytes: ByteArray
  ) : Comparable<ScheduledPacket> {
    override fun compareTo(other: ScheduledPacket): Int {
      val cmp = deliverAtMs.compareTo(other.deliverAtMs)
      return if (cmp != 0) cmp else order.compareTo(other.order)
    }
  }

  class SimNode(
    val name: String,
    val ip: String,
    val udpPort: Int,
    val tcpPort: Int,
    val peerId: ByteArray,
    val core: EngineCore,
    val events: MutableList<EngineSinkEvent>,
    val sealer: SpyPacketSealer
  ) {
    val shortId: ByteArray = peerId.copyOfRange(0, 8)
    val peerIdHex: String = ProtocolHelpers.bytesToHex(peerId)
    val shortIdHex: String = ProtocolHelpers.bytesToHex(shortId)
  }

  val prng = SeededPrng(seed)
  var nowMs: Long = 1_000L
    private set

  private val queue = PriorityQueue<ScheduledPacket>()
  private var orderCounter: Long = 0L
  private val nodesByAddr = LinkedHashMap<Pair<String, Int>, SimNode>()
  private val allNodes = mutableListOf<SimNode>()
  private val consecutiveDropsByPacketDst = HashMap<String, Int>()

  val sentLog = mutableListOf<SentDatagramRecord>()
  var totalTxAttempts: Int = 0
    private set
  var totalDroppedByLoss: Int = 0
    private set

  fun addNode(
    name: String,
    ip: String,
    udpPort: Int = 50005,
    tcpPort: Int = 50015,
    peerId: ByteArray,
    teamId: ByteArray,
    defaultPriority: Int = 0,
    floorSeqStore: FloorSeqStore? = null
  ): SimNode {
    val events = mutableListOf<EngineSinkEvent>()
    val spySealer = SpyPacketSealer()
    val nodePrng = SeededPrng(prng.nextLong())
    val udpOut = UdpOut { dstIp, dstPort, bytes ->
      onSend(srcIp = ip, srcPort = udpPort, dstIp = dstIp, dstPort = dstPort, bytes = bytes)
    }
    val core = EngineCore(
      udpOut = udpOut,
      clock = { nowMs },
      random = nodePrng.asEngineRandom(),
      sink = { events.add(it) },
      sealer = spySealer,
      floorSeqStore = floorSeqStore
    )
    core.setLocalIdentity(peerId, peerId.copyOfRange(0, 8), defaultPriority, teamId)
    val node = SimNode(name, ip, udpPort, tcpPort, peerId.copyOf(), core, events, spySealer)
    nodesByAddr[ip to udpPort] = node
    allNodes.add(node)
    return node
  }

  /** Simulates an app restart: a fresh EngineCore (empty floor memory) at the same address. */
  fun restartNode(
    old: SimNode,
    teamId: ByteArray,
    defaultPriority: Int = 0,
    floorSeqStore: FloorSeqStore? = null
  ): SimNode {
    nodesByAddr.remove(old.ip to old.udpPort)
    allNodes.remove(old)
    return addNode(
      name = old.name,
      ip = old.ip,
      udpPort = old.udpPort,
      tcpPort = old.tcpPort,
      peerId = old.peerId,
      teamId = teamId,
      defaultPriority = defaultPriority,
      floorSeqStore = floorSeqStore
    )
  }

  fun discoverAll(teamId: ByteArray) {
    for (src in allNodes) {
      val rec = DiscoveryCodec.build(src.peerId, teamId, src.udpPort, src.tcpPort)
      for (dst in allNodes) {
        if (dst !== src) {
          dst.core.onPeerDiscovered(rec, src.ip, nowMs)
        }
      }
    }
  }

  private fun onSend(
    srcIp: String,
    srcPort: Int,
    dstIp: String,
    dstPort: Int,
    bytes: ByteArray
  ): UdpSendResult {
    if (failDestIp != null && dstIp == failDestIp) {
      return UdpSendResult.Err("EHOSTUNREACH")
    }

    val copy = bytes.copyOf()
    sentLog.add(SentDatagramRecord(nowMs, srcIp, dstIp, dstPort, copy))
    totalTxAttempts += 1

    if (packetDropPredicate?.invoke(srcIp, dstIp, copy) == true) {
      return UdpSendResult.Ok
    }

    val packetKey = "$srcIp->$dstIp:${copy.contentHashCode()}"
    val priorDrops = consecutiveDropsByPacketDst[packetKey] ?: 0
    val cap = maxConsecutiveDropsSamePacket
    val shouldDrop = (lossRate > 0.0 && prng.nextDouble() < lossRate) && (cap == null || priorDrops < cap)
    if (shouldDrop) {
      consecutiveDropsByPacketDst[packetKey] = priorDrops + 1
      totalDroppedByLoss += 1
      return UdpSendResult.Ok
    }
    consecutiveDropsByPacketDst[packetKey] = 0

    val delay = prng.nextLong(minDelayMs, maxDelayMs)
    queue.add(ScheduledPacket(nowMs + delay, orderCounter++, srcIp, srcPort, dstIp, dstPort, copy))

    if (dupRate > 0.0 && prng.nextDouble() < dupRate) {
      val dupDelay = delay + prng.nextLong(0L, maxOf(1L, maxDelayMs))
      queue.add(ScheduledPacket(nowMs + dupDelay, orderCounter++, srcIp, srcPort, dstIp, dstPort, copy.copyOf()))
    }

    return UdpSendResult.Ok
  }

  fun injectDatagram(srcIp: String, srcPort: Int, dstNode: SimNode, bytes: ByteArray, delayMs: Long = 0L) {
    queue.add(ScheduledPacket(nowMs + delayMs, orderCounter++, srcIp, srcPort, dstNode.ip, dstNode.udpPort, bytes.copyOf()))
  }

  /**
   * Advances virtual time to `targetMs`, delivering queued packets and firing EngineCore ticks
   * according to each node's `nextTickDelayMs(nowMs)`.
   */
  fun advanceTo(targetMs: Long) {
    require(targetMs >= nowMs) { "Cannot move virtual time backward: $targetMs < $nowMs" }
    while (true) {
      val nextPktTime = queue.peek()?.deliverAtMs
      var nextTickTime: Long? = null
      for (node in allNodes) {
        val delay = node.core.nextTickDelayMs(nowMs)
        if (delay != null) {
          val candidate = nowMs + maxOf(1L, delay)
          nextTickTime = if (nextTickTime == null) candidate else minOf(nextTickTime, candidate)
        }
      }

      val nextEventTime = when {
        nextPktTime == null && nextTickTime == null -> null
        nextPktTime == null -> nextTickTime
        nextTickTime == null -> nextPktTime
        else -> minOf(nextPktTime, nextTickTime)
      }

      if (nextEventTime == null || nextEventTime > targetMs) {
        nowMs = targetMs
        break
      }

      nowMs = nextEventTime
      while (true) {
        val peeked = queue.peek() ?: break
        if (peeked.deliverAtMs > nowMs) break
        val pkt = queue.poll() ?: break
        val dst = nodesByAddr[pkt.dstIp to pkt.dstPort]
        dst?.core?.onDatagram(pkt.srcIp, pkt.srcPort, pkt.bytes, nowMs)
      }
      for (node in allNodes) {
        node.core.onTick(nowMs)
      }
    }
  }

  fun drain(extraMs: Long = 200L) {
    val lastQueued = queue.maxOfOrNull { it.deliverAtMs } ?: nowMs
    advanceTo(maxOf(nowMs, lastQueued) + extraMs)
  }

  fun assertAllSubkeyNoncesDistinct() {
    for (node in allNodes) {
      node.sealer.assertAllDistinct()
    }
  }
}
