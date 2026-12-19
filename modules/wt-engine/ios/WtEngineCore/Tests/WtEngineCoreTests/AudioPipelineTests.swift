// The voice path on simulated sound hardware: microphone blocks in, speaker blocks out, with the
// real pipeline, chains and speaker pump in between.
import XCTest

@testable import WtEngineCore

private let room: UInt32 = 7
private let roomKey = String(repeating: "5a", count: 32)

/// "Opus" that carries the level of its block: one packet of `size` bytes per 20 ms.
private final class FakeEncoder: VoiceEncoder {
  var fails = false
  func encode(_ pcm: [Float]) -> [[UInt8]]? {
    if fails { return nil }
    return [[UInt8(clamping: Int(pcm[pcm.count / 2].rounded()))] + [UInt8](repeating: 0, count: 59)]
  }
}

private final class FakeDecoder: VoiceDecoder {
  func decode(_ packet: [UInt8]) -> [Float]? {
    packet.first == 0xEE ? nil : [Float](repeating: Float(packet[0]) / 256, count: 960)
  }
}

/// Counts as voice from level 50 on; "cleans" by halving.
private final class FakeDenoiser: Denoiser {
  func process(_ frame: inout [Float]) -> Float {
    XCTAssertEqual(frame.count, 480)
    let voice = frame[0] >= 50
    for i in frame.indices { frame[i] /= 2 }
    return voice ? 0.9 : 0.1
  }
}

private final class FakeDevice: AudioDevice {
  let queue: FakeQueue
  var isOpen = false
  var modelLoads = true
  var noiseModelReady = false
  var hasCodec = true
  let encoder = FakeEncoder()
  private(set) var onFrame: (([Float]) -> Void)?
  private(set) var onMicError: ((String) -> Void)?
  var micStarts = 0
  var tones: [Int] = []
  var haptics: [CueHaptic] = []
  /// Levels of the blocks that came out of the speaker.
  var played: [Float] = []
  /// A phone call has the speaker: queued blocks never finish.
  var speakerTaken = false
  private var busyUntil: Int64 = 0
  lazy var pump = SpeakerPump { [unowned self] block, done in
    busyUntil = max(busyUntil, queue.now) + 20
    let taken = speakerTaken
    queue.after(busyUntil - queue.now) { [unowned self] in
      if taken || speakerTaken { return }
      played.append(block[0])
      done()
    }
  }

  init(_ queue: FakeQueue) { self.queue = queue }

  func open(_ onReady: @escaping () -> Void) {
    isOpen = true
    queue.after(30) { [self] in
      noiseModelReady = modelLoads
      onReady()
    }
  }
  func close() {
    isOpen = false
    pump.stop()
  }
  func makeEncoder() -> VoiceEncoder? { hasCodec ? encoder : nil }
  func makeDecoder() -> VoiceDecoder? { hasCodec ? FakeDecoder() : nil }
  func makeDenoiser() -> Denoiser? { noiseModelReady ? FakeDenoiser() : nil }
  func startMic(onFrame: @escaping ([Float]) -> Void, onError: @escaping (String) -> Void) {
    micStarts += 1
    self.onFrame = onFrame
    onMicError = onError
  }
  func stopMic() { onFrame = nil }
  func startSpeaker(_ source: SpeakerSource) { pump.start(source) }
  func startRecording(_ source: SpeakerSource) { pump.start(source) }
  func stopRecording() { pump.stop() }
  func playTone(_ samples: [Float]) { tones.append(samples.count) }
  func vibrate(_ haptic: CueHaptic) { haptics.append(haptic) }

  var micOpen: Bool { onFrame != nil }
  /// `n` microphone blocks in real time.
  func speak(_ level: Float, _ n: Int) {
    for _ in 0..<n {
      onFrame?([Float](repeating: level, count: 960))
      queue.run(20)
    }
  }
}

