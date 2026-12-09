package com.abinath.wifitalkie.wtengine.engine.core.net

import com.abinath.wifitalkie.wtengine.engine.core.crypto.Hkdf
import com.abinath.wifitalkie.wtengine.engine.core.protocol.ProtocolHelpers

enum class DiscoveryDecodeErrorReason {
  TXT_TOO_LARGE,
  DUPLICATE_KEY,
  UNKNOWN_KEY,
  MISSING_KEY,
  BAD_VALUE,
  UNSUPPORTED_VERSION,
  INVALID_PEER_ID,
  INVALID_PORT,
  INVALID_TEAM_TAG
}

sealed class DiscoveryDecodeResult {
  data class Ok(val record: DiscoveryRecord) : DiscoveryDecodeResult()
  data class Err(val reason: DiscoveryDecodeErrorReason) : DiscoveryDecodeResult()
}

data class DiscoveryRecord(
  val version: Int = DiscoveryCodec.PROTOCOL_VERSION,
  val peerIdHex: String,
  val udpPort: Int,
  val tcpPort: Int,
  val teamTagHex: String
) {
  val shortIdHex: String
    get() = peerIdHex.substring(0, 16)
}

object DiscoveryCodec {
  const val SERVICE_TYPE: String = "_wifitalkie._tcp"
  const val PROTOCOL_VERSION: Int = 1
  const val INSTANCE_PREFIX: String = "wt-"
  const val INSTANCE_RANDOM_BYTES: Int = 3
  const val PEER_ID_BYTES: Int = 32
  const val PEER_ID_HEX_LEN: Int = 64
  const val TEAM_ID_BYTES: Int = 32
  const val TEAM_TAG_BYTES: Int = 8
  const val TEAM_TAG_HEX_LEN: Int = 16
  const val MAX_TXT_RECORD_BYTES: Int = 1_300
  const val MAX_TXT_ENTRY_BYTES: Int = 255

  const val KEY_VERSION: String = "v"
  const val KEY_PEER_ID: String = "pid"
  const val KEY_UDP_PORT: String = "udp"
  const val KEY_TCP_PORT: String = "tcp"
  const val KEY_TEAM_TAG: String = "tag"

  private val REQUIRED_KEYS = setOf(KEY_VERSION, KEY_PEER_ID, KEY_UDP_PORT, KEY_TCP_PORT, KEY_TEAM_TAG)
  private val DISC_DOMAIN_BYTES = "WT1/disc".toByteArray(Charsets.US_ASCII)

  /**
   * Computes the 8-byte discovery team tag: SHA-256("WT1/disc" || teamId)[0..7].
   */
  fun computeTeamTag(teamId: ByteArray): ByteArray {
    require(teamId.size == TEAM_ID_BYTES) {
      "teamId must be $TEAM_ID_BYTES bytes, got ${teamId.size}"
    }
    val input = ByteArray(DISC_DOMAIN_BYTES.size + TEAM_ID_BYTES)
    DISC_DOMAIN_BYTES.copyInto(input, destinationOffset = 0)
    teamId.copyInto(input, destinationOffset = DISC_DOMAIN_BYTES.size)
    return Hkdf.sha256(input).copyOfRange(0, TEAM_TAG_BYTES)
  }

  fun computeTeamTagHex(teamId: ByteArray): String =
    ProtocolHelpers.bytesToHex(computeTeamTag(teamId))

  /**
   * Generates an mDNS instance name: "wt-" + 6 lowercase hex chars from injected EngineRandom.
   */
  fun generateInstanceName(random: EngineRandom): String {
    val randBytes = random.bytes(INSTANCE_RANDOM_BYTES)
    require(randBytes.size == INSTANCE_RANDOM_BYTES) {
      "EngineRandom.bytes($INSTANCE_RANDOM_BYTES) returned ${randBytes.size} bytes"
    }
    return INSTANCE_PREFIX + ProtocolHelpers.bytesToHex(randBytes)
  }

