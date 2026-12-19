// Swift twin of engine/android/net/TcpLinkManager.kt: CONNECTING -> HANDSHAKE -> ESTABLISHED.
// The Kotlin one has threads per link; this one is event driven on the engine queue and knows no
// sockets, only `ByteStream`. The wire format is the same:
// - HANDSHAKE relays HS1/HS2/HS3 frames byte-exact to and from JS.
// - ESTABLISHED carries RECORD frames. The first byte inside a record is 0x00 keepalive ping,
//   0x02 keepalive pong, or 0x01 followed by the application message.
// Two differences in behaviour, both on this side of the wire only:
// - The initiator also stops reading after HS2 until JS installs the keys. Otherwise a fast peer's
//   first RECORD could arrive before the keys and kill the link.
// - A ping is sent after `keepaliveIdleMs` without hearing the peer, even while this side keeps
//   sending. Otherwise one-way traffic would end in KEEPALIVE_TIMEOUT.

public enum TcpManagerEvent: Equatable, Sendable {
  case linkOpened(linkId: String, role: LinkRole, claimedPeerIdHex: String?)
  case handshakeFrame(linkId: String, frame: [UInt8])
  case linkEstablished(linkId: String, peerIdHex: String?)
  case messageReceived(linkId: String, message: [UInt8])
  case linkClosed(linkId: String, reason: String, peerIdHex: String?, wasEstablished: Bool)
  case linkRejected(reason: String)
}

public enum LinkResult: Equatable, Sendable {
  case ok
  case err(String)
}

public enum ConnectResult: Equatable, Sendable {
  case ok(linkId: String)
  case err(String)
}

public final class TcpLinkManager {
  public static let defaultConnectTimeoutMs: Int64 = 5_000
  public static let defaultKeepaliveIdleMs: Int64 = 60_000
  public static let keepaliveMaxMissed: Int64 = 2
  /// One SecureChannel message is at most 65,536 B and 1 B is the inner tag.
  public static let maxAppMessageBytes = SessionConstants.maxSessionMessageSize - 1
  public static let readBytes = 8_192
  public static let writeQueueCapacity = 64

  public static let reasonRecordFatal = "RECORD_FATAL"
  public static let reasonConnectFailed = "CONNECT_FAILED"
  public static let reasonKeepaliveTimeout = "KEEPALIVE_TIMEOUT"
  public static let reasonWriteQueueFull = "WRITE_QUEUE_FULL"
  public static let reasonInvalidFrame = "INVALID_FRAME"
  public static let reasonInvalidKeys = "INVALID_KEYS"
  public static let reasonInvalidRole = "INVALID_ROLE"
  public static let reasonMessageTooLarge = "MESSAGE_TOO_LARGE"
  public static let reasonChannelClosed = "CHANNEL_CLOSED"
  public static let reasonEngineNotRunning = "ENGINE_NOT_RUNNING"

  private static let tagPing: UInt8 = 0x00
  private static let tagApp: UInt8 = 0x01
  private static let tagPong: UInt8 = 0x02

  private final class Link {
    let id: String
    let role: LinkRole
    let claimedPeerIdHex: String?
    let stream: ByteStream
    let assembler = FrameAssembler(initialPhase: .handshake)
    var channel: SecureChannel?
    var peerIdHex: String?
    var established = false
    var closed = false
    var connected = false
    var reading = false
    /// Waiting for JS to install the keys; `leftover` holds bytes that came with the last frame.
    var awaitingKeys = false
    var leftover: [UInt8] = []
    /// Frames handed to the stream and not yet taken by the network.
    var inFlight = 0
    var lastRxMs: Int64 = 0
    var pinged = false
    var timer: EngineTimer?

    init(id: String, role: LinkRole, claimedPeerIdHex: String?, stream: ByteStream) {
      self.id = id
      self.role = role
      self.claimedPeerIdHex = claimedPeerIdHex
      self.stream = stream
    }
  }

  private let queue: EngineQueue
  private let clock: EngineClock
  private let transport: TcpTransport
  private let onEvent: (TcpManagerEvent) -> Void
  public let policy: TcpLinkPolicy
  private let connectTimeoutMs: Int64
  private let keepaliveIdleMs: Int64
  private var links: [String: Link] = [:]
  private var running = false