private final class FakeHost: AudioHost {
  weak var pipeline: AudioPipeline?
  var sent: [UInt8] = []
  var playedOut: [UInt32] = []
  var free = true
  var presses = 0
  var releases = 0
  func sendCapturedVoice(roomId: UInt32, packet: [UInt8]) { sent.append(packet[0]) }
  func onRxPlayedOut(roomId: UInt32) { playedOut.append(roomId) }
  func voxRoom() -> UInt32? { room }
  func channelFree(roomId: UInt32) -> Bool { free }
  func voxPress(roomId: UInt32) {
    presses += 1
    pipeline?.startCapture(roomId: roomId)
  }
  func voxRelease(roomId: UInt32) {
    releases += 1
    pipeline?.stopCapture(roomId: roomId)
  }
}

final class AudioPipelineTests: XCTestCase {
  private var queue: FakeQueue!
  private var device: FakeDevice!
  private var settings: FakeSettings!
  private var host: FakeHost!
  private var pipeline: AudioPipeline!

  override func setUp() {
    queue = FakeQueue()
    device = FakeDevice(queue)
    settings = FakeSettings()
    host = FakeHost()
    make()
  }

  private func make() {
    pipeline = AudioPipeline(queue: queue, clock: queue, settings: settings, device: device)
    pipeline.host = host
    host.pipeline = pipeline
  }

  private func online() {
    pipeline.prewarm()
    queue.run(50)
  }

  private var tx: JsMap { pipeline.statsMap()["tx"] as! JsMap }
  private var rx: JsMap { pipeline.statsMap()["rx"] as! JsMap }
  private func int(_ m: JsMap, _ key: String) -> Int64 { (m[key] as? Int64) ?? Int64(m[key] as! Int) }

  private func receive(_ levels: [UInt8], from first: UInt32 = 0) {
    for (i, l) in levels.enumerated() {
      pipeline.voicePayload(roomId: room, seq: first + UInt32(i), bytes: [l])
      queue.run(20)
    }
  }

  // MARK: talking

  func testHeldButtonSendsTheMicrophoneAndNothingAfterwards() {
    online()
    XCTAssertFalse(device.micOpen, "the microphone stays off until somebody talks")
    pipeline.startCapture(roomId: room)
    XCTAssertTrue(pipeline.isCapturing(roomId: room))
    XCTAssertFalse(pipeline.isCapturing(roomId: room + 1))
    device.speak(200, 10)
    XCTAssertEqual(host.sent.count, 10)
    XCTAssertEqual(host.sent.last, 100, "cleaned by the noise model")
    let late = device.onFrame
    pipeline.stopCapture(roomId: room + 1)
    XCTAssertTrue(device.micOpen, "another channel's end does not cut this talk")
    pipeline.stopCapture(roomId: room)
    XCTAssertFalse(device.micOpen)
    late?([Float](repeating: 200, count: 960))
    queue.run(50)
    XCTAssertEqual(host.sent.count, 10)
    XCTAssertEqual(int(tx, "frames"), 10)
    XCTAssertEqual(int(tx, "bursts"), 1)
    XCTAssertEqual(tx["avgPacketBytes"] as? Double, 60)
    XCTAssertEqual(tx["active"] as? Bool, false)
  }

  func testAPacketOfTheLastTalkDoesNotEnterTheNext() {
    online()
    pipeline.startCapture(roomId: room)
    device.onFrame?([Float](repeating: 200, count: 960)) // encoded, but not yet on the engine queue
    pipeline.stopCapture(roomId: room)
    pipeline.startCapture(roomId: room)
    queue.run(50)
    XCTAssertEqual(host.sent, [])
    device.speak(100, 5)
    XCTAssertEqual(host.sent.count, 5)
    XCTAssertEqual(int(tx, "bursts"), 2)
    XCTAssertEqual(int(tx, "frames"), 6, "both talks are counted")
  }

