// The microphone, the speaker, cue tones and haptics of an iPhone. What is played and sent is
// decided in WtEngineCore (Audio/); this file only moves samples.
//
// While the engine is online the audio session stays active and the speaker engine runs, also
// when nobody talks: with the "audio" background mode that is what keeps iOS from suspending the
// app. The microphone has an engine of its own, so its indicator is lit only while it is open.
import AVFoundation
import AudioToolbox
import UIKit

#if canImport(WtEngineCore)
  import WtEngineCore
#endif

final class AppleAudio: AudioDevice {
  private static let rate = Double(OpusConfig.decodeSampleRateHz)
  fileprivate static let format = AVAudioFormat(standardFormatWithSampleRate: rate, channels: 1)!

  /// Owns everything below.
  private let queue = DispatchQueue(label: "wt-audio", qos: .userInteractive)
  private let session = AVAudioSession.sharedInstance()
  private var online = false
  private var speaker = AVAudioEngine()
  private var voice = AVAudioPlayerNode()
  private var tones = AVAudioPlayerNode()
  private var mic: Microphone?
  private var micCallbacks: (onFrame: ([Float]) -> Void, onError: (String) -> Void)?
  private var observers: [NSObjectProtocol] = []
  private let model = NoiseModel()
  private var recording: RecordingSpeaker?

  private lazy var pump = SpeakerPump { [unowned self] block, done in
    guard let buffer = Self.buffer(block) else { return self.queue.async(execute: done) }
    // Without a speaker the burst waits until the pipeline gives it up.
    guard self.voice.engine != nil else { return }
    self.voice.scheduleBuffer(buffer, completionCallbackType: .dataConsumed) { [weak self] _ in
      self?.queue.async(execute: done)
    }
  }

  // MARK: on and off line

  func open(_ onReady: @escaping () -> Void) {
    queue.async { [self] in
      online = true
      if observers.isEmpty { observe() }
      resume(rebuild: false)
    }
    DispatchQueue.global(qos: .userInitiated).async { [model] in
      model.load()
      onReady()
    }
  }

  func close() {
    queue.async { [self] in
      online = false
      for o in observers { NotificationCenter.default.removeObserver(o) }
      observers = []
      closeMic()
      micCallbacks = nil
      recording?.stop()
      recording = nil
      pump.stop()
      haltSpeaker()
      try? session.setActive(false, options: .notifyOthersOnDeactivation)
    }
  }

  private func observe() {
    let center = NotificationCenter.default
    func on(_ name: Notification.Name, _ body: @escaping (Notification) -> Void) {
      observers.append(
        center.addObserver(forName: name, object: nil, queue: nil) { [weak self] note in
          self?.queue.async { if self?.online == true { body(note) } }
        })
    }
    // A phone call stops both engines. Its end is not always announced, hence the foreground too.
    on(AVAudioSession.interruptionNotification) { [unowned self] note in
      let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
      if raw == AVAudioSession.InterruptionType.ended.rawValue { resume(rebuild: false) }
    }
    on(UIApplication.didBecomeActiveNotification) { [unowned self] _ in resume(rebuild: false) }
    // Headphones came or went: an engine stops itself when its format changes.
    on(.AVAudioEngineConfigurationChange) { [unowned self] _ in resume(rebuild: false) }
    on(AVAudioSession.mediaServicesWereResetNotification) { [unowned self] _ in resume(rebuild: true) }
  }

  /// Starts whatever should run and does not. Harmless when everything runs.
  private func resume(rebuild: Bool) {
    if !rebuild && speaker.isRunning && (micCallbacks == nil || mic?.isRunning == true) { return }
    if rebuild {
      closeMic()
      haltSpeaker()
      speaker = AVAudioEngine()
      voice = AVAudioPlayerNode()
      tones = AVAudioPlayerNode()
    }
    do {
      try activate()
      if !speaker.isRunning { try startSpeakerEngine() }
    } catch {
      // Tried again at the next notification; received voice is given up meanwhile.
    }
    if let wanted = micCallbacks, mic?.isRunning != true { openMic(wanted.onFrame, wanted.onError) }
  }

  private func activate() throws {
    // As on Android: loud speaker, the phone's own microphone, and other apps may go on playing.
    try session.setCategory(
      .playAndRecord, mode: .default, options: [.defaultToSpeaker, .allowBluetoothA2DP, .mixWithOthers])
    try? session.setPreferredSampleRate(Self.rate)
    try? session.setPreferredIOBufferDuration(0.02)
    try? session.setAllowHapticsAndSystemSoundsDuringRecording(true)
    try session.setActive(true)
  }

  // MARK: speaker