  /// `onEvent` is called on the engine queue, always from its own block (never inside a call).
  public init(
    queue: EngineQueue, clock: EngineClock, transport: TcpTransport, policy: TcpLinkPolicy = TcpLinkPolicy(),
    connectTimeoutMs: Int64 = TcpLinkManager.defaultConnectTimeoutMs,
    keepaliveIdleMs: Int64 = TcpLinkManager.defaultKeepaliveIdleMs,
    onEvent: @escaping (TcpManagerEvent) -> Void
  ) {
    self.queue = queue
    self.clock = clock
    self.transport = transport
    self.policy = policy
    self.connectTimeoutMs = connectTimeoutMs
    self.keepaliveIdleMs = keepaliveIdleMs
    self.onEvent = onEvent
  }

  public var localPort: Int { transport.localPort }
  public func stats() -> TcpStatsSnapshot { policy.snapshot() }

  /// Also used to listen again after iOS took the listener away.
  public func start(port: Int, onReady: @escaping (Int?) -> Void) {
    running = true
    transport.listen(port: port, onReady: onReady) { [weak self] stream in
      guard let self, self.running else { return stream.close() }
      self.accept(stream)
    }
  }

  public func stop() {
    running = false
    transport.stopListening()
    for link in Array(links.values) {
      release(link)
      policy.remove(link.id)
    }
    links.removeAll()
  }

  public func connect(host: String, port: Int, claimedPeerIdHex: String, lanOnly: Bool) -> ConnectResult {
    if !running { return .err(Self.reasonEngineNotRunning) }
    if host.isEmpty || !(1...65535).contains(port) { return .err(Self.reasonConnectFailed) }
    let slot: TcpLinkSlot
    switch policy.admit(.initiator, claimedPeerIdHex: claimedPeerIdHex) {
    case .rejected(let reason):
      emit(.linkRejected(reason: reason))
      return .err(reason)
    case .admitted(let s): slot = s
    }
    let link = Link(
      id: slot.linkId, role: .initiator, claimedPeerIdHex: claimedPeerIdHex,
      stream: transport.dial(host: host, port: port, lanOnly: lanOnly))
    links[link.id] = link
    link.timer = queue.after(connectTimeoutMs) { [weak self, weak link] in
      guard let self, let link, !link.closed else { return }
      self.close(link, Self.reasonConnectFailed)
    }
    link.stream.open { [weak self, weak link] ok in
      guard let self, let link, !link.closed else { return }
      if !ok || !self.policy.markConnected(link.id) { return self.close(link, Self.reasonConnectFailed) }
      link.connected = true
      self.beginHandshake(link)
    }
    return .ok(linkId: link.id)
  }

  private func accept(_ stream: ByteStream) {
    switch policy.admit(.responder) {
    case .rejected(let reason):
      stream.close()
      emit(.linkRejected(reason: reason))
    case .admitted(let slot):
      let link = Link(id: slot.linkId, role: .responder, claimedPeerIdHex: nil, stream: stream)
      links[link.id] = link
      // The handshake deadline starts now, so it also covers a connection that never gets ready.
      beginHandshake(link)
      stream.open { [weak self, weak link] ok in
        guard let self, let link, !link.closed else { return }
        if !ok { return self.close(link, "IO_ERROR") }
        link.connected = true
        self.pump(link)
      }
    }
  }

  private func beginHandshake(_ link: Link) {
    link.timer?.cancel()
    link.timer = queue.after(policy.handshakeTimeoutMs) { [weak self, weak link] in
      guard let self, let link, !link.closed, !link.established else { return }
      self.close(link, TcpLinkPolicy.reasonHandshakeTimeout, timeout: true)
    }
    emit(.linkOpened(linkId: link.id, role: link.role, claimedPeerIdHex: link.claimedPeerIdHex))
    pump(link)
  }

  public func sendHandshakeFrame(linkId: String, frame: [UInt8]) -> LinkResult {
    guard let link = links[linkId] else { return .err(TcpLinkPolicy.reasonLinkNotFound) }
    if policy.slot(linkId)?.state != .handshake { return .err(TcpLinkPolicy.reasonInvalidPhase) }
    if frame.count < SessionConstants.sessionFrameHeaderSize || frame[1] != SessionConstants.sessionFrameVersion
      || ![SessionFrameType.hs1, SessionFrameType.hs2, SessionFrameType.hs3].contains(frame[0])
    {
      return .err(Self.reasonInvalidFrame)
    }
    if link.inFlight >= Self.writeQueueCapacity { return .err(Self.reasonWriteQueueFull) }
    write(link, frame)
    return .ok
  }

