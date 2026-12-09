package com.abinath.wifitalkie.wtengine.engine.core.session

import com.abinath.wifitalkie.wtengine.engine.core.crypto.Aead
import com.abinath.wifitalkie.wtengine.engine.core.crypto.AeadResult

/**
 * Thread-safe, ordered, authenticated, encrypted record layer (AES-256-GCM)
 * with message fragmentation up to 65,536 bytes (1..4 records of up to 16,384-byte chunks).
 *
 * Fail-closed: any decryption, framing, ordering, flag, reassembly, or counter-limit error
 * immediately closes the channel, zeroes session key byte arrays (best effort), clears the
 * reassembly buffer, and rejects all subsequent calls with CHANNEL_CLOSED.
 */
class SecureChannel(
  sendKey: ByteArray,
  recvKey: ByteArray,
  initialSendCounter: Long = 0L,
  initialRecvCounter: Long = 0L
) {
  companion object {
    /**
     * Builds the 12-byte AES-256-GCM record nonce:
     * 4 zero bytes || u64_be(counter) (with counter < 2^32, top 4 bytes of u64 are 0).
     */
    fun buildRecordNonce(counter: Long): ByteArray {
      require(counter in 0L..0xFFFFFFFFL) {
        "Record counter out of u32 range: $counter"
      }
      val nonce = ByteArray(Aead.AES_GCM_NONCE_SIZE)
      // bytes 0..3 = 0, bytes 4..7 = 0 (high 32 bits of u64 BE)
      nonce[8] = ((counter ushr 24) and 0xFFL).toByte()
      nonce[9] = ((counter ushr 16) and 0xFFL).toByte()
      nonce[10] = ((counter ushr 8) and 0xFFL).toByte()
      nonce[11] = (counter and 0xFFL).toByte()
      return nonce
    }
  }

  private val guard = Any()
  private val sendKeyBytes: ByteArray
  private val recvKeyBytes: ByteArray
  private var nextSendCounter: Long
  private var nextRecvCounter: Long
  private var closed: Boolean = false
  private val reassemblyParts = mutableListOf<ByteArray>()
  private var reassemblyBytes: Int = 0

  init {
    require(sendKey.size == Aead.AES_256_KEY_SIZE) {
      "sendKey must be ${Aead.AES_256_KEY_SIZE} bytes, got ${sendKey.size}"
    }
    require(recvKey.size == Aead.AES_256_KEY_SIZE) {
      "recvKey must be ${Aead.AES_256_KEY_SIZE} bytes, got ${recvKey.size}"
    }
    require(initialSendCounter in 0L..0xFFFFFFFFL) {
      "Invalid initialSendCounter: $initialSendCounter"
    }
    require(initialRecvCounter in 0L..0xFFFFFFFFL) {
      "Invalid initialRecvCounter: $initialRecvCounter"
    }
    sendKeyBytes = sendKey.copyOf()
    recvKeyBytes = recvKey.copyOf()
    nextSendCounter = initialSendCounter
    nextRecvCounter = initialRecvCounter
  }

  val isClosed: Boolean
    get() = synchronized(guard) { closed }

  val sendCounter: Long
    get() = synchronized(guard) { nextSendCounter }

  val recvCounter: Long
    get() = synchronized(guard) { nextRecvCounter }

  fun close() {
    synchronized(guard) {
      closeLocked()
    }
  }

  private fun closeLocked() {
    if (closed) {
      return
    }
    closed = true
    sendKeyBytes.fill(0)
    recvKeyBytes.fill(0)
    for (part in reassemblyParts) {
      part.fill(0)
    }
    reassemblyParts.clear()
    reassemblyBytes = 0
  }

  /**
   * Fragments and encrypts an application message (0..65,536 bytes) into 1..4 RECORD frames.
   * Rejects messages > 65,536 bytes without closing the channel; closes atomically on counter limit.
   */
  fun seal(message: ByteArray): SealResult = synchronized(guard) {
    if (closed) {
      return@synchronized SealResult.Err(ChannelErrorReason.CHANNEL_CLOSED)
    }
    if (message.size > SessionConstants.MAX_SESSION_MESSAGE_SIZE) {
      return@synchronized SealResult.Err(ChannelErrorReason.MESSAGE_TOO_LARGE)
    }

    val fragmentCount = if (message.isEmpty()) {
      1
    } else {
      (message.size + SessionConstants.MAX_RECORD_CHUNK - 1) / SessionConstants.MAX_RECORD_CHUNK
    }

    if (
      nextSendCounter >= SessionConstants.RECORD_COUNTER_LIMIT ||
      nextSendCounter + fragmentCount.toLong() > SessionConstants.RECORD_COUNTER_LIMIT
    ) {
      closeLocked()
      return@synchronized SealResult.Err(ChannelErrorReason.COUNTER_LIMIT)
    }

    val frames = ArrayList<ByteArray>(fragmentCount)
    var offset = 0

    for (i in 0 until fragmentCount) {
      val isFinal = i == fragmentCount - 1
      val chunkEnd = if (isFinal) message.size else offset + SessionConstants.MAX_RECORD_CHUNK
      val chunkLen = chunkEnd - offset

      val plaintext = ByteArray(SessionConstants.RECORD_FLAG_SIZE + chunkLen)
      plaintext[0] = (if (isFinal) SessionConstants.RECORD_FLAG_FINAL else SessionConstants.RECORD_FLAG_MORE).toByte()
      if (chunkLen > 0) {
        message.copyInto(plaintext, destinationOffset = SessionConstants.RECORD_FLAG_SIZE, startIndex = offset, endIndex = chunkEnd)
      }

      val bodyLen = plaintext.size + SessionConstants.RECORD_TAG_SIZE
      val header = SessionFrames.buildSessionHeader(SessionFrameType.RECORD, bodyLen)
      val nonce = buildRecordNonce(nextSendCounter)

      val sealed = Aead.seal(sendKeyBytes, nonce, plaintext, header)
      plaintext.fill(0)
      if (sealed !is AeadResult.Ok) {
        closeLocked()
        return@synchronized SealResult.Err(ChannelErrorReason.BAD_FRAME)
      }

      frames.add(SessionFrames.encodeRecordFrame(sealed.bytes))
      nextSendCounter += 1L
      offset = chunkEnd
    }

    SealResult.Ok(frames)
  }

  /**
   * Decrypts and reassembles one incoming RECORD frame. Never throws.
   * Returns Pending for intermediate fragments, Opened(message) on final fragment,
   * or Fatal(reason) while closing the channel on any error.
   */
  fun open(frame: ByteArray): OpenResult = synchronized(guard) {
    if (closed) {
      return@synchronized OpenResult.Fatal(ChannelErrorReason.CHANNEL_CLOSED)
    }
    if (nextRecvCounter >= SessionConstants.RECORD_COUNTER_LIMIT) {
      closeLocked()
      return@synchronized OpenResult.Fatal(ChannelErrorReason.COUNTER_LIMIT)
    }

    val decoded = SessionFrames.decodeSessionFrame(frame)
    if (decoded !is DecodeSessionFrameResult.Ok || decoded.frame !is DecodedSessionFrame.Record) {
      closeLocked()
      return@synchronized OpenResult.Fatal(ChannelErrorReason.BAD_FRAME)
    }

    val body = decoded.frame.body
    val nonce = buildRecordNonce(nextRecvCounter)
    val opened = Aead.open(recvKeyBytes, nonce, body.ciphertextWithTag, body.header)
    if (opened !is AeadResult.Ok) {
      closeLocked()
      return@synchronized OpenResult.Fatal(ChannelErrorReason.DECRYPT_FAILED)
    }

    nextRecvCounter += 1L
    val plaintext = opened.bytes
    if (plaintext.size < SessionConstants.RECORD_FLAG_SIZE) {
      closeLocked()
      return@synchronized OpenResult.Fatal(ChannelErrorReason.BAD_FRAME)
    }

    val flag = plaintext[0].toInt() and 0xFF
    if (flag != SessionConstants.RECORD_FLAG_FINAL && flag != SessionConstants.RECORD_FLAG_MORE) {
      closeLocked()
      return@synchronized OpenResult.Fatal(ChannelErrorReason.BAD_FLAG)
    }

    val chunkLen = plaintext.size - SessionConstants.RECORD_FLAG_SIZE
    if (chunkLen > SessionConstants.MAX_RECORD_CHUNK) {
      closeLocked()
      return@synchronized OpenResult.Fatal(ChannelErrorReason.BAD_FRAME)
    }

    val chunk = plaintext.copyOfRange(SessionConstants.RECORD_FLAG_SIZE, plaintext.size)

    if (flag == SessionConstants.RECORD_FLAG_MORE) {
      if (chunkLen == 0) {
        closeLocked()
        return@synchronized OpenResult.Fatal(ChannelErrorReason.BAD_FLAG)
      }
      if (reassemblyBytes + chunkLen > SessionConstants.MAX_SESSION_MESSAGE_SIZE) {
        closeLocked()
        return@synchronized OpenResult.Fatal(ChannelErrorReason.REASSEMBLY_OVERFLOW)
      }
      reassemblyParts.add(chunk)
      reassemblyBytes += chunkLen
      return@synchronized OpenResult.Pending
    }

    // flag == RECORD_FLAG_FINAL
    if (reassemblyParts.isNotEmpty() && chunkLen == 0) {
      closeLocked()
      return@synchronized OpenResult.Fatal(ChannelErrorReason.BAD_FLAG)
    }
    if (reassemblyBytes + chunkLen > SessionConstants.MAX_SESSION_MESSAGE_SIZE) {
      closeLocked()
      return@synchronized OpenResult.Fatal(ChannelErrorReason.REASSEMBLY_OVERFLOW)
    }

    if (reassemblyParts.isEmpty()) {
      return@synchronized OpenResult.Opened(chunk)
    }

    reassemblyParts.add(chunk)
    val totalLen = reassemblyBytes + chunkLen
    val full = ByteArray(totalLen)
    var outOffset = 0
    for (part in reassemblyParts) {
      part.copyInto(full, destinationOffset = outOffset)
      outOffset += part.size
    }
    reassemblyParts.clear()
    reassemblyBytes = 0
    OpenResult.Opened(full)
  }
}
