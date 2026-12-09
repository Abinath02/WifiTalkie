package com.abinath.wifitalkie.wtengine.engine.core.crypto

import com.abinath.wifitalkie.wtengine.engine.core.protocol.DecodeErrorReason
import com.abinath.wifitalkie.wtengine.engine.core.protocol.DecodeResult
import com.abinath.wifitalkie.wtengine.engine.core.protocol.FloorPacket
import com.abinath.wifitalkie.wtengine.engine.core.protocol.PacketFlags
import com.abinath.wifitalkie.wtengine.engine.core.protocol.PacketType
import com.abinath.wifitalkie.wtengine.engine.core.protocol.ProtocolCodec
import com.abinath.wifitalkie.wtengine.engine.core.protocol.ProtocolConstants
import com.abinath.wifitalkie.wtengine.engine.core.protocol.ProtocolHelpers
import com.abinath.wifitalkie.wtengine.engine.core.protocol.ProtocolPacket
import com.abinath.wifitalkie.wtengine.engine.core.protocol.VoicePacket

enum class OpenPacketErrorReason {
  PACKET_TOO_LARGE,
  TRUNCATED_HEADER,
  INVALID_MAGIC,
  UNSUPPORTED_VERSION,
  INVALID_TYPE,
  INVALID_FLAGS,
  TRUNCATED_VOICE_HEADER,
  INVALID_CODEC,
  PAYLOAD_TOO_LARGE,
  TRUNCATED_VOICE_PAYLOAD,
  TRUNCATED_FLOOR_BODY,
  TRAILING_BYTES,
  INVALID_FLOOR_ACTION,
  INVALID_FLOOR_PRIORITY,
  PLAINTEXT_REJECTED,
  UNKNOWN_KEY,
  AUTH_FAILED,
  REPLAY_DUPLICATE,
  REPLAY_TOO_OLD
}

sealed class OpenPacketResult {
  data class Ok(val packet: ProtocolPacket, val secure: Boolean) : OpenPacketResult()
  data class Err(val reason: OpenPacketErrorReason) : OpenPacketResult()
}

data class OpenPacketOptions(
  val allowPlaintext: Boolean = false,
  val replayTable: ReplayWindowTable? = null,
  val subkeyCache: SubkeyCache? = null
)

/**
 * Thread-safe bounded cache for derived packet subkeys keyed by
 * (roomId, keyEpoch, type, senderShortId, sessionId).
 * Mirrors TS SubkeyCache default cap of 512 entries with FIFO eviction.
 */
class SubkeyCache(private val maxEntries: Int = 512) {
  private val guard = Any()
  private val cache = LinkedHashMap<String, ByteArray>()

  private fun makeKey(
    roomId: Long,
    keyEpoch: Int,
    type: Int,
    senderShortId: ByteArray,
    sessionId: Long
  ): String =
    "${roomId and 0xFFFFFFFFL}:${keyEpoch and 0xFF}:$type:${ProtocolHelpers.bytesToHex(senderShortId)}:${sessionId and 0xFFFFFFFFL}"

  fun getOrDerive(
    roomKey: ByteArray,
    type: Int,
    roomId: Long,
    keyEpoch: Int,
    senderShortId: ByteArray,
    sessionId: Long
  ): ByteArray {
    val key = makeKey(roomId, keyEpoch, type, senderShortId, sessionId)
    synchronized(guard) {
      cache[key]?.let { return it.copyOf() }
    }
    val derived = PacketCrypto.derivePacketSubkey(
      roomKey = roomKey,
      type = type,
      roomId = roomId,
      keyEpoch = keyEpoch,
      senderShortId = senderShortId,
      sessionId = sessionId
    )
    synchronized(guard) {
      cache[key]?.let { existing ->
        derived.fill(0)
        return existing.copyOf()
      }
      if (cache.size >= maxEntries && cache.isNotEmpty()) {
        val iter = cache.entries.iterator()
        val oldest = iter.next()
        oldest.value.fill(0)
        iter.remove()
      }
      cache[key] = derived
      return derived.copyOf()
    }
  }

