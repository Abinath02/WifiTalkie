// The life of the phone's web console (the console half of EngineRuntime.kt, ADR-053): listeners
// on the phone's current Wi-Fi address, the PIN, requests waiting for JS, and voice. Switched on,
// it stays wanted across Wi-Fi changes and engine restarts, with the same PIN.
//
// Public functions may be called from any thread, the rest runs on the engine queue.
import Foundation

public protocol ConsoleListener: AnyObject {
  func close()
}

public protocol ConsolePlatform: AnyObject {
  /// Listens on `ip` only, with `cert` as HTTPS. `onReady` reports once, false when it cannot.
  func listen(
    ip: String, port: Int, cert: SelfCert?, onReady: @escaping (Bool) -> Void,
    onAccept: @escaping (ByteStream, _ address: String?) -> Void
  ) -> ConsoleListener
  func certificate(ip: String, nowMs: Int64) -> SelfCert?
  /// A file of the console page.
  func asset(_ path: String) -> [UInt8]?
  /// The photos and files of the chat (ADR-044).
  var blobs: BlobStore { get }
  /// Stores a file from the browser. `done` is called on the engine queue.
  func store(_ bytes: [UInt8], _ done: @escaping (BlobStore.Put?) -> Void)
}

protocol ConsoleEngine: ConsoleVoiceEngine {
  /// The engine is online. The address is nil without Wi-Fi.
  var consoleNetwork: (online: Bool, ip: String?) { get }
}

public final class ConsoleHost: @unchecked Sendable {
  public static let engineNotRunning = "ENGINE_NOT_RUNNING"
  static let tickMs: Int64 = 250

  /// One start of the server, until the next start or stop.
  private final class Session {
    let server: ConsoleServer
    let voice: ConsoleVoice
    var listeners: [ConsoleListener] = []
    var tick: EngineTimer?
    var info: (ip: String, httpPort: Int, httpsPort: Int?, fingerprint: String?)?
    var requests: [Int64: (Int, String) -> Void] = [:]
    init(_ server: ConsoleServer, _ voice: ConsoleVoice) {
      self.server = server
      self.voice = voice
    }
  }

  private let queue: EngineQueue
  private let clock: EngineClock
  private let random: EngineRandom
  private let wallMs: () -> Int64
  private let platform: ConsolePlatform
  private let guardian: LoginGuard
  weak var engine: ConsoleEngine?

  private var port = 0
  /// Set while the console is wanted.
  private var pin: String?
  private var session: Session?
  private var names: [String: String] = [:]
  private var lastRequest: Int64 = 0
  private var startWaiters: [(JsMap) -> Void] = []
  private let listeners = JsListeners()

  init(
    queue: EngineQueue, clock: EngineClock, random: EngineRandom, wallMs: @escaping () -> Int64, platform: ConsolePlatform
  ) {
    self.queue = queue
    self.clock = clock
    self.random = random
    self.wallMs = wallMs
    self.platform = platform
    guardian = LoginGuard(now: wallMs)
  }

  // MARK: for the bridge

  /// `onConsoleEvent` payloads: `request` (an API call to answer) and `state`. Never the PIN.
  public func addListener(_ listener: @escaping (JsMap) -> Void) -> () -> Void { listeners.add(listener) }

  /// HTTP on `port`, HTTPS on the next one.
  public func start(port wanted: Int64, _ done: @escaping (JsMap) -> Void) {
    queue.post { [self] in
      guard engine?.consoleNetwork.online == true else { return done(JsValue.err(Self.engineNotRunning)) }
      port = Int(min(max(wanted, 1_024), 65_534))
      if pin == nil { pin = ConsoleServer.makePin(random) }
      open(done)
    }
  }

  public func stop(_ done: @escaping (JsMap) -> Void) {
    queue.post { [self] in
      pin = nil
      shut()
      emitState()
      done(JsValue.ok)
    }
  }

  public func info() -> JsMap? { queue.sync { self.infoMap() } }

  private func infoMap() -> JsMap? {
    guard let i = session?.info, let pin else { return nil }
    return [
      "ip": i.ip, "httpPort": i.httpPort, "httpsPort": JsValue.orNull(i.httpsPort), "pin": pin,
      "fingerprint": JsValue.orNull(i.fingerprint),
    ]
  }

  /// JS's answer to a `request` event.
  public func respond(id: Int64, status: Int64, body: String) {
    queue.post { [self] in session?.requests.removeValue(forKey: id)?(Int(min(max(status, 200), 599)), body) }
  }

  public func notify(_ topic: String) { queue.post { [self] in session?.server.notify(topic) } }

  public func setNames(_ map: [String: String]) {
    var next: [String: String] = [:]
    for (k, v) in map.prefix(512) { next[k.lowercased()] = String(v.prefix(64)) }
    queue.post { [self] in names = next }
  }

  // MARK: for the engine

  /// The engine went online, or Wi-Fi came back: serve again on the current address.
  func resume() {
    if pin != nil { open(nil) }
  }

  /// The engine goes offline. The console stays wanted.
  func suspend() {
    let was = session != nil
    shut()
    if was { emitState() }
  }

  /// A console browser holds the floor of this channel; the phone's own talk button must wait.
  func holds(_ room: UInt32) -> Bool { session?.voice.consoleRooms().contains(Int(room)) == true }

  func onLocal(_ type: String, _ room: UInt32, _ who: [UInt8]? = nil) {
    session?.voice.onLocal(type: type, room: Int(room), whoShortIdHex: who.map(ProtocolHelpers.bytesToHex))
  }

