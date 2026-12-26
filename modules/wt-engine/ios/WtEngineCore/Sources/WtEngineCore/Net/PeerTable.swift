// Swift twin of engine/core/net/PeerTable.kt. Not thread-safe: used from the engine queue only.
import Foundation

public struct PeerEntry: Equatable, Sendable {
  public var peerIdHex: String
  public var shortIdHex: String
  public var ip: String
  public var udpPort: Int
  public var tcpPort: Int
  public var lastSeenMs: Int64
  public var authenticated: Bool
  public var shortIdCollision: Bool
  public var nsdPresent: Bool = false
  public var linkOpen: Bool = false
}

public enum PeerUpsertResult: Equatable, Sendable {
  case added(PeerEntry, evictedPeerIdHex: String?)
  case updated(PeerEntry, addressChanged: Bool)
  case ignoredForeignTeam
  case ignoredLocalPeer
  case ignoredInvalidAddress
  case rejectedTableFull
}

/// Bounded per-team peer table keyed by full peerId hex: ignores foreign teams and itself, flags
/// shortId collisions, expires after the TTL (unless NSD-present or link-open), evicts the least
/// recently seen unauthenticated peer when full. Addresses change only via discovery. A peer can
/// connect before discovery finds it: its marks wait here until it is added.
public final class PeerTable {
  public static let maxPeers = 64
  public static let defaultPeerTtlMs: Int64 = 30_000

  public let localTeamTagHex: String
  private let localPeerIdHex: String?
  public let peerTtlMs: Int64
  public let maxPeers: Int
  private var peers: [String: PeerEntry] = [:]
  /// Marks of peers that are not in the table yet.
  private var earlyAuthenticated: Set<String> = []
  private var earlyLinkOpen: Set<String> = []
  public private(set) var addressMismatches: Int64 = 0
  public private(set) var shortIdCollisionEvents: Int64 = 0

  public init(localTeamTagHex: String, localPeerIdHex: String? = nil, peerTtlMs: Int64 = defaultPeerTtlMs, maxPeers: Int = maxPeers) {
    precondition(DiscoveryCodec.isLowercaseHex(localTeamTagHex, DiscoveryCodec.teamTagHexLen), "localTeamTagHex must be 16 lowercase hex")
    if let id = localPeerIdHex {
      precondition(DiscoveryCodec.isLowercaseHex(id, DiscoveryCodec.peerIdHexLen), "localPeerIdHex must be 64 lowercase hex")
    }
    precondition(peerTtlMs > 0 && maxPeers > 0, "ttl and cap must be positive")
    self.localTeamTagHex = localTeamTagHex
    self.localPeerIdHex = localPeerIdHex
    self.peerTtlMs = peerTtlMs
    self.maxPeers = maxPeers
  }

  public var count: Int { peers.count }
  public func get(_ peerIdHex: String) -> PeerEntry? { peers[peerIdHex] }
  public func snapshot() -> [PeerEntry] { peers.values.sorted { $0.peerIdHex < $1.peerIdHex } }

  public func isAlive(_ e: PeerEntry, nowMs: Int64) -> Bool {
    e.nsdPresent || e.linkOpen || nowMs - e.lastSeenMs < peerTtlMs
  }

  public func livePeers(nowMs: Int64) -> [PeerEntry] {
    snapshot().filter { isAlive($0, nowMs: nowMs) }
  }

  public func findByShortId(_ shortIdHex: String) -> [PeerEntry] {
    snapshot().filter { $0.shortIdHex == shortIdHex }
  }

  public func upsertDiscovered(_ r: DiscoveryRecord, ip: String, nowMs: Int64, nsdPresent: Bool = false) -> PeerUpsertResult {
    if r.teamTagHex != localTeamTagHex { return .ignoredForeignTeam }
    if let local = localPeerIdHex, r.peerIdHex == local { return .ignoredLocalPeer }
    if ip.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !(1...65535).contains(r.udpPort) || !(1...65535).contains(r.tcpPort) {
      return .ignoredInvalidAddress
    }

    if var existing = peers[r.peerIdHex] {
      let changed = existing.ip != ip || existing.udpPort != r.udpPort || existing.tcpPort != r.tcpPort
      existing.ip = ip
      existing.udpPort = r.udpPort
      existing.tcpPort = r.tcpPort
      existing.lastSeenMs = nowMs
      existing.nsdPresent = nsdPresent || existing.nsdPresent
      peers[r.peerIdHex] = existing
      return .updated(existing, addressChanged: changed)
    }

    var evicted: String?
    if peers.count >= maxPeers { _ = pruneExpired(nowMs: nowMs) }
    if peers.count >= maxPeers {
      let candidate = peers.values.filter { !$0.authenticated }.min {
        ($0.lastSeenMs, $0.peerIdHex) < ($1.lastSeenMs, $1.peerIdHex)
      }
      guard let c = candidate else { return .rejectedTableFull }
      evicted = c.peerIdHex
      peers.removeValue(forKey: c.peerIdHex)
      recomputeCollision(c.shortIdHex)
    }

    let sid = r.shortIdHex
    let collides = peers.values.contains { $0.shortIdHex == sid }
    if collides { shortIdCollisionEvents += 1 }
    peers[r.peerIdHex] = PeerEntry(
      peerIdHex: r.peerIdHex, shortIdHex: sid, ip: ip, udpPort: r.udpPort, tcpPort: r.tcpPort,
      lastSeenMs: nowMs, authenticated: earlyAuthenticated.remove(r.peerIdHex) != nil, shortIdCollision: collides,
      nsdPresent: nsdPresent, linkOpen: earlyLinkOpen.remove(r.peerIdHex) != nil)
    if collides { recomputeCollision(sid) }
    return .added(peers[r.peerIdHex]!, evictedPeerIdHex: evicted)
  }