  fun build(
    peerId: ByteArray,
    teamId: ByteArray,
    udpPort: Int,
    tcpPort: Int
  ): DiscoveryRecord {
    require(peerId.size == PEER_ID_BYTES) {
      "peerId must be $PEER_ID_BYTES bytes, got ${peerId.size}"
    }
    require(udpPort in 1..65535) { "udpPort out of range 1..65535: $udpPort" }
    require(tcpPort in 1..65535) { "tcpPort out of range 1..65535: $tcpPort" }
    return DiscoveryRecord(
      version = PROTOCOL_VERSION,
      peerIdHex = ProtocolHelpers.bytesToHex(peerId),
      udpPort = udpPort,
      tcpPort = tcpPort,
      teamTagHex = computeTeamTagHex(teamId)
    )
  }

  fun encode(record: DiscoveryRecord): Map<String, ByteArray> {
    require(record.version == PROTOCOL_VERSION) { "Unsupported discovery version: ${record.version}" }
    require(isLowercaseHex(record.peerIdHex, PEER_ID_HEX_LEN)) { "Invalid peerIdHex" }
    require(isLowercaseHex(record.teamTagHex, TEAM_TAG_HEX_LEN)) { "Invalid teamTagHex" }
    require(record.udpPort in 1..65535) { "Invalid udpPort: ${record.udpPort}" }
    require(record.tcpPort in 1..65535) { "Invalid tcpPort: ${record.tcpPort}" }

    val map = LinkedHashMap<String, ByteArray>(5)
    map[KEY_VERSION] = record.version.toString().toByteArray(Charsets.US_ASCII)
    map[KEY_PEER_ID] = record.peerIdHex.toByteArray(Charsets.US_ASCII)
    map[KEY_UDP_PORT] = record.udpPort.toString().toByteArray(Charsets.US_ASCII)
    map[KEY_TCP_PORT] = record.tcpPort.toString().toByteArray(Charsets.US_ASCII)
    map[KEY_TEAM_TAG] = record.teamTagHex.toByteArray(Charsets.US_ASCII)

    val totalBytes = computeDnsTxtSize(map)
    require(totalBytes <= MAX_TXT_RECORD_BYTES) {
      "Encoded TXT record exceeds $MAX_TXT_RECORD_BYTES bytes: $totalBytes"
    }
    return map
  }