  func onVoice(_ room: UInt32, seq: UInt32, holder: [UInt8], opus: [UInt8]) {
    session?.voice.onVoice(room: Int(room), seq: seq, holderShortId: holder, opus: opus)
  }

  // MARK: opening and closing

  private func open(_ done: ((JsMap) -> Void)?) {
    shut()
    if let done { startWaiters.append(done) }
    guard let pin, let engine else { return finish("START_FAILED") }
    guard let ip = engine.consoleNetwork.ip else { return finish("NO_WIFI") }
    let voice = ConsoleVoice(
      engine: engine, nameOf: { [weak self] id in self?.names[id.lowercased()] ?? String(id.prefix(8)) },
      nowMs: { [clock] in clock.nowMs() })
    let server = ConsoleServer(
      queue: queue, random: random, nowMs: wallMs, pin: pin, guardian: guardian,
      asset: { [platform] path in platform.asset(path) }, blobs: platform.blobs,
      store: { [platform] bytes, done in platform.store(bytes, done) },
      api: { [weak self] req, answer in self?.ask(req, answer) },
      voice: { [weak voice] channel in
        guard let voice else { return channel.close(code: 1_001) }
        voice.attach(channel)
        channel.onText = { [weak voice, unowned channel] in voice?.onText(channel, $0) }
        channel.onBinary = { [weak voice, unowned channel] in voice?.onBinary(channel, $0) }
        channel.onClose = { [weak voice, unowned channel] in voice?.detach(channel) }
      })
    let mine = Session(server, voice)
    session = mine
    listen(mine, ip, port, nil) { [weak self] ok in
      guard let self, self.session === mine else { return }
      if !ok { return self.finish("PORT_IN_USE") }
      mine.info = (ip, self.port, nil, nil)
      // Also for this phone's own browser: http://localhost is a secure origin.
      self.listen(mine, "127.0.0.1", self.port, nil) { _ in }
      guard let cert = self.platform.certificate(ip: ip, nowMs: self.wallMs()) else { return self.finish(nil) }
      self.listen(mine, ip, self.port + 1, cert) { [weak self] ok in
        guard let self, self.session === mine else { return }
        if ok {
          mine.info = (ip, self.port, self.port + 1, cert.fingerprint)
          server.httpsPort = self.port + 1
        }
        self.finish(nil)
      }
    }
  }

  private func listen(_ s: Session, _ ip: String, _ port: Int, _ cert: SelfCert?, _ done: @escaping (Bool) -> Void) {
    s.listeners.append(
      platform.listen(
        ip: ip, port: port, cert: cert, onReady: done,
        onAccept: { [weak server = s.server] stream, address in
          guard let server else { return stream.close() }
          server.accept(stream, address: address, secure: cert != nil)
        }))
  }

  /// Ends an `open`. JS overwrites its state with the answer, so that comes after the event.
  private func finish(_ error: String?) {
    if let session, error == nil { tick(session) } else { shutSession() }
    emitState()
    let waiting = startWaiters
    startWaiters = []
    if waiting.isEmpty { return }
    var answer = infoMap() ?? [:]
    answer["ok"] = true
    if let error {
      // A start the user asked for and that failed is not tried again by itself.
      pin = nil
      answer = JsValue.err(error)
    }
    for w in waiting { w(answer) }
  }

  private func tick(_ s: Session) {
    s.tick = queue.after(Self.tickMs) { [weak self, weak s] in
      guard let self, let s, self.session === s else { return }
      s.voice.tick()
      self.tick(s)
    }
  }

  private func shut() {
    shutSession()
    let waiting = startWaiters
    startWaiters = []
    for w in waiting { w(JsValue.err("START_FAILED")) }
  }

  private func shutSession() {
    guard let s = session else { return }
    s.voice.close()
    session = nil
    s.tick?.cancel()
    for l in s.listeners { l.close() }
    s.server.close()
  }

  private func ask(_ req: ConsoleServer.ApiRequest, _ answer: @escaping (Int, String) -> Void) {
    guard let session else { return }
    lastRequest += 1
    let id = lastRequest
    session.requests[id] = answer
    // The server has given up by then.
    _ = queue.after(ConsoleServer.requestTimeoutMs) { [weak session] in session?.requests.removeValue(forKey: id) }
    listeners.emit([
      "type": "request", "id": id, "method": req.method, "path": req.path, "query": req.query,
      "body": JsValue.orNull(req.body),
    ])
  }

  private func emitState() {
    let i = session?.info
    listeners.emit([
      "type": "state", "running": i != nil, "wanted": pin != nil, "ip": JsValue.orNull(i?.ip),
      "httpPort": JsValue.orNull(i?.httpPort), "httpsPort": JsValue.orNull(i?.httpsPort),
    ])
  }
}

/// Callbacks that may be added and removed from any thread.
final class JsListeners: @unchecked Sendable {
  private let lock = NSLock()
  private var all: [Int: (JsMap) -> Void] = [:]
  private var next = 0

  func add(_ listener: @escaping (JsMap) -> Void) -> () -> Void {
    lock.lock()
    defer { lock.unlock() }
    let id = next
    next += 1
    all[id] = listener
    return { [weak self] in
      guard let self else { return }
      self.lock.lock()
      self.all.removeValue(forKey: id)
      self.lock.unlock()
    }
  }

  func emit(_ payload: JsMap) {
    lock.lock()
    let current = all.sorted { $0.key < $1.key }.map(\.value)
    lock.unlock()
    for l in current { l(payload) }
  }
}
