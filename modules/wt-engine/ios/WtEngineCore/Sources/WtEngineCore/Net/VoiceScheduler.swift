// Swift twin of engine/core/net/VoiceScheduler.kt.

public struct VoiceScheduleStep: Equatable, Sendable {
  public var frameIndex: Int64
  public var dueMs: Int64
  public var skippedLate: Int64
  public var nextDueMs: Int64
  public var nextDelayMs: Int64
}

/// Absolute-deadline frame scheduler: frame n is due at start + n * period, so handler overhead
/// never drifts. A wake-up later than maxLatePeriods periods skips the missed frames (no burst).
public final class AbsoluteVoiceScheduler {
  public static let defaultPeriodMs: Int64 = 20
  public static let defaultMaxLatePeriods = 2

  public let startMs: Int64
  public let periodMs: Int64
  public let maxLatePeriods: Int
  public private(set) var nextFrameIndex: Int64 = 0
  public private(set) var totalSkippedLate: Int64 = 0

  public init(startMs: Int64, periodMs: Int64 = defaultPeriodMs, maxLatePeriods: Int = defaultMaxLatePeriods) {
    precondition(periodMs > 0, "periodMs must be positive")
    precondition(maxLatePeriods >= 0, "maxLatePeriods must be non-negative")
    self.startMs = startMs
    self.periodMs = periodMs
    self.maxLatePeriods = maxLatePeriods
  }

  public func onTick(nowMs: Int64) -> VoiceScheduleStep {
    let due = startMs + nextFrameIndex * periodMs
    let lateness = nowMs - due
    let skipped = lateness > Int64(maxLatePeriods) * periodMs ? lateness / periodMs : 0
    let index = nextFrameIndex + skipped
    totalSkippedLate += skipped
    nextFrameIndex = index + 1
    let nextDue = startMs + nextFrameIndex * periodMs
    return VoiceScheduleStep(
      frameIndex: index, dueMs: startMs + index * periodMs, skippedLate: skipped,
      nextDueMs: nextDue, nextDelayMs: max(0, nextDue - nowMs))
  }
}

public struct VoiceTxStatsSnapshot: Equatable, Sendable {
  public var framesSent: Int64
  public var intervalMeanMs: Double
  public var intervalP95Ms: Double
  public var intervalMaxMs: Double
  public var lateCount: Int64
}

/// Sender-side synthetic voice timing over a bounded ring of recent send intervals.
public final class VoiceTxStatsTracker {
  public static let defaultMaxSamples = 2_048

  private var framesSent: Int64 = 0
  private var lateCount: Int64 = 0
  private var hasBaseline = false
  private var lastSendMs: Int64 = 0
  private var ring: [Int64]
  private var cursor = 0
  private var count = 0

  public init(maxSamples: Int = defaultMaxSamples) {
    precondition(maxSamples > 0, "maxSamples must be positive")
    ring = [Int64](repeating: 0, count: maxSamples)
  }

  public func startNewBurst() { hasBaseline = false }

  public func recordSend(nowMs: Int64, skippedLate: Int64) {
    framesSent += 1
    if skippedLate > 0 { lateCount += skippedLate }
    if hasBaseline {
      ring[cursor] = max(0, nowMs - lastSendMs)
      cursor = (cursor + 1) % ring.count
      if count < ring.count { count += 1 }
    }
    hasBaseline = true
    lastSendMs = nowMs
  }

  public func snapshot() -> VoiceTxStatsSnapshot {
    if count == 0 {
      return VoiceTxStatsSnapshot(framesSent: framesSent, intervalMeanMs: 0, intervalP95Ms: 0, intervalMaxMs: 0, lateCount: lateCount)
    }
    let s = Array(ring[0..<count]).sorted()
    let idx = min(max(Int((0.95 * Double(count)).rounded(.up)) - 1, 0), count - 1)
    return VoiceTxStatsSnapshot(
      framesSent: framesSent, intervalMeanMs: Double(s.reduce(0, +)) / Double(count),
      intervalP95Ms: Double(s[idx]), intervalMaxMs: Double(s.last!), lateCount: lateCount)
  }

  public func clear() {
    framesSent = 0
    lateCount = 0
    hasBaseline = false
    lastSendMs = 0
    cursor = 0
    count = 0
  }
}
