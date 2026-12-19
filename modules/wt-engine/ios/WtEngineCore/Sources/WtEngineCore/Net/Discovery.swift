// Swift twin of engine/core/net/DiscoveryRecord.kt (DNS-SD TXT record for _wifitalkie._tcp).

public enum DiscoveryDecodeErrorReason: String, Error, Equatable, Sendable {
  case TXT_TOO_LARGE
  case DUPLICATE_KEY
  case UNKNOWN_KEY
  case MISSING_KEY
  case BAD_VALUE
  case UNSUPPORTED_VERSION
  case INVALID_PEER_ID
  case INVALID_PORT
  case INVALID_TEAM_TAG
}

public struct DiscoveryRecord: Equatable, Sendable {
  public var version: Int
  public var peerIdHex: String
  public var udpPort: Int
  public var tcpPort: Int
  public var teamTagHex: String

  public init(version: Int = DiscoveryCodec.protocolVersion, peerIdHex: String, udpPort: Int, tcpPort: Int, teamTagHex: String) {
    self.version = version
    self.peerIdHex = peerIdHex
    self.udpPort = udpPort
    self.tcpPort = tcpPort
    self.teamTagHex = teamTagHex
  }

  public var shortIdHex: String { String(peerIdHex.prefix(16)) }
}

public enum DiscoveryCodec {
  public static let serviceType = "_wifitalkie._tcp"
  public static let protocolVersion = 1
  public static let instancePrefix = "wt-"
  public static let instanceRandomBytes = 3
  public static let peerIdBytes = 32
  public static let peerIdHexLen = 64
  public static let teamIdBytes = 32
  public static let teamTagBytes = 8
  public static let teamTagHexLen = 16
  public static let maxTxtRecordBytes = 1_300
  public static let maxTxtEntryBytes = 255

  public static let keyVersion = "v"
  public static let keyPeerId = "pid"
  public static let keyUdpPort = "udp"
  public static let keyTcpPort = "tcp"
  public static let keyTeamTag = "tag"
  private static let requiredKeys: Set<String> = [keyVersion, keyPeerId, keyUdpPort, keyTcpPort, keyTeamTag]
  private static let discDomain: [UInt8] = Array("WT1/disc".utf8)

  /// SHA-256("WT1/disc" || teamId)[0..<8].
  public static func computeTeamTag(_ teamId: [UInt8]) -> [UInt8] {
    precondition(teamId.count == teamIdBytes, "teamId must be 32 bytes")
    return Array(Hkdf.sha256(discDomain + teamId).prefix(teamTagBytes))
  }

  public static func computeTeamTagHex(_ teamId: [UInt8]) -> String {
    ProtocolHelpers.bytesToHex(computeTeamTag(teamId))
  }

  /// "wt-" + 6 lowercase hex chars.
  public static func generateInstanceName(_ random: EngineRandom) -> String {
    let b = random.bytes(instanceRandomBytes)
    precondition(b.count == instanceRandomBytes, "EngineRandom returned the wrong length")
    return instancePrefix + ProtocolHelpers.bytesToHex(b)
  }

  public static func build(peerId: [UInt8], teamId: [UInt8], udpPort: Int, tcpPort: Int) -> DiscoveryRecord {
    precondition(peerId.count == peerIdBytes, "peerId must be 32 bytes")
    precondition((1...65535).contains(udpPort) && (1...65535).contains(tcpPort), "port out of range")
    return DiscoveryRecord(
      peerIdHex: ProtocolHelpers.bytesToHex(peerId), udpPort: udpPort, tcpPort: tcpPort,
      teamTagHex: computeTeamTagHex(teamId))
  }

  /// TXT attributes in the fixed order v, pid, udp, tcp, tag.
  public static func encode(_ r: DiscoveryRecord) -> [(String, [UInt8])] {
    precondition(r.version == protocolVersion, "Unsupported discovery version")
    precondition(isLowercaseHex(r.peerIdHex, peerIdHexLen), "Invalid peerIdHex")
    precondition(isLowercaseHex(r.teamTagHex, teamTagHexLen), "Invalid teamTagHex")
    precondition((1...65535).contains(r.udpPort) && (1...65535).contains(r.tcpPort), "Invalid port")
    let out: [(String, [UInt8])] = [
      (keyVersion, Array(String(r.version).utf8)),
      (keyPeerId, Array(r.peerIdHex.utf8)),
      (keyUdpPort, Array(String(r.udpPort).utf8)),
      (keyTcpPort, Array(String(r.tcpPort).utf8)),
      (keyTeamTag, Array(r.teamTagHex.utf8)),
    ]
    let size = out.reduce(0) { $0 + 1 + $1.0.utf8.count + 1 + $1.1.count }
    precondition(size <= maxTxtRecordBytes, "Encoded TXT record too large")
    return out
  }

  /// Validates a DNS-SD TXT attribute list (a nil value is a key without "="). Never traps.
  public static func decode(_ attributes: [(String, [UInt8]?)]) -> Result<DiscoveryRecord, DiscoveryDecodeErrorReason> {
    var total = 0
    for (k, v) in attributes {
      let entry = v == nil ? k.utf8.count : k.utf8.count + 1 + v!.count
      if entry > maxTxtEntryBytes { return .failure(.TXT_TOO_LARGE) }
      total += 1 + entry
      if total > maxTxtRecordBytes { return .failure(.TXT_TOO_LARGE) }
    }
    var seen = Set<String>()
    var values: [String: [UInt8]] = [:]
    for (k, v) in attributes {
      let lower = k.lowercased()
      if !seen.insert(lower).inserted { return .failure(.DUPLICATE_KEY) }
      if k != lower || !requiredKeys.contains(k) { return .failure(.UNKNOWN_KEY) }
      guard let v, !v.isEmpty else { return .failure(.BAD_VALUE) }
      values[k] = v
    }
    if values.count != requiredKeys.count { return .failure(.MISSING_KEY) }

    guard let version = strictAscii(values[keyVersion]!), version == String(protocolVersion) else {
      return .failure(.UNSUPPORTED_VERSION)
    }
    guard let pid = strictAscii(values[keyPeerId]!), isLowercaseHex(pid, peerIdHexLen) else {
      return .failure(.INVALID_PEER_ID)
    }
    guard let udp = strictPort(values[keyUdpPort]!), let tcp = strictPort(values[keyTcpPort]!) else {
      return .failure(.INVALID_PORT)
    }
    guard let tag = strictAscii(values[keyTeamTag]!), isLowercaseHex(tag, teamTagHexLen) else {
      return .failure(.INVALID_TEAM_TAG)
    }
    return .success(DiscoveryRecord(peerIdHex: pid, udpPort: udp, tcpPort: tcp, teamTagHex: tag))
  }

  private static func strictAscii(_ b: [UInt8]) -> String? {
    for c in b where c < 0x20 || c > 0x7E { return nil }
    return String(decoding: b, as: UTF8.self)
  }

  private static func strictPort(_ b: [UInt8]) -> Int? {
    if b.isEmpty || b.count > 5 || b[0] == 0x30 { return nil }
    var acc = 0
    for c in b {
      if c < 0x30 || c > 0x39 { return nil }
      acc = acc * 10 + Int(c - 0x30)
    }
    return (1...65535).contains(acc) ? acc : nil
  }

  static func isLowercaseHex(_ s: String, _ len: Int) -> Bool {
    let u = Array(s.utf8)
    if u.count != len { return false }
    return u.allSatisfy { (0x30...0x39).contains($0) || (0x61...0x66).contains($0) }
  }
}
