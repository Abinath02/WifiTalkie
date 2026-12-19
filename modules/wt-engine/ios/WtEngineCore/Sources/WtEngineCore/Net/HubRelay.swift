// Swift twin of engine/core/net/HubRelay.kt: phone hub bridge, voice half (ADR-052).
// Tunnels sealed VOICE/FLOOR bytes unchanged as [0x10 hub channel][0x01 UDP op][packet], so keys,
// replay windows and floor arbitration stay end to end. Single-threaded (engine queue).

public final class HubRelay {
  public static let hubChannel: UInt8 = 0x10
  public static let opUdp: UInt8 = 0x01
  public static let floorLanRepeat = 3
  public static let maxHubLinks = 8

  public struct LinkStats: Equatable, Sendable {
    public var linkId: String
    public var udpIn: Int64
    public var udpOut: Int64
  }

  private let sendToLink: (String, [UInt8]) -> Bool
  private let relayToLan: ([UInt8], Int) -> Void
  private let ingest: ([UInt8], String) -> Void
  private var order: [String] = []
  private var counters: [String: (udpIn: Int64, udpOut: Int64)] = [:]

  public init(
    sendToLink: @escaping (String, [UInt8]) -> Bool,
    relayToLan: @escaping ([UInt8], Int) -> Void,
    ingest: @escaping ([UInt8], String) -> Void
  ) {
    self.sendToLink = sendToLink
    self.relayToLan = relayToLan
    self.ingest = ingest
  }

  /// Replaces the set of hub links (after hello). Counters of kept links survive.
  public func setHubLinks(_ linkIds: [String]) {
    var wanted: [String] = []
    for id in linkIds where !wanted.contains(id) && wanted.count < Self.maxHubLinks { wanted.append(id) }
    order.removeAll { !wanted.contains($0) }
    counters = counters.filter { wanted.contains($0.key) }
    for id in wanted where counters[id] == nil {
      order.append(id)
      counters[id] = (0, 0)
    }
  }

  public func removeLink(_ linkId: String) {
    order.removeAll { $0 == linkId }
    counters.removeValue(forKey: linkId)
  }

  public func isHubLink(_ linkId: String) -> Bool { counters[linkId] != nil }

  public func stats() -> [LinkStats] {
    order.map { LinkStats(linkId: $0, udpIn: counters[$0]!.udpIn, udpOut: counters[$0]!.udpOut) }
  }

  /// True when `message` was a tunnelled packet on a hub link (consumed; must not reach JS).
  public func onLinkMessage(_ linkId: String, _ message: [UInt8]) -> Bool {
    if message.count < 3 || message[0] != Self.hubChannel || message[1] != Self.opUdp { return false }
    guard counters[linkId] != nil else { return false }
    counters[linkId]!.udpIn += 1
    ingest(Array(message[2...]), linkId)
    return true
  }

  /// The engine's packet tap (EngineCore.packetTap).
  public func onPacket(_ bytes: [UInt8], _ type: UInt8, _ source: String?) {
    if let src = source, src != EngineCore.sourceLan {
      guard counters[src] != nil else { return } // link went away while the packet was queued
      relayToLan(bytes, type == PacketType.floor ? Self.floorLanRepeat : 1)
    }
    if order.isEmpty { return }
    let message = [Self.hubChannel, Self.opUdp] + bytes
    for id in order where id != source {
      if sendToLink(id, message) { counters[id]!.udpOut += 1 }
    }
  }
}