  private func startSpeakerEngine() throws {
    for node in [voice, tones] where node.engine == nil {
      speaker.attach(node)
      speaker.connect(node, to: speaker.mainMixerNode, format: Self.format)
    }
    speaker.connect(speaker.mainMixerNode, to: speaker.outputNode, format: nil)
    // Forget what was queued before the engine stopped.
    pump.reset()
    voice.stop()
    tones.stop()
    speaker.prepare()
    try speaker.start()
    voice.play()
    tones.play()
    pump.fill()
  }

  private func haltSpeaker() {
    pump.reset()
    // Players that were never attached raise on `stop`.
    for node in [voice, tones] where node.engine != nil { node.stop() }
    speaker.stop()
  }

  func startSpeaker(_ source: SpeakerSource) {
    queue.async { [self] in
      if online && !speaker.isRunning { resume(rebuild: false) }
      pump.start(source)
    }
  }

  func playTone(_ samples: [Float]) {
    queue.async { [self] in
      guard speaker.isRunning, tones.engine != nil, let buffer = Self.buffer(samples) else { return }
      tones.scheduleBuffer(buffer, completionHandler: nil)
    }
  }

  // MARK: recorded bursts

  func startRecording(_ source: SpeakerSource) {
    queue.async { [self] in
      recording?.stop()
      recording = nil
      if online {
        if !speaker.isRunning { resume(rebuild: false) }
      } else {
        // Heard although the phone is switched to silent: the user pressed play.
        try? session.setCategory(.playback, mode: .default, options: [.mixWithOthers])
        try? session.setActive(true)
      }
      let next = RecordingSpeaker(queue) { [weak self] which in
        guard let self, self.recording === which else { return }
        self.recording = nil
        self.releaseSession()
      }
      guard next.start(source) else {
        source.ended()
        return releaseSession()
      }
      recording = next
    }
  }

  func stopRecording() {
    queue.async { [self] in
      guard let old = recording else { return }
      recording = nil
      old.stop()
      releaseSession()
    }
  }

  private func releaseSession() {
    if !online { try? session.setActive(false, options: .notifyOthersOnDeactivation) }
  }

  fileprivate static func buffer(_ samples: [Float]) -> AVAudioPCMBuffer? {
    guard !samples.isEmpty, let b = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples.count)),
      let to = b.floatChannelData?[0]
    else { return nil }
    for i in samples.indices { to[i] = samples[i] }
    b.frameLength = AVAudioFrameCount(samples.count)
    return b
  }

  func vibrate(_ haptic: CueHaptic) {
    // iOS plays haptics only for the app in front.
    DispatchQueue.main.async {
      switch haptic {
      case .permit: UIImpactFeedbackGenerator(style: .medium).impactOccurred()
      case .busy: UINotificationFeedbackGenerator().notificationOccurred(.warning)
      case .floorLost: UINotificationFeedbackGenerator().notificationOccurred(.error)
      // The only vibration that also works while another app is in front.
      case .alarm: AudioServicesPlaySystemSound(kSystemSoundID_Vibrate)
      }
    }
  }

  // MARK: microphone

  func startMic(onFrame: @escaping ([Float]) -> Void, onError: @escaping (String) -> Void) {
    queue.async { [self] in
      guard online else { return }
      micCallbacks = (onFrame, onError)
      openMic(onFrame, onError)
    }
  }

  func stopMic() {
    queue.async { [self] in
      micCallbacks = nil
      closeMic()
    }
  }

  private func openMic(_ onFrame: @escaping ([Float]) -> Void, _ onError: @escaping (String) -> Void) {
    closeMic()
    guard ApplePermissions.microphoneGranted else {
      micCallbacks = nil
      return onError("PERMISSION_RECORD_AUDIO_DENIED")
    }
    do {
      mic = try Microphone(onFrame)
    } catch {
      micCallbacks = nil
      onError("AUDIO_CAPTURE_FAILED")
    }
  }

  private func closeMic() {
    mic?.stop()
    mic = nil
  }

  // MARK: codec and noise model

  func makeEncoder() -> VoiceEncoder? { AppleOpusEncoder() }
  func makeDecoder() -> VoiceDecoder? { AppleOpusDecoder() }
  var noiseModelReady: Bool { model.ready }
  func makeDenoiser() -> Denoiser? { NoiseModel.State() }
}

/// Plays one recorded burst on an engine of its own, so that it neither disturbs received voice
/// nor needs the WifiTalkie engine to be online. Everything runs on the audio queue.
private final class RecordingSpeaker {
  private final class Tail: SpeakerSource {
    let source: SpeakerSource
    let onEnd: () -> Void
    init(_ source: SpeakerSource, _ onEnd: @escaping () -> Void) {
      self.source = source
      self.onEnd = onEnd
    }
    func next() -> [Float]? { source.next() }
    func ended() {
      source.ended()
      onEnd()
    }
  }

  private let queue: DispatchQueue
  private let onEnd: (RecordingSpeaker) -> Void
  private let engine = AVAudioEngine()
  private let player = AVAudioPlayerNode()
  private var observers: [NSObjectProtocol] = []
  private var stopped = false