  /**
   * Decodes and validates a DNS-SD TXT attribute map. Never throws on hostile input.
   */
  fun decode(attributes: Map<String, ByteArray?>): DiscoveryDecodeResult {
    return try {
      // Pass 1: enforce per-entry and total DNS TXT byte caps before any parsing.
      var totalSize = 0
      for ((rawKey, rawVal) in attributes) {
        val keyBytesLen = rawKey.toByteArray(Charsets.UTF_8).size
        val valLen = rawVal?.size ?: 0
        val entryWireLen = if (rawVal != null) keyBytesLen + 1 + valLen else keyBytesLen
        if (entryWireLen > MAX_TXT_ENTRY_BYTES) {
          return DiscoveryDecodeResult.Err(DiscoveryDecodeErrorReason.TXT_TOO_LARGE)
        }
        totalSize += 1 + entryWireLen
        if (totalSize > MAX_TXT_RECORD_BYTES) {
          return DiscoveryDecodeResult.Err(DiscoveryDecodeErrorReason.TXT_TOO_LARGE)
        }
      }

      // Pass 2: validate key uniqueness (case-insensitive), allowed key set, and non-empty values.
      val seenKeys = HashSet<String>(attributes.size * 2)
      val normalized = HashMap<String, ByteArray>(REQUIRED_KEYS.size * 2)
      for ((rawKey, rawVal) in attributes) {
        val lowerKey = rawKey.lowercase()
        if (!seenKeys.add(lowerKey)) {
          return DiscoveryDecodeResult.Err(DiscoveryDecodeErrorReason.DUPLICATE_KEY)
        }
        if (rawKey != lowerKey || rawKey !in REQUIRED_KEYS) {
          return DiscoveryDecodeResult.Err(DiscoveryDecodeErrorReason.UNKNOWN_KEY)
        }
        if (rawVal == null || rawVal.isEmpty()) {
          return DiscoveryDecodeResult.Err(DiscoveryDecodeErrorReason.BAD_VALUE)
        }
        normalized[rawKey] = rawVal
      }

      if (normalized.size != REQUIRED_KEYS.size) {
        return DiscoveryDecodeResult.Err(DiscoveryDecodeErrorReason.MISSING_KEY)
      }

      val versionStr = decodeStrictAscii(normalized.getValue(KEY_VERSION))
        ?: return DiscoveryDecodeResult.Err(DiscoveryDecodeErrorReason.UNSUPPORTED_VERSION)
      if (versionStr != PROTOCOL_VERSION.toString()) {
        return DiscoveryDecodeResult.Err(DiscoveryDecodeErrorReason.UNSUPPORTED_VERSION)
      }

      val peerIdHex = decodeStrictAscii(normalized.getValue(KEY_PEER_ID))
        ?: return DiscoveryDecodeResult.Err(DiscoveryDecodeErrorReason.INVALID_PEER_ID)
      if (!isLowercaseHex(peerIdHex, PEER_ID_HEX_LEN)) {
        return DiscoveryDecodeResult.Err(DiscoveryDecodeErrorReason.INVALID_PEER_ID)
      }

      val udpPort = parseStrictPort(normalized.getValue(KEY_UDP_PORT))
        ?: return DiscoveryDecodeResult.Err(DiscoveryDecodeErrorReason.INVALID_PORT)
      val tcpPort = parseStrictPort(normalized.getValue(KEY_TCP_PORT))
        ?: return DiscoveryDecodeResult.Err(DiscoveryDecodeErrorReason.INVALID_PORT)

      val teamTagHex = decodeStrictAscii(normalized.getValue(KEY_TEAM_TAG))
        ?: return DiscoveryDecodeResult.Err(DiscoveryDecodeErrorReason.INVALID_TEAM_TAG)
      if (!isLowercaseHex(teamTagHex, TEAM_TAG_HEX_LEN)) {
        return DiscoveryDecodeResult.Err(DiscoveryDecodeErrorReason.INVALID_TEAM_TAG)
      }

      DiscoveryDecodeResult.Ok(
        DiscoveryRecord(
          version = PROTOCOL_VERSION,
          peerIdHex = peerIdHex,
          udpPort = udpPort,
          tcpPort = tcpPort,
          teamTagHex = teamTagHex
        )
      )
    } catch (_: Throwable) {
      DiscoveryDecodeResult.Err(DiscoveryDecodeErrorReason.BAD_VALUE)
    }
  }

  private fun computeDnsTxtSize(map: Map<String, ByteArray>): Int {
    var total = 0
    for ((k, v) in map) {
      total += 1 + k.toByteArray(Charsets.UTF_8).size + 1 + v.size
    }
    return total
  }

  private fun decodeStrictAscii(bytes: ByteArray): String? {
    val sb = StringBuilder(bytes.size)
    for (b in bytes) {
      val v = b.toInt() and 0xFF
      if (v < 0x20 || v > 0x7E) {
        return null
      }
      sb.append(v.toChar())
    }
    return sb.toString()
  }

  private fun parseStrictPort(bytes: ByteArray): Int? {
    if (bytes.isEmpty() || bytes.size > 5) {
      return null
    }
    // Reject leading zero ("0", "080")
    if ((bytes[0].toInt() and 0xFF) == '0'.code) {
      return null
    }
    var acc = 0
    for (b in bytes) {
      val ch = b.toInt() and 0xFF
      if (ch < '0'.code || ch > '9'.code) {
        return null
      }
      acc = acc * 10 + (ch - '0'.code)
    }
    return if (acc in 1..65535) acc else null
  }

  internal fun isLowercaseHex(value: String, expectedLen: Int): Boolean {
    if (value.length != expectedLen) {
      return false
    }
    for (ch in value) {
      val ok = (ch in '0'..'9') || (ch in 'a'..'f')
      if (!ok) {
        return false
      }
    }
    return true
  }
}