  fun evictRoomEpoch(roomId: Long, keyEpoch: Int) {
    val prefix = "${roomId and 0xFFFFFFFFL}:${keyEpoch and 0xFF}:"
    synchronized(guard) {
      val iter = cache.entries.iterator()
      while (iter.hasNext()) {
        val entry = iter.next()
        if (entry.key.startsWith(prefix)) {
          entry.value.fill(0)
          iter.remove()
        }
      }
    }
  }

  fun clear() = synchronized(guard) {
    for (v in cache.values) {
      v.fill(0)
    }
    cache.clear()
  }

  fun size(): Int = synchronized(guard) { cache.size }
}

object PacketCrypto {
  const val MAX_SAFE_SESSION_SEQ: Long = 0xFFFFFFF0L
  private val PKT_DOMAIN_BYTES = "WT1/pkt".toByteArray(Charsets.US_ASCII)
  private val EMPTY_BYTES = ByteArray(0)

  fun needsSessionRotation(seq: Long): Boolean = (seq and 0xFFFFFFFFL) >= MAX_SAFE_SESSION_SEQ

  private fun writeU32Be(out: ByteArray, offset: Int, value: Long) {
    out[offset] = ((value ushr 24) and 0xFFL).toByte()
    out[offset + 1] = ((value ushr 16) and 0xFFL).toByte()
    out[offset + 2] = ((value ushr 8) and 0xFFL).toByte()
    out[offset + 3] = (value and 0xFFL).toByte()
  }

  /**
   * Builds the 25-byte HKDF info for packet subkey derivation:
   * "WT1/pkt" (7) || type u8 (1) || roomId u32 BE (4) || keyEpoch u8 (1) || senderShortId (8) || sessionId u32 BE (4)
   */
  fun buildPacketSubkeyInfo(
    type: Int,
    roomId: Long,
    keyEpoch: Int,
    senderShortId: ByteArray,
    sessionId: Long
  ): ByteArray {
    require(senderShortId.size == ProtocolConstants.SENDER_SHORT_ID_BYTES) {
      "senderShortId must be ${ProtocolConstants.SENDER_SHORT_ID_BYTES} bytes, got ${senderShortId.size}"
    }
    val info = ByteArray(25)
    PKT_DOMAIN_BYTES.copyInto(info, destinationOffset = 0)
    info[7] = (type and 0xFF).toByte()
    writeU32Be(info, 8, roomId)
    info[12] = (keyEpoch and 0xFF).toByte()
    senderShortId.copyInto(info, destinationOffset = 13)
    writeU32Be(info, 21, sessionId)
    return info
  }

  fun derivePacketSubkey(
    roomKey: ByteArray,
    type: Int,
    roomId: Long,
    keyEpoch: Int,
    senderShortId: ByteArray,
    sessionId: Long
  ): ByteArray {
    require(roomKey.size == RoomKeyring.ROOM_KEY_SIZE) {
      "roomKey must be ${RoomKeyring.ROOM_KEY_SIZE} bytes, got ${roomKey.size}"
    }
    val info = buildPacketSubkeyInfo(type, roomId, keyEpoch, senderShortId, sessionId)
    return Hkdf.deriveKey(roomKey, null, info, Aead.AES_256_KEY_SIZE)
  }

  /**
   * Builds the 12-byte AES-256-GCM nonce: 8 zero bytes || seq u32 BE.
   */
  fun buildPacketNonce(seq: Long): ByteArray {
    val nonce = ByteArray(Aead.AES_GCM_NONCE_SIZE)
    writeU32Be(nonce, 8, seq)
    return nonce
  }

