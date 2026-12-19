// The PTT cues as samples. iOS has no ToneGenerator, so the tones Android plays are computed here.
import Foundation

public enum CueTones {
  public static let sampleRateHz = 48_000
  private static let volume = 0.35
  private static let fadeMs = 4

  /// Mono samples at 48 kHz, -1...1.
  public static func samples(_ cue: FloorCue) -> [Float] {
    switch cue {
    case .TALK_PERMIT: return beep([400, 1_200], ms: 60)
    case .TALK_END: return beep([400, 1_200], ms: 120)
    case .BUSY, .FLOOR_LOST:
      let low = beep([300, 400, 500], ms: 100)
      return low + [Float](repeating: 0, count: sampleRateHz / 10) + low
    case .RX_OVER: return beep([400, 1_200], ms: 35)
    }
  }

  /// Two alternating tones for four seconds: a teammate's SOS, or "Are you OK?".
  public static let siren: [Float] = {
    let pair = beep([960], ms: 250, level: 0.9) + beep([1_280], ms: 250, level: 0.9)
    return (0..<8).flatMap { _ in pair }
  }()

  public static func haptic(_ cue: FloorCue) -> CueHaptic? {
    switch cue {
    case .TALK_PERMIT: return .permit
    case .BUSY: return .busy
    case .FLOOR_LOST: return .floorLost
    case .TALK_END, .RX_OVER: return nil
    }
  }

  /// Sine waves at equal level, faded in and out so the edges do not click.
  private static func beep(_ hz: [Double], ms: Int, level: Double = volume) -> [Float] {
    let n = sampleRateHz * ms / 1_000
    let fade = Double(sampleRateHz * fadeMs / 1_000)
    return (0..<n).map { i in
      let t = Double(i) / Double(sampleRateHz)
      let wave = hz.reduce(0) { $0 + sin(2 * Double.pi * $1 * t) } / Double(hz.count)
      let edge = min(1, Double(min(i, n - 1 - i)) / fade)
      return Float(wave * edge * level)
    }
  }
}