  func testSilenceIsNotSentButCountedAndSpeechReturnsWithAPreRoll() {
    online()
    pipeline.startCapture(roomId: room)
    device.speak(200, 5)
    device.speak(10, 50)
    XCTAssertEqual(host.sent.count, 25, "5 of speech, then 400 ms of hangover")
    device.speak(200, 5)
    // 3 of pre-roll (one of them the first loud frame, not yet trusted), then 4 of speech.
    XCTAssertEqual(host.sent.count, 32)
    pipeline.stopCapture(roomId: room)
    XCTAssertEqual(int(tx, "trimmedFrames"), 60 - 32)

    pipeline.setVoiceOptions { $0.silenceTrim = false }
    host.sent = []
    pipeline.startCapture(roomId: room)
    device.speak(10, 50)
    XCTAssertEqual(host.sent.count, 50)
  }

  func testNoiseSuppressionSwitchesWhileTalking() {
    online()
    pipeline.startCapture(roomId: room)
    device.speak(200, 8)
    XCTAssertEqual(host.sent.last, 100)
    pipeline.setVoiceOptions { $0.noiseSuppression = false }
    device.speak(200, 8)
    XCTAssertEqual(host.sent.last, 200)
  }

  func testWithoutTheNoiseModelTheVoiceIsSentAsItIs() {
    device.modelLoads = false
    online()
    pipeline.startCapture(roomId: room)
    device.speak(10, 40)
    XCTAssertEqual(host.sent.count, 40, "nothing can be told from silence, so nothing is trimmed")
    XCTAssertEqual(host.sent.last, 10)
    XCTAssertEqual(pipeline.voiceOptions["mlAvailable"] as? Bool, false)
    XCTAssertEqual(tx["mlNoiseSuppression"] as? Bool, false)
  }

  func testFailuresAreReportedAndTheNextPressTriesAgain() {
    online()
    device.hasCodec = false
    pipeline.startCapture(roomId: room)
    XCTAssertFalse(pipeline.isCapturing(roomId: room))
    XCTAssertEqual(pipeline.statsMap().str("lastError"), "AUDIO_CODEC_UNAVAILABLE")
    pipeline.stopCapture(roomId: room)
    device.hasCodec = true
    pipeline.startCapture(roomId: room)
    device.onMicError?("PERMISSION_RECORD_AUDIO_DENIED")
    queue.run(10)
    XCTAssertFalse(pipeline.isCapturing(roomId: room))
    XCTAssertEqual(pipeline.statsMap().str("lastError"), "PERMISSION_RECORD_AUDIO_DENIED")
    pipeline.stopCapture(roomId: room)
    pipeline.startCapture(roomId: room)
    device.encoder.fails = true
    device.speak(200, 3)
    XCTAssertEqual(int(tx, "readErrors"), 3)
    device.encoder.fails = false
    device.speak(200, 3)
    XCTAssertEqual(host.sent.count, 3)
  }

  // MARK: hands-free

  func testVoxPressesOnSpeechWithAPreRollAndReleasesOnSilence() {
    settings.setInt("voice.vox", 1)
    make()
    pipeline.prewarm()
    XCTAssertFalse(device.micOpen, "waits for the noise model")
    queue.run(50)
    XCTAssertTrue(device.micOpen)
    device.speak(10, 30)
    XCTAssertEqual(host.presses, 0)
    XCTAssertEqual(host.sent, [])
    device.speak(200, 20)
    XCTAssertEqual(host.presses, 1)
    XCTAssertGreaterThanOrEqual(host.sent.count, 20, "the first word is not lost")
    XCTAssertLessThanOrEqual(host.sent.count, 20 + 15)
    device.speak(10, 80)
    XCTAssertEqual(host.releases, 1)
    XCTAssertFalse(pipeline.isCapturing(roomId: room))
    XCTAssertTrue(device.micOpen, "still listening")
    XCTAssertEqual(device.micStarts, 1)
    device.speak(200, 20)
    XCTAssertEqual(host.presses, 2)
  }

