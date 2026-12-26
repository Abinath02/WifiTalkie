// In-memory phones for the runtime tests: one virtual clock, one LAN with UDP, TCP and Bonjour.
import Foundation

@testable import WtEngineCore

/// The engine queue in virtual time. Blocks run only from `run`, so a callback can never arrive
/// inside the call that asked for it.
final class FakeQueue: EngineQueue, EngineClock {
  private final class Item: EngineTimer {
    let at: Int64
    let order: Int
    var block: (() -> Void)?
    init(_ at: Int64, _ order: Int, _ block: @escaping () -> Void) {
      self.at = at
      self.order = order
      self.block = block
    }
    func cancel() { block = nil }
  }

  private var items: [Item] = []
  private var order = 0
  private(set) var now: Int64 = 10_000

  func nowMs() -> Int64 { now }
  func post(_ block: @escaping () -> Void) { _ = after(0, block) }

  @discardableResult
  func after(_ delayMs: Int64, _ block: @escaping () -> Void) -> EngineTimer {
    precondition(delayMs >= 0)
    order += 1
    let item = Item(now + delayMs, order, block)
    items.append(item)
    return item
  }

  func sync<T>(_ block: () -> T) -> T { block() }

  var pendingTimers: Int { items.filter { $0.block != nil }.count }

  func run(_ ms: Int64 = 50) {
    let end = now + ms
    while true {
      items.removeAll { $0.block == nil }
      guard let next = items.min(by: { ($0.at, $0.order) < ($1.at, $1.order) }), next.at <= end else { break }
      now = max(now, next.at)
      let block = next.block!
      next.block = nil
      block()
    }
    now = end
  }
}

final class FakeLan {
  let queue = FakeQueue()
  var phones: [FakePhone] = []
  var dropUdp: (([UInt8]) -> Bool)?
  var tcpDelayMs: Int64 = 1
  /// Out of radio range: a closing connection cannot tell the other side.
  var unreachable = false

  func phone(ip: String) -> FakePhone? { phones.first { $0.ip == ip } }
}

/// One end of a TCP connection.
final class FakeStream: ByteStream {
  private unowned let lan: FakeLan
  private let queue: FakeQueue
  private let delay: Int64
  weak var other: FakeStream?
  private(set) var closed = false
  private var buffer: [UInt8] = []
  private var ended = false
  private var reader: (Int, (StreamRead) -> Void)?
  var opens = true
  /// Never reports a send as done: a network that takes nothing.
  var stalled = false
  var sent: [[UInt8]] = []

  init(_ lan: FakeLan) {
    self.lan = lan
    queue = lan.queue
    delay = lan.tcpDelayMs
  }

  static func pair(_ lan: FakeLan) -> (FakeStream, FakeStream) {
    let a = FakeStream(lan)
    let b = FakeStream(lan)
    a.other = b
    b.other = a
    return (a, b)
  }

  func open(_ done: @escaping (Bool) -> Void) {
    queue.after(delay) { [self] in if !closed { done(opens) } }
  }

  func receive(maxBytes: Int, _ done: @escaping (StreamRead) -> Void) {
    precondition(reader == nil, "two reads at once")
    reader = (maxBytes, done)
    queue.post { self.serve() }
  }

  private func serve() {
    guard let (limit, done) = reader, !closed else { return }
    if !buffer.isEmpty {
      reader = nil
      let part = Array(buffer.prefix(limit))
      buffer.removeFirst(part.count)
      done(.bytes(part))
    } else if ended {
      reader = nil
      done(.eof)
    }
  }

  func deliver(_ bytes: [UInt8]) {
    buffer.append(contentsOf: bytes)
    serve()
  }

  func send(_ bytes: [UInt8], _ done: @escaping (Bool) -> Void) {
    sent.append(bytes)
    if stalled { return }
    let target = other
    queue.after(delay) { [self] in
      if closed { return }
      target?.deliver(bytes)
      done(true)
    }
  }

  func close() {
    if closed { return }
    closed = true
    if lan.unreachable { return }
    let target = other
    queue.after(delay) {
      target?.ended = true
      target?.serve()
    }
  }
}

final class FakeUdp: UdpTransport {
  unowned let phone: FakePhone
  private var onDatagram: ((String, Int, [UInt8]) -> Void)?
  var fails = false
  var dead = false
  var localPort = 0
  var isAlive: Bool { localPort > 0 && !dead }
  var onDead: (() -> Void)?
  init(_ phone: FakePhone) { self.phone = phone }

