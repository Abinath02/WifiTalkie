// Plays one recorded burst (Kotlin twin: BlackboxPlayer.kt). Packets lost on the air play as
// silence, at most `maxGapFrames` in a row. A new burst, or `stop`, ends the current one.
import Foundation

public final class BurstPlayer: @unchecked Sendable {
  static let maxGapFrames: UInt32 = 25

  private final class Source: SpeakerSource {
    private static let silence = [Float](repeating: 0, count: OpusConfig.samplesPerFrame48k)
    let id: String
    /// nil is a lost packet.
    private let frames: [[UInt8]?]
    private let decoder: VoiceDecoder
    private let onMove: (Source, Int) -> Void
    private let onEnd: (Source) -> Void
    private var next_ = 0

    init(
      _ id: String, _ frames: [[UInt8]?], _ decoder: VoiceDecoder, onMove: @escaping (Source, Int) -> Void,
      onEnd: @escaping (Source) -> Void
    ) {
      self.id = id
      self.frames = frames
      self.decoder = decoder
      self.onMove = onMove
      self.onEnd = onEnd
    }

    var count: Int { frames.count }

    func next() -> [Float]? {
      guard next_ < frames.count else { return nil }
      let packet = frames[next_]
      next_ += 1
      onMove(self, next_)
      guard let packet, let pcm = decoder.decode(packet), !pcm.isEmpty else { return Self.silence }
      return pcm
    }

    func ended() { onEnd(self) }
  }

  private let device: AudioDevice
  private let lock = NSLock()
  private var current: Source?
  private var pulled = 0

  init(device: AudioDevice) { self.device = device }

  /// One entry per 20 ms.
  static func frames(_ packets: [BurstPacket]) -> [[UInt8]?] {
    var out: [[UInt8]?] = []
    var prev: UInt32?
    for p in packets {
      if let prev, p.seq > prev { out += [[UInt8]?](repeating: nil, count: Int(min(p.seq - prev - 1, maxGapFrames))) }
      out.append(p.payload)
      prev = p.seq
    }
    return out
  }

  /// False when the phone cannot decode Opus.
  func play(_ id: String, _ packets: [BurstPacket]) -> Bool {
    guard let decoder = device.makeDecoder() else { return false }
    let source = Source(
      id, Self.frames(packets), decoder,
      onMove: { [weak self] s, n in self?.locked { if self?.current === s { self?.pulled = n } } },
      onEnd: { [weak self] s in self?.locked { if self?.current === s { self?.current = nil } } })
    locked {
      current = source
      pulled = 0
    }
    device.startRecording(source)
    return true
  }

  func stop() {
    let was = locked { () -> Bool in
      defer { current = nil }
      return current != nil
    }
    if was { device.stopRecording() }
  }

  func isPlaying(_ id: String) -> Bool { locked { current?.id == id } }

  func state() -> JsMap {
    locked {
      let frame = OpusConfig.frameMs
      // What was heard, not what is queued at the speaker.
      let heard = max(0, pulled - SpeakerPump.queuedBlocks)
      return [
        "playingId": JsValue.orNull(current?.id), "positionMs": current == nil ? 0 : heard * frame,
        "durationMs": (current?.count ?? 0) * frame,
      ]
    }
  }

  private func locked<T>(_ body: () -> T) -> T {
    lock.lock()
    defer { lock.unlock() }
    return body()
  }
}