  func testVoxWaitsForAFreeChannelAndIgnoresTheSpeaker() {
    settings.setInt("voice.vox", 1)
    make()
    online()
    host.free = false
    device.speak(200, 20)
    XCTAssertEqual(host.presses, 0)
    device.speak(10, 5)
    host.free = true
    pipeline.startPlayback(roomId: room)
    device.speak(200, 10)
    XCTAssertEqual(host.presses, 0, "that is the teammate on the speaker")
    pipeline.stopPlayback(roomId: room)
    device.speak(200, 20)
    XCTAssertEqual(host.presses, 0, "nor right after")
    device.speak(200, 30)
    XCTAssertEqual(host.presses, 1)
  }

  func testVoxSwitchWhileTalking() {
    online()
    pipeline.startCapture(roomId: room)
    pipeline.setVoiceOptions { $0.vox = true }
    XCTAssertEqual(device.micStarts, 1, "the held talk goes on")
    pipeline.stopCapture(roomId: room)
    XCTAssertTrue(device.micOpen)
    device.speak(200, 10)
    XCTAssertEqual(host.presses, 1)
    pipeline.setVoiceOptions { $0.vox = false }
    XCTAssertEqual(host.releases, 1, "switching off ends the talk VOX started")
    XCTAssertFalse(device.micOpen)
    XCTAssertEqual(tx["vox"] as? Bool, false)
  }

  func testVoxWithoutANoiseModelStaysOff() {
    settings.setInt("voice.vox", 1)
    device.modelLoads = false
    make()
    online()
    XCTAssertFalse(device.micOpen, "every sound would count as speech")
    XCTAssertEqual(pipeline.statsMap().str("lastError"), AudioPipeline.voxNeedsModel)
  }

  func testStopBeforeTheModelIsReadyLeavesTheMicrophoneOff() {
    settings.setInt("voice.vox", 1)
    make()
    pipeline.prewarm()
    pipeline.stopAll()
    queue.run(100)
    XCTAssertFalse(device.micOpen)
    XCTAssertFalse(device.isOpen)
  }

  // MARK: listening

  func testABurstIsPlayedToItsEndAndReportedOnce() {
    online()
    pipeline.startPlayback(roomId: room)
    receive([UInt8](1...20))
    pipeline.stopPlayback(roomId: room)
    XCTAssertEqual(host.playedOut, [], "the tail is still to come")
    queue.run(500)
    XCTAssertEqual(device.played.filter { $0 > 0 }, (1...20).map { Float($0) / 256 })
    XCTAssertEqual(host.playedOut, [room])
    XCTAssertEqual(int(rx, "decoded"), 20)
    XCTAssertEqual(int(rx, "received"), 20)
    XCTAssertEqual(rx["active"] as? Bool, false)
    queue.run(5_000)
    XCTAssertEqual(host.playedOut, [room])
    XCTAssertEqual(queue.pendingTimers, 0)
  }

  func testAVeryShortBurstIsHeard() {
    online()
    pipeline.startPlayback(roomId: room)
    receive([5, 6])
    pipeline.stopPlayback(roomId: room)
    queue.run(500)
    XCTAssertEqual(device.played.filter { $0 > 0 }, [5, 6].map { Float($0) / 256 })
  }

  func testLostAndBrokenPacketsPlaySilence() {
    online()
    pipeline.startPlayback(roomId: room)
    receive([1, 2, 3, 4, 5])
    receive([7, 0xEE, 9, 10], from: 6)
    pipeline.stopPlayback(roomId: room)
    queue.run(500)
    XCTAssertEqual(device.played.filter { $0 > 0 }, [1, 2, 3, 4, 5, 7, 9, 10].map { Float($0) / 256 })
    XCTAssertEqual(int(rx, "concealed"), 1)
    XCTAssertEqual(int(rx, "decodeErrors"), 1)
  }

