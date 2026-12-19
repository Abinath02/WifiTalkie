// Small pure helpers around the sockets: EventThrottler.kt, TickScheduler.kt, the name bookkeeping
// of NsdAdapter.kt, PrefsFloorSeqStore.kt, plus the DNS-SD TXT format that Android hides.
import Foundation

/// Minimum interval between bridge events (stats at most 2 per second).
public final class EventThrottler {
  private let minIntervalMs: Int64
  private var last: Int64?

  public init(minIntervalMs: Int64) { self.minIntervalMs = minIntervalMs }

  public func shouldEmit(_ nowMs: Int64) -> Bool {
    if let l = last, nowMs - l < minIntervalMs { return false }
    last = nowMs
    return true
  }

  public func reset() { last = nil }
}

/// Runs the core's floor timeouts. No timer exists while every room is IDLE (no wake-ups).
public final class TickScheduler {
  private let queue: EngineQueue
  private let clock: EngineClock
  private let nextDelay: (Int64) -> Int64?
  private let onTick: (Int64) -> Void
  private var timer: EngineTimer?
  private var cancelled = false
  public private(set) var wakeups: Int64 = 0

  public init(
    queue: EngineQueue, clock: EngineClock, nextDelay: @escaping (Int64) -> Int64?,
    onTick: @escaping (Int64) -> Void
  ) {
    self.queue = queue
    self.clock = clock
    self.nextDelay = nextDelay
    self.onTick = onTick
  }

  public func reschedule() {
    timer?.cancel()
    timer = nil
    guard !cancelled, let delay = nextDelay(clock.nowMs()) else { return }
    timer = queue.after(max(0, delay)) { [weak self] in
      guard let self, !self.cancelled else { return }
      self.wakeups += 1
      self.onTick(self.clock.nowMs())
      self.reschedule()
    }
  }

  public func cancel() {
    cancelled = true
    timer?.cancel()
    timer = nil
  }
}

/// DNS-SD TXT record bytes (RFC 6763): a list of length-prefixed "key=value" strings.
public enum TxtRecord {
  public static func encode(_ attributes: [(String, [UInt8])]) -> [UInt8] {
    var out: [UInt8] = []
    for (k, v) in attributes {
      let entry = Array(k.utf8) + [0x3D] + v
      precondition(entry.count <= DiscoveryCodec.maxTxtEntryBytes, "TXT entry too long")
      out.append(UInt8(entry.count))
      out.append(contentsOf: entry)
    }
    return out
  }

  /// nil when a length runs past the end. Empty strings and entries without a key are skipped.
  /// Invalid UTF-8 in a key becomes U+FFFD, which DiscoveryCodec refuses as an unknown key.
  public static func decode(_ bytes: [UInt8]) -> [(String, [UInt8]?)]? {
    var out: [(String, [UInt8]?)] = []
    var i = 0
    while i < bytes.count {
      let len = Int(bytes[i])
      i += 1
      if len > bytes.count - i { return nil }
      let entry = bytes[i..<(i + len)]
      i += len
      if entry.isEmpty { continue }
      guard let eq = entry.firstIndex(of: 0x3D) else {
        out.append((String(decoding: entry, as: UTF8.self), nil))
        continue
      }
      if eq == entry.startIndex { continue }
      out.append((String(decoding: entry[entry.startIndex..<eq], as: UTF8.self), Array(entry[(eq + 1)...])))
    }
    return out
  }
}

/// Which Bonjour instance belongs to which peer, so a lost service names the peer and a restarted
/// phone (new instance name, same peer) is noticed.
public final class PeerDirectory {
  private var peerByName: [String: String] = [:]
  private var nameByPeer: [String: String] = [:]

  public init() {}

  /// True when this peer was known under another instance name.
  public func resolved(name: String, peerIdHex: String) -> Bool {
    var changed = false
    if let prev = nameByPeer[peerIdHex], prev != name {
      changed = true
      peerByName.removeValue(forKey: prev)
    }
    if let other = peerByName[name], other != peerIdHex { nameByPeer.removeValue(forKey: other) }
    nameByPeer[peerIdHex] = name
    peerByName[name] = peerIdHex
    return changed
  }

  /// The peer that is gone, or nil when the name was unknown or already replaced.
  public func lost(name: String) -> String? {
    guard let peer = peerByName.removeValue(forKey: name), nameByPeer[peer] == name else { return nil }
    nameByPeer.removeValue(forKey: peer)
    return peer
  }

  public func clear() {
    peerByName.removeAll()
    nameByPeer.removeAll()
  }
}

/// Bonjour reports an instance once per network interface. It is lost only when the last
/// interface drops it.
public struct BrowseTracker {
  private var interfaces: [String: Set<UInt32>] = [:]
  public init() {}

  public mutating func added(_ name: String, interface: UInt32) {
    interfaces[name, default: []].insert(interface)
  }

  /// True when the instance is gone everywhere.
  public mutating func removed(_ name: String, interface: UInt32) -> Bool {
    guard var left = interfaces[name] else { return false }
    left.remove(interface)
    interfaces[name] = left.isEmpty ? nil : left
    return left.isEmpty
  }

  public mutating func clear() { interfaces.removeAll() }
}

public enum LanAddress {
  /// Picks the phone's LAN address: Wi-Fi (en0), else the personal hotspot bridge, else another
  /// Ethernet-like interface. Never mobile data (pdp_ip*), a VPN (utun*) or a link-local address.
  public static func pick(_ candidates: [(interface: String, ip: String)]) -> String? {
    var best: (rank: Int, ip: String)?
    for c in candidates {
      if c.ip.hasPrefix("127.") || c.ip.hasPrefix("169.254.") || c.ip == "0.0.0.0" { continue }
      let rank: Int
      if c.interface == "en0" {
        rank = 0
      } else if c.interface.hasPrefix("bridge") {
        rank = 1
      } else if c.interface.hasPrefix("en") {
        rank = 2
      } else {
        continue
      }
      if best == nil || rank < best!.rank { best = (rank, c.ip) }
    }
    return best?.ip
  }
}

/// Last sent floorSeq per (shortId, room), kept across engine restarts (ADR-037).
public final class SettingsFloorSeqStore: FloorSeqStore {
  private let settings: SettingsStore
  public init(_ settings: SettingsStore) { self.settings = settings }

  private func key(_ shortIdHex: String, _ roomId: UInt32) -> String { "wt.floorSeq.\(shortIdHex).\(roomId)" }

  public func load(shortIdHex: String, roomId: UInt32) -> UInt16? {
    settings.int(key(shortIdHex, roomId)).flatMap { UInt16(exactly: $0) }
  }

  public func save(shortIdHex: String, roomId: UInt32, floorSeq: UInt16) {
    settings.setInt(key(shortIdHex, roomId), Int64(floorSeq))
  }
}