  /// Installs the 32-byte session keys once. The caller scrubs its own copies.
  public func setSessionKeys(
    linkId: String, role: LinkRole, sendKey: [UInt8], recvKey: [UInt8], peerIdHex: String? = nil
  ) -> LinkResult {
    if sendKey.count != Aead.aes256KeySize || recvKey.count != Aead.aes256KeySize { return .err(Self.reasonInvalidKeys) }
    guard let link = links[linkId] else { return .err(TcpLinkPolicy.reasonLinkNotFound) }
    if link.established { return .err(TcpLinkPolicy.reasonInvalidPhase) }
    if link.role != role { return .err(Self.reasonInvalidRole) }

    let peer = peerIdHex ?? link.claimedPeerIdHex
    switch policy.markEstablished(linkId, peerIdHex: peer) {
    case .invalid(let reason): return .err(reason)
    case .ok: break
    case .duplicate(let existingId):
      // The newest link wins (ADR-027): a peer that authenticates again considers the old one dead.
      if let existing = links[existingId] {
        close(existing, TcpLinkPolicy.reasonReplacedByNewerLink)
      } else {
        policy.remove(existingId)
      }
      if policy.markEstablished(linkId, peerIdHex: peer) != .ok {
        close(link, TcpLinkPolicy.reasonDuplicateLink)
        return .err(TcpLinkPolicy.reasonDuplicateLink)
      }
    }

    link.channel = SecureChannel(sendKey: sendKey, recvKey: recvKey)
    link.peerIdHex = peer
    link.established = true
    link.lastRxMs = clock.nowMs()
    link.assembler.transitionToEstablished()
    emit(.linkEstablished(linkId: linkId, peerIdHex: peer))
    armKeepalive(link)
    // In its own block, so the caller hears "ok" before the first message.
    queue.post { [weak self, weak link] in
      guard let self, let link, !link.closed else { return }
      link.awaitingKeys = false
      let rest = link.leftover
      link.leftover = []
      if !rest.isEmpty { self.consumeRecords(link, rest) }
      self.pump(link)
    }
    return .ok
  }

  /// Seals one application message into 1..4 RECORD frames. Either every fragment is queued or
  /// nothing is sealed, so a full queue never leaves a gap in the record counter.
  public func sendMessage(linkId: String, message: [UInt8]) -> LinkResult {
    guard let link = links[linkId] else { return .err(TcpLinkPolicy.reasonLinkNotFound) }
    if !link.established { return .err(TcpLinkPolicy.reasonInvalidPhase) }
    if message.count > Self.maxAppMessageBytes { return .err(Self.reasonMessageTooLarge) }
    let result = sealAndWrite(link, [Self.tagApp] + message)
    if result == .ok { policy.recordMessageSent() }
    return result
  }

  private func sealAndWrite(_ link: Link, _ framed: [UInt8]) -> LinkResult {
    guard let channel = link.channel else { return .err(Self.reasonChannelClosed) }
    let fragments = (framed.count + SessionConstants.maxRecordChunk - 1) / SessionConstants.maxRecordChunk
    if link.inFlight + fragments > Self.writeQueueCapacity { return .err(Self.reasonWriteQueueFull) }
    switch channel.seal(framed) {
    case .failure(let reason):
      if reason == .COUNTER_LIMIT || reason == .CHANNEL_CLOSED { close(link, Self.reasonRecordFatal, fatal: true) }
      return .err(reason.rawValue)
    case .success(let frames):
      for f in frames { write(link, f) }
      return .ok
    }
  }

  private func write(_ link: Link, _ bytes: [UInt8]) {
    link.inFlight += 1
    link.stream.send(bytes) { [weak self, weak link] ok in
      guard let self, let link, !link.closed else { return }
      link.inFlight -= 1
      if !ok { self.close(link, "IO_ERROR") }
    }
  }

  /// Asks an established link of this peer to prove it is alive (best effort).
  @discardableResult
  public func probePeerLink(_ peerIdHex: String) -> Bool {
    guard let id = policy.establishedLink(forPeer: peerIdHex), let link = links[id] else { return false }
    return sealAndWrite(link, [Self.tagPing]) == .ok
  }

