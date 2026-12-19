// What the platform-free runtime needs from the phone. The iOS adapters (ios/WtEngine) implement
// these with Network.framework, BSD sockets and dnssd; the tests implement them in memory.
//
// Threading: everything here is called on the engine queue, and every callback must be delivered
// on it, never from inside the call that registered it.
import Foundation

/// A bridge payload. JS null is NSNull.
public typealias JsMap = [String: Any]

public protocol EngineTimer: AnyObject { func cancel() }

/// The single serial queue that owns the engine (the Kotlin engine's "wt-engine" thread).
public protocol EngineQueue: AnyObject {
  func post(_ block: @escaping () -> Void)
  func after(_ delayMs: Int64, _ block: @escaping () -> Void) -> EngineTimer
  /// Runs `block` on the queue and waits. Never call it from the queue itself.
  func sync<T>(_ block: () -> T) -> T
}

public protocol UdpTransport: UdpOut {
  /// Binds `port`. Returns the bound port, or nil when it cannot bind.
  func start(port: Int, onDatagram: @escaping (_ srcIp: String, _ srcPort: Int, _ bytes: [UInt8]) -> Void) -> Int?
  func stop()
  var localPort: Int { get }
  /// False once the system took the socket away (iOS does that to suspended apps).
  var isAlive: Bool { get }
  /// Called when `isAlive` turns false by itself, not after `stop`.
  var onDead: (() -> Void)? { get set }
}

public enum StreamRead: Equatable, Sendable {
  case bytes([UInt8])
  case eof
  case failed
}

/// One TCP connection. Reads are pulled, so a link can stop reading while JS works.
public protocol ByteStream: AnyObject {
  /// Reports once: true when connected, false when the connection failed.
  func open(_ done: @escaping (Bool) -> Void)
  /// At most one read is outstanding.
  func receive(maxBytes: Int, _ done: @escaping (StreamRead) -> Void)
  /// `done(false)` when the bytes could not be handed to the network.
  func send(_ bytes: [UInt8], _ done: @escaping (Bool) -> Void)
  func close()
}

public protocol TcpTransport: AnyObject {
  /// `onReady` reports once: the bound port, or nil when listening failed. A new call replaces
  /// the previous listener, whose `onReady` then stays silent.
  func listen(port: Int, onReady: @escaping (Int?) -> Void, onAccept: @escaping (ByteStream) -> Void)
  /// `lanOnly` keeps a teammate's link off mobile data; hubs at other sites may use it (ADR-052).
  func dial(host: String, port: Int, lanOnly: Bool) -> ByteStream
  func stopListening()
  var localPort: Int { get }
  var isAlive: Bool { get }
  /// As for `UdpTransport`, for the listener.
  var onDead: (() -> Void)? { get set }
}

public enum DiscoveryTransportEvent {
  /// Bonjour may rename the instance on a conflict.
  case registered(name: String)
  case found(name: String, ip: String, txt: [UInt8])
  case lost(name: String)
  case error(code: String, message: String)
}

/// A transport that loses its connection to Bonjour reports every service lost and starts again
/// by itself.
public protocol DiscoveryTransport: AnyObject {
  func start(instanceName: String, port: Int, txt: [UInt8], onEvent: @escaping (DiscoveryTransportEvent) -> Void) -> Bool
  func stop()
  var isActive: Bool { get }
}

/// Watches this phone's Wi-Fi (or hotspot) IPv4 address. nil means no LAN.
public protocol NetworkWatch: AnyObject {
  func currentIPv4() -> String?
  func start(onChange: @escaping (String?) -> Void)
  func stop()
}

/// Small persistent values (UserDefaults on iOS). Never holds key material.
public protocol SettingsStore: AnyObject {
  func int(_ key: String) -> Int64?
  func setInt(_ key: String, _ value: Int64?)
  func string(_ key: String) -> String?
  func setString(_ key: String, _ value: String?)
}

/// Mic, speaker and cues: `AudioPipeline`.
public protocol EngineAudio: AnyObject {
  func prewarm()
  func startCapture(roomId: UInt32)
  func stopCapture(roomId: UInt32)
  func isCapturing(roomId: UInt32) -> Bool
  func startPlayback(roomId: UInt32)
  func stopPlayback(roomId: UInt32)
  func voicePayload(roomId: UInt32, seq: UInt32, bytes: [UInt8])
  func playCue(_ cue: FloorCue)
  var voiceOptions: JsMap { get }
  func setVoiceOptions(_ change: (inout VoiceOptions) -> Void)
  var feedbackOptions: JsMap { get }
  func setFeedbackOptions(_ change: (inout PttFeedbackOptions) -> Void)
  func playSiren()
  /// Plays a recorded burst; the previous one ends. False when it cannot be decoded.
  func playBurst(_ id: String, _ packets: [BurstPacket]) -> Bool
  func stopBurst()
  func isPlayingBurst(_ id: String) -> Bool
  var burstState: JsMap { get }
  func statsMap() -> JsMap
  func clearStats()
  func stopAll()
}

public struct EnginePermissions: Equatable, Sendable {
  public var recordAudio: Bool
  public var postNotifications: Bool

  public init(recordAudio: Bool, postNotifications: Bool) {
    self.recordAudio = recordAudio
    self.postNotifications = postNotifications
  }
}

/// What the features around voice need from the phone.
public struct EngineFeatures {
  public var blackbox: BlackboxStore
  public var motion: MotionSensor
  public var alerts: AlertPoster
  public var console: ConsolePlatform

  public init(blackbox: BlackboxStore, motion: MotionSensor, alerts: AlertPoster, console: ConsolePlatform) {
    self.blackbox = blackbox
    self.motion = motion
    self.alerts = alerts
    self.console = console
  }
}

public struct EngineEnvironment {
  public var queue: EngineQueue
  public var clock: EngineClock
  public var random: EngineRandom
  public var udp: UdpTransport
  public var tcp: TcpTransport
  public var discovery: DiscoveryTransport
  public var network: NetworkWatch
  public var settings: SettingsStore
  /// Counters that must live as long as the identity; `settings` unless told otherwise.
  public var counters: SettingsStore
  public var locks: LockSet
  public var features: EngineFeatures
  /// May be read from any thread.
  public var permissions: () -> EnginePermissions
  public var wallMs: () -> Int64
  /// Major OS version, shown where Android shows the SDK level.
  public var osVersion: Int

  public init(
    queue: EngineQueue, clock: EngineClock, random: EngineRandom, udp: UdpTransport, tcp: TcpTransport,
    discovery: DiscoveryTransport, network: NetworkWatch, settings: SettingsStore,
    counters: SettingsStore? = nil, locks: LockSet,
    features: EngineFeatures, permissions: @escaping () -> EnginePermissions, osVersion: Int,
    wallMs: @escaping () -> Int64 = { Int64(Date().timeIntervalSince1970 * 1000) }
  ) {
    self.queue = queue
    self.clock = clock
    self.random = random
    self.udp = udp
    self.tcp = tcp
    self.discovery = discovery
    self.network = network
    self.settings = settings
    self.counters = counters ?? settings
    self.locks = locks
    self.features = features
    self.permissions = permissions
    self.osVersion = osVersion
    self.wallMs = wallMs
  }
}
