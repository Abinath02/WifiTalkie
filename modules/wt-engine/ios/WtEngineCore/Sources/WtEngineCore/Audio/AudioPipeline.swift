// Glue between the floor state machine and real audio (Kotlin twin: AudioPipeline.kt and
// CuePlayer.kt). Everything here runs on the engine queue; the chains hand their results back to it.
//
// - startCapture opens the microphone, stopCapture closes it. Packets pass a TxGate: with silence
//   trim on, silence is not sent (ADR-047).
// - In VOX mode the microphone stays open while online. Speech presses the floor, with a pre-roll
//   of what was said meanwhile, and silence releases it.
// - Every received burst gets its own jitter buffer and decoder. A new talker replaces the current
//   one at once; a stopped burst plays out its tail.
import Foundation

public final class AudioPipeline: EngineAudio {
  public static let voxNeedsModel = "VOX_NEEDS_NOISE_MODEL"
  /// A burst that has not ended by then lost its speaker. Longer than PlaybackChain.drainMaxMs.
  static let drainGiveUpMs: Int64 = 2_000

  private struct RxTotals {
    var received: Int64 = 0
    var played: Int64 = 0
    var concealed: Int64 = 0
    var late: Int64 = 0
    var duplicate: Int64 = 0
    var overflow: Int64 = 0
    var rebuffers: Int64 = 0
    var trimmed: Int64 = 0
    var decoded: Int64 = 0
    var silence: Int64 = 0
    var errors: Int64 = 0

    mutating func add(_ p: PlaybackChain) {
      let j = p.jitter.snapshot()
      let s = p.stats
      received += j.received
      played += j.played
      concealed += j.concealed
      late += j.lateDropped
      duplicate += j.duplicateDropped
      overflow += j.overflowDropped
      rebuffers += j.rebuffers
      trimmed += j.trimmed
      decoded += s.decoded
      silence += s.silenceBlocks
      errors += s.decodeErrors
    }
  }

  private let queue: EngineQueue
  private let clock: EngineClock
  private let settings: SettingsStore
  private let device: AudioDevice
  public weak var host: AudioHost?
  private let bursts: BurstPlayer

  private var online = false
  /// Tells the answers of an earlier `prewarm` apart.
  private var session = 0
  private var options: VoiceOptions
  private var feedback: PttFeedbackOptions
  private var lastError: String?

  private var capture: CaptureChain?
  /// Room whose talk is on the air; nil while only the VOX microphone is open.
  private var captureRoom: UInt32?
  private var captureBursts: Int64 = 0
  private var txBase = CaptureStats()
  private let gate = TxGate()
  private var trimmedBase: Int64 = 0

  private var voxMode = false
  private let voxControl = VoxController()
  private var voxPressedRoom: UInt32?

  private var playback: PlaybackChain?
  private var playbackRoom: UInt32?
  private var playbackBursts: Int64 = 0
  private var draining: [PlaybackChain] = []
  private var rxBase = RxTotals()
  private var lastRxPeak = -90.0

  public init(queue: EngineQueue, clock: EngineClock, settings: SettingsStore, device: AudioDevice) {
    self.queue = queue
    self.clock = clock
    self.settings = settings
    self.device = device
    options = VoiceOptions(settings)
    feedback = PttFeedbackOptions(settings)
    bursts = BurstPlayer(device: device)
  }

  // MARK: going on and off line

  public func prewarm() {
    online = true
    session += 1
    let mine = session
    device.open { [weak self] in
      self?.queue.post { [weak self] in
        // VOX needs the noise model: without it every sound would count as speech.
        guard let self, self.online, self.session == mine else { return }
        self.applyVox()
      }
    }
  }

  public func stopAll() {
    online = false
    session += 1
    voxMode = false
    voxControl.reset()
    voxPressedRoom = nil
    gate.setVoxPreRoll(false)
    closeMic()
    if let playback { draining.append(playback) }
    playback = nil
    playbackRoom = nil
    for d in draining { d.abandon() }
    foldFinished()
    device.close()
  }

  // MARK: options

  public var voiceOptions: JsMap { options.map(mlAvailable: device.noiseModelReady) }

  public func setVoiceOptions(_ change: (inout VoiceOptions) -> Void) {
    change(&options)
    options.save(settings)
    capture?.setNoiseSuppression(options.noiseSuppression)
    if online { applyVox() }
  }

  public var feedbackOptions: JsMap { feedback.map() }