  func testANewTalkerReplacesTheOldOneAtOnce() {
    online()
    pipeline.startPlayback(roomId: room)
    receive([1, 1, 1, 1, 1, 1, 1, 1, 1, 1])
    pipeline.startPlayback(roomId: room)
    receive([2, 2, 2, 2, 2, 2, 2, 2])
    pipeline.stopPlayback(roomId: room)
    queue.run(500)
    XCTAssertEqual(device.played.filter { $0 == 2.0 / 256 }.count, 8)
    XCTAssertLessThan(device.played.filter { $0 == 1.0 / 256 }.count, 10, "the rest of the old talk is dropped")
    XCTAssertEqual(host.playedOut, [room], "only the one that ended by itself beeps")
    XCTAssertEqual(int(rx, "bursts"), 2)
    XCTAssertEqual(int(rx, "received"), 18)
  }

  func testASpeakerLostToAPhoneCallIsGivenUpAndWorksAgain() {
    online()
    pipeline.startPlayback(roomId: room)
    receive([1, 1, 1, 1, 1])
    device.speakerTaken = true
    receive([1, 1, 1], from: 5)
    pipeline.stopPlayback(roomId: room)
    queue.run(3_000)
    XCTAssertEqual(host.playedOut, [])
    XCTAssertEqual(int(rx, "received"), 8, "counted although it never ended")
    device.speakerTaken = false
    device.pump.reset()
    device.pump.fill()
    pipeline.startPlayback(roomId: room)
    receive([3, 3, 3, 3, 3, 3])
    pipeline.stopPlayback(roomId: room)
    queue.run(500)
    XCTAssertEqual(device.played.filter { $0 == 3.0 / 256 }.count, 6)
    XCTAssertEqual(host.playedOut, [room])
  }

  func testAMissingDecoderEndsTheBurst() {
    online()
    device.hasCodec = false
    pipeline.startPlayback(roomId: room)
    receive([1, 1, 1, 1, 1, 1])
    XCTAssertEqual(pipeline.statsMap().str("lastError"), "AUDIO_CODEC_UNAVAILABLE")
    pipeline.stopPlayback(roomId: room)
    queue.run(3_000)
    XCTAssertEqual(queue.pendingTimers, 0)
  }

  func testPumpKeepsThreeBlocksQueued() {
    final class Endless: SpeakerSource {
      var asked = 0
      var ends = 0
      var left = Int.max
      func next() -> [Float]? {
        if left == 0 { return nil }
        left -= 1
        asked += 1
        return [0]
      }
      func ended() { ends += 1 }
    }
    var waiting: [() -> Void] = []
    let pump = SpeakerPump { _, done in waiting.append(done) }
    let a = Endless()
    pump.start(a)
    XCTAssertEqual(a.asked, 3)
    waiting.removeFirst()()
    XCTAssertEqual(a.asked, 4)
    a.left = 0
    waiting.removeFirst()()
    waiting.removeFirst()()
    XCTAssertEqual(a.ends, 0, "one block is still playing")
    waiting.removeFirst()()
    XCTAssertEqual(a.ends, 1)
    // After a reset, answers for forgotten blocks must not count.
    let b = Endless()
    pump.start(b)
    let stale = waiting
    pump.reset()
    pump.fill()
    XCTAssertEqual(b.asked, 6)
    stale.forEach { $0() }
    XCTAssertEqual(b.asked, 6)
    pump.start(a)
    XCTAssertEqual(b.ends, 1)
  }

  // MARK: cues, options, statistics