  /// False when discovery has not found the peer yet; the mark is kept for then.
  @discardableResult
  public func markAuthenticated(_ peerIdHex: String, _ authenticated: Bool = true) -> Bool {
    guard var e = peers[peerIdHex] else {
      keepEarly(&earlyAuthenticated, peerIdHex, authenticated)
      return false
    }
    e.authenticated = authenticated
    peers[peerIdHex] = e
    return true
  }

  public func markNsdLost(_ peerIdHex: String, nowMs: Int64) -> Bool {
    guard var e = peers[peerIdHex], e.nsdPresent else { return false }
    e.nsdPresent = false
    e.lastSeenMs = nowMs
    peers[peerIdHex] = e
    return true
  }

  public func markLinkOpen(_ peerIdHex: String, open: Bool, nowMs: Int64, clearNsdOnClose: Bool = false) -> Bool {
    guard var e = peers[peerIdHex] else {
      keepEarly(&earlyLinkOpen, peerIdHex, open)
      return false
    }
    let nextNsd = (!open && clearNsdOnClose) ? false : e.nsdPresent
    let changed = e.linkOpen != open || e.nsdPresent != nextNsd
    e.linkOpen = open
    e.nsdPresent = nextNsd
    e.lastSeenMs = nowMs
    peers[peerIdHex] = e
    return changed
  }

  /// Drops every cached address after a Wi-Fi change so peers re-resolve.
  public func onNetworkChanged() -> [PeerEntry] {
    let dropped = Array(peers.values)
    clear() // every link was closed before this
    return dropped
  }

  @discardableResult
  public func remove(_ peerIdHex: String) -> PeerEntry? {
    guard let r = peers.removeValue(forKey: peerIdHex) else { return nil }
    recomputeCollision(r.shortIdHex)
    return r
  }

  public func pruneExpired(nowMs: Int64) -> [PeerEntry] {
    let expired = peers.values.filter { !isAlive($0, nowMs: nowMs) }
    for e in expired { peers.removeValue(forKey: e.peerIdHex) }
    for sid in Set(expired.map(\.shortIdHex)) { recomputeCollision(sid) }
    return expired.sorted { $0.peerIdHex < $1.peerIdHex }
  }

  /// Counts a mismatch when an authenticated datagram's source is not a live discovered address
  /// for its shortId; refreshes lastSeen on a match. Never changes addresses (ADR-024).
  @discardableResult
  public func verifySourceAddress(shortIdHex: String, srcIp: String, srcPort: Int, nowMs: Int64) -> Bool {
    let matching = peers.values.filter {
      $0.shortIdHex == shortIdHex && isAlive($0, nowMs: nowMs) && $0.ip == srcIp && $0.udpPort == srcPort
    }
    if matching.isEmpty {
      addressMismatches += 1
      return false
    }
    for var e in matching where nowMs > e.lastSeenMs {
      e.lastSeenMs = nowMs
      peers[e.peerIdHex] = e
    }
    return true
  }

  public func clear() {
    peers.removeAll()
    earlyAuthenticated.removeAll()
    earlyLinkOpen.removeAll()
  }

  private func keepEarly(_ marks: inout Set<String>, _ peerIdHex: String, _ on: Bool) {
    if !on { marks.remove(peerIdHex) } else if marks.count < maxPeers { marks.insert(peerIdHex) }
  }

  private func recomputeCollision(_ sid: String) {
    let matching = peers.values.filter { $0.shortIdHex == sid }
    let collides = matching.count > 1
    for var p in matching where p.shortIdCollision != collides {
      p.shortIdCollision = collides
      peers[p.peerIdHex] = p
    }
  }
}
