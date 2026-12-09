package com.abinath.wifitalkie.wtengine.engine.android

import android.os.Build
import com.abinath.wifitalkie.wtengine.engine.core.crypto.Hkdf
import com.abinath.wifitalkie.wtengine.engine.core.crypto.OpenPacketErrorReason
import com.abinath.wifitalkie.wtengine.engine.core.crypto.OpenPacketOptions
import com.abinath.wifitalkie.wtengine.engine.core.crypto.OpenPacketResult
import com.abinath.wifitalkie.wtengine.engine.core.crypto.PacketCrypto
import com.abinath.wifitalkie.wtengine.engine.core.crypto.RoomKeyring
import com.abinath.wifitalkie.wtengine.engine.core.crypto.SubkeyCache
import com.abinath.wifitalkie.wtengine.engine.core.protocol.AudioCodec
import com.abinath.wifitalkie.wtengine.engine.core.protocol.CommonHeader
import com.abinath.wifitalkie.wtengine.engine.core.protocol.FloorPacket
import com.abinath.wifitalkie.wtengine.engine.core.protocol.PacketFlags
import com.abinath.wifitalkie.wtengine.engine.core.protocol.PacketType
import com.abinath.wifitalkie.wtengine.engine.core.protocol.ProtocolHelpers
import com.abinath.wifitalkie.wtengine.engine.core.protocol.VoicePacket
import com.abinath.wifitalkie.wtengine.engine.core.session.DecodeSessionFrameResult
import com.abinath.wifitalkie.wtengine.engine.core.session.OpenResult
import com.abinath.wifitalkie.wtengine.engine.core.session.SealResult
import com.abinath.wifitalkie.wtengine.engine.core.session.SecureChannel
import com.abinath.wifitalkie.wtengine.engine.core.session.SessionFrameErrorReason
import com.abinath.wifitalkie.wtengine.engine.core.session.SessionFrames
import java.security.Provider
import java.security.Security
import javax.crypto.Cipher
import javax.crypto.Mac

/**
 * __DEV__-only on-device crypto vector runner and throughput benchmark.
 * Executes pure engine.core.crypto and engine.core.session on Android's real JCA providers (Conscrypt).
 * Uses only caller-provided test hex strings; never accesses app key storage or live audio.
 */
object DevCryptoRunner {
  private fun providerSummary(provider: Provider): String {
    @Suppress("DEPRECATION")
    val ver = provider.version.toString()
    return "${provider.name} $ver (${provider.info})"
  }

  private fun asInt(v: Any?): Int = (v as? Number)?.toInt() ?: 0
  private fun asLong(v: Any?): Long = (v as? Number)?.toLong() ?: 0L
  private fun asString(v: Any?): String = v as? String ?: ""

  @Suppress("UNCHECKED_CAST")
  private fun asMapList(v: Any?): List<Map<String, Any?>> =
    (v as? List<*>)?.mapNotNull { it as? Map<String, Any?> } ?: emptyList()

  private fun buildPatternMessage(len: Int, seedByte: Int): ByteArray =
    ByteArray(len) { i -> ((seedByte + i * 31) and 0xFF).toByte() }

  fun run(request: Map<String, Any?>): Map<String, Any?> {
    val providers = Security.getProviders().map { providerSummary(it) }
    val aesGcmProvider = providerSummary(Cipher.getInstance("AES/GCM/NoPadding").provider)
    val hmacSha256Provider = providerSummary(Mac.getInstance("HmacSHA256").provider)

    val envelopeResults = asMapList(request["envelopeCases"]).map { runEnvelopeCase(it) }
    val negativeResults = asMapList(request["negativeCases"]).map { runNegativeCase(it) }
    val recordResults = asMapList(request["recordCases"]).map { runRecordCase(it) }
    val malformedResults = asMapList(request["malformedSessionFrames"]).map { runMalformedSessionCase(it) }

    val runBenchmarks = request["runBenchmarks"] == true
    val benchmarks = if (runBenchmarks) runThroughputBenchmarks() else null

    return buildMap {
      put("sdkInt", Build.VERSION.SDK_INT)
      put("providers", providers)
      put("aesGcmProvider", aesGcmProvider)
      put("hmacSha256Provider", hmacSha256Provider)
      put("envelopeResults", envelopeResults)
      put("negativeResults", negativeResults)
      put("recordResults", recordResults)
      put("malformedResults", malformedResults)
      if (benchmarks != null) {
        put("benchmarks", benchmarks)
      }
    }
  }