  func testCuesFollowTheirSwitchesAndAreRemembered() {
    online()
    for c: FloorCue in [.TALK_PERMIT, .TALK_END, .BUSY, .FLOOR_LOST, .RX_OVER] { pipeline.playCue(c) }
    XCTAssertEqual(device.tones, [2_880, 5_760, 14_400, 14_400, 1_680])
    XCTAssertEqual(device.haptics, [.permit, .busy, .floorLost])
    device.tones = []
    device.haptics = []
    pipeline.setFeedbackOptions {
      $0.tones = false
      $0.haptics = false
    }
    make()
    pipeline.playCue(.BUSY)
    pipeline.playCue(.RX_OVER)
    XCTAssertEqual(device.tones, [1_680], "the over beep has its own switch")
    XCTAssertEqual(device.haptics, [])
    pipeline.setFeedbackOptions { $0.overBeep = false }
    pipeline.playCue(.RX_OVER)
    XCTAssertEqual(device.tones, [1_680])
    XCTAssertEqual(pipeline.feedbackOptions as? [String: Bool], ["tones": false, "haptics": false, "overBeep": false])
  }

  func testToneSamplesAreAudibleAndDoNotClick() {
    for c: FloorCue in [.TALK_PERMIT, .TALK_END, .BUSY, .FLOOR_LOST, .RX_OVER] {
      let s = CueTones.samples(c)
      XCTAssertEqual(s.first ?? 1, 0, accuracy: 0.001)
      XCTAssertEqual(s.last ?? 1, 0, accuracy: 0.001)
      let peak = s.map(abs).max() ?? 0
      XCTAssertGreaterThan(peak, 0.2)
      XCTAssertLessThan(peak, 0.5)
      let jump = zip(s, s.dropFirst()).map { abs($0 - $1) }.max() ?? 1
      XCTAssertLessThan(jump, 0.1)
    }
  }

  func testClearStatsWhileTheVoxMicrophoneRuns() {
    settings.setInt("voice.vox", 1)
    make()
    online()
    device.speak(10, 30)
    pipeline.clearStats()
    XCTAssertEqual(int(tx, "frames"), 0)
    device.speak(10, 4)
    XCTAssertEqual(int(tx, "frames"), 4)
    XCTAssertEqual(int(tx, "packets"), 4)
  }

  // MARK: microphone blocks

