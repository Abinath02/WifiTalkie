// Swift twin of engine/core/audio/VoiceGate.kt (ADR-047): VAD hysteresis, TX gate, VOX.

/// Speech on after `attackFrames` frames at >= openProb; off at the first frame < closeProb.
public final class VadHysteresis {
  public let openProb: Float
  public let closeProb: Float
  public let attackFrames: Int
  public private(set) var speech = false
  private var above = 0

  public init(openProb: Float = 0.6, closeProb: Float = 0.3, attackFrames: Int = 2) {
    self.openProb = openProb
    self.closeProb = closeProb
    self.attackFrames = attackFrames
  }

  @discardableResult
  public func update(_ prob: Float) -> Bool {
    above = prob >= openProb ? above + 1 : 0
    if !speech && above >= attackFrames {
      speech = true
    } else if speech && prob < closeProb {
      speech = false
    }
    return speech
  }

  public func reset() {
    speech = false
    above = 0
  }
}

/// Decides which encoded packets go on the air: keeps a pre-roll outside a burst (VOX), and
/// with `trim` on stops sending after `hangoverFrames` of silence, keeping a short pre-roll so
/// the next word is not clipped.
public final class TxGate {
  public var trim: Bool
  public let preRollFrames: Int
  public let voxPreRollFrames: Int
  public let hangoverFrames: Int
  private var ring: [[UInt8]] = []
  private var ringCap: Int
  public private(set) var inBurst = false
  private var open = true
  private var silenceRun = 0
  public private(set) var trimmedFrames: Int64 = 0

  public init(trim: Bool = true, preRollFrames: Int = 3, voxPreRollFrames: Int = 15, hangoverFrames: Int = 20) {
    self.trim = trim
    self.preRollFrames = preRollFrames
    self.voxPreRollFrames = voxPreRollFrames
    self.hangoverFrames = hangoverFrames
    ringCap = preRollFrames
  }

  public func setVoxPreRoll(_ vox: Bool) {
    ringCap = vox ? voxPreRollFrames : preRollFrames
    if ring.count > ringCap { ring.removeFirst(ring.count - ringCap) }
  }

  /// Burst start; returns the packets to send first (VOX pre-roll), oldest first.
  public func startBurst(sendPreRoll: Bool) -> [[UInt8]] {
    inBurst = true
    open = true
    silenceRun = 0
    let out = sendPreRoll ? ring : []
    ring.removeAll()
    return out
  }

  public func stopBurst() {
    inBurst = false
    ring.removeAll()
  }

  public func offer(_ packet: [UInt8], speech: Bool) -> [[UInt8]] {
    if !inBurst {
      ring.append(packet)
      if ring.count > ringCap { ring.removeFirst(ring.count - ringCap) }
      return []
    }
    if !trim { return [packet] }
    if speech {
      silenceRun = 0
      if open { return [packet] }
      open = true
      let out = ring + [packet]
      ring.removeAll()
      return out
    }
    silenceRun += 1
    if open && silenceRun <= hangoverFrames { return [packet] }
    if open {
      open = false
      ring.removeAll()
    }
    ring.append(packet)
    while ring.count > preRollFrames {
      ring.removeFirst()
      trimmedFrames += 1
    }
    return []
  }

  /// Packets still held when a burst ends without speech coming back count as trimmed.
  public func countHeldAsTrimmed() {
    if inBurst && !open { trimmedFrames += Int64(ring.count) }
  }
}

public enum VoxAction: Equatable, Sendable {
  case none
  case press
  case release
}

/// Hands-free talk: press after `attackFrames` speech frames when the channel is free and
/// nothing was heard for `guardMs`; release after `hangoverMs` without speech.
public final class VoxController {
  public let attackFrames: Int
  public let hangoverMs: Int64
  public let guardMs: Int64
  public private(set) var holding = false
  private var run = 0
  private var lastSpeechMs: Int64 = 0
  private var lastRxMs: Int64 = Int64.min / 2

  public init(attackFrames: Int = 3, hangoverMs: Int64 = 1_500, guardMs: Int64 = 700) {
    self.attackFrames = attackFrames
    self.hangoverMs = hangoverMs
    self.guardMs = guardMs
  }

  public func noteRx(nowMs: Int64) { lastRxMs = nowMs }

  public func onFrame(speech: Bool, nowMs: Int64, channelFree: Bool) -> VoxAction {
    run = speech ? run + 1 : 0
    if !holding {
      if run >= attackFrames && channelFree && nowMs - lastRxMs >= guardMs {
        holding = true
        lastSpeechMs = nowMs
        return .press
      }
      return .none
    }
    if speech { lastSpeechMs = nowMs }
    if nowMs - lastSpeechMs >= hangoverMs {
      holding = false
      run = 0
      return .release
    }
    return .none
  }

  public func reset() {
    holding = false
    run = 0
  }
}
