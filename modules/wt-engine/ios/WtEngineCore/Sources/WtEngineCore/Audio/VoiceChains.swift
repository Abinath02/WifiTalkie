// One talk burst each way (Kotlin twins: VoiceCapture.runLoop and VoicePlayback.runLoop), without
// the sound hardware: the device calls in with microphone blocks and asks for speaker blocks.
import Foundation

public struct CaptureStats: Equatable, Sendable {
  public var frames: Int64 = 0
  public var packets: Int64 = 0
  public var bytes: Int64 = 0
  public var errors: Int64 = 0
  public var peakDbfs = -90.0
  public var mlActive = false
}

/// Microphone block -> noise suppression and voice detection -> 16 kHz -> Opus -> `onPacket` with
/// the speech decision. Without the noise model every block counts as speech.
/// `process` runs on the capture thread, the rest on any.
public final class CaptureChain: @unchecked Sendable {
  private let lock = NSLock()
  private var running = true
  private var suppress: Bool
  private var counters = CaptureStats()

  private let encoder: VoiceEncoder
  private let denoiser: Denoiser?
  private let onPacket: ([UInt8], Bool) -> Void
  private let decimator = Decimator3()
  private let vad = VadHysteresis()
  private var out16 = [Float](repeating: 0, count: OpusConfig.samplesPerFrame16k)

  public init(
    encoder: VoiceEncoder, denoiser: Denoiser?, noiseSuppression: Bool, onPacket: @escaping ([UInt8], Bool) -> Void
  ) {
    self.encoder = encoder
    self.denoiser = denoiser
    self.onPacket = onPacket
    suppress = noiseSuppression
    counters.mlActive = denoiser != nil
  }

  public var isRunning: Bool { locked { running } }
  public var stats: CaptureStats { locked { counters } }
  public func stop() { locked { running = false } }
  /// Applies from the next block on.
  public func setNoiseSuppression(_ on: Bool) { locked { suppress = on } }

  public func process(_ input: [Float]) {
    let (go, clean) = locked { (running, suppress) }
    guard go, input.count == MicFramer.frameSamples else { return }
    var frame = input
    var speech = true
    if let denoiser {
      var prob: Float = 0
      let half = MicFramer.frameSamples / 2
      for at in stride(from: 0, to: frame.count, by: half) {
        var part = Array(frame[at..<(at + half)])
        prob = max(prob, denoiser.process(&part))
        if clean && part.count == half { frame.replaceSubrange(at..<(at + half), with: part) }
      }
      speech = vad.update(prob)
    }
    decimator.process(frame, inLen: frame.count, out: &out16)
    let peak = Self.peakDbfs(out16, fullScale: 32_768)
    let packets = encoder.encode(out16)
    locked {
      counters.frames += 1
      counters.peakDbfs = max(counters.peakDbfs, peak)
      counters.packets += Int64(packets?.count ?? 0)
      counters.bytes += Int64(packets?.reduce(0) { $0 + $1.count } ?? 0)
      if packets == nil { counters.errors += 1 }
    }
    for p in packets ?? [] { onPacket(p, speech) }
  }

  static func peakDbfs(_ samples: [Float], fullScale: Float) -> Double {
    let peak = samples.reduce(Float(0)) { max($0, abs($1)) } / fullScale
    return peak > 0 ? min(0, max(-90, 20 * log10(Double(peak)))) : -90
  }

  private func locked<T>(_ body: () -> T) -> T {
    lock.lock()
    defer { lock.unlock() }
    return body()
  }
}

public struct PlaybackStats: Equatable, Sendable {
  public var decoded: Int64 = 0
  public var silenceBlocks: Int64 = 0
  public var decodeErrors: Int64 = 0
  public var peakDbfs = -90.0
}

/// Jitter buffer -> Opus -> 20 ms speaker blocks. Missing frames and (re)buffering play silence.
/// `next` and `ended` run on the speaker's thread, the rest on any.
public final class PlaybackChain: SpeakerSource, @unchecked Sendable {
  static let drainMaxMs: Int64 = 400
  private static let silence = [Float](repeating: 0, count: OpusConfig.samplesPerFrame48k)