  func start(port: Int, onDatagram: @escaping (String, Int, [UInt8]) -> Void) -> Int? {
    if fails { return nil }
    dead = false
    localPort = port
    self.onDatagram = onDatagram
    return port
  }

  func stop() {
    localPort = 0
    onDatagram = nil
  }

  func send(ip dst: String, port: Int, bytes: [UInt8]) -> UdpSendResult {
    guard isAlive, let src = phone.ip else { return .err("SOCKET_CLOSED") }
    let lan = phone.lan
    if lan.dropUdp?(bytes) == true { return .ok }
    let from = localPort
    lan.queue.after(2) {
      guard let t = lan.phone(ip: dst), t.udp.localPort == port, t.udp.isAlive else { return }
      t.udp.onDatagram?(src, from, bytes)
    }
    return .ok
  }

  func inject(_ ip: String, _ port: Int, _ bytes: [UInt8]) { onDatagram?(ip, port, bytes) }
}

final class FakeTcp: TcpTransport {
  unowned let phone: FakePhone
  private var onAccept: ((ByteStream) -> Void)?
  private var calls = 0
  var fails = false
  var neverAnswers = false
  var dead = false
  var localPort = 0
  var isAlive: Bool { localPort > 0 && !dead }
  var onDead: (() -> Void)?
  var lastDial: (host: String, lanOnly: Bool, stream: FakeStream)?
  init(_ phone: FakePhone) { self.phone = phone }

  func listen(port: Int, onReady: @escaping (Int?) -> Void, onAccept: @escaping (ByteStream) -> Void) {
    calls += 1
    let call = calls
    localPort = 0
    self.onAccept = onAccept
    if neverAnswers { return }
    phone.lan.queue.after(3) { [self] in
      guard call == calls else { return }
      if fails { return onReady(nil) }
      localPort = port
      dead = false
      onReady(port)
    }
  }

  func stopListening() {
    calls += 1
    localPort = 0
    onAccept = nil
  }

  func accept(_ stream: FakeStream) {
    if let onAccept { onAccept(stream) } else { stream.close() }
  }

  func dial(host: String, port: Int, lanOnly: Bool) -> ByteStream {
    let lan = phone.lan
    let (a, b) = FakeStream.pair(lan)
    if let t = lan.phone(ip: host), t.tcp.localPort == port, t.tcp.isAlive {
      lan.queue.post { t.tcp.accept(b) }
    } else {
      a.opens = false
    }
    lastDial = (host, lanOnly, a)
    return a
  }
}

final class FakeBonjour: DiscoveryTransport {
  unowned let phone: FakePhone
  private var onEvent: ((DiscoveryTransportEvent) -> Void)?
  private(set) var instance: String?
  private var txt: [UInt8] = []
  var fails = false
  var isActive: Bool { onEvent != nil }
  init(_ phone: FakePhone) { self.phone = phone }

  func start(instanceName: String, port: Int, txt: [UInt8], onEvent: @escaping (DiscoveryTransportEvent) -> Void) -> Bool {
    if fails { return false }
    self.onEvent = onEvent
    self.txt = txt
    instance = instanceName
    phone.lan.queue.after(5) { [self] in
      guard instance == instanceName, let ip = phone.ip else { return }
      inject(.registered(name: instanceName))
      for other in phone.lan.phones { // Bonjour also reports our own service
        guard let otherIp = other.ip else { continue }
        if let name = other.bonjour.instance { inject(.found(name: name, ip: otherIp, txt: other.bonjour.txt)) }
        if other !== phone { other.bonjour.inject(.found(name: instanceName, ip: ip, txt: txt)) }
      }
    }
    return true
  }

  func stop() {
    onEvent = nil
    guard let gone = instance else { return }
    instance = nil
    let lan = phone.lan
    lan.queue.after(1) { for p in lan.phones { p.bonjour.inject(.lost(name: gone)) } }
  }

  func inject(_ e: DiscoveryTransportEvent) { onEvent?(e) }
}

final class FakeWatch: NetworkWatch {
  unowned let phone: FakePhone
  private var onChange: ((String?) -> Void)?
  init(_ phone: FakePhone) { self.phone = phone }
  func currentIPv4() -> String? { phone.ip }
  func start(onChange: @escaping (String?) -> Void) { self.onChange = onChange }
  func stop() { onChange = nil }
  func changed() { phone.lan.queue.post { self.onChange?(self.phone.ip) } }
}