  func testFifoKeepsOrderAndDropsWhatDoesNotFit() {
    let fifo = SampleFifo(capacity: 10)
    func write(_ v: [Float]) { v.withUnsafeBufferPointer { fifo.write($0) } }
    write([1, 2, 3, 4, 5, 6, 7])
    XCTAssertEqual(fifo.readAll(), [1, 2, 3, 4, 5, 6, 7])
    write([1, 2, 3, 4, 5, 6])
    write([7, 8, 9, 10, 11, 12])
    XCTAssertEqual(fifo.readAll(), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], "across the end of the ring")
    XCTAssertEqual(fifo.droppedSamples, 2)
    XCTAssertEqual(fifo.readAll(), [])
    write([])
    XCTAssertEqual(fifo.readAll(), [])
  }

  func testFramerTurnsAnyRateInto48k() throws {
    for rate in [8_000.0, 16_000, 24_000, 44_100, 48_000, 96_000] {
      let framer = try XCTUnwrap(MicFramer(inputRateHz: rate))
      let tone = (0..<Int(rate)).map { Float(sin(2 * Double.pi * 440 * Double($0) / rate) * 0.5) }
      var frames: [[Float]] = []
      var at = 0
      let rng = Prng(5)
      while at < tone.count {
        let n = min(tone.count - at, 1 + rng.int(700))
        frames += framer.push(Array(tone[at..<(at + n)]))
        at += n
      }
      XCTAssertGreaterThanOrEqual(frames.count, 49, "\(rate)")
      XCTAssertLessThanOrEqual(frames.count, 50, "\(rate)")
      let out = frames.flatMap { $0 }
      let rising = zip(out, out.dropFirst()).filter { $0 < 0 && $1 >= 0 }.count
      XCTAssertEqual(Double(rising), 440 * Double(out.count) / 48_000, accuracy: 1.5, "\(rate): pitch")
      XCTAssertEqual(out.map(abs).max() ?? 0, 16_384, accuracy: 700, "\(rate): level")
      let jump = zip(out, out.dropFirst()).map { abs($0 - $1) }.max() ?? 0
      XCTAssertLessThan(jump, 1_000, "\(rate): no gap between blocks")
    }
    XCTAssertNil(MicFramer(inputRateHz: 0))
    XCTAssertNil(MicFramer(inputRateHz: .nan))
  }

  // MARK: two whole phones

  func testVoiceFromOnePhonesMicrophoneReachesTheOthersSpeaker() throws {
    let lan = FakeLan()
    var devices: [FakeDevice] = []
    var pipelines: [AudioPipeline] = []
    let phones = [(UInt8(0x11), "10.0.0.1"), (0x80, "10.0.0.2")].map { seed, ip -> FakePhone in
      let p = FakePhone(lan, ip: ip, seed: seed)
      let d = FakeDevice(lan.queue)
      let pipe = AudioPipeline(queue: lan.queue, clock: lan.queue, settings: p.settings, device: d)
      pipe.host = p.runtime
      p.runtime.audio = pipe
      devices.append(d)
      pipelines.append(pipe)
      return p
    }
    for p in phones {
      p.runtime.setLocalIdentity(
        peerIdHex: p.peerIdHex, shortIdHex: p.shortIdHex, teamIdHex: toHex(FakePhone.team), defaultPriority: 0) { _ in }
      p.runtime.start { _ in }
      lan.queue.run(50)
      p.runtime.setRoomKey(roomId: Int64(room), keyEpoch: 0, keyHex: roomKey) { _ in }
      p.runtime.startDiscovery { _ in }
    }
    lan.queue.run(500)
    let (a, b) = (phones[0], phones[1])

    a.runtime.pttDown(roomId: room, priority: nil) { _ in }
    lan.queue.run(20)
    XCTAssertTrue(devices[0].micOpen)
    devices[0].speak(200, 50)
    a.runtime.pttUp(roomId: room) { _ in }
    lan.queue.run(1_000)
    XCTAssertFalse(devices[0].micOpen)
    let heard = devices[1].played.filter { $0 > 0 }
    XCTAssertGreaterThanOrEqual(heard.count, 48)
    XCTAssertEqual(heard.last, 100.0 / 256)
    XCTAssertEqual(devices[0].tones, [2_880, 5_760], "permit and end at the talker")
    XCTAssertEqual(devices[1].tones, [1_680], "over at the listener")

    // Hands-free on b, through the real floor control, on its chosen channel only.
    var answers: [JsMap] = []
    b.runtime.setVoiceOptions(noiseSuppression: nil, silenceTrim: nil, vox: true) { answers.append($0) }
    lan.queue.run(20)
    XCTAssertEqual(answers.first?["vox"] as? Bool, true)
    XCTAssertEqual(answers.first?["silenceTrim"] as? Bool, true)
    XCTAssertEqual(b.runtime.voiceOptions()["mlAvailable"] as? Bool, true)
    devices[1].speak(200, 20)
    XCTAssertEqual(devices[0].played.filter { $0 > 0 }.count, 0, "no channel chosen, so nothing is keyed")
    b.runtime.setListenRoom(room) { _ in }
    devices[1].speak(10, 5)
    devices[1].speak(200, 40)
    devices[1].speak(10, 100)
    XCTAssertGreaterThanOrEqual(devices[0].played.filter { $0 > 0 }.count, 38)
    XCTAssertTrue(a.runtime.channelFree(roomId: room), "released after the silence")

    a.runtime.stop { _ in }
    b.runtime.stop { _ in }
    lan.queue.run(5_000)
    XCTAssertEqual(devices.map(\.isOpen), [false, false])
    XCTAssertEqual(devices.map(\.micOpen), [false, false])
    XCTAssertEqual(lan.queue.pendingTimers, 0)
    withExtendedLifetime(pipelines) {}
  }
}