  public func setFeedbackOptions(_ change: (inout PttFeedbackOptions) -> Void) {
    change(&feedback)
    feedback.save(settings)
  }

  private func applyVox() {
    let want = options.vox && device.noiseModelReady
    if options.vox && !want { lastError = Self.voxNeedsModel }
    if want == voxMode {
      if want && capture?.isRunning != true { openMic() }
      return
    }
    voxMode = want
    gate.setVoxPreRoll(want)
    if want {
      // A held talk keeps its microphone; it simply stays open afterwards.
      if capture?.isRunning != true { openMic() }
    } else {
      let pressed = voxControl.holding ? voxPressedRoom : nil
      voxControl.reset()
      voxPressedRoom = nil
      if let pressed { host?.voxRelease(roomId: pressed) }
      if captureRoom == nil { closeMic() }
    }
  }

  // MARK: talking

  public func startCapture(roomId: UInt32) {
    gate.trim = options.silenceTrim
    captureBursts += 1
    if voxMode, capture?.isRunning == true {
      // Already listening: go on the air, with the pre-roll if VOX pressed.
      captureRoom = roomId
      for p in gate.startBurst(sendPreRoll: voxControl.holding) { host?.sendCapturedVoice(roomId: roomId, packet: p) }
      return
    }
    closeMic()
    _ = gate.startBurst(sendPreRoll: false)
    if openMic() { captureRoom = roomId }
  }

  public func stopCapture(roomId: UInt32) {
    guard captureRoom == roomId else { return }
    if voxMode, capture?.isRunning == true {
      endBurst()
      // Released, lost or timed out: VOX starts over from the next word.
      voxControl.reset()
      voxPressedRoom = nil
      return
    }
    closeMic()
  }

  public func isCapturing(roomId: UInt32) -> Bool { captureRoom == roomId && capture?.isRunning == true }

  @discardableResult
  private func openMic() -> Bool {
    closeMicKeepingBurst()
    guard let encoder = device.makeEncoder() else {
      lastError = "AUDIO_CODEC_UNAVAILABLE"
      return false
    }
    weak var current: CaptureChain?
    let chain = CaptureChain(
      encoder: encoder, denoiser: device.makeDenoiser(), noiseSuppression: options.noiseSuppression
    ) { [weak self] packet, speech in
      let from = current
      self?.queue.post { [weak self] in
        guard let self, let from, self.capture === from else { return }
        self.onPacket(packet, speech)
      }
    }
    current = chain
    capture = chain
    device.startMic(onFrame: { [weak chain] in chain?.process($0) }) { [weak self, weak chain] reason in
      chain?.stop()
      self?.queue.post { [weak self] in
        guard let self, let chain, self.capture === chain else { return }
        self.lastError = reason
      }
    }
    return true
  }

  private func closeMic() {
    endBurst()
    closeMicKeepingBurst()
  }

  private func closeMicKeepingBurst() {
    guard let capture else { return }
    capture.stop()
    device.stopMic()
    txBase = totals(with: capture)
    self.capture = nil
  }

  private func endBurst() {
    captureRoom = nil
    guard gate.inBurst else { return }
    gate.countHeldAsTrimmed()
    gate.stopBurst()
  }

  private func onPacket(_ packet: [UInt8], _ speech: Bool) {
    if voxMode { onVoxFrame(speech) }
    let out = gate.offer(packet, speech: speech)
    guard let room = captureRoom else { return }
    for p in out { host?.sendCapturedVoice(roomId: room, packet: p) }
  }

  private func onVoxFrame(_ speech: Bool) {
    let now = clock.nowMs()
    foldFinished()
    if playback != nil || !draining.isEmpty { voxControl.noteRx(nowMs: now) }
    guard let host, let room = voxPressedRoom ?? host.voxRoom() else { return }
    switch voxControl.onFrame(speech: speech, nowMs: now, channelFree: host.channelFree(roomId: room)) {
    case .press:
      voxPressedRoom = room
      host.voxPress(roomId: room)
    case .release:
      voxPressedRoom = nil
      host.voxRelease(roomId: room)
    case .none: break
    }
  }

  // MARK: listening

  public func startPlayback(roomId: UInt32) {
    if let playback {
      playback.stopNow()
      drain(playback)
    }
    let chain = PlaybackChain(
      clock: clock, makeDecoder: { [device] in device.makeDecoder() },
      onError: { [weak self] reason in self?.queue.post { [weak self] in self?.lastError = reason } },
      onPlayedOut: { [weak self] in self?.queue.post { [weak self] in self?.host?.onRxPlayedOut(roomId: roomId) } })
    playback = chain
    playbackRoom = roomId
    playbackBursts += 1
    device.startSpeaker(chain)
  }

