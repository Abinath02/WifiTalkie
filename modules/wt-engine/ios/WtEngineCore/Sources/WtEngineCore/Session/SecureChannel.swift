// Swift twin of engine/core/session/SecureChannel.kt: ordered AES-256-GCM record layer with
// fragmentation up to 65,536 bytes. Fail-closed: any error closes the channel for good.
import Foundation

public enum ChannelErrorReason: String, Error, Equatable, Sendable {
  case CHANNEL_CLOSED
  case MESSAGE_TOO_LARGE
  case COUNTER_LIMIT
  case BAD_FRAME
  case DECRYPT_FAILED
  case BAD_FLAG
  case REASSEMBLY_OVERFLOW
}

public enum ChannelOpenResult: Equatable, Sendable {
  case opened([UInt8])
  case pending
  case fatal(ChannelErrorReason)
}

public final class SecureChannel: @unchecked Sendable {
  /// 12-byte record nonce: 4 zero bytes || u64 BE counter (counter < 2^32).
  public static func buildRecordNonce(_ counter: UInt32) -> [UInt8] {
    var n = [UInt8](repeating: 0, count: Aead.aesGcmNonceSize)
    writeU32BE(&n, 8, counter)
    return n
  }

  private let lock = NSLock()
  private var sendKey: [UInt8]
  private var recvKey: [UInt8]
  private var nextSend: UInt32
  private var nextRecv: UInt32
  private var closed = false
  private var parts: [[UInt8]] = []
  private var partBytes = 0

  public init(sendKey: [UInt8], recvKey: [UInt8], initialSendCounter: UInt32 = 0, initialRecvCounter: UInt32 = 0) {
    precondition(sendKey.count == Aead.aes256KeySize, "sendKey must be 32 bytes")
    precondition(recvKey.count == Aead.aes256KeySize, "recvKey must be 32 bytes")
    self.sendKey = sendKey
    self.recvKey = recvKey
    nextSend = initialSendCounter
    nextRecv = initialRecvCounter
  }

  public var isClosed: Bool { lock.lock(); defer { lock.unlock() }; return closed }
  public var sendCounter: UInt32 { lock.lock(); defer { lock.unlock() }; return nextSend }
  public var recvCounter: UInt32 { lock.lock(); defer { lock.unlock() }; return nextRecv }

  public func close() {
    lock.lock()
    defer { lock.unlock() }
    closeLocked()
  }

  private func closeLocked() {
    if closed { return }
    closed = true
    sendKey.zeroize()
    recvKey.zeroize()
    for i in parts.indices { parts[i].zeroize() }
    parts.removeAll()
    partBytes = 0
  }

  /// Fragments and encrypts a 0..65,536-byte message into 1..4 RECORD frames.
  /// Too-large messages are refused without closing; the counter limit closes.
  public func seal(_ message: [UInt8]) -> Result<[[UInt8]], ChannelErrorReason> {
    lock.lock()
    defer { lock.unlock() }
    if closed { return .failure(.CHANNEL_CLOSED) }
    if message.count > SessionConstants.maxSessionMessageSize { return .failure(.MESSAGE_TOO_LARGE) }
    let chunk = SessionConstants.maxRecordChunk
    let fragments = message.isEmpty ? 1 : (message.count + chunk - 1) / chunk
    if UInt64(nextSend) + UInt64(fragments) > UInt64(SessionConstants.recordCounterLimit)
      || nextSend >= SessionConstants.recordCounterLimit
    {
      closeLocked()
      return .failure(.COUNTER_LIMIT)
    }

    var frames: [[UInt8]] = []
    var offset = 0
    for i in 0..<fragments {
      let isFinal = i == fragments - 1
      let end = isFinal ? message.count : offset + chunk
      var plaintext = [isFinal ? SessionConstants.recordFlagFinal : SessionConstants.recordFlagMore]
      plaintext.append(contentsOf: message[offset..<end])
      let header = SessionFrames.buildSessionHeader(
        type: SessionFrameType.record, bodyLen: plaintext.count + SessionConstants.recordTagSize)
      let sealed = Aead.seal(
        key: sendKey, nonce: Self.buildRecordNonce(nextSend), plaintext: plaintext, aad: header)
      plaintext.zeroize()
      guard case .success(let body) = sealed else {
        closeLocked()
        return .failure(.BAD_FRAME)
      }
      frames.append(SessionFrames.encodeRecordFrame(body))
      nextSend += 1
      offset = end
    }
    return .success(frames)
  }

  /// Decrypts one RECORD frame. Never traps; any error closes the channel.
  public func open(_ frame: [UInt8]) -> ChannelOpenResult {
    lock.lock()
    defer { lock.unlock() }
    if closed { return .fatal(.CHANNEL_CLOSED) }
    if nextRecv >= SessionConstants.recordCounterLimit {
      closeLocked()
      return .fatal(.COUNTER_LIMIT)
    }
    guard case .success(.record(let body)) = SessionFrames.decodeSessionFrame(frame) else {
      closeLocked()
      return .fatal(.BAD_FRAME)
    }
    guard
      case .success(let plaintext) = Aead.open(
        key: recvKey, nonce: Self.buildRecordNonce(nextRecv), ciphertextWithTag: body.ciphertextWithTag,
        aad: body.header)
    else {
      closeLocked()
      return .fatal(.DECRYPT_FAILED)
    }
    nextRecv += 1
    if plaintext.count < SessionConstants.recordFlagSize {
      closeLocked()
      return .fatal(.BAD_FRAME)
    }
    let flag = plaintext[0]
    if flag != SessionConstants.recordFlagFinal && flag != SessionConstants.recordFlagMore {
      closeLocked()
      return .fatal(.BAD_FLAG)
    }
    let chunkLen = plaintext.count - SessionConstants.recordFlagSize
    if chunkLen > SessionConstants.maxRecordChunk {
      closeLocked()
      return .fatal(.BAD_FRAME)
    }
    let chunk = Array(plaintext[SessionConstants.recordFlagSize...])

    if flag == SessionConstants.recordFlagMore {
      if chunkLen == 0 {
        closeLocked()
        return .fatal(.BAD_FLAG)
      }
      if partBytes + chunkLen > SessionConstants.maxSessionMessageSize {
        closeLocked()
        return .fatal(.REASSEMBLY_OVERFLOW)
      }
      parts.append(chunk)
      partBytes += chunkLen
      return .pending
    }

    if !parts.isEmpty && chunkLen == 0 {
      closeLocked()
      return .fatal(.BAD_FLAG)
    }
    if partBytes + chunkLen > SessionConstants.maxSessionMessageSize {
      closeLocked()
      return .fatal(.REASSEMBLY_OVERFLOW)
    }
    if parts.isEmpty { return .opened(chunk) }
    var full = [UInt8]()
    full.reserveCapacity(partBytes + chunkLen)
    for p in parts { full.append(contentsOf: p) }
    full.append(contentsOf: chunk)
    parts.removeAll()
    partBytes = 0
    return .opened(full)
  }
}
