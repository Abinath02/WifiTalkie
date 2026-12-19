// Swift twins of engine/core/audio Decimator3.kt, OpusConfig.kt, FloorCues.kt and
// ListenRoomFilter.kt. Pure; no Apple audio types.
import Foundation

/// 48 kHz -> 16 kHz low-pass decimator (Blackman-windowed sinc, 95 taps, 6.8 kHz cut-off).
/// Streaming; not thread-safe (one capture thread).
public final class Decimator3 {
  public static let factor = 3
  public static let defaultTaps = 95
  public static let defaultCutoffHz = 6_800.0

  public let taps: Int
  private var h: [Float]
  private var work: [Float] = []
  private var history: [Float]

  public init(taps: Int = defaultTaps, cutoffHz: Double = defaultCutoffHz, inputRateHz: Int = 48_000) {
    precondition(taps >= 3 && taps % 2 == 1, "taps must be odd and >= 3")
    self.taps = taps
    let fc = cutoffHz / Double(inputRateHz)
    let mid = Double(taps - 1) / 2.0
    var raw = [Double](repeating: 0, count: taps)
    var sum = 0.0
    for k in 0..<taps {
      let x = Double(k) - mid
      let sinc = x == 0 ? 2.0 * fc : sin(2.0 * Double.pi * fc * x) / (Double.pi * x)
      let w = 0.42 - 0.5 * cos(2.0 * Double.pi * Double(k) / Double(taps - 1))
        + 0.08 * cos(4.0 * Double.pi * Double(k) / Double(taps - 1))
      raw[k] = sinc * w
      sum += raw[k]
    }
    h = raw.map { Float($0 / sum) }
    history = [Float](repeating: 0, count: taps - 1)
  }

  /// Filters `inLen` samples (a multiple of 3) into `out`; returns inLen / 3.
  @discardableResult
  public func process(_ input: [Float], inLen: Int, out: inout [Float]) -> Int {
    precondition(inLen % Self.factor == 0, "inLen must be a multiple of 3")
    let n = inLen / Self.factor
    precondition(out.count >= n, "out too small")
    let hist = taps - 1
    if work.count < hist + inLen { work = [Float](repeating: 0, count: hist + inLen) }
    work.replaceSubrange(0..<hist, with: history)
    work.replaceSubrange(hist..<(hist + inLen), with: input[0..<inLen])
    for m in 0..<n {
      let newest = hist + m * Self.factor
      var acc: Float = 0
      for k in 0..<taps { acc += h[k] * work[newest - k] }
      out[m] = acc
    }
    history.replaceSubrange(0..<hist, with: work[inLen..<(inLen + hist)])
    return n
  }

  public func reset() {
    for i in history.indices { history[i] = 0 }
  }
}

public enum Pcm16 {
  /// Writes `n` float samples (PCM16 scale) as little-endian PCM16, clamped.
  public static func toBytes(_ src: [Float], n: Int, dst: inout [UInt8]) {
    for i in 0..<n {
      let v = src[i]
      // Java Math.round semantics (half rounds up), as the Kotlin twin.
      let s: Int32 = v >= 32767 ? 32767 : (v <= -32768 ? -32768 : Int32((v + 0.5).rounded(.down)))
      dst[2 * i] = UInt8(truncatingIfNeeded: s)
      dst[2 * i + 1] = UInt8(truncatingIfNeeded: s >> 8)
    }
  }

  public static func meanSquare(_ src: [Float], n: Int) -> Double {
    if n == 0 { return 0 }
    var acc = 0.0
    for i in 0..<n { acc += Double(src[i]) * Double(src[i]) }
    return acc / Double(n)
  }

  /// RMS level in dBFS for a mean square (PCM16 scale); -90 for silence.
  public static func dbfs(_ meanSquare: Double) -> Double {
    if meanSquare <= 0 { return -90 }
    return max(-90, 10 * log10(meanSquare / (32768.0 * 32768.0)))
  }
}

/// VOICE codec 1: Opus, 16 kHz input, mono, 20 ms frames.
public enum OpusConfig {
  public static let inputSampleRateHz = 16_000
  public static let channels = 1
  public static let frameMs = 20
  public static let samplesPerFrame16k = 320
  public static let pcmBytesPerFrame16k = 640
  public static let bitrateBps = 24_000
  public static let decodeSampleRateHz = 48_000
  public static let samplesPerFrame48k = 960
  public static let preSkipSamples48k = 312