  /**
   * Seals a VOICE or FLOOR packet into a v1 SECURE wire datagram (flags bit 0 = 1).
   */
  fun sealPacket(
    packet: ProtocolPacket,
    roomKey: ByteArray,
    subkeyCache: SubkeyCache? = null
  ): ByteArray {
    require((packet.header.flags and PacketFlags.RESERVED_MASK) == 0) {
      "Reserved header.flags bits 1-7 must be 0 in v1"
    }

    val subkey = subkeyCache?.getOrDerive(
      roomKey = roomKey,
      type = packet.type,
      roomId = packet.header.roomId,
      keyEpoch = packet.header.keyEpoch,
      senderShortId = packet.header.senderShortId,
      sessionId = packet.header.sessionId
    ) ?: derivePacketSubkey(
      roomKey = roomKey,
      type = packet.type,
      roomId = packet.header.roomId,
      keyEpoch = packet.header.keyEpoch,
      senderShortId = packet.header.senderShortId,
      sessionId = packet.header.sessionId
    )

    try {
      when (packet) {
        is VoicePacket -> {
          require(packet.payload.size <= ProtocolConstants.MAX_SECURE_VOICE_PAYLOAD_BYTES) {
            "VOICE payload length ${packet.payload.size} exceeds SECURE max ${ProtocolConstants.MAX_SECURE_VOICE_PAYLOAD_BYTES}"
          }
          val nonce = buildPacketNonce(packet.seq)
          val aad = ProtocolCodec.encodeVoice(
            packet.copy(
              header = packet.header.copy(flags = PacketFlags.NONE),
              payload = EMPTY_BYTES,
              secure = false,
              tag = null
            )
          )
          aad[3] = PacketFlags.SECURE.toByte()
          aad[30] = ((packet.payload.size ushr 8) and 0xFF).toByte()
          aad[31] = (packet.payload.size and 0xFF).toByte()

          val sealed = when (val res = Aead.seal(subkey, nonce, packet.payload, aad)) {
            is AeadResult.Ok -> res.bytes
            is AeadResult.Err -> throw IllegalStateException("AEAD seal failed: ${res.reason}")
          }
          val out = ByteArray(ProtocolConstants.VOICE_HEADER_SIZE + sealed.size)
          aad.copyInto(out, destinationOffset = 0)
          sealed.copyInto(out, destinationOffset = ProtocolConstants.VOICE_HEADER_SIZE)
          return out
        }

        is FloorPacket -> {
          val nonce = buildPacketNonce(packet.seq)
          val floorAad = ProtocolCodec.encodeFloor(
            packet.copy(
              header = packet.header.copy(flags = PacketFlags.NONE),
              secure = false,
              tag = null
            )
          )
          floorAad[3] = PacketFlags.SECURE.toByte()

          val tag = when (val res = Aead.seal(subkey, nonce, EMPTY_BYTES, floorAad)) {
            is AeadResult.Ok -> res.bytes
            is AeadResult.Err -> throw IllegalStateException("AEAD seal failed: ${res.reason}")
          }
          val out = ByteArray(ProtocolConstants.FLOOR_PACKET_SIZE + ProtocolConstants.AEAD_TAG_SIZE)
          floorAad.copyInto(out, destinationOffset = 0)
          tag.copyInto(out, destinationOffset = ProtocolConstants.FLOOR_PACKET_SIZE)
          return out
        }
      }
    } finally {
      subkey.fill(0)
    }
  }