  private lazy var pump = SpeakerPump { [unowned self] block, done in
    let queue = self.queue
    guard let buffer = AppleAudio.buffer(block) else { return queue.async(execute: done) }
    self.player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { _ in queue.async(execute: done) }
  }

  init(_ queue: DispatchQueue, onEnd: @escaping (RecordingSpeaker) -> Void) {
    self.queue = queue
    self.onEnd = onEnd
  }

  func start(_ source: SpeakerSource) -> Bool {
    engine.attach(player)
    engine.connect(player, to: engine.mainMixerNode, format: AppleAudio.format)
    engine.prepare()
    guard (try? engine.start()) != nil else { return false }
    // A phone call or another route stops the engine. The playback is then over, not resumed.
    let causes: [(Notification.Name, AnyObject?)] = [
      (.AVAudioEngineConfigurationChange, engine), (AVAudioSession.interruptionNotification, nil),
    ]
    for (name, object) in causes {
      observers.append(
        NotificationCenter.default.addObserver(forName: name, object: object, queue: nil) { [weak self] _ in
          self?.queue.async { self?.finish() }
        })
    }
    player.play()
    pump.start(
      Tail(source) { [weak self] in
        // Later: the pump calls this while it works.
        self?.queue.async { self?.finish() }
      })
    return true
  }

  private func finish() {
    if stopped { return }
    stop()
    onEnd(self)
  }

  func stop() {
    if stopped { return }
    stopped = true
    for o in observers { NotificationCenter.default.removeObserver(o) }
    observers = []
    pump.stop()
    pump.reset()
    player.stop()
    engine.stop()
  }
}

/// One opening of the microphone, on an engine of its own.
private final class Microphone {
  struct NoInput: Error {}

  private let engine = AVAudioEngine()
  private let fifo: SampleFifo
  private let filled = DispatchSemaphore(value: 0)
  private let lock = NSLock()
  private var stopped = false

  init(_ onFrame: @escaping ([Float]) -> Void) throws {
    // While a route is changing the input can be absent; connecting it then would raise.
    let format = engine.inputNode.outputFormat(forBus: 0)
    guard format.channelCount > 0, format.commonFormat == .pcmFormatFloat32, !format.isInterleaved,
      let framer = MicFramer(inputRateHz: format.sampleRate)
    else { throw NoInput() }
    let fifo = SampleFifo(capacity: Int(format.sampleRate))
    let filled = self.filled
    self.fifo = fifo
    let sink = AVAudioSinkNode { _, frames, buffers -> OSStatus in
      let first = buffers.pointee.mBuffers
      if let data = first.mData {
        let n = min(Int(frames), Int(first.mDataByteSize) / MemoryLayout<Float>.size)
        fifo.write(UnsafeBufferPointer(start: data.assumingMemoryBound(to: Float.self), count: n))
        filled.signal()
      }
      return noErr
    }
    engine.attach(sink)
    engine.connect(engine.inputNode, to: sink, format: format)
    engine.prepare()
    try engine.start()
    let thread = Thread { [weak self] in
      while true {
        _ = filled.wait(timeout: .now() + .milliseconds(200))
        guard let self, !self.isStopped else { return }
        for frame in framer.push(fifo.readAll()) { onFrame(frame) }
      }
    }
    thread.name = "wt-audio-capture"
    thread.qualityOfService = .userInteractive
    thread.start()
  }

  var isRunning: Bool { engine.isRunning }

  private var isStopped: Bool {
    lock.lock()
    defer { lock.unlock() }
    return stopped
  }

  func stop() {
    lock.lock()
    stopped = true
    lock.unlock()
    engine.stop()
    filled.signal()
  }
}

/// RNNoise (ADR-047). One model per process, one state per talk.
private final class NoiseModel {
  private let lock = NSLock()
  private var loaded = false

  var ready: Bool {
    lock.lock()
    defer { lock.unlock() }
    return loaded
  }

  func load() {
    if ready { return }
    guard let url = Bundle.main.url(forResource: "rnnoise_0b50c45", withExtension: "bin"),
      let weights = try? Data(contentsOf: url)
    else { return }
    let ok = weights.withUnsafeBytes { wt_rnnoise_load($0.baseAddress, $0.count) }
    lock.lock()
    loaded = ok
    lock.unlock()
  }

  final class State: Denoiser {
    private let raw: UnsafeMutableRawPointer

    init?() {
      guard let raw = wt_rnnoise_create() else { return nil }
      self.raw = raw
    }

    deinit { wt_rnnoise_destroy(raw) }

    func process(_ frame: inout [Float]) -> Float {
      guard frame.count == Int(WT_RNNOISE_FRAME) else { return 1 }
      return frame.withUnsafeMutableBufferPointer { wt_rnnoise_process(raw, $0.baseAddress) }
    }
  }
}
