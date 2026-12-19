// Swift twin of engine/core/audio/VoiceJitterBuffer.kt (fixed-target playout for one burst).
import Foundation

public enum JitterPop: Equatable, Sendable {
  /// (Re)buffering: play silence, nothing to conceal.
  case waiting
  /// The frame due now.
  case frame(seq: UInt32, payload: [UInt8])
  /// The due frame is missing (lost or late): conceal one frame.
  case missing(seq: UInt32)
}

public struct JitterStatsSnapshot: Equatable, Sendable {
  public var received: Int64
  public var played: Int64
  public var concealed: Int64
  public var lateDropped: Int64
  public var duplicateDropped: Int64
  public var overflowDropped: Int64
  public var rebuffers: Int64
  public var trimmed: Int64
  public var depth: Int
  public var targetFrames: Int
}

/// Thread-safe. Starts playout once `targetFrames` are buffered; drops late and duplicate
/// frames; conceals gaps; re-buffers after `maxConsecutiveMissing` empty ticks; trims one frame
/// per tick above `catchUpAboveFrames` (smallest of the next 4, i.e. likely silence); skips long
/// gaps; keeps at most `maxFrames`. The u32 wire seq is unwrapped across the 2^32 wrap.
public final class VoiceJitterBuffer: @unchecked Sendable {
  public static let defaultTargetFrames = 4
  public static let defaultCatchUpAboveFrames = 8
  public static let defaultMaxFrames = 25
  public static let defaultMaxConsecutiveMissing = 5
  private static let trimWindow = 4
  private static let hardTrimExtra = 4
  private static let u32: Int64 = 0x1_0000_0000
  private static let half: Int64 = 0x8000_0000

  public let targetFrames: Int
  public let maxFrames: Int
  public let maxConsecutiveMissing: Int
  public let catchUpAboveFrames: Int

  private let lock = NSLock()
  /// Buffered frames sorted by unwrapped seq (at most maxFrames + 1 entries).
  private var frames: [(seq: Int64, payload: [UInt8])] = []
  private var skipped = Set<Int64>()
  private var hasReference = false
  private var highest: Int64 = 0
  private var started = false
  private var nextSeq: Int64 = 0
  private var missingRun = 0

  private var received: Int64 = 0
  private var played: Int64 = 0
  private var concealed: Int64 = 0
  private var lateDropped: Int64 = 0
  private var duplicateDropped: Int64 = 0
  private var overflowDropped: Int64 = 0
  private var rebuffers: Int64 = 0
  private var trimmed: Int64 = 0

  public init(
    targetFrames: Int = defaultTargetFrames, maxFrames: Int = defaultMaxFrames,
    maxConsecutiveMissing: Int = defaultMaxConsecutiveMissing, catchUpAboveFrames: Int? = nil
  ) {
    let catchUp = catchUpAboveFrames ?? min(Self.defaultCatchUpAboveFrames, maxFrames)
    precondition(targetFrames >= 1, "targetFrames must be >= 1")
    precondition(maxFrames >= targetFrames, "maxFrames must be >= targetFrames")
    precondition(maxConsecutiveMissing >= 1, "maxConsecutiveMissing must be >= 1")
    precondition(catchUp >= targetFrames && catchUp <= maxFrames, "catchUpAboveFrames must be in targetFrames...maxFrames")
    self.targetFrames = targetFrames
    self.maxFrames = maxFrames
    self.maxConsecutiveMissing = maxConsecutiveMissing
    self.catchUpAboveFrames = catchUp
  }

  /// New talk burst: drops frames and the seq reference, keeps counters.
  public func reset() {
    lock.lock()
    defer { lock.unlock() }
    frames.removeAll()
    skipped.removeAll()
    hasReference = false
    started = false
    missingRun = 0
  }

  public func clearStats() {
    lock.lock()
    defer { lock.unlock() }
    received = 0
    played = 0
    concealed = 0
    lateDropped = 0
    duplicateDropped = 0
    overflowDropped = 0
    rebuffers = 0
    trimmed = 0
  }

  private func index(of seq: Int64) -> Int? {
    var lo = 0
    var hi = frames.count
    while lo < hi {
      let mid = (lo + hi) / 2
      if frames[mid].seq < seq { lo = mid + 1 } else { hi = mid }
    }
    return lo < frames.count && frames[lo].seq == seq ? lo : nil
  }