  /**
   * Full receiver pipeline:
   * 1. Structural decode via ProtocolCodec
   * 2. Plaintext gate (rejected unless allowPlaintext == true)
   * 3. RoomKeyring lookup by (roomId, keyEpoch)
   * 4. AEAD open (VOICE decrypt + auth; FLOOR auth)
   * 5. Replay check & update (ONLY after AEAD succeeds)
   * 6. Deliver plaintext packet
   *
   * Never throws on untrusted input.
   */
  fun openPacket(
    bytes: ByteArray,
    keyring: RoomKeyring,
    options: OpenPacketOptions = OpenPacketOptions()
  ): OpenPacketResult {
    val decoded = ProtocolCodec.decode(bytes)
    if (decoded is DecodeResult.Err) {
      return OpenPacketResult.Err(mapDecodeReason(decoded.reason))
    }
    val packet = (decoded as DecodeResult.Ok).packet

    if (!packet.secure) {
      if (!options.allowPlaintext) {
        return OpenPacketResult.Err(OpenPacketErrorReason.PLAINTEXT_REJECTED)
      }
      options.replayTable?.let { table ->
        val seq = when (packet) {
          is VoicePacket -> packet.seq
          is FloorPacket -> packet.seq
        }
        val replay = table.getOrCreate(packet.header.senderShortId, packet.header.sessionId, packet.type).accept(seq)
        if (replay is ReplayCheckResult.Reject) {
          return OpenPacketResult.Err(mapReplayReason(replay.reason))
        }
      }
      return OpenPacketResult.Ok(packet = packet, secure = false)
    }

    val roomKey = keyring.getKey(packet.header.roomId, packet.header.keyEpoch)
      ?: return OpenPacketResult.Err(OpenPacketErrorReason.UNKNOWN_KEY)

    val subkey = try {
      options.subkeyCache?.getOrDerive(
        roomKey = roomKey,
        type = packet.type,
        roomId = packet.header.roomId,
        keyEpoch = packet.header.keyEpoch,
        senderShortId = packet.header.senderShortId,
        sessionId = packet.header.sessionId
      ) ?: derivePacketSubkey(
        roomKey = roomKey,
        type = packet.type,
        roomId = packet.header.roomId,
        keyEpoch = packet.header.keyEpoch,
        senderShortId = packet.header.senderShortId,
        sessionId = packet.header.sessionId
      )
    } finally {
      roomKey.fill(0)
    }

    try {
      when (packet) {
        is VoicePacket -> {
          val nonce = buildPacketNonce(packet.seq)
          val aad = bytes.copyOfRange(0, ProtocolConstants.VOICE_HEADER_SIZE)
          val ciphertextWithTag = bytes.copyOfRange(ProtocolConstants.VOICE_HEADER_SIZE, bytes.size)
          val opened = Aead.open(subkey, nonce, ciphertextWithTag, aad)
          if (opened !is AeadResult.Ok) {
            return OpenPacketResult.Err(OpenPacketErrorReason.AUTH_FAILED)
          }

          options.replayTable?.let { table ->
            val replay = table.getOrCreate(packet.header.senderShortId, packet.header.sessionId, packet.type).accept(packet.seq)
            if (replay is ReplayCheckResult.Reject) {
              return OpenPacketResult.Err(mapReplayReason(replay.reason))
            }
          }

          return OpenPacketResult.Ok(
            packet = VoicePacket(
              header = packet.header,
              seq = packet.seq,
              timestamp = packet.timestamp,
              codec = packet.codec,
              payload = opened.bytes,
              secure = true,
              tag = null
            ),
            secure = true
          )
        }

        is FloorPacket -> {
          val nonce = buildPacketNonce(packet.seq)
          val aad = bytes.copyOfRange(0, ProtocolConstants.FLOOR_PACKET_SIZE)
          val tag = bytes.copyOfRange(ProtocolConstants.FLOOR_PACKET_SIZE, bytes.size)
          val opened = Aead.open(subkey, nonce, tag, aad)
          if (opened !is AeadResult.Ok) {
            return OpenPacketResult.Err(OpenPacketErrorReason.AUTH_FAILED)
          }

          options.replayTable?.let { table ->
            val replay = table.getOrCreate(packet.header.senderShortId, packet.header.sessionId, packet.type).accept(packet.seq)
            if (replay is ReplayCheckResult.Reject) {
              return OpenPacketResult.Err(mapReplayReason(replay.reason))
            }
          }

          return OpenPacketResult.Ok(
            packet = FloorPacket(
              header = packet.header,
              action = packet.action,
              priority = packet.priority,
              floorSeq = packet.floorSeq,
              seq = packet.seq,
              secure = true,
              tag = null
            ),
            secure = true
          )
        }
      }
    } finally {
      subkey.fill(0)
    }
  }

  private fun mapDecodeReason(reason: DecodeErrorReason): OpenPacketErrorReason =
    OpenPacketErrorReason.valueOf(reason.name)

  private fun mapReplayReason(reason: ReplayRejectReason): OpenPacketErrorReason =
    OpenPacketErrorReason.valueOf(reason.name)
}
