// Swift twin of engine/core/crypto/PacketCrypto.kt (SECURE VOICE/FLOOR envelope, ADR-0xx).
import Foundation

public enum OpenPacketErrorReason: String, Error, Equatable, Sendable {
  case PACKET_TOO_LARGE
  case TRUNCATED_HEADER
  case INVALID_MAGIC
  case UNSUPPORTED_VERSION
  case INVALID_TYPE
  case INVALID_FLAGS
  case TRUNCATED_VOICE_HEADER
  case INVALID_CODEC
  case PAYLOAD_TOO_LARGE
  case TRUNCATED_VOICE_PAYLOAD
  case TRUNCATED_FLOOR_BODY
  case TRAILING_BYTES
  case INVALID_FLOOR_ACTION
  case INVALID_FLOOR_PRIORITY
  case PLAINTEXT_REJECTED
  case UNKNOWN_KEY
  case AUTH_FAILED
  case REPLAY_DUPLICATE
  case REPLAY_TOO_OLD

  init(_ d: DecodeErrorReason) { self = OpenPacketErrorReason(rawValue: d.rawValue)! }
  init(_ r: ReplayRejectReason) { self = OpenPacketErrorReason(rawValue: r.rawValue)! }
}

public struct OpenedPacket: Equatable, Sendable {
  public let packet: ProtocolPacket
  public let secure: Bool
}

public struct OpenPacketOptions {
  public var allowPlaintext: Bool
  public var replayTable: ReplayWindowTable?
  public var subkeyCache: SubkeyCache?

  public init(allowPlaintext: Bool = false, replayTable: ReplayWindowTable? = nil, subkeyCache: SubkeyCache? = nil) {
    self.allowPlaintext = allowPlaintext
    self.replayTable = replayTable
    self.subkeyCache = subkeyCache
  }
}

/// Thread-safe bounded cache of derived packet subkeys, FIFO eviction (default 512 entries).
public final class SubkeyCache: @unchecked Sendable {
  private let lock = NSLock()
  private let maxEntries: Int
  private var cache: [String: [UInt8]] = [:]
  private var order: [String] = []

  public init(maxEntries: Int = 512) {
    self.maxEntries = maxEntries
  }

  private func key(_ roomId: UInt32, _ epoch: UInt8, _ type: UInt8, _ shortId: [UInt8], _ sessionId: UInt32) -> String {
    "\(roomId):\(epoch):\(type):\(ProtocolHelpers.bytesToHex(shortId)):\(sessionId)"
  }

  public func getOrDerive(
    roomKey: [UInt8], type: UInt8, roomId: UInt32, keyEpoch: UInt8, senderShortId: [UInt8], sessionId: UInt32
  ) -> [UInt8] {
    let k = key(roomId, keyEpoch, type, senderShortId, sessionId)
    lock.lock()
    if let hit = cache[k] {
      lock.unlock()
      return hit
    }
    lock.unlock()
    let derived = PacketCrypto.derivePacketSubkey(
      roomKey: roomKey, type: type, roomId: roomId, keyEpoch: keyEpoch,
      senderShortId: senderShortId, sessionId: sessionId)
    lock.lock()
    defer { lock.unlock() }
    if let existing = cache[k] { return existing }
    if cache.count >= maxEntries, let oldest = order.first {
      order.removeFirst()
      cache[oldest]?.zeroize()
      cache.removeValue(forKey: oldest)
    }
    cache[k] = derived
    order.append(k)
    return derived
  }

  public func evictRoomEpoch(roomId: UInt32, keyEpoch: UInt8) {
    let prefix = "\(roomId):\(keyEpoch):"
    lock.lock()
    defer { lock.unlock() }
    for k in order where k.hasPrefix(prefix) {
      cache[k]?.zeroize()
      cache.removeValue(forKey: k)
    }
    order.removeAll { $0.hasPrefix(prefix) }
  }

  public func clear() {
    lock.lock()
    defer { lock.unlock() }
    for k in cache.keys { cache[k]?.zeroize() }
    cache.removeAll()
    order.removeAll()
  }

  public var count: Int {
    lock.lock()
    defer { lock.unlock() }
    return cache.count
  }
}

public enum PacketCrypto {
  public static let maxSafeSessionSeq: UInt32 = 0xFFFF_FFF0
  private static let pktDomain: [UInt8] = Array("WT1/pkt".utf8)

  public static func needsSessionRotation(_ seq: UInt32) -> Bool { seq >= maxSafeSessionSeq }

  /// 25-byte HKDF info: "WT1/pkt" || type u8 || roomId u32 || keyEpoch u8 || shortId(8) || sessionId u32.
  public static func buildPacketSubkeyInfo(
    type: UInt8, roomId: UInt32, keyEpoch: UInt8, senderShortId: [UInt8], sessionId: UInt32
  ) -> [UInt8] {
    precondition(senderShortId.count == ProtocolConstants.senderShortIdBytes, "senderShortId must be 8 bytes")
    var info = [UInt8](repeating: 0, count: 25)
    info.replaceSubrange(0..<7, with: pktDomain)
    info[7] = type
    writeU32BE(&info, 8, roomId)
    info[12] = keyEpoch
    info.replaceSubrange(13..<21, with: senderShortId)
    writeU32BE(&info, 21, sessionId)
    return info
  }

  public static func derivePacketSubkey(
    roomKey: [UInt8], type: UInt8, roomId: UInt32, keyEpoch: UInt8, senderShortId: [UInt8], sessionId: UInt32
  ) -> [UInt8] {
    precondition(roomKey.count == RoomKeyring.roomKeySize, "roomKey must be 32 bytes")
    let info = buildPacketSubkeyInfo(
      type: type, roomId: roomId, keyEpoch: keyEpoch, senderShortId: senderShortId, sessionId: sessionId)
    return Hkdf.deriveKey(ikm: roomKey, salt: nil, info: info, length: Aead.aes256KeySize)
  }