  /// 19-byte RFC 7845 "OpusHead", mapping family 0 (AudioToolbox magic cookie).
  public static func opusHead(channels: Int = channels, preSkip: Int = preSkipSamples48k, inputSampleRate: Int = inputSampleRateHz) -> [UInt8] {
    precondition((1...2).contains(channels), "mapping family 0 supports 1 or 2 channels")
    precondition((0...0xFFFF).contains(preSkip), "preSkip must fit u16")
    var out = Array("OpusHead".utf8) + [UInt8](repeating: 0, count: 11)
    out[8] = 1
    out[9] = UInt8(channels)
    out[10] = UInt8(preSkip & 0xFF)
    out[11] = UInt8(preSkip >> 8)
    for k in 0..<4 { out[12 + k] = UInt8((inputSampleRate >> (8 * k)) & 0xFF) }
    return out
  }

  /// Peak level of PCM16 little-endian samples in dBFS (-90 for silence).
  public static func peakDbfs(_ pcm: [UInt8], offset: Int, length: Int) -> Double {
    var peak: Int32 = 0
    var i = offset
    let end = offset + (length & ~1)
    while i < end {
      let s = Int32(Int16(bitPattern: UInt16(pcm[i]) | (UInt16(pcm[i + 1]) << 8)))
      peak = max(peak, abs(s))
      i += 2
    }
    if peak == 0 { return -90 }
    return max(-90, 20 * log10(Double(peak) / 32768.0))
  }
}

public enum FloorCue: String, Equatable, Sendable {
  case TALK_PERMIT
  case TALK_END
  case BUSY
  case FLOOR_LOST
  case RX_OVER
}

/// Turns repeated floor events into cues on transitions only; strongest cue of a batch wins
/// (FLOOR_LOST > BUSY > others); BUSY is rate-limited per room. Engine thread only.
public final class FloorCueTracker {
  public static let statusTalking = "TALKING"
  public static let busyRepeatMs: Int64 = 800

  private let busyRepeatMs: Int64
  private var lastStatus: [UInt32: String] = [:]
  private var lastBusyAtMs: [UInt32: Int64] = [:]
  private var pending: FloorCue?

  public init(busyRepeatMs: Int64 = FloorCueTracker.busyRepeatMs) {
    self.busyRepeatMs = busyRepeatMs
  }

  /// Returns true if this made a cue pending (schedule one flush).
  public func offer(roomId: UInt32, status: String, eventKind: String, nowMs: Int64) -> Bool {
    guard let cue = onFloor(roomId: roomId, status: status, eventKind: eventKind, nowMs: nowMs) else { return false }
    let wasEmpty = pending == nil
    if pending == nil || rank(cue) >= rank(pending!) { pending = cue }
    return wasEmpty
  }

  public func flush() -> FloorCue? {
    defer { pending = nil }
    return pending
  }

  private func rank(_ c: FloorCue) -> Int {
    switch c {
    case .FLOOR_LOST: return 3
    case .BUSY: return 2
    default: return 1
    }
  }

  public func onFloor(roomId: UInt32, status: String, eventKind: String, nowMs: Int64) -> FloorCue? {
    let prev = lastStatus.updateValue(status, forKey: roomId)
    if eventKind == "busy" {
      if let last = lastBusyAtMs[roomId], nowMs - last < busyRepeatMs { return nil }
      lastBusyAtMs[roomId] = nowMs
      return .BUSY
    }
    if eventKind == "floor_lost" {
      return (prev == Self.statusTalking || status != Self.statusTalking) ? .FLOOR_LOST : nil
    }
    if prev == status { return nil }
    if status == Self.statusTalking { return .TALK_PERMIT }
    if prev == Self.statusTalking { return .TALK_END }
    return nil
  }

  public func reset() {
    lastStatus.removeAll()
    lastBusyAtMs.removeAll()
    pending = nil
  }
}

/// Which rooms this phone plays (ADR-038): nil hears all; a chosen room without a key also hears
/// all, so a stale choice never goes silent.
public enum ListenRoomFilter {
  public static func isHeard(listenRoomId: UInt32?, roomId: UInt32, listenRoomHasKey: Bool) -> Bool {
    listenRoomId == nil || listenRoomId == roomId || !listenRoomHasKey
  }
}