  private fun runEnvelopeCase(c: Map<String, Any?>): Map<String, Any?> {
    val id = asString(c["id"])
    return try {
      val typeStr = asString(c["type"])
      val roomKey = ProtocolHelpers.hexToBytes(asString(c["roomKeyHex"]))
      val roomId = asLong(c["roomId"])
      val keyEpoch = asInt(c["keyEpoch"])
      val shortId = ProtocolHelpers.hexToBytes(asString(c["senderShortIdHex"]))
      val sessionId = asLong(c["sessionId"])
      val seq = asLong(c["seq"])
      val expectSubkeyHex = asString(c["expectSubkeyHex"])
      val expectNonceHex = asString(c["expectNonceHex"])
      val expectWireHex = asString(c["expectWireHex"])

      val pktType = if (typeStr == "VOICE") PacketType.VOICE else PacketType.FLOOR
      val subkeyHex = ProtocolHelpers.bytesToHex(
        PacketCrypto.derivePacketSubkey(roomKey, pktType, roomId, keyEpoch, shortId, sessionId)
      )
      val nonceHex = ProtocolHelpers.bytesToHex(PacketCrypto.buildPacketNonce(seq))

      val wire = if (typeStr == "VOICE") {
        val plain = ProtocolHelpers.hexToBytes(asString(c["plaintextHex"]))
        PacketCrypto.sealPacket(
          VoicePacket(
            header = CommonHeader(PacketFlags.SECURE, shortId, roomId, keyEpoch, sessionId),
            seq = seq,
            timestamp = asLong(c["timestamp"]),
            codec = asInt(c["codec"]),
            payload = plain
          ),
          roomKey
        )
      } else {
        PacketCrypto.sealPacket(
          FloorPacket(
            header = CommonHeader(PacketFlags.SECURE, shortId, roomId, keyEpoch, sessionId),
            action = asInt(c["action"]),
            priority = asInt(c["priority"]),
            floorSeq = asInt(c["floorSeq"]),
            seq = seq
          ),
          roomKey
        )
      }
      val wireHex = ProtocolHelpers.bytesToHex(wire)

      val keyring = RoomKeyring().apply { setKey(roomId, keyEpoch, roomKey) }
      val opened = PacketCrypto.openPacket(wire, keyring)
      val openOk = when {
        opened !is OpenPacketResult.Ok -> false
        !opened.secure -> false
        typeStr == "VOICE" -> {
          val v = opened.packet as? VoicePacket
          v != null && ProtocolHelpers.bytesToHex(v.payload) == asString(c["plaintextHex"])
        }
        else -> {
          val f = opened.packet as? FloorPacket
          f != null &&
            f.action == asInt(c["action"]) &&
            f.priority == asInt(c["priority"]) &&
            f.floorSeq == asInt(c["floorSeq"]) &&
            f.seq == seq
        }
      }

      val passed = subkeyHex == expectSubkeyHex &&
        nonceHex == expectNonceHex &&
        wireHex == expectWireHex &&
        openOk

      buildMap {
        put("id", id)
        put("passed", passed)
        put("actualHex", if (wireHex.length <= 256) wireHex else ProtocolHelpers.bytesToHex(Hkdf.sha256(wire)))
        if (!passed) {
          put("reason", "subkey=${subkeyHex == expectSubkeyHex} nonce=${nonceHex == expectNonceHex} wire=${wireHex == expectWireHex} open=$openOk")
        }
      }
    } catch (t: Throwable) {
      mapOf("id" to id, "passed" to false, "actualHex" to "", "reason" to (t.message ?: t.javaClass.simpleName))
    }
  }

  private fun runNegativeCase(c: Map<String, Any?>): Map<String, Any?> {
    val id = asString(c["id"])
    return try {
      val keyring = RoomKeyring().apply {
        setKey(
          asLong(c["roomId"]),
          asInt(c["keyEpoch"]),
          ProtocolHelpers.hexToBytes(asString(c["roomKeyHex"]))
        )
      }
      val expect = OpenPacketErrorReason.valueOf(asString(c["expectReason"]))
      val wire = ProtocolHelpers.hexToBytes(asString(c["wireHex"]))
      val res = PacketCrypto.openPacket(wire, keyring)
      val actualReason = if (res is OpenPacketResult.Err) res.reason.name else "OK"
      val passed = res is OpenPacketResult.Err && res.reason == expect
      buildMap {
        put("id", id)
        put("passed", passed)
        put("actualHex", actualReason)
        if (!passed) {
          put("reason", "expected=${expect.name} actual=$actualReason")
        }
      }
    } catch (t: Throwable) {
      mapOf("id" to id, "passed" to false, "actualHex" to "", "reason" to (t.message ?: t.javaClass.simpleName))
    }
  }