  public let jitter = VoiceJitterBuffer()
  private let clock: EngineClock
  private let makeDecoder: () -> VoiceDecoder?
  private let onError: (String) -> Void
  private let onPlayedOut: () -> Void
  private var decoder: VoiceDecoder?

  private let lock = NSLock()
  private var stopped = false
  private var drainDeadline: Int64?
  private var playedOut = false
  private var done = false
  private var counters = PlaybackStats()

  public init(
    clock: EngineClock, makeDecoder: @escaping () -> VoiceDecoder?, onError: @escaping (String) -> Void,
    onPlayedOut: @escaping () -> Void
  ) {
    self.clock = clock
    self.makeDecoder = makeDecoder
    self.onError = onError
    self.onPlayedOut = onPlayedOut
  }

  public var finished: Bool { locked { done } }
  public var stats: PlaybackStats { locked { counters } }

  /// Plays out what is buffered (at most `drainMaxMs`), then ends.
  public func stopGraceful() {
    let deadline = clock.nowMs() + Self.drainMaxMs
    jitter.startNow()
    locked { if drainDeadline == nil { drainDeadline = deadline } }
  }

  public func stopNow() { locked { stopped = true } }

  /// For a speaker that will not answer any more (a phone call took it).
  public func abandon() {
    locked {
      stopped = true
      done = true
    }
  }

  public func next() -> [Float]? {
    let now = clock.nowMs()
    let (stop, deadline) = locked { (stopped, drainDeadline) }
    if stop { return nil }
    if let deadline, jitter.depth == 0 || now >= deadline {
      locked { playedOut = true }
      return nil
    }
    guard case .frame(_, let payload) = jitter.pop() else {
      locked { counters.silenceBlocks += 1 }
      return Self.silence
    }
    if decoder == nil {
      decoder = makeDecoder()
      if decoder == nil {
        onError("AUDIO_CODEC_UNAVAILABLE")
        stopNow()
        return nil
      }
    }
    guard let pcm = decoder?.decode(payload), !pcm.isEmpty else {
      locked { counters.decodeErrors += 1 }
      return Self.silence
    }
    let peak = CaptureChain.peakDbfs(pcm, fullScale: 1)
    locked {
      counters.decoded += 1
      counters.peakDbfs = max(counters.peakDbfs, peak)
    }
    return pcm
  }

  public func ended() {
    let report = locked { () -> Bool in
      defer { done = true }
      return playedOut && !done
    }
    if report { onPlayedOut() }
  }

  private func locked<T>(_ body: () -> T) -> T {
    lock.lock()
    defer { lock.unlock() }
    return body()
  }
}

/// Keeps a few blocks queued at the speaker and asks for the next when one has been played, so
/// the sound hardware sets the pace. Everything on one serial queue.
public final class SpeakerPump {
  public static let queuedBlocks = 3
  /// Must call `done` later, on the same queue, never from inside the call.
  private let schedule: (_ block: [Float], _ done: @escaping () -> Void) -> Void
  private var source: SpeakerSource?
  /// Ended, but its last blocks are still queued.
  private var leaving: [SpeakerSource] = []
  private var queued = 0
  private var generation = 0

  public init(schedule: @escaping (_ block: [Float], _ done: @escaping () -> Void) -> Void) {
    self.schedule = schedule
  }

  public func start(_ next: SpeakerSource) {
    stop()
    source = next
    fill()
  }

  public func stop() {
    let old = source
    source = nil
    old?.ended()
    leave()
  }

  /// The speaker forgot its queued blocks (a call, another route). Call `fill` once it runs again.
  public func reset() {
    generation += 1
    queued = 0
    leave()
  }

  public func fill() {
    while queued < Self.queuedBlocks, let current = source {
      guard let block = current.next() else {
        source = nil
        leaving.append(current)
        if queued == 0 { leave() }
        return
      }
      queued += 1
      let mine = generation
      schedule(block) { [weak self] in
        guard let self, self.generation == mine else { return }
        self.queued -= 1
        if self.queued == 0 { self.leave() }
        self.fill()
      }
    }
  }

  private func leave() {
    let gone = leaving
    leaving = []
    for s in gone { s.ended() }
  }
}
