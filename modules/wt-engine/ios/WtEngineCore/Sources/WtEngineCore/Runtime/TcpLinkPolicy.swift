// Swift twin of engine/android/net/TcpLinkPolicy.kt: link caps, states and counters.
// Used from the engine queue only.

public enum TcpLinkState: Equatable, Sendable { case connecting, handshake, established }

public struct TcpStatsSnapshot: Equatable, Sendable {
  public var activeLinks = 0
  public var handshakeLinks = 0
  public var establishedLinks = 0
  public var acceptedTotal: Int64 = 0
  public var outboundTotal: Int64 = 0
  public var rejectedLinkCap: Int64 = 0
  public var rejectedHandshakeCap: Int64 = 0
  public var duplicateLinksClosed: Int64 = 0
  public var closedFatal: Int64 = 0
  public var closedTimeout: Int64 = 0
  public var framesAssembled: Int64 = 0
  public var messagesSent: Int64 = 0
  public var messagesReceived: Int64 = 0
  public init() {}
}

public enum LinkRole: String, Equatable, Sendable { case initiator, responder }

public struct TcpLinkSlot: Equatable, Sendable {
  public var linkId: String
  public var role: LinkRole
  public var state: TcpLinkState
  public var claimedPeerIdHex: String?
  public var authenticatedPeerIdHex: String?
}

public enum TcpAdmitResult: Equatable, Sendable {
  case admitted(TcpLinkSlot)
  case rejected(String)
}

public enum TcpEstablishResult: Equatable, Sendable {
  case ok
  case duplicate(existingLinkId: String)
  case invalid(String)
}

public final class TcpLinkPolicy {
  public static let reasonLinkCap = "LINK_CAP_REACHED"
  public static let reasonHandshakeCap = "HANDSHAKE_CAP_REACHED"
  public static let reasonHandshakeTimeout = "HANDSHAKE_TIMEOUT"
  public static let reasonDuplicateLink = "DUPLICATE_LINK"
  /// Older link of a peer, closed because that peer authenticated a newer one (ADR-027).
  public static let reasonReplacedByNewerLink = "REPLACED_BY_NEWER_LINK"
  public static let reasonInvalidPhase = "INVALID_PHASE"
  public static let reasonLinkNotFound = "LINK_NOT_FOUND"

  public let maxLinks: Int
  public let maxHandshakeLinks: Int
  public let handshakeTimeoutMs: Int64
  private var active: [String: TcpLinkSlot] = [:]
  private var nextId: Int64 = 1
  private var stats = TcpStatsSnapshot()

  public init(
    maxLinks: Int = FrameAssembler.maxTcpLinks, maxHandshakeLinks: Int = FrameAssembler.maxHandshakeLinks,
    handshakeTimeoutMs: Int64 = FrameAssembler.defaultHandshakeTimeoutMs
  ) {
    self.maxLinks = maxLinks
    self.maxHandshakeLinks = maxHandshakeLinks
    self.handshakeTimeoutMs = handshakeTimeoutMs
  }

  private var pendingCount: Int { active.values.filter { $0.state != .established }.count }

  public func admit(_ role: LinkRole, claimedPeerIdHex: String? = nil) -> TcpAdmitResult {
    if active.count >= maxLinks {
      stats.rejectedLinkCap += 1
      return .rejected(Self.reasonLinkCap)
    }
    if pendingCount >= maxHandshakeLinks {
      stats.rejectedHandshakeCap += 1
      return .rejected(Self.reasonHandshakeCap)
    }
    let slot = TcpLinkSlot(
      linkId: "tcp-\(nextId)", role: role, state: role == .responder ? .handshake : .connecting,
      claimedPeerIdHex: claimedPeerIdHex, authenticatedPeerIdHex: nil)
    nextId += 1
    active[slot.linkId] = slot
    if role == .responder { stats.acceptedTotal += 1 } else { stats.outboundTotal += 1 }
    return .admitted(slot)
  }

  public func markConnected(_ linkId: String) -> Bool {
    guard var s = active[linkId], s.state == .connecting else { return false }
    s.state = .handshake
    active[linkId] = s
    return true
  }

  /// At most one established link per authenticated peer: reports the older one instead.
  public func markEstablished(_ linkId: String, peerIdHex: String?) -> TcpEstablishResult {
    guard var s = active[linkId] else { return .invalid(Self.reasonLinkNotFound) }
    if s.state != .handshake { return .invalid(Self.reasonInvalidPhase) }
    let peer = peerIdHex ?? s.claimedPeerIdHex
    if let p = peer, let existing = establishedLink(forPeer: p), existing != linkId {
      stats.duplicateLinksClosed += 1
      return .duplicate(existingLinkId: existing)
    }
    s.state = .established
    s.authenticatedPeerIdHex = peer
    active[linkId] = s
    return .ok
  }

  public func slot(_ linkId: String) -> TcpLinkSlot? { active[linkId] }

  public func establishedLink(forPeer peerIdHex: String) -> String? {
    active.values.first { $0.state == .established && $0.authenticatedPeerIdHex == peerIdHex }?.linkId
  }

  public func recordFrames(_ n: Int) { stats.framesAssembled += Int64(max(0, n)) }
  public func recordMessageSent() { stats.messagesSent += 1 }
  public func recordMessageReceived() { stats.messagesReceived += 1 }

  public func remove(_ linkId: String, fatal: Bool = false, timeout: Bool = false) {
    guard active.removeValue(forKey: linkId) != nil else { return }
    if fatal { stats.closedFatal += 1 }
    if timeout { stats.closedTimeout += 1 }
  }

  public func snapshot() -> TcpStatsSnapshot {
    var s = stats
    s.activeLinks = active.count
    s.handshakeLinks = pendingCount
    s.establishedLinks = active.count - s.handshakeLinks
    return s
  }
}