  public func stopPlayback(roomId: UInt32) {
    guard playbackRoom == roomId, let playback else { return }
    playback.stopGraceful()
    self.playback = nil
    playbackRoom = nil
    drain(playback)
    voxControl.noteRx(nowMs: clock.nowMs())
  }

  public func voicePayload(roomId: UInt32, seq: UInt32, bytes: [UInt8]) {
    if playbackRoom == roomId { playback?.jitter.push(seq: seq, payload: bytes) }
  }

  private func drain(_ chain: PlaybackChain) {
    draining.append(chain)
    _ = queue.after(Self.drainGiveUpMs) { [weak self] in
      if !chain.finished { chain.abandon() }
      self?.foldFinished()
    }
  }

  private func foldFinished() {
    for d in draining where d.finished {
      rxBase.add(d)
      lastRxPeak = d.stats.peakDbfs
    }
    draining.removeAll { $0.finished }
  }

  // MARK: cues

  public func playCue(_ cue: FloorCue) {
    if cue == .RX_OVER ? feedback.overBeep : feedback.tones { device.playTone(CueTones.samples(cue)) }
    if feedback.haptics, let haptic = CueTones.haptic(cue) { device.vibrate(haptic) }
  }

  public func playSiren() {
    device.playTone(CueTones.siren)
    device.vibrate(.alarm)
  }

  // MARK: recorded bursts (ADR-045)

  public func playBurst(_ id: String, _ packets: [BurstPacket]) -> Bool { bursts.play(id, packets) }
  public func stopBurst() { bursts.stop() }
  public func isPlayingBurst(_ id: String) -> Bool { bursts.isPlaying(id) }
  public var burstState: JsMap { bursts.state() }

  // MARK: statistics

  public func clearStats() {
    for d in draining { d.abandon() }
    foldFinished()
    rxBase = RxTotals()
    captureBursts = 0
    playbackBursts = 0
    trimmedBase = gate.trimmedFrames
    lastError = nil
    // A long-running VOX microphone keeps counting, so start below it.
    let live = capture?.stats ?? CaptureStats()
    txBase = CaptureStats()
    txBase.frames = -live.frames
    txBase.packets = -live.packets
    txBase.bytes = -live.bytes
    txBase.errors = -live.errors
  }

  private func totals(with chain: CaptureChain?) -> CaptureStats {
    guard let live = chain?.stats else { return txBase }
    var t = txBase
    t.frames += live.frames
    t.packets += live.packets
    t.bytes += live.bytes
    t.errors += live.errors
    t.peakDbfs = live.peakDbfs
    t.mlActive = live.mlActive
    return t
  }

  public func statsMap() -> JsMap {
    foldFinished()
    let tx = totals(with: capture)
    var rx = rxBase
    for d in draining { rx.add(d) }
    if let playback { rx.add(playback) }
    return [
      "supported": true, "lastError": JsValue.orNull(lastError),
      "tx": [
        "active": captureRoom != nil && capture?.isRunning == true, "bursts": captureBursts, "frames": tx.frames,
        "packets": tx.packets, "avgPacketBytes": tx.packets > 0 ? Double(tx.bytes) / Double(tx.packets) : 0.0,
        "readErrors": tx.errors, "peakDbfs": tx.peakDbfs, "mlNoiseSuppression": tx.mlActive,
        "trimmedFrames": gate.trimmedFrames - trimmedBase, "vox": voxMode,
      ] as JsMap,
      "rx": [
        "active": playback != nil, "bursts": playbackBursts, "received": rx.received, "played": rx.played,
        "concealed": rx.concealed, "lateDropped": rx.late, "duplicateDropped": rx.duplicate,
        "overflowDropped": rx.overflow, "rebuffers": rx.rebuffers, "decoded": rx.decoded,
        "silenceBlocks": rx.silence, "decodeErrors": rx.errors, "trimmed": rx.trimmed,
        "depth": playback?.jitter.depth ?? 0, "sampleRate": playback == nil ? 0 : OpusConfig.decodeSampleRateHz,
        "peakDbfs": playback?.stats.peakDbfs ?? lastRxPeak,
      ] as JsMap,
    ]
  }
}