  private fun runRecordCase(c: Map<String, Any?>): Map<String, Any?> {
    val id = asString(c["id"])
    return try {
      val sendKey = ProtocolHelpers.hexToBytes(asString(c["sendKeyHex"]))
      val initCounter = asLong(c["initialCounter"])
      val msgLen = asInt(c["messageLen"])
      val expectFrameCount = asInt(c["frameCount"])
      val dummyKey = ByteArray(32)

      val messageHex = c["messageHex"] as? String
      val message = if (messageHex != null) {
        ProtocolHelpers.hexToBytes(messageHex)
      } else {
        val msg = buildPatternMessage(msgLen, asInt(c["messageSeed"]))
        val expectMsgSha = asString(c["messageSha256Hex"])
        val actualMsgSha = ProtocolHelpers.bytesToHex(Hkdf.sha256(msg))
        if (actualMsgSha != expectMsgSha) {
          return mapOf("id" to id, "passed" to false, "actualHex" to actualMsgSha, "reason" to "messageSha256 mismatch")
        }
        msg
      }

      val sender = SecureChannel(sendKey = sendKey, recvKey = dummyKey, initialSendCounter = initCounter)
      val receiver = SecureChannel(sendKey = dummyKey, recvKey = sendKey, initialRecvCounter = initCounter)

      val sealed = sender.seal(message)
      if (sealed !is SealResult.Ok) {
        return mapOf("id" to id, "passed" to false, "actualHex" to "", "reason" to "seal=$sealed")
      }
      val frames = sealed.frames

      @Suppress("UNCHECKED_CAST")
      val expectFramesHex = (c["expectFramesHex"] as? List<*>)?.mapNotNull { it as? String }
      val expectFramesSha256Hex = c["expectFramesSha256Hex"] as? String

      val totalBytes = frames.sumOf { it.size }
      val concat = ByteArray(totalBytes)
      var off = 0
      for (f in frames) {
        f.copyInto(concat, destinationOffset = off)
        off += f.size
      }
      val actualSha = ProtocolHelpers.bytesToHex(Hkdf.sha256(concat))

      val wireMatch = when {
        frames.size != expectFrameCount -> false
        expectFramesHex != null -> frames.map { ProtocolHelpers.bytesToHex(it) } == expectFramesHex
        expectFramesSha256Hex != null -> actualSha == expectFramesSha256Hex
        else -> false
      }

      var delivered: ByteArray? = null
      var openOk = true
      for ((idx, frame) in frames.withIndex()) {
        val res = receiver.open(frame)
        if (idx < frames.size - 1) {
          if (res !is OpenResult.Pending) {
            openOk = false
            break
          }
        } else {
          if (res is OpenResult.Opened) {
            delivered = res.message
          } else {
            openOk = false
          }
        }
      }
      val roundtripOk = openOk && delivered != null && delivered.contentEquals(message)
      val passed = wireMatch && roundtripOk
      val actualHexOut = if (expectFramesHex != null && totalBytes <= 128) {
        ProtocolHelpers.bytesToHex(concat)
      } else {
        actualSha
      }

      buildMap {
        put("id", id)
        put("passed", passed)
        put("actualHex", actualHexOut)
        if (!passed) {
          put("reason", "frames=${frames.size}/$expectFrameCount wireMatch=$wireMatch roundtripOk=$roundtripOk")
        }
      }
    } catch (t: Throwable) {
      mapOf("id" to id, "passed" to false, "actualHex" to "", "reason" to (t.message ?: t.javaClass.simpleName))
    }
  }

  private fun runMalformedSessionCase(c: Map<String, Any?>): Map<String, Any?> {
    val id = asString(c["id"])
    return try {
      val raw = ProtocolHelpers.hexToBytes(asString(c["frameHex"]))
      val expect = SessionFrameErrorReason.valueOf(asString(c["expectReason"]))
      val res = SessionFrames.decodeSessionFrame(raw)
      val actual = if (res is DecodeSessionFrameResult.Err) res.reason.name else "OK"
      val passed = res is DecodeSessionFrameResult.Err && res.reason == expect
      buildMap {
        put("id", id)
        put("passed", passed)
        put("actualHex", actual)
        if (!passed) {
          put("reason", "expected=${expect.name} actual=$actual")
        }
      }
    } catch (t: Throwable) {
      mapOf("id" to id, "passed" to false, "actualHex" to "", "reason" to (t.message ?: t.javaClass.simpleName))
    }
  }