final class FakeSettings: SettingsStore {
  var stored: [String: Int64] = [:]
  var texts: [String: String] = [:]
  func string(_ key: String) -> String? { texts[key] }
  func setString(_ key: String, _ value: String?) { texts[key] = value }
  func int(_ key: String) -> Int64? { stored[key] }
  func setInt(_ key: String, _ value: Int64?) { stored[key] = value }
}

final class FakeLocks: LockSet {
  struct Refused: Error {}
  var fail = false
  var held = false
  func acquire() throws {
    if fail { throw Refused() }
    held = true
  }
  func release() throws { held = false }
}

final class FakePhone {
  static let team = [UInt8](repeating: 9, count: 32)
  unowned let lan: FakeLan
  var ip: String?
  let peerId: [UInt8]
  private(set) var udp: FakeUdp!
  private(set) var tcp: FakeTcp!
  private(set) var bonjour: FakeBonjour!
  private(set) var watch: FakeWatch!
  let settings = FakeSettings()
  /// The part of the keychain that iOS keeps when the app is deleted.
  let counters: FakeSettings
  let locks = FakeLocks()
  let audio = FakeAudio()
  let motion = FakeMotion()
  let alerts = FakeAlerts()
  private(set) var console: FakeConsole!
  let files = FileManager.default.temporaryDirectory.appendingPathComponent("wt-\(UUID().uuidString)")
  var permissions = EnginePermissions(recordAudio: true, postNotifications: true)
  private(set) var runtime: EngineRuntime!
  var events: [JsMap] = []
  var consoleEvents: [JsMap] = []

  init(_ lan: FakeLan, ip: String?, seed: UInt8, counters: FakeSettings = FakeSettings(), install: UInt64 = 0) {
    self.counters = counters
    self.lan = lan
    self.ip = ip
    peerId = (0..<32).map { seed &+ UInt8($0) &* 3 }
    udp = FakeUdp(self)
    tcp = FakeTcp(self)
    bonjour = FakeBonjour(self)
    watch = FakeWatch(self)
    console = FakeConsole(self)
    lan.phones.append(self)
    runtime = EngineRuntime(
      EngineEnvironment(
        queue: lan.queue, clock: lan.queue, random: Prng(UInt64(seed) + install << 8), udp: udp, tcp: tcp, discovery: bonjour,
        network: watch, settings: settings, counters: counters, locks: locks,
        features: EngineFeatures(
          blackbox: BlackboxStore(dir: files.appendingPathComponent("blackbox")), motion: motion, alerts: alerts,
          console: console),
        permissions: { [unowned self] in permissions },
        osVersion: 17, wallMs: { [unowned lan] in 1_700_000_000_000 + lan.queue.now }))
    runtime.audio = audio
    _ = runtime.addListener { [unowned self] in events.append($0) }
    _ = runtime.console.addListener { [unowned self] in consoleEvents.append($0) }
  }

  deinit { try? FileManager.default.removeItem(at: files) }

  var peerIdHex: String { toHex(peerId) }
  var shortIdHex: String { String(peerIdHex.prefix(16)) }

  func move(to newIp: String?) {
    ip = newIp
    watch.changed()
  }

  /// What iOS does to a suspended app. `told` is when it reports it through the sockets.
  func loseSockets(told: Bool = false) {
    udp.dead = true
    tcp.dead = true
    if told {
      udp.onDead?()
      tcp.onDead?()
    }
  }
}

final class FakeAudio: EngineAudio {
  var capturing: UInt32?
  var playing = Set<UInt32>()
  var heard: [[UInt8]] = []
  var cues: [FloorCue] = []
  func prewarm() {}
  func startCapture(roomId: UInt32) { capturing = roomId }
  func stopCapture(roomId: UInt32) { if capturing == roomId { capturing = nil } }
  func isCapturing(roomId: UInt32) -> Bool { capturing == roomId }
  func startPlayback(roomId: UInt32) { playing.insert(roomId) }
  func stopPlayback(roomId: UInt32) { playing.remove(roomId) }
  func voicePayload(roomId: UInt32, seq: UInt32, bytes: [UInt8]) { heard.append(bytes) }
  func playCue(_ cue: FloorCue) { cues.append(cue) }
  var sirens = 0
  func playSiren() { sirens += 1 }
  var burst: (id: String, packets: [BurstPacket])?
  func playBurst(_ id: String, _ packets: [BurstPacket]) -> Bool {
    burst = (id, packets)
    return true
  }
  func stopBurst() { burst = nil }
  func isPlayingBurst(_ id: String) -> Bool { burst?.id == id }
  var burstState: JsMap { ["playingId": JsValue.orNull(burst?.id)] }
  var voiceOptions: JsMap { [:] }
  func setVoiceOptions(_ change: (inout VoiceOptions) -> Void) {}
  var feedbackOptions: JsMap { [:] }
  func setFeedbackOptions(_ change: (inout PttFeedbackOptions) -> Void) {}
  func statsMap() -> JsMap { ["supported": true] }
  func clearStats() { heard = [] }
  func stopAll() {
    capturing = nil
    playing = []
  }
}