  /// 12-byte nonce: 8 zero bytes || seq u32 BE.
  public static func buildPacketNonce(_ seq: UInt32) -> [UInt8] {
    var n = [UInt8](repeating: 0, count: Aead.aesGcmNonceSize)
    writeU32BE(&n, 8, seq)
    return n
  }

  private static func subkey(for h: CommonHeader, type: UInt8, roomKey: [UInt8], cache: SubkeyCache?) -> [UInt8] {
    if let cache {
      return cache.getOrDerive(
        roomKey: roomKey, type: type, roomId: h.roomId, keyEpoch: h.keyEpoch,
        senderShortId: h.senderShortId, sessionId: h.sessionId)
    }
    return derivePacketSubkey(
      roomKey: roomKey, type: type, roomId: h.roomId, keyEpoch: h.keyEpoch,
      senderShortId: h.senderShortId, sessionId: h.sessionId)
  }

  /// Seals a VOICE or FLOOR packet into a v1 SECURE datagram (flags bit 0 set).
  public static func sealPacket(_ packet: ProtocolPacket, roomKey: [UInt8], subkeyCache: SubkeyCache? = nil) throws
    -> [UInt8]
  {
    if packet.header.flags & PacketFlags.reservedMask != 0 {
      throw ProtocolEncodeError("Reserved header.flags bits 1-7 must be 0 in v1")
    }
    var key = subkey(for: packet.header, type: packet.type, roomKey: roomKey, cache: subkeyCache)
    defer { key.zeroize() } // value copy: the cache keeps its own bytes

    switch packet {
    case .voice(let p):
      if p.payload.count > ProtocolConstants.maxSecureVoicePayloadBytes {
        throw ProtocolEncodeError("VOICE payload length \(p.payload.count) exceeds SECURE max")
      }
      var plainHeader = p
      plainHeader.header.flags = PacketFlags.none
      plainHeader.payload = []
      plainHeader.secure = false
      plainHeader.tag = nil
      var aad = try ProtocolCodec.encodeVoice(plainHeader)
      aad[3] = PacketFlags.secure
      writeU16BE(&aad, 30, UInt16(p.payload.count))
      switch Aead.seal(key: key, nonce: buildPacketNonce(p.seq), plaintext: p.payload, aad: aad) {
      case .success(let sealed): return aad + sealed
      case .failure(let r): throw ProtocolEncodeError("AEAD seal failed: \(r)")
      }
    case .floor(let p):
      var plain = p
      plain.header.flags = PacketFlags.none
      plain.secure = false
      plain.tag = nil
      var aad = try ProtocolCodec.encodeFloor(plain)
      aad[3] = PacketFlags.secure
      switch Aead.seal(key: key, nonce: buildPacketNonce(p.seq), plaintext: [], aad: aad) {
      case .success(let tag): return aad + tag
      case .failure(let r): throw ProtocolEncodeError("AEAD seal failed: \(r)")
      }
    }
  }

  /// Receiver pipeline: decode, plaintext gate, key lookup, AEAD open, then replay check
  /// (only after authentication). Never traps on untrusted input.
  public static func openPacket(_ bytes: [UInt8], keyring: RoomKeyring, options: OpenPacketOptions = OpenPacketOptions())
    -> Result<OpenedPacket, OpenPacketErrorReason>
  {
    let packet: ProtocolPacket
    switch ProtocolCodec.decode(bytes) {
    case .failure(let r): return .failure(OpenPacketErrorReason(r))
    case .success(let p): packet = p
    }
    let h = packet.header

    func replay() -> OpenPacketErrorReason? {
      guard let table = options.replayTable else { return nil }
      let w = table.getOrCreate(senderShortId: h.senderShortId, sessionId: h.sessionId, type: packet.type)
      if case .failure(let r) = w.accept(packet.seq) { return OpenPacketErrorReason(r) }
      return nil
    }

    if !packet.secure {
      if !options.allowPlaintext { return .failure(.PLAINTEXT_REJECTED) }
      if let r = replay() { return .failure(r) }
      return .success(OpenedPacket(packet: packet, secure: false))
    }

    guard var roomKey = keyring.getKey(roomId: h.roomId, keyEpoch: h.keyEpoch) else {
      return .failure(.UNKNOWN_KEY)
    }
    var key = subkey(for: h, type: packet.type, roomKey: roomKey, cache: options.subkeyCache)
    roomKey.zeroize()
    defer { key.zeroize() }

    switch packet {
    case .voice(var p):
      let aad = Array(bytes[0..<ProtocolConstants.voiceHeaderSize])
      let body = Array(bytes[ProtocolConstants.voiceHeaderSize...])
      guard case .success(let plain) = Aead.open(key: key, nonce: buildPacketNonce(p.seq), ciphertextWithTag: body, aad: aad)
      else { return .failure(.AUTH_FAILED) }
      if let r = replay() { return .failure(r) }
      p.payload = plain
      p.secure = true
      p.tag = nil
      return .success(OpenedPacket(packet: .voice(p), secure: true))
    case .floor(var p):
      let aad = Array(bytes[0..<ProtocolConstants.floorPacketSize])
      let tag = Array(bytes[ProtocolConstants.floorPacketSize...])
      guard case .success = Aead.open(key: key, nonce: buildPacketNonce(p.seq), ciphertextWithTag: tag, aad: aad)
      else { return .failure(.AUTH_FAILED) }
      if let r = replay() { return .failure(r) }
      p.secure = true
      p.tag = nil
      return .success(OpenedPacket(packet: .floor(p), secure: true))
    }
  }
}