  private func insert(_ seq: Int64, _ payload: [UInt8]) {
    var lo = 0
    var hi = frames.count
    while lo < hi {
      let mid = (lo + hi) / 2
      if frames[mid].seq < seq { lo = mid + 1 } else { hi = mid }
    }
    frames.insert((seq, payload), at: lo)
  }

  private func remove(_ seq: Int64) -> [UInt8]? {
    guard let i = index(of: seq) else { return nil }
    return frames.remove(at: i).payload
  }

  public func push(seq: UInt32, payload: [UInt8]) {
    lock.lock()
    defer { lock.unlock() }
    let u = unwrap(Int64(seq))
    if started && u < nextSeq {
      lateDropped += 1
      return
    }
    if index(of: u) != nil || skipped.contains(u) {
      duplicateDropped += 1
      return
    }
    insert(u, payload)
    received += 1
    while frames.count > maxFrames {
      let oldest = frames.removeFirst()
      overflowDropped += 1
      if started && nextSeq <= oldest.seq { nextSeq = oldest.seq + 1 }
    }
  }

  public func pop() -> JitterPop {
    lock.lock()
    defer { lock.unlock() }
    if !started {
      if frames.count < targetFrames { return .waiting }
      started = true
      nextSeq = frames[0].seq
      missingRun = 0
      skipped = skipped.filter { $0 >= nextSeq }
    }
    skipTrimmedSlots()
    if frames.count > catchUpAboveFrames {
      trimOne()
      skipTrimmedSlots()
    }
    if let due = remove(nextSeq) {
      let seq = nextSeq
      nextSeq += 1
      missingRun = 0
      played += 1
      return .frame(seq: UInt32(truncatingIfNeeded: seq), payload: due)
    }
    if frames.isEmpty {
      // Stall: silence, but keep the slot so delayed frames are not "late".
      missingRun += 1
      if missingRun > maxConsecutiveMissing {
        started = false
        missingRun = 0
        rebuffers += 1
        return .waiting
      }
      concealed += 1
      return .missing(seq: UInt32(truncatingIfNeeded: nextSeq))
    }
    let first = frames[0].seq
    if first - nextSeq > Int64(maxConsecutiveMissing) {
      // Long gap: jump ahead instead of concealing many frames.
      let f = frames.removeFirst()
      nextSeq = first + 1
      missingRun = 0
      played += 1
      return .frame(seq: UInt32(truncatingIfNeeded: first), payload: f.payload)
    }
    let seq = nextSeq
    nextSeq += 1
    concealed += 1
    return .missing(seq: UInt32(truncatingIfNeeded: seq))
  }

  private func skipTrimmedSlots() {
    while skipped.remove(nextSeq) != nil { nextSeq += 1 }
  }

  private func trimOne() {
    var victim = frames[0].seq
    if frames.count <= catchUpAboveFrames + Self.hardTrimExtra {
      var best = Int.max
      for f in frames.prefix(Self.trimWindow) where f.payload.count < best {
        best = f.payload.count
        victim = f.seq
      }
    }
    _ = remove(victim)
    trimmed += 1
    if victim <= nextSeq {
      nextSeq = victim + 1
    } else {
      skipped.insert(victim)
    }
  }

  /// End of burst: start playout even with fewer than `targetFrames` buffered.
  public func startNow() {
    lock.lock()
    defer { lock.unlock() }
    if !started && !frames.isEmpty {
      started = true
      nextSeq = frames[0].seq
      missingRun = 0
    }
  }

  public var depth: Int {
    lock.lock()
    defer { lock.unlock() }
    return frames.count
  }

  public func snapshot() -> JitterStatsSnapshot {
    lock.lock()
    defer { lock.unlock() }
    return JitterStatsSnapshot(
      received: received, played: played, concealed: concealed, lateDropped: lateDropped,
      duplicateDropped: duplicateDropped, overflowDropped: overflowDropped, rebuffers: rebuffers,
      trimmed: trimmed, depth: frames.count, targetFrames: targetFrames)
  }

  private func unwrap(_ seq32: Int64) -> Int64 {
    if !hasReference {
      hasReference = true
      highest = seq32
      return seq32
    }
    var v = (highest & ~0xFFFF_FFFF) | seq32
    if v - highest > Self.half {
      v -= Self.u32
    } else if highest - v > Self.half {
      v += Self.u32
    }
    if v > highest { highest = v }
    return v
  }
}
