// What the voice code needs from the phone's audio system. ios/WtEngine/AppleAudio.swift
// implements it with AVAudioEngine, the tests in memory.

/// Removes noise from 10 ms (480 samples at 48 kHz, PCM16 scale) in place and returns the
/// probability 0...1 that they hold a voice. Used from one thread.
public protocol Denoiser: AnyObject {
  func process(_ frame: inout [Float]) -> Float
}

/// Opus as in `OpusConfig`. Used from one thread, one instance per talk burst.
public protocol VoiceEncoder: AnyObject {
  /// 20 ms at 16 kHz, PCM16 scale. Returns the packets that are ready, nil on failure.
  func encode(_ pcm: [Float]) -> [[UInt8]]?
}

public protocol VoiceDecoder: AnyObject {
  /// Samples at 48 kHz, -1...1. nil when the packet cannot be decoded.
  func decode(_ packet: [UInt8]) -> [Float]?
}

/// Where the speaker pulls 20 ms blocks (48 kHz, -1...1) from.
public protocol SpeakerSource: AnyObject {
  /// nil ends the source.
  func next() -> [Float]?
  /// Everything `next` returned has been played, or never will be.
  func ended()
}

public enum CueHaptic: Equatable, Sendable {
  case permit
  case busy
  case floorLost
  /// Long vibration with the siren.
  case alarm
}

/// Calls may come from any thread and must not block; the work happens on the device's own.
public protocol AudioDevice: AnyObject {
  /// The engine went online: keep the speaker running until `close`. `onReady` reports once, when
  /// the noise model is loaded or turned out to be missing.
  func open(_ onReady: @escaping () -> Void)
  func close()
  var noiseModelReady: Bool { get }

  func makeEncoder() -> VoiceEncoder?
  func makeDecoder() -> VoiceDecoder?
  /// nil while the model is not loaded.
  func makeDenoiser() -> Denoiser?

  /// Opens the microphone; a second call replaces the first. `onFrame` gets 20 ms blocks of
  /// 48 kHz samples in PCM16 scale on the capture thread. A last one may arrive after `stopMic`.
  func startMic(onFrame: @escaping ([Float]) -> Void, onError: @escaping (String) -> Void)
  func stopMic()

  /// Plays `source` until it ends; the previous one ends at once.
  func startSpeaker(_ source: SpeakerSource)
  /// The same for a recorded burst, on a speaker of its own that also works while the engine is
  /// offline.
  func startRecording(_ source: SpeakerSource)
  func stopRecording()
  func playTone(_ samples: [Float])
  func vibrate(_ haptic: CueHaptic)
}

/// What the voice code needs from the engine. Called on the engine queue.
public protocol AudioHost: AnyObject {
  func sendCapturedVoice(roomId: UInt32, packet: [UInt8])
  func onRxPlayedOut(roomId: UInt32)
  /// Channel hands-free talk uses, nil when none is usable.
  func voxRoom() -> UInt32?
  /// Nobody talks on the channel.
  func channelFree(roomId: UInt32) -> Bool
  func voxPress(roomId: UInt32)
  func voxRelease(roomId: UInt32)
}