  public func closeLink(_ linkId: String, reason: String) {
    if let link = links[linkId] { close(link, reason) }
  }

  public func closeAll(reason: String) {
    for link in Array(links.values) { close(link, reason) }
  }

  private func armKeepalive(_ link: Link) {
    link.timer?.cancel()
    let due = link.lastRxMs + keepaliveIdleMs * (link.pinged ? Self.keepaliveMaxMissed : 1)
    link.timer = queue.after(max(1, due - clock.nowMs())) { [weak self, weak link] in
      guard let self, let link, !link.closed else { return }
      let silent = self.clock.nowMs() - link.lastRxMs
      if silent >= self.keepaliveIdleMs * Self.keepaliveMaxMissed {
        return self.close(link, Self.reasonKeepaliveTimeout, timeout: true)
      }
      if silent >= self.keepaliveIdleMs && !link.pinged {
        // Counts even when the queue is full: a peer that takes nothing is not alive either.
        link.pinged = true
        _ = self.sealAndWrite(link, [Self.tagPing])
        if link.closed { return }
      }
      self.armKeepalive(link)
    }
  }

  private func pump(_ link: Link) {
    if link.closed || !link.connected || link.reading || link.awaitingKeys { return }
    link.reading = true
    link.stream.receive(maxBytes: Self.readBytes) { [weak self, weak link] read in
      guard let self, let link, !link.closed else { return }
      link.reading = false
      switch read {
      case .eof: self.close(link, "EOF")
      case .failed: self.close(link, "IO_ERROR")
      case .bytes(let b):
        if link.established { self.consumeRecords(link, b) } else { self.consumeHandshake(link, b) }
        self.pump(link)
      }
    }
  }

  private func consumeHandshake(_ link: Link, _ bytes: [UInt8]) {
    var cursor = 0
    while cursor < bytes.count {
      switch link.assembler.pushSingleFrame(bytes, offset: cursor) {
      case .fatal(let reason): return close(link, reason.rawValue, fatal: true)
      case .ok(let consumed, let frame):
        cursor += consumed
        guard let frame else { return }
        policy.recordFrames(1)
        emit(.handshakeFrame(linkId: link.id, frame: frame))
        // The last frame this side receives before it can derive keys.
        let last = link.role == .responder ? SessionFrameType.hs3 : SessionFrameType.hs2
        if frame[0] == last {
          link.awaitingKeys = true
          link.leftover = Array(bytes[cursor...])
          return
        }
      }
    }
  }

  private func consumeRecords(_ link: Link, _ bytes: [UInt8]) {
    guard case .frames(let frames) = link.assembler.push(bytes) else {
      return close(link, Self.reasonRecordFatal, fatal: true)
    }
    policy.recordFrames(frames.count)
    for f in frames {
      guard let channel = link.channel else { return } // closed while answering a ping
      let opened = channel.open(f)
      if case .fatal = opened { return close(link, Self.reasonRecordFatal, fatal: true) }
      link.lastRxMs = clock.nowMs()
      link.pinged = false
      guard case .opened(let inner) = opened else { continue }
      switch inner.first {
      case Self.tagPing: _ = sealAndWrite(link, [Self.tagPong])
      case Self.tagPong: break
      case Self.tagApp:
        policy.recordMessageReceived()
        emit(.messageReceived(linkId: link.id, message: Array(inner.dropFirst())))
      default: return close(link, Self.reasonRecordFatal, fatal: true)
      }
    }
  }

  private func release(_ link: Link) {
    link.closed = true
    link.timer?.cancel()
    link.timer = nil
    link.channel?.close()
    link.channel = nil
    link.leftover = []
    link.stream.close()
  }

  private func close(_ link: Link, _ reason: String, fatal: Bool = false, timeout: Bool = false) {
    if link.closed { return }
    release(link)
    links.removeValue(forKey: link.id)
    policy.remove(link.id, fatal: fatal, timeout: timeout)
    emit(
      .linkClosed(
        linkId: link.id, reason: reason, peerIdHex: link.peerIdHex ?? link.claimedPeerIdHex,
        wasEstablished: link.established))
  }

  private func emit(_ event: TcpManagerEvent) {
    queue.post { [onEvent] in onEvent(event) }
  }
}