final class FakeMotion: MotionSensor {
  private(set) var onSample: ((Double, Double, Double) -> Void)?
  var missing = false
  func start(_ onSample: @escaping (Double, Double, Double) -> Void) -> Bool {
    if missing { return false }
    self.onSample = onSample
    return true
  }
  func stop() { onSample = nil }
}

final class FakeAlerts: AlertPoster {
  struct Alert: Equatable {
    var kind: AlertKind
    var title: String
    var text: String
  }
  var allowed = true
  var shown: [String: Alert] = [:]
  var planned: [String: Int64] = [:]
  var schedules = 0
  func post(id: String, kind: AlertKind, title: String, text: String) -> Bool {
    if allowed { shown[id] = Alert(kind: kind, title: title, text: text) }
    return allowed
  }
  func schedule(id: String, inMs: Int64, title: String, text: String) -> Bool {
    if allowed {
      planned[id] = inMs
      schedules += 1
    }
    return allowed
  }
  func remove(_ ids: [String]) {
    for i in ids {
      shown.removeValue(forKey: i)
      planned.removeValue(forKey: i)
    }
  }
}

/// The console's listeners and page. `browse` is a browser on the same Wi-Fi.
final class FakeConsole: ConsolePlatform {
  final class Listener: ConsoleListener {
    let ip: String
    let port: Int
    let secure: Bool
    let onAccept: (ByteStream, String?) -> Void
    var closed = false
    init(_ ip: String, _ port: Int, _ secure: Bool, _ onAccept: @escaping (ByteStream, String?) -> Void) {
      self.ip = ip
      self.port = port
      self.secure = secure
      self.onAccept = onAccept
    }
    func close() { closed = true }
  }

  unowned let phone: FakePhone
  var listeners: [Listener] = []
  /// Kept so that a test can look at a connection the console is done with.
  private var phoneEnds: [FakeStream] = []
  var busyPorts: Set<Int> = []
  var hasCertificate = true
  var page: [String: String] = ["index.html": "<html>console</html>", "app.js": "1"]
  init(_ phone: FakePhone) { self.phone = phone }

  var open: [Listener] { listeners.filter { !$0.closed } }

  func listen(
    ip: String, port: Int, cert: SelfCert?, onReady: @escaping (Bool) -> Void,
    onAccept: @escaping (ByteStream, String?) -> Void
  ) -> ConsoleListener {
    let l = Listener(ip, port, cert != nil, onAccept)
    let ok = !busyPorts.contains(port)
    if ok { listeners.append(l) } else { l.closed = true }
    phone.lan.queue.after(2) { if !l.closed || !ok { onReady(ok) } }
    return l
  }

  func certificate(ip: String, nowMs: Int64) -> SelfCert? { hasCertificate ? try? SelfCert.make(ip: ip, nowMs: nowMs) : nil }
  func asset(_ path: String) -> [UInt8]? { page[path].map { Array($0.utf8) } }

  let folder = FileManager.default.temporaryDirectory.appendingPathComponent("wt-console-\(UUID().uuidString)")
  lazy var blobs = BlobStore(dir: folder)
  func store(_ bytes: [UInt8], _ done: @escaping (BlobStore.Put?) -> Void) {
    phone.lan.queue.after(2) { [blobs] in done(blobs.putBytes(bytes)) }
  }
  deinit { try? FileManager.default.removeItem(at: folder) }

  func browse(secure: Bool = false, from: String = "10.0.0.50") -> FakeStream? {
    guard let l = open.last(where: { $0.secure == secure && $0.ip == phone.ip }) else { return nil }
    let (a, b) = FakeStream.pair(phone.lan)
    phoneEnds.append(b)
    l.onAccept(b, from)
    return a
  }
}