  private fun runThroughputBenchmarks(): Map<String, Any?> {
    // 1. 60-byte VOICE payload seal + open: 2,000 warm-up + 20,000 measured
    val roomKey = ByteArray(32) { (0x11 + it).toByte() }
    val shortId = byteArrayOf(0x80.toByte(), 1, 2, 3, 4, 5, 6, 7)
    val keyring = RoomKeyring().apply { setKey(42L, 3, roomKey) }
    val cache = SubkeyCache()
    val openOpts = OpenPacketOptions(subkeyCache = cache)
    val voicePayload = ByteArray(60) { (it * 7).toByte() }
    val header = CommonHeader(PacketFlags.SECURE, shortId, 42L, 3, 0x11223344L)

    for (i in 1..2_000) {
      val pkt = VoicePacket(header, i.toLong(), (i * 320).toLong(), AudioCodec.OPUS_16KHZ_MONO_20MS, voicePayload)
      val wire = PacketCrypto.sealPacket(pkt, roomKey, cache)
      val opened = PacketCrypto.openPacket(wire, keyring, openOpts)
      check(opened is OpenPacketResult.Ok)
    }

    val voiceStartNs = System.nanoTime()
    for (i in 2_001..22_000) {
      val pkt = VoicePacket(header, i.toLong(), (i * 320).toLong(), AudioCodec.OPUS_16KHZ_MONO_20MS, voicePayload)
      val wire = PacketCrypto.sealPacket(pkt, roomKey, cache)
      val opened = PacketCrypto.openPacket(wire, keyring, openOpts)
      check(opened is OpenPacketResult.Ok)
    }
    val voiceTotalMs = (System.nanoTime() - voiceStartNs) / 1_000_000.0
    val voiceAvgMs = voiceTotalMs / 20_000.0

    // 2. 64 KiB (65,536 bytes) message through SecureChannel: 5 warm-up + 50 measured
    val kI2R = ByteArray(32) { (0x21 + it).toByte() }
    val kR2I = ByteArray(32) { (0x61 + it).toByte() }
    val sender64k = SecureChannel(kI2R, kR2I)
    val receiver64k = SecureChannel(kR2I, kI2R)
    val msg64k = buildPatternMessage(65_536, 13)

    for (i in 0 until 5) {
      val frames = (sender64k.seal(msg64k) as SealResult.Ok).frames
      for (f in frames) receiver64k.open(f)
    }

    var seal64kNs = 0L
    var open64kNs = 0L
    for (i in 0 until 50) {
      val t0 = System.nanoTime()
      val frames = (sender64k.seal(msg64k) as SealResult.Ok).frames
      val t1 = System.nanoTime()
      var lastRes: OpenResult? = null
      for (f in frames) lastRes = receiver64k.open(f)
      val t2 = System.nanoTime()
      check(lastRes is OpenResult.Opened && lastRes.message.size == 65_536)
      seal64kNs += (t1 - t0)
      open64kNs += (t2 - t1)
    }
    val record64kSealAvgMs = (seal64kNs / 1_000_000.0) / 50.0
    val record64kOpenAvgMs = (open64kNs / 1_000_000.0) / 50.0
    val record64kTotalAvgMs = record64kSealAvgMs + record64kOpenAvgMs

    // 3. 8 MiB bulk seal then open in 16 KiB records (512 records * 16,384 bytes = 8,388,608 bytes)
    val bulkSender = SecureChannel(kI2R, kR2I)
    val bulkReceiver = SecureChannel(kR2I, kI2R)
    val chunk16k = buildPatternMessage(16_384, 99)
    val recordCount = 512
    val bulkFrames = ArrayList<ByteArray>(recordCount)

    val bulkSealStartNs = System.nanoTime()
    for (i in 0 until recordCount) {
      val frames = (bulkSender.seal(chunk16k) as SealResult.Ok).frames
      bulkFrames.add(frames[0])
    }
    val bulkSealMs = (System.nanoTime() - bulkSealStartNs) / 1_000_000.0

    val bulkOpenStartNs = System.nanoTime()
    for (i in 0 until recordCount) {
      val res = bulkReceiver.open(bulkFrames[i])
      check(res is OpenResult.Opened && res.message.size == 16_384)
    }
    val bulkOpenMs = (System.nanoTime() - bulkOpenStartNs) / 1_000_000.0
    val bulkTotalMs = bulkSealMs + bulkOpenMs
    val eightMiB = 8.0

    return mapOf(
      "voice60Iterations" to 20_000,
      "voice60Warmup" to 2_000,
      "voice60TotalMs" to voiceTotalMs,
      "voice60AvgMs" to voiceAvgMs,
      "record64kIterations" to 50,
      "record64kSealAvgMs" to record64kSealAvgMs,
      "record64kOpenAvgMs" to record64kOpenAvgMs,
      "record64kTotalAvgMs" to record64kTotalAvgMs,
      "bulk8MiBRecords" to recordCount,
      "bulk8MiBSealMs" to bulkSealMs,
      "bulk8MiBSealMBps" to (eightMiB / (bulkSealMs / 1000.0)),
      "bulk8MiBOpenMs" to bulkOpenMs,
      "bulk8MiBOpenMBps" to (eightMiB / (bulkOpenMs / 1000.0)),
      "bulk8MiBTotalMs" to bulkTotalMs,
      "bulk8MiBTotalMBps" to (eightMiB / (bulkTotalMs / 1000.0))
    )
  }
}
