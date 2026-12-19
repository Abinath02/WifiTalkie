// Swift twin of engine/core/net/VoiceRxStats.kt.

public struct VoiceRxSenderStatsSnapshot: Equatable, Sendable {
  public var roomId: UInt32
  public var senderShortIdHex: String
  public var framesReceived: Int64
  public var seqGaps: Int64
  public var interArrivalMeanMs: Double
  public var interArrivalP95Ms: Double
  public var interArrivalMaxMs: Double
}

/// Per-(room, sender) delivered-voice stats: frames, u32 seq gaps inside a session, and
/// inter-arrival mean / p95 / max over a bounded ring.
public final class VoiceRxStatsTracker {
  public static let defaultMaxSamples = 2_048
  private static let maxReasonableSeqGap: UInt32 = 1_000

  private struct Key: Hashable, Comparable {
    let room: UInt32
    let sender: String
    static func < (a: Key, b: Key) -> Bool { (a.room, a.sender) < (b.room, b.sender) }
  }

  private struct Sender {
    var frames: Int64 = 0
    var gaps: Int64 = 0
    var hasBaseline = false
    var lastSession: UInt32 = 0
    var lastSeq: UInt32 = 0
    var lastArrival: Int64 = 0
    var ring: [Int64]
    var cursor = 0
    var count = 0
  }

  private let maxSamples: Int
  private var senders: [Key: Sender] = [:]

  public init(maxSamples: Int = defaultMaxSamples) {
    precondition(maxSamples > 0, "maxSamples must be positive")
    self.maxSamples = maxSamples
  }

  public func recordFrame(roomId: UInt32, senderShortIdHex: String, sessionId: UInt32, seq: UInt32, nowMs: Int64) {
    let k = Key(room: roomId, sender: senderShortIdHex)
    var s = senders[k] ?? Sender(ring: [Int64](repeating: 0, count: maxSamples))
    s.frames += 1
    if s.hasBaseline && s.lastSession == sessionId {
      let delta = seq &- s.lastSeq
      if delta >= 2 && delta <= Self.maxReasonableSeqGap { s.gaps += Int64(delta - 1) }
      s.ring[s.cursor] = max(0, nowMs - s.lastArrival)
      s.cursor = (s.cursor + 1) % s.ring.count
      if s.count < s.ring.count { s.count += 1 }
    }
    s.hasBaseline = true
    s.lastSession = sessionId
    s.lastSeq = seq
    s.lastArrival = nowMs
    senders[k] = s
  }

  public func snapshot() -> [VoiceRxSenderStatsSnapshot] {
    senders.keys.sorted().map { k in
      let s = senders[k]!
      var mean = 0.0
      var p95 = 0.0
      var mx = 0.0
      if s.count > 0 {
        let samples = Array(s.ring[0..<s.count]).sorted()
        mean = Double(samples.reduce(0, +)) / Double(s.count)
        let idx = min(max(Int((0.95 * Double(s.count)).rounded(.up)) - 1, 0), s.count - 1)
        p95 = Double(samples[idx])
        mx = Double(samples.last!)
      }
      return VoiceRxSenderStatsSnapshot(
        roomId: k.room, senderShortIdHex: k.sender, framesReceived: s.frames, seqGaps: s.gaps,
        interArrivalMeanMs: mean, interArrivalP95Ms: p95, interArrivalMaxMs: mx)
    }
  }

  public func clear() { senders.removeAll() }
}

public struct VoiceRxAccountingSnapshot: Equatable, Sendable {
  public var framesReceived: Int64
  public var framesForwarded: Int64
  public var dropsByReason: [String: Int64]
}

/// Receiver-side voice accounting so `sent - forwarded` is always explainable.
public final class VoiceRxAccountingTracker {
  private var received: Int64 = 0
  private var forwarded: Int64 = 0
  private var drops: [String: Int64] = [:]

  public init() {}

  public func recordAuthenticatedReceived() { received += 1 }
  public func recordForwarded() { forwarded += 1 }
  public func recordDrop(_ reason: String) { drops[reason, default: 0] += 1 }

  public func snapshot() -> VoiceRxAccountingSnapshot {
    VoiceRxAccountingSnapshot(framesReceived: received, framesForwarded: forwarded, dropsByReason: drops)
  }

  public func clear() {
    received = 0
    forwarded = 0
    drops.removeAll()
  }
}
